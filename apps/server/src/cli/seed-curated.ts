import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  DurationTier,
  PresetId,
  ScriptSegment,
  VoiceId,
} from "@yoshiyoshi/shared";
import {
  renderBinauralEpisodeToWav,
  type BinauralEpisodeSegmentInput,
} from "../audio/binaural-dsp.ts";
import {
  DEFAULT_FFMPEG_TIMEOUT_MS,
  FfmpegMaster,
  runSubprocess,
} from "../audio/ffmpeg-master.ts";
import { parseWavBuffer } from "../audio/wav.ts";
import { GeminiTtsClient, ScriptPlanner } from "../gemini/index.ts";
import {
  createAudioStore,
  resolveAudioStoreKind,
  resolveR2ConfigFromEnv,
  type AudioStore,
} from "../storage/audio-store.ts";
import { EpisodeRepository } from "../storage/episode-repository.ts";

const DEFAULT_REPO_DATA_DIR = path.resolve(
  fileURLToPath(new URL("../../../../data", import.meta.url)),
);

export interface CuratedEpisodeSeedSpec {
  readonly id: string;
  readonly presetId: PresetId;
  readonly voice: VoiceId;
  readonly title: string;
  readonly durationTargetMin: DurationTier;
  readonly offlineFreqHz: readonly [number, number];
  readonly offlineNoiseSeed: number;
  readonly segments: readonly ScriptSegment[];
}

export const CURATED_EPISODE_SPECS: readonly CuratedEpisodeSeedSpec[] = [
  {
    id: "curated_yoshiyoshi_comfort",
    presetId: "yoshiyoshi_comfort",
    voice: "Achernar",
    title: "【厳選】よしよし・一日の終わりの頭なでなで",
    durationTargetMin: 1,
    offlineFreqHz: [196, 293.66],
    offlineNoiseSeed: 401,
    segments: [
      {
        index: 0,
        text: "こんばんは。きょうもいちにち、ほんとうにおつかれさまでした。<breath>",
        pauseAfterMs: 1200,
        panStart: 0,
        panEnd: -0.35,
      },
      {
        index: 1,
        text: "よしよし、なでなで。もうなにもしんぱいしなくて大丈夫だよ。",
        pauseAfterMs: 1600,
        panStart: -0.35,
        panEnd: 0.35,
      },
      {
        index: 2,
        text: "ゆっくりめをとじて、このままあたたかい眠りへおやすみなさい。",
        pauseAfterMs: 1800,
        panStart: 0.35,
        panEnd: 0,
      },
    ],
  },
  {
    id: "curated_sleep_breathing",
    presetId: "sleep_breathing",
    voice: "Aoede",
    title: "【厳選】ゆったり呼吸・静かな夜の入眠ガイド",
    durationTargetMin: 1,
    offlineFreqHz: [174.61, 261.63],
    offlineNoiseSeed: 502,
    segments: [
      {
        index: 0,
        text: "しずかな夜の中で、肩の力をそっと抜いていきましょう。<breath>",
        pauseAfterMs: 2200,
        panStart: 0,
        panEnd: 0,
      },
      {
        index: 1,
        text: "鼻からゆっくり息を吸って……<short pause>やさしく吐き出します。<sigh>",
        pauseAfterMs: 3600,
        panStart: 0,
        panEnd: -0.25,
      },
      {
        index: 2,
        text: "吐く息ごとに体が重くなり、穏やかなまどろみへ沈んでいきます。",
        pauseAfterMs: 3000,
        panStart: -0.25,
        panEnd: 0,
      },
    ],
  },
  {
    id: "curated_rainy_night_talk",
    presetId: "rainy_night_talk",
    voice: "Despina",
    title: "【厳選】雨の夜のささやき・窓辺のやすらぎ",
    durationTargetMin: 1,
    offlineFreqHz: [220, 329.63],
    offlineNoiseSeed: 603,
    segments: [
      {
        index: 0,
        text: "窓の外で、やさしい雨の音が静かに響いていますね。<breath>",
        pauseAfterMs: 1400,
        panStart: 0.3,
        panEnd: 0.15,
      },
      {
        index: 1,
        text: "今夜はどこにも行かなくていいから、あたたかい毛布にくるまって休んでね。",
        pauseAfterMs: 1600,
        panStart: 0.15,
        panEnd: -0.3,
      },
      {
        index: 2,
        text: "雨音に守られながら、いい夢が見られますように。おやすみなさい。",
        pauseAfterMs: 1800,
        panStart: -0.3,
        panEnd: 0,
      },
    ],
  },
];

export interface SeedCuratedOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly repository?: EpisodeRepository;
  readonly audioStore?: AudioStore;
  readonly live?: boolean;
  readonly force?: boolean;
  readonly offlineDurationSec?: number;
  readonly ffmpegBinary?: string;
  readonly log?: (line: string) => void;
}

export interface SeedCuratedResult {
  readonly mode: "offline" | "live";
  readonly seededIds: readonly string[];
  readonly skippedIds: readonly string[];
}

async function renderOfflineDemoMp3(params: {
  readonly spec: CuratedEpisodeSeedSpec;
  readonly outputMp3Path: string;
  readonly durationSec: number;
  readonly ffmpegBinary: string;
}): Promise<number> {
  const duration = Math.max(1.5, params.durationSec);
  const fadeSec = Math.min(0.8, duration * 0.25);
  const fadeOutStart = Math.max(0, duration - fadeSec);
  const [f1, f2] = params.spec.offlineFreqHz;
  const seedL = params.spec.offlineNoiseSeed;
  const seedR = params.spec.offlineNoiseSeed + 17;

  const outDir = path.dirname(params.outputMp3Path);
  await mkdir(outDir, { recursive: true });
  const tempMp3Path = path.join(
    outDir,
    `.seed-${params.spec.id}-${randomUUID()}.tmp.mp3`,
  );

  const filterComplex =
    `[0:a][1:a]amerge=inputs=2,highpass=f=120,lowpass=f=2200,volume=0.055[breath];` +
    `[2:a]volume=0.045,pan=stereo|c0=0.75*c0|c1=0.45*c0[toneL];` +
    `[3:a]volume=0.030,pan=stereo|c0=0.45*c0|c1=0.75*c0[toneR];` +
    `[breath][toneL][toneR]amix=inputs=3:normalize=false,` +
    `afade=t=in:st=0:d=${fadeSec.toFixed(3)},` +
    `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeSec.toFixed(3)},` +
    `alimiter=limit=-2dB:level=false,` +
    `aformat=sample_rates=44100:channel_layouts=stereo[out]`;

  try {
    await runSubprocess(
      params.ffmpegBinary,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        `anoisesrc=c=pink:r=44100:d=${duration.toFixed(3)}:seed=${seedL}`,
        "-f",
        "lavfi",
        "-i",
        `anoisesrc=c=pink:r=44100:d=${duration.toFixed(3)}:seed=${seedR}`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${f1}:sample_rate=44100:duration=${duration.toFixed(3)}`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${f2}:sample_rate=44100:duration=${duration.toFixed(3)}`,
        "-filter_complex",
        filterComplex,
        "-map",
        "[out]",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
        "-write_xing",
        "1",
        tempMp3Path,
      ],
      { timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS },
    );
    await rename(tempMp3Path, params.outputMp3Path);
    return duration;
  } catch (error) {
    await rm(tempMp3Path, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function renderLiveGeminiMp3(params: {
  readonly spec: CuratedEpisodeSeedSpec;
  readonly apiKey: string;
  readonly tempDir: string;
  readonly outputMp3Path: string;
  readonly ffmpegBinary: string;
}): Promise<{
  readonly title: string;
  readonly segments: readonly ScriptSegment[];
  readonly durationActualSec: number;
}> {
  const planner = new ScriptPlanner({ apiKey: params.apiKey });
  const tts = new GeminiTtsClient({ apiKey: params.apiKey });
  const master = new FfmpegMaster({ ffmpegBinary: params.ffmpegBinary });

  const jobTempDir = path.join(
    params.tempDir,
    `${params.spec.id}-${randomUUID()}`,
  );
  await mkdir(jobTempDir, { recursive: true });

  try {
    const planned = await planner.plan({
      presetId: params.spec.presetId,
      durationTargetMin: params.spec.durationTargetMin,
    });

    const segmentWavPaths: string[] = [];
    for (let i = 0; i < planned.segments.length; i += 1) {
      const seg = planned.segments[i]!;
      const synth = await tts.synthesizeSegment({
        episodeId: params.spec.id,
        segmentIndex: seg.index,
        text: seg.text,
        voice: params.spec.voice,
        style: planned.lockedStyle,
      });
      const wavPath = path.join(
        jobTempDir,
        `seg-${String(i).padStart(3, "0")}.wav`,
      );
      await writeFile(wavPath, synth.extracted.wavBuffer);
      segmentWavPaths.push(wavPath);
    }

    const stereoWavPath = path.join(jobTempDir, "binaural.wav");
    const plannedSegments = planned.segments;
    async function* streamSegments(): AsyncIterable<BinauralEpisodeSegmentInput> {
      for (let i = 0; i < plannedSegments.length; i += 1) {
        const meta = plannedSegments[i]!;
        const wavBytes = await readFile(segmentWavPaths[i]!);
        yield {
          audio: parseWavBuffer(wavBytes),
          panStart: meta.panStart,
          panEnd: meta.panEnd,
          pauseAfterMs: meta.pauseAfterMs,
        };
      }
    }

    const binaural = await renderBinauralEpisodeToWav({
      outputWavPath: stereoWavPath,
      segments: streamSegments(),
      playbackMode: "headphones",
    });

    const tempMp3Path = path.join(jobTempDir, "mastered.mp3");
    await master.masterWavToMp3({
      inputWavPath: stereoWavPath,
      outputMp3Path: tempMp3Path,
    });
    await mkdir(path.dirname(params.outputMp3Path), { recursive: true });
    await rename(tempMp3Path, params.outputMp3Path);

    return {
      title: params.spec.title,
      segments: planned.segments,
      durationActualSec: binaural.wav.durationSec,
    };
  } finally {
    await rm(jobTempDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

export async function seedCuratedEpisodes(
  options: SeedCuratedOptions = {},
): Promise<SeedCuratedResult> {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => undefined);
  const live = Boolean(options.live);
  const force = Boolean(options.force);
  const offlineDurationSec = options.offlineDurationSec ?? 6;
  const ffmpegBinary = options.ffmpegBinary ?? "ffmpeg";

  const geminiApiKey = env.GEMINI_API_KEY?.trim() ?? "";
  if (live && geminiApiKey.length === 0) {
    throw new Error(
      "GEMINI_API_KEY is required when running seed-curated with --live",
    );
  }

  const dataDir = path.resolve(
    options.dataDir || env.YOSHI_DATA_DIR?.trim() || DEFAULT_REPO_DATA_DIR,
  );
  const dbPath = path.resolve(
    options.dbPath ||
      env.YOSHI_DB_PATH?.trim() ||
      path.join(dataDir, "yoshiyoshi.sqlite"),
  );

  const ownsRepository = options.repository === undefined;
  const repository = options.repository ?? new EpisodeRepository(dbPath);
  const storeKind = resolveAudioStoreKind(env.YOSHI_AUDIO_STORE);
  const audioStore =
    options.audioStore ??
    createAudioStore({
      kind: storeKind,
      localDir: path.join(dataDir, "episodes"),
      r2: storeKind === "r2" ? resolveR2ConfigFromEnv(env) : null,
    });

  const seededIds: string[] = [];
  const skippedIds: string[] = [];

  try {
    await audioStore.ensureReady();

    for (const spec of CURATED_EPISODE_SPECS) {
      const audioKey = audioStore.audioKeyForEpisode(spec.id);
      const existing = repository.getEpisodeRecord(spec.id);
      const audioStat = await audioStore.stat(audioKey);

      if (
        !force &&
        existing !== null &&
        existing.visibility === "public_curated" &&
        existing.status === "ready" &&
        existing.ownerId === null &&
        existing.expiresAt === null &&
        existing.audioKey === audioKey &&
        audioStat !== null &&
        audioStat.sizeBytes > 0
      ) {
        skippedIds.push(spec.id);
        log(`[seed:curated] skip existing ${spec.id} (${spec.title})`);
        continue;
      }

      const uploadViaStore =
        audioStore.kind === "r2" && typeof audioStore.putFile === "function";
      const seedTempDir = path.join(dataDir, "tmp");
      if (uploadViaStore) {
        await mkdir(seedTempDir, { recursive: true });
      }
      const outputMp3Path = uploadViaStore
        ? path.join(seedTempDir, `.curated-${spec.id}-${randomUUID()}.mp3`)
        : audioStore.resolveFilePath(audioKey);

      try {
        if (live) {
          log(
            `[seed:curated] generating live Gemini TTS curated episode ${spec.id}...`,
          );
          const liveRendered = await renderLiveGeminiMp3({
            spec,
            apiKey: geminiApiKey,
            tempDir: seedTempDir,
            outputMp3Path,
            ffmpegBinary,
          });
          if (uploadViaStore) {
            await audioStore.putFile!(audioKey, outputMp3Path, {
              contentType: "audio/mpeg",
            });
          }
          repository.upsertCuratedEpisode({
            id: spec.id,
            title: liveRendered.title,
            presetId: spec.presetId,
            voice: spec.voice,
            durationTargetMin: spec.durationTargetMin,
            durationActualSec: liveRendered.durationActualSec,
            segments: liveRendered.segments,
            audioKey,
            createdAt: existing?.createdAt,
          });
        } else {
          log(
            `[seed:curated] rendering offline demo audio ${spec.id} (${offlineDurationSec}s)...`,
          );
          const actualSec = await renderOfflineDemoMp3({
            spec,
            outputMp3Path,
            durationSec: offlineDurationSec,
            ffmpegBinary,
          });
          if (uploadViaStore) {
            await audioStore.putFile!(audioKey, outputMp3Path, {
              contentType: "audio/mpeg",
            });
          }
          repository.upsertCuratedEpisode({
            id: spec.id,
            title: spec.title,
            presetId: spec.presetId,
            voice: spec.voice,
            durationTargetMin: spec.durationTargetMin,
            durationActualSec: actualSec,
            segments: spec.segments,
            audioKey,
            createdAt: existing?.createdAt,
          });
        }
      } finally {
        if (uploadViaStore) {
          await rm(outputMp3Path, { force: true }).catch(() => undefined);
        }
      }

      seededIds.push(spec.id);
    }

    return {
      mode: live ? "live" : "offline",
      seededIds,
      skippedIds,
    };
  } finally {
    if (ownsRepository) {
      repository.close();
    }
  }
}

export async function runSeedCuratedCli(
  rawArgv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly stdout?: (line: string) => void;
    readonly stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const stdout = options.stdout ?? ((line) => console.log(line));
  const stderr = options.stderr ?? ((line) => console.error(line));

  const args = [...rawArgv];
  while (args[0] === "--") {
    args.shift();
  }

  let live = false;
  let force = false;
  let dataDir: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      stdout(
        "Usage: pnpm seed:curated [-- [--live] [--force] [--data-dir <dir>] [--db <sqlite-path>]]",
      );
      return 0;
    }
    if (arg === "--live") {
      live = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      dataDir = arg.includes("=")
        ? arg.slice("--data-dir=".length)
        : args[++i];
    } else if (arg === "--db" || arg.startsWith("--db=")) {
      dbPath = arg.includes("=") ? arg.slice("--db=".length) : args[++i];
    } else {
      stderr(`error: unknown option '${arg}'`);
      return 1;
    }
  }

  try {
    const result = await seedCuratedEpisodes({
      env: options.env,
      dataDir,
      dbPath,
      live,
      force,
      log: stdout,
    });
    stdout(
      `[seed:curated] done (mode=${result.mode}, seeded=${result.seededIds.length}, skipped=${result.skippedIds.length})`,
    );
    return 0;
  } catch (error) {
    stderr(
      `[seed:curated] error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

const isDirectMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectMain) {
  const exitCode = await runSeedCuratedCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
