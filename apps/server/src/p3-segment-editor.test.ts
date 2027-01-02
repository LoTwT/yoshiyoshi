import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PRESET_MAP,
  isRegenerateSegmentResponse,
  type EpisodeDetail,
  type EpisodeSummary,
  type RegenerateSegmentResponse,
} from "@yoshiyoshi/shared";
import { createServerRuntime } from "./app.ts";
import { inspectSegmentAudio } from "./audio/binaural-dsp.ts";
import type { MasterWavToMp3Request } from "./audio/ffmpeg-master.ts";
import { parseWavBuffer } from "./audio/wav.ts";
import {
  GeminiContractError,
  buildCanonicalWavBuffer,
  deriveEpisodeTtsSeed,
  type PlannedEpisodeScript,
  type SynthesizeSegmentInput,
  type SynthesizeSegmentResult,
} from "./gemini/index.ts";
import type { AudioMasterLike, ScriptPlannerLike, TtsClientLike } from "./pipeline/episode-runner.ts";
import { SegmentStore } from "./storage/segment-store.ts";

const TEST_SIGNING_SECRET = "p3-segment-editor-signing-secret-32-chars!";

function createToneWavBuffer(
  durationSec: number,
  freqHz = 220,
  sampleRate = 24_000,
): Buffer {
  const frameCount = Math.max(1, Math.round(durationSec * sampleRate));
  const pcm = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 7000,
    );
    pcm.writeInt16LE(sample, i * 2);
  }
  return buildCanonicalWavBuffer(pcm, sampleRate, 1, 16);
}

function makeFakeSynthesizedSegment(
  wavBuffer: Buffer,
  seed = 12345,
): SynthesizeSegmentResult {
  const parsed = parseWavBuffer(wavBuffer);
  const pcmBuffer = Buffer.from(
    parsed.pcmS16Le.buffer,
    parsed.pcmS16Le.byteOffset,
    parsed.pcmS16Le.byteLength,
  );
  return {
    extracted: {
      pcmBuffer,
      wavBuffer,
      mimeType: "audio/wav",
      container: "wav",
      sampleRate: parsed.sampleRate,
      numChannels: parsed.channels,
      bitsPerSample: parsed.bitsPerSample,
      sampleCount: parsed.frameCount,
      durationSec: parsed.durationSec,
      audioPartCount: 1,
      ignoredTextPartCount: 0,
      strippedTrailingMetadataBytes: 0,
      finishReason: "STOP",
      modelVersion: "gemini-3.8-flash-tts",
      responseId: "resp_mock",
    },
    parsedAudio: parsed,
    inspection: inspectSegmentAudio(parsed),
    seed,
    qaAttempts: 1,
  };
}

function createFakeMaster(options?: {
  readonly failOnCall?: (callIndex: number) => Error | null;
  readonly onCall?: (req: MasterWavToMp3Request, callIndex: number) => Promise<void> | void;
}): AudioMasterLike & { readonly calls: MasterWavToMp3Request[] } {
  const calls: MasterWavToMp3Request[] = [];
  return {
    calls,
    async masterWavToMp3(req) {
      calls.push(req);
      const callIdx = calls.length;
      if (options?.onCall) {
        await options.onCall(req, callIdx);
      }
      if (req.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const err = options?.failOnCall?.(callIdx) ?? null;
      if (err) {
        throw err;
      }
      const inputWav = await readFile(req.inputWavPath);
      const parsed = parseWavBuffer(inputWav);
      await mkdir(path.dirname(req.outputMp3Path), { recursive: true });
      const marker = Buffer.from(
        `ID3_MOCK_MP3_CALL_${callIdx}_FRAMES_${parsed.frameCount}_` +
          "m".repeat(512),
        "utf8",
      );
      await writeFile(req.outputMp3Path, marker);
      return {
        outputMp3Path: req.outputMp3Path,
        sizeBytes: marker.byteLength,
        pass1: {
          measuredI: -20,
          measuredTp: -4,
          measuredLra: 5,
          measuredThresh: -30,
          offset: 0,
          normalizationType: "linear",
        },
        pass2: {
          inputI: -20,
          inputTp: -4,
          outputI: -18,
          outputTp: -2,
          outputLra: 5,
          normalizationType: "linear",
        },
      };
    },
  };
}

async function pathExists(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null)) !== null;
}

test("SegmentStore enforces safe IDs, non-negative integer indices, atomic writes, and rejects path traversal & symlink escape", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "yoshi-seg-store-"));
  const outsideDir = path.join(tmpRoot, "outside");
  const segmentsBase = path.join(tmpRoot, "segments");
  await mkdir(outsideDir, { recursive: true });
  await mkdir(segmentsBase, { recursive: true });

  try {
    const store = new SegmentStore(segmentsBase);

    // Unsafe IDs & invalid indices rejected
    assert.throws(() => store.resolveEpisodeDir("../escape"), RangeError);
    assert.throws(() => store.resolveEpisodeDir("ep/sub"), RangeError);
    assert.throws(() => store.resolveEpisodeDir(""), RangeError);
    assert.throws(() => store.resolveSegmentPath("ep_ok", -1), RangeError);
    assert.throws(() => store.resolveSegmentPath("ep_ok", 1.5), RangeError);

    // Atomic write & read + hasAllSegments
    const wav0 = createToneWavBuffer(0.6, 220);
    const wav1 = createToneWavBuffer(0.7, 330);
    await store.writeSegmentWav("ep_atomic_1", 0, wav0);
    assert.equal(await store.hasAllSegments("ep_atomic_1", 2), false);
    await store.writeSegmentWav("ep_atomic_1", 1, wav1);
    assert.equal(await store.hasAllSegments("ep_atomic_1", 2), true);
    assert.equal(await store.hasAllSegments("ep_atomic_1", 0), false);

    const read0 = await store.readSegmentWav("ep_atomic_1", 0);
    assert.deepEqual(read0, wav0);

    // Symlink episode directory escape rejected
    const symlinkEpDir = path.join(segmentsBase, "ep_symlink");
    await symlink(outsideDir, symlinkEpDir);
    await assert.rejects(
      () => store.writeSegmentWav("ep_symlink", 0, wav0),
      /symbolic link|Symlink/i,
    );
    assert.equal(await store.hasAllSegments("ep_symlink", 1), false);

    // deleteEpisodeSegments unlinks symlink without touching outsideDir
    assert.equal(await store.deleteEpisodeSegments("ep_symlink"), true);
    assert.equal(await pathExists(outsideDir), true);

    // Symlink segment file rejected
    const realEpDir = path.join(segmentsBase, "ep_file_link");
    await mkdir(realEpDir, { recursive: true });
    const outsideWav = path.join(outsideDir, "secret.wav");
    await writeFile(outsideWav, wav0);
    await symlink(outsideWav, path.join(realEpDir, "seg-000.wav"));
    assert.equal(await store.hasAllSegments("ep_file_link", 1), false);
    await assert.rejects(
      () => store.readSegmentWav("ep_file_link", 0),
      /symbolic link/i,
    );
    await assert.rejects(
      () => store.writeSegmentWav("ep_file_link", 0, wav1),
      /symbolic link/i,
    );

    // Clean delete of regular episode segments
    assert.equal(await store.deleteEpisodeSegments("ep_atomic_1"), true);
    assert.equal(await pathExists(store.resolveEpisodeDir("ep_atomic_1")), false);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("EpisodeRunner persists per-segment WAVs on success and leaves zero orphan segment files on failure, DELETE, and 7-day TTL cleanup", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "yoshi-seg-cleanup-"));
  let failOnSegment1 = false;
  let nowMs = Date.parse("2027-01-02T00:00:00.000Z");

  const planner: ScriptPlannerLike = {
    async plan(input): Promise<PlannedEpisodeScript> {
      return {
        title: PRESET_MAP[input.presetId].titleJa,
        presetId: input.presetId,
        lockedStyle: PRESET_MAP[input.presetId].lockedStyle,
        triggerIntensity: input.triggerIntensity,
        segments: [
          { index: 0, text: "こんばんは、雨の夜カフェへようこそ。", pauseAfterMs: 800, panStart: -0.35, panEnd: -0.2 },
          { index: 1, text: "温かい飲み物をどうぞ。ゆっくり休んでくださいね。", pauseAfterMs: 1200, panStart: 0.2, panEnd: 0.0 },
        ],
        totalEffectiveJaChars: 42,
        totalPauseMs: 2000,
        estimatedDurationSec: 13,
        trimmedExcessSegments: 0,
      };
    },
  };

  const ttsClient: TtsClientLike = {
    async synthesizeSegment(input) {
      if (failOnSegment1 && input.segmentIndex === 1) {
        throw new GeminiContractError({
          code: "SERVER_ERROR",
          message: "Simulated segment 1 TTS failure",
          retryable: false,
          refundQuota: true,
          httpStatus: 500,
        });
      }
      return makeFakeSynthesizedSegment(
        createToneWavBuffer(0.6, 200 + input.segmentIndex * 40),
      );
    },
  };

  const runtime = createServerRuntime({
    dataDir: tmpRoot,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_DAILY_GLOBAL_MINUTES: "60",
    },
    scriptPlanner: planner,
    ttsClient,
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
    now: () => nowMs,
  });

  try {
    const invite = runtime.repository.createInviteToken({
      label: "cleanup-user",
      dailyMinutesLimit: 20,
    });
    const authHeaders = {
      authorization: `Bearer ${invite.plaintextCode}`,
      "content-type": "application/json",
    };

    // 1) Generation failure on segment 1 must clean up segment 0 WAV -> zero orphan directory
    failOnSegment1 = true;
    const failRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        presetId: "rainy_cafe_roleplay",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(failRes.status, 202);
    const failedEp = (await failRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(failedEp.id);
    assert.equal(runtime.repository.getEpisodeRecord(failedEp.id)?.status, "failed");
    assert.equal(
      await pathExists(runtime.segmentStore.resolveEpisodeDir(failedEp.id)),
      false,
    );

    // 2) Successful generation persists seg-000.wav & seg-001.wav -> canRegenerateSegments === true; DELETE cleans them up
    failOnSegment1 = false;
    const okRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        presetId: "sleep_clinic_roleplay",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    assert.equal(okRes.status, 202);
    const epToDelete = (await okRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(epToDelete.id);

    assert.equal(await runtime.segmentStore.hasAllSegments(epToDelete.id, 2), true);
    const detailRes = await runtime.app.request(`/api/episodes/${epToDelete.id}`, {
      headers: { authorization: `Bearer ${invite.plaintextCode}` },
    });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as EpisodeDetail;
    assert.equal(detail.canRegenerateSegments, true);

    const delRes = await runtime.app.request(`/api/episodes/${epToDelete.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${invite.plaintextCode}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(
      await pathExists(runtime.segmentStore.resolveEpisodeDir(epToDelete.id)),
      false,
    );

    // 3) 7-day TTL cleanup deletes segments for unfavorited expired private episode, keeps favorited episode's segments
    const expRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        presetId: "rainy_cafe_roleplay",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    const epExpire = (await expRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(epExpire.id);

    const favRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        presetId: "sleep_clinic_roleplay",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    const epKeep = (await favRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(epKeep.id);
    await runtime.app.request(`/api/episodes/${epKeep.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ isFavorite: true }),
    });

    assert.equal(await runtime.segmentStore.hasAllSegments(epExpire.id, 2), true);
    assert.equal(await runtime.segmentStore.hasAllSegments(epKeep.id, 2), true);

    // Advance 8 days and trigger TTL cleanup (cleans expired unfavorited ready & failed episodes, keeps favorited)
    const after8Days = new Date(nowMs + 8 * 86_400_000);
    const cleaned = await runtime.cleanupExpiredPrivateEpisodes(after8Days);
    assert.equal(cleaned.deletedIds.includes(epExpire.id), true);
    assert.equal(cleaned.deletedIds.includes(failedEp.id), true);
    assert.equal(cleaned.deletedIds.includes(epKeep.id), false);
    assert.equal(
      await pathExists(runtime.segmentStore.resolveEpisodeDir(epExpire.id)),
      false,
    );
    assert.equal(await runtime.segmentStore.hasAllSegments(epKeep.id, 2), true);
  } finally {
    await runtime.close();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("POST /api/episodes/:id/segments/:index/regenerate full-stack lifecycle: single-segment TTS, cached reuse, mix invalidation, versioned signed URLs, 1-min quota, zero-destruction failure rollback, concurrency lock, DELETE race, and error matrix", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "yoshi-seg-regen-"));
  let nowMs = Date.parse("2027-01-02T12:00:00.000Z");

  const ttsCalls: SynthesizeSegmentInput[] = [];
  let ttsBehavior: "ok" | "fail_server" | "fail_custom_404" | "block" = "ok";
  const blockControls: {
    release: (() => void) | null;
    notifyStarted: (() => void) | null;
  } = {
    release: null,
    notifyStarted: null,
  };

  const planner: ScriptPlannerLike = {
    async plan(input): Promise<PlannedEpisodeScript> {
      return {
        title: "雨の夜カフェ・テスト",
        presetId: input.presetId,
        lockedStyle: PRESET_MAP[input.presetId].lockedStyle,
        triggerIntensity: input.triggerIntensity,
        segments: [
          {
            index: 0,
            text: "いらっしゃいませ。雨の夜にようこそ。",
            pauseAfterMs: 1000,
            panStart: -0.4,
            panEnd: -0.2,
          },
          {
            index: 1,
            text: "あたたかい紅茶をご用意しましたよ。",
            pauseAfterMs: 1500,
            panStart: 0.3,
            panEnd: 0.1,
          },
          {
            index: 2,
            text: "どうぞゆっくりおやすみなさい。",
            pauseAfterMs: 1800,
            panStart: 0.0,
            panEnd: 0.0,
          },
        ],
        totalEffectiveJaChars: 48,
        totalPauseMs: 4300,
        estimatedDurationSec: 16,
        trimmedExcessSegments: 0,
      };
    },
  };

  const ttsClient: TtsClientLike = {
    async synthesizeSegment(input) {
      ttsCalls.push(input);
      if (ttsBehavior === "block") {
        blockControls.notifyStarted?.();
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            reject(
              input.signal?.reason instanceof Error
                ? input.signal.reason
                : new DOMException("Aborted", "AbortError"),
            );
          };
          if (input.signal?.aborted) {
            onAbort();
            return;
          }
          input.signal?.addEventListener("abort", onAbort, { once: true });
          blockControls.release = () => {
            input.signal?.removeEventListener("abort", onAbort);
            resolve();
          };
        });
      }
      if (ttsBehavior === "fail_server") {
        throw new GeminiContractError({
          code: "SERVER_ERROR",
          message: "Upstream TTS 503",
          retryable: false,
          refundQuota: true,
          httpStatus: 503,
        });
      }
      if (ttsBehavior === "fail_custom_404") {
        throw new GeminiContractError({
          code: "NOT_FOUND",
          message: "Voice not found",
          retryable: false,
          refundQuota: true,
          httpStatus: 404,
        });
      }
      const duration = input.seedSalt ? 0.95 : 0.6;
      const freq = input.seedSalt ? 440 : 220 + input.segmentIndex * 30;
      const seed = deriveEpisodeTtsSeed(
        input.episodeId,
        input.voice,
        0,
        input.seedSalt,
      );
      return makeFakeSynthesizedSegment(createToneWavBuffer(duration, freq), seed);
    },
  };

  let failNextMaster = false;
  const master = createFakeMaster({
    failOnCall: () => {
      if (failNextMaster) {
        failNextMaster = false;
        return new Error("Simulated mastering crash");
      }
      return null;
    },
  });

  // Provide a dummy ambient file so /mix cache can be populated and verified for invalidation
  const ambientDir = path.join(tmpRoot, "ambient");
  await mkdir(ambientDir, { recursive: true });
  await writeFile(path.join(ambientDir, "rain.mp3"), Buffer.from("ID3_AMBIENT_RAIN" + "r".repeat(512)));

  let mixRenderCount = 0;
  const mixer = new (await import("./audio/mixer.ts")).AudioMixer({
    cacheDir: path.join(tmpRoot, "mix-cache"),
    ambientDir,
    renderMix: async (job) => {
      mixRenderCount += 1;
      await mkdir(path.dirname(job.outputTempMp3Path), { recursive: true });
      await writeFile(
        job.outputTempMp3Path,
        Buffer.from(`MIX_RENDER_${mixRenderCount}` + "x".repeat(256)),
      );
    },
  });

  const runtime = createServerRuntime({
    dataDir: tmpRoot,
    ambientDir,
    mixer,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_DAILY_GLOBAL_MINUTES: "10",
    },
    scriptPlanner: planner,
    ttsClient,
    ffmpegMaster: master,
    ttlCleanupIntervalMs: null,
    now: () => nowMs,
  });

  try {
    const alice = runtime.repository.createInviteToken({
      label: "Alice",
      dailyMinutesLimit: 5,
    });
    const bob = runtime.repository.createInviteToken({
      label: "Bob",
      dailyMinutesLimit: 5,
    });
    const aliceHeaders = {
      authorization: `Bearer ${alice.plaintextCode}`,
      "content-type": "application/json",
    };
    const bobHeaders = {
      authorization: `Bearer ${bob.plaintextCode}`,
      "content-type": "application/json",
    };

    // Seed a curated episode (immutable)
    const curatedAudioKey = runtime.audioStore.audioKeyForEpisode("curated_cafe_01");
    await runtime.audioStore.ensureReady();
    await writeFile(
      runtime.audioStore.resolveFilePath(curatedAudioKey),
      Buffer.from("ID3_CURATED_AUDIO" + "c".repeat(256)),
    );
    runtime.repository.upsertCuratedEpisode({
      id: "curated_cafe_01",
      title: "厳選・雨の夜カフェ",
      presetId: "rainy_cafe_roleplay",
      voice: "Aoede",
      durationTargetMin: 1,
      durationActualSec: 30,
      segments: [
        { index: 0, text: "いらっしゃいませ。", pauseAfterMs: 1000, panStart: 0, panEnd: 0 },
      ],
      audioKey: curatedAudioKey,
    });

    // Seed a legacy private episode with NO cached segments on disk
    const legacyEp = runtime.repository.createEpisode({
      id: "ep_legacy_nocache",
      ownerId: alice.token.id,
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    runtime.repository.markSynthesizing({
      id: legacyEp.id,
      title: "旧エピソード",
      segments: [
        { index: 0, text: "おやすみなさい。", pauseAfterMs: 1000, panStart: 0, panEnd: 0 },
      ],
    });
    const legacyAudioKey = runtime.audioStore.audioKeyForEpisode(legacyEp.id);
    await writeFile(
      runtime.audioStore.resolveFilePath(legacyAudioKey),
      Buffer.from("ID3_LEGACY_MP3" + "l".repeat(256)),
    );
    runtime.repository.markReady({
      id: legacyEp.id,
      audioKey: legacyAudioKey,
      durationActualSec: 25,
    });

    // Create Alice's editable private episode (1 min charged -> 4 min remaining)
    const createRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        presetId: "rainy_cafe_roleplay",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createRes.status, 202);
    const ep = (await createRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(ep.id);
    assert.equal(ttsCalls.length, 3);

    // Populate /mix cache BEFORE regeneration
    const initialMixUrlRes = await runtime.app.request(
      `/api/episodes/${ep.id}/mix-url?ambient=rain&gainStep=40&download=0`,
      { headers: { authorization: `Bearer ${alice.plaintextCode}` } },
    );
    assert.equal(initialMixUrlRes.status, 200);
    const initialMixUrl = ((await initialMixUrlRes.json()) as { url: string }).url;
    const mixResp1 = await runtime.app.request(initialMixUrl);
    assert.equal(mixResp1.status, 200);
    assert.equal(mixRenderCount, 1);

    const initialAudioKey = runtime.audioStore.audioKeyForEpisode(ep.id);
    const initialMainMp3Path = runtime.audioStore.resolveFilePath(initialAudioKey);
    const initialMp3Bytes = await readFile(initialMainMp3Path);
    const initialSeg1WavBytes = await runtime.segmentStore.readSegmentWav(ep.id, 1);

    // === 1. Happy path regeneration of segment 1 ===
    nowMs += 5_000;
    const ttsCountBeforeRegen = ttsCalls.length;
    const regenRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/1/regenerate`,
      {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({
          text: "温かいハーブティーを淹れましたよ。<short pause> どうぞゆっくり。",
          pan: -0.75,
          pauseAfterMs: 2500,
        }),
      },
    );
    assert.equal(regenRes.status, 200);
    const regenBody = (await regenRes.json()) as RegenerateSegmentResponse;
    assert.equal(isRegenerateSegmentResponse(regenBody), true);
    assert.equal(regenBody.regeneratedIndex, 1);
    assert.ok(regenBody.audioVersion.length > 0);
    assert.equal(regenBody.episode.canRegenerateSegments, true);
    assert.equal(
      regenBody.episode.segments?.[1]?.text,
      "温かいハーブティーを淹れましたよ。<short pause> どうぞゆっくり。",
    );
    assert.equal(regenBody.episode.segments?.[1]?.panStart, -0.75);
    assert.equal(regenBody.episode.segments?.[1]?.panEnd, -0.75);
    assert.equal(regenBody.episode.segments?.[1]?.pauseAfterMs, 2500);
    // Unchanged segments preserved verbatim
    assert.equal(
      regenBody.episode.segments?.[0]?.text,
      "いらっしゃいませ。雨の夜にようこそ。",
    );
    assert.equal(
      regenBody.episode.segments?.[2]?.text,
      "どうぞゆっくりおやすみなさい。",
    );

    // ONLY segment 1 invoked TTS (1 new call), with fresh seedSalt & locked preset style
    assert.equal(ttsCalls.length, ttsCountBeforeRegen + 1);
    const regenTtsCall = ttsCalls[ttsCalls.length - 1]!;
    assert.equal(regenTtsCall.segmentIndex, 1);
    assert.equal(regenTtsCall.style, PRESET_MAP.rainy_cafe_roleplay.lockedStyle);
    assert.ok(regenTtsCall.seedSalt?.startsWith(`regen:${ep.id}:`));

    // Signed audioUrl includes `v=<audioVersion>` and passes GET /api/audio/:id signature verification
    assert.ok(
      regenBody.episode.audioUrl?.includes(`&v=${regenBody.audioVersion}`),
    );
    const updatedRecordAfterRegen = runtime.repository.getEpisodeRecord(ep.id);
    assert.ok(updatedRecordAfterRegen?.audioKey);
    assert.notEqual(updatedRecordAfterRegen.audioKey, initialAudioKey);
    assert.equal(
      await runtime.audioStore.stat(initialAudioKey),
      null,
      "Old unreferenced previousAudioKey should be cleaned up after commit",
    );
    const audioGet = await runtime.app.request(regenBody.episode.audioUrl!);
    assert.equal(audioGet.status, 200);
    const updatedMp3Bytes = Buffer.from(await audioGet.arrayBuffer());
    assert.notDeepEqual(updatedMp3Bytes, initialMp3Bytes);

    // Segment 1 WAV was updated on disk; /mix cache was invalidated and new /mix-url carries updated `v=`
    const updatedSeg1WavBytes = await runtime.segmentStore.readSegmentWav(ep.id, 1);
    assert.notDeepEqual(updatedSeg1WavBytes, initialSeg1WavBytes);

    const newMixUrlRes = await runtime.app.request(
      `/api/episodes/${ep.id}/mix-url?ambient=rain&gainStep=40&download=0`,
      { headers: { authorization: `Bearer ${alice.plaintextCode}` } },
    );
    const newMixUrl = ((await newMixUrlRes.json()) as { url: string }).url;
    assert.ok(newMixUrl.includes(`&v=${regenBody.audioVersion}`));
    assert.notEqual(newMixUrl, initialMixUrl);
    const mixResp2 = await runtime.app.request(newMixUrl);
    assert.equal(mixResp2.status, 200);
    assert.equal(mixRenderCount, 2, "Old /mix cache entry must have been invalidated");

    // 1-minute atomic quota billing (initial 1 min + regen 1 min = 2 min used; independent ledger key)
    const ledgers = runtime.repository.listUsageLedgerForEpisode(ep.id);
    assert.equal(ledgers.length, 2);
    assert.equal(ledgers[0]?.status, "committed");
    assert.equal(ledgers[1]?.status, "committed");
    assert.equal(ledgers[1]?.minutesCharged, 1);
    assert.ok(ledgers[1]?.id.startsWith(`regen:${ep.id}:`));

    const meAfter1 = await runtime.app.request("/api/me", {
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    const meJson1 = (await meAfter1.json()) as { quota: { usedMinutes: number; remainingMinutes: number } };
    assert.equal(meJson1.quota.usedMinutes, 2);
    assert.equal(meJson1.quota.remainingMinutes, 3);

    // === 2. Empty `{}` body re-rolls with a new seed without changing text/pan/pause ===
    const prevVersion = regenBody.audioVersion;
    const prevSeedSalt = regenTtsCall.seedSalt;
    const rerollRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/1/regenerate`,
      {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({}),
      },
    );
    assert.equal(rerollRes.status, 200);
    const rerollBody = (await rerollRes.json()) as RegenerateSegmentResponse;
    assert.notEqual(rerollBody.audioVersion, prevVersion);
    assert.notEqual(ttsCalls[ttsCalls.length - 1]?.seedSalt, prevSeedSalt);
    assert.equal(
      rerollBody.episode.segments?.[1]?.text,
      "温かいハーブティーを淹れましたよ。<short pause> どうぞゆっくり。",
    );
    // Quota used is now 3/5

    // === 3. Transactional zero-destruction rollback on TTS failure AND mastering failure ===
    const audioKeyBeforeFailures = runtime.repository.getEpisodeRecord(ep.id)!.audioKey!;
    const currentMp3PathBeforeFailures = runtime.audioStore.resolveFilePath(
      audioKeyBeforeFailures,
    );
    const mp3BeforeFailures = await readFile(currentMp3PathBeforeFailures);
    const seg1BeforeFailures = await runtime.segmentStore.readSegmentWav(ep.id, 1);

    ttsBehavior = "fail_server";
    const ttsFailRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/1/regenerate`,
      {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ text: "失敗テスト台詞" }),
      },
    );
    assert.equal(ttsFailRes.status, 502);
    ttsBehavior = "ok";
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.audioKey,
      audioKeyBeforeFailures,
    );
    assert.deepEqual(await readFile(currentMp3PathBeforeFailures), mp3BeforeFailures);
    assert.deepEqual(
      await runtime.segmentStore.readSegmentWav(ep.id, 1),
      seg1BeforeFailures,
    );
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.segments?.[1]?.text,
      "温かいハーブティーを淹れましたよ。<short pause> どうぞゆっくり。",
    );

    failNextMaster = true;
    const masterFailRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/1/regenerate`,
      {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ text: "マスタリング失敗テスト" }),
      },
    );
    assert.equal(masterFailRes.status, 500);
    // Original MP3, segment WAV, and DB segments must remain 100% intact!
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.audioKey,
      audioKeyBeforeFailures,
    );
    assert.deepEqual(await readFile(currentMp3PathBeforeFailures), mp3BeforeFailures);
    assert.deepEqual(
      await runtime.segmentStore.readSegmentWav(ep.id, 1),
      seg1BeforeFailures,
    );
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.segments?.[1]?.text,
      "温かいハーブティーを淹れましたよ。<short pause> どうぞゆっくり。",
    );
    // Both failed regens refunded -> still 3/5 used!
    const meAfterFails = await runtime.app.request("/api/me", {
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(
      ((await meAfterFails.json()) as { quota: { usedMinutes: number } }).quota
        .usedMinutes,
      3,
    );

    // === 4. Error matrix: 401, 403 cross-user, 403 curated, 409 legacy missing cache, 400 index/validation ===
    const unauthRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    assert.equal(unauthRes.status, 401);

    const crossUserRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      { method: "POST", headers: bobHeaders, body: "{}" },
    );
    assert.equal(crossUserRes.status, 403);

    const curatedDetailRes = await runtime.app.request(
      "/api/episodes/curated_cafe_01",
      { headers: { authorization: `Bearer ${alice.plaintextCode}` } },
    );
    assert.equal(
      ((await curatedDetailRes.json()) as EpisodeDetail).canRegenerateSegments,
      false,
    );
    const curatedRegenRes = await runtime.app.request(
      "/api/episodes/curated_cafe_01/segments/0/regenerate",
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    assert.equal(curatedRegenRes.status, 403);
    assert.equal(
      ((await curatedRegenRes.json()) as { error: { code: string } }).error.code,
      "CURATED_EPISODE_IMMUTABLE",
    );

    const legacyDetailRes = await runtime.app.request(
      `/api/episodes/${legacyEp.id}`,
      { headers: { authorization: `Bearer ${alice.plaintextCode}` } },
    );
    assert.equal(
      ((await legacyDetailRes.json()) as EpisodeDetail).canRegenerateSegments,
      false,
    );
    const legacyRegenRes = await runtime.app.request(
      `/api/episodes/${legacyEp.id}/segments/0/regenerate`,
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    assert.equal(legacyRegenRes.status, 409);
    assert.equal(
      ((await legacyRegenRes.json()) as { error: { code: string } }).error.code,
      "SEGMENT_AUDIO_UNAVAILABLE",
    );

    for (const badIdx of ["-1", "1.5", "abc", "01", "99"]) {
      const badIdxRes = await runtime.app.request(
        `/api/episodes/${ep.id}/segments/${badIdx}/regenerate`,
        { method: "POST", headers: aliceHeaders, body: "{}" },
      );
      assert.equal(badIdxRes.status, 400, `Expected 400 for index=${badIdx}`);
    }

    const whisperRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ text: "<whisper>禁止タグ</whisper>" }),
      },
    );
    assert.equal(whisperRes.status, 400);

    // Non-ready episode -> 409 EPISODE_NOT_READY
    const queuedEp = runtime.repository.createEpisode({
      id: "ep_queued_not_ready",
      ownerId: alice.token.id,
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    const notReadyRes = await runtime.app.request(
      `/api/episodes/${queuedEp.id}/segments/0/regenerate`,
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    assert.equal(notReadyRes.status, 409);
    assert.equal(
      ((await notReadyRes.json()) as { error: { code: string } }).error.code,
      "EPISODE_NOT_READY",
    );

    // === 5. Custom voice 404 fast-fail + refund ===
    const customVoiceEp = runtime.repository.createEpisode({
      id: "ep_custom_voice_404",
      ownerId: alice.token.id,
      presetId: "yoshiyoshi_comfort",
      voice: "voice_deleted01",
      durationTargetMin: 1,
    });
    runtime.repository.markSynthesizing({
      id: customVoiceEp.id,
      title: "カスタムボイス",
      segments: [
        { index: 0, text: "おやすみなさい。", pauseAfterMs: 1000, panStart: 0, panEnd: 0 },
      ],
    });
    const cvKey = runtime.audioStore.audioKeyForEpisode(customVoiceEp.id);
    await writeFile(runtime.audioStore.resolveFilePath(cvKey), Buffer.from("ID3_CV" + "v".repeat(256)));
    await runtime.segmentStore.writeSegmentWav(customVoiceEp.id, 0, createToneWavBuffer(0.6));
    runtime.repository.markReady({ id: customVoiceEp.id, audioKey: cvKey, durationActualSec: 10 });

    ttsBehavior = "fail_custom_404";
    const cv404Res = await runtime.app.request(
      `/api/episodes/${customVoiceEp.id}/segments/0/regenerate`,
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    ttsBehavior = "ok";
    assert.equal(cv404Res.status, 404);
    assert.equal(
      ((await cv404Res.json()) as { error: { code: string } }).error.code,
      "CUSTOM_VOICE_NOT_FOUND",
    );
    // Quota still 3/5 (refunded!)
    const meAfterCv404 = await runtime.app.request("/api/me", {
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(
      ((await meAfterCv404.json()) as { quota: { usedMinutes: number } }).quota
        .usedMinutes,
      3,
    );

    // === 6. Per-episode concurrent regeneration lock -> 409 EPISODE_REGENERATING ===
    ttsBehavior = "block";
    const ttsStarted1 = new Promise<void>((resolve) => {
      blockControls.notifyStarted = resolve;
    });
    const inFlight1Promise = runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    await ttsStarted1;

    const concurrentRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/2/regenerate`,
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    assert.equal(concurrentRes.status, 409);
    assert.equal(
      ((await concurrentRes.json()) as { error: { code: string } }).error.code,
      "EPISODE_REGENERATING",
    );

    // Release first regeneration -> completes cleanly (quota now 4/5)
    ttsBehavior = "ok";
    blockControls.release?.();
    const inFlight1Res = await inFlight1Promise;
    assert.equal(inFlight1Res.status, 200);

    // === 7. Concurrent DELETE while regeneration is in flight -> aborts regen, refunds quota, zero orphan files ===
    ttsBehavior = "block";
    const ttsStarted2 = new Promise<void>((resolve) => {
      blockControls.notifyStarted = resolve;
    });
    const inFlight2Promise = runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      { method: "POST", headers: aliceHeaders, body: "{}" },
    );
    await ttsStarted2;

    const delDuringRegenPromise = runtime.app.request(`/api/episodes/${ep.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });

    const [delDuringRes, abortedRegenRes] = await Promise.all([
      delDuringRegenPromise,
      inFlight2Promise,
    ]);
    ttsBehavior = "ok";

    assert.equal(delDuringRes.status, 200);
    assert.equal(abortedRegenRes.status, 404);

    // Zero orphans: DB row gone, main MP3 (versioned audioKey) gone, segments dir gone, and aborted regen's 1-min quota refunded (still 4/5)
    assert.equal(runtime.repository.getEpisodeRecord(ep.id), null);
    assert.equal(await runtime.audioStore.stat(audioKeyBeforeFailures), null);
    assert.equal(await runtime.audioStore.stat(initialAudioKey), null);
    assert.equal(
      await pathExists(runtime.segmentStore.resolveEpisodeDir(ep.id)),
      false,
    );
    const meFinal = await runtime.app.request("/api/me", {
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(
      ((await meFinal.json()) as { quota: { usedMinutes: number; remainingMinutes: number } }).quota.usedMinutes,
      4,
    );
  } finally {
    ttsBehavior = "ok";
    blockControls.release?.();
    await runtime.close();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("R1 & F3: Versioned audioKey protects original MP3 and segment WAV across putFile abort, writeSegmentWav failure, and commitRegeneratedEpisode failure; pre-aborted request exits before TTS/quota", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "yoshi-seg-r1-f3-"));
  let nowMs = Date.parse("2027-01-02T18:00:00.000Z");
  let ttsCallCount = 0;

  const { LocalAudioStore } = await import("./storage/audio-store.ts");
  const baseStore = new LocalAudioStore(path.join(tmpRoot, "episodes"));
  let abortOnNextPutKey: ((key: string) => void) | null = null;
  const writtenKeys: string[] = [];

  const spyAudioStore = {
    kind: baseStore.kind,
    allowedMediaOrigins: baseStore.allowedMediaOrigins,
    audioKeyForEpisode: (epId: string) => baseStore.audioKeyForEpisode(epId),
    audioKeyForVoiceSample: (vId: string) => baseStore.audioKeyForVoiceSample(vId),
    resolveFilePath: (k: string) => baseStore.resolveFilePath(k),
    ensureReady: () => baseStore.ensureReady(),
    stat: (k: string) => baseStore.stat(k),
    delete: (k: string) => baseStore.delete(k),
    async putFile(
      audioKey: string,
      sourceFilePath: string,
      options?: { readonly contentType?: string; readonly signal?: AbortSignal },
    ): Promise<void> {
      writtenKeys.push(audioKey);
      await baseStore.putFile(audioKey, sourceFilePath);
      if (abortOnNextPutKey !== null) {
        const cb = abortOnNextPutKey;
        abortOnNextPutKey = null;
        cb(audioKey);
        if (options?.signal?.aborted) {
          throw new DOMException("Aborted during putFile", "AbortError");
        }
      }
    },
  };

  const segmentStore = new SegmentStore(path.join(tmpRoot, "segments"));
  let failNextSegmentWrite = false;
  const originalWriteSegmentWav = segmentStore.writeSegmentWav.bind(segmentStore);
  segmentStore.writeSegmentWav = async (epId, idx, wavBuf) => {
    if (failNextSegmentWrite) {
      failNextSegmentWrite = false;
      throw new Error("Simulated EIO writing segment WAV");
    }
    return originalWriteSegmentWav(epId, idx, wavBuf);
  };

  const planner: ScriptPlannerLike = {
    async plan(input): Promise<PlannedEpisodeScript> {
      return {
        title: "R1 トランザクション検証",
        presetId: input.presetId,
        lockedStyle: PRESET_MAP[input.presetId].lockedStyle,
        triggerIntensity: input.triggerIntensity,
        segments: [
          { index: 0, text: "元の台詞ゼロです。", pauseAfterMs: 1000, panStart: -0.35, panEnd: -0.35 },
          { index: 1, text: "元の台詞イチです。", pauseAfterMs: 1200, panStart: 0.35, panEnd: 0.35 },
        ],
        totalEffectiveJaChars: 18,
        totalPauseMs: 2200,
        estimatedDurationSec: 8,
        trimmedExcessSegments: 0,
      };
    },
  };

  const ttsClient: TtsClientLike = {
    async synthesizeSegment(input) {
      ttsCallCount += 1;
      const freq = input.seedSalt ? 440 + ttsCallCount * 20 : 220 + input.segmentIndex * 40;
      const dur = input.seedSalt ? 0.85 : 0.6;
      return makeFakeSynthesizedSegment(createToneWavBuffer(dur, freq));
    },
  };

  const runtime = createServerRuntime({
    dataDir: tmpRoot,
    audioStore: spyAudioStore,
    segmentStore,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_DAILY_GLOBAL_MINUTES: "30",
    },
    scriptPlanner: planner,
    ttsClient,
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
    now: () => nowMs,
  });

  try {
    const alice = runtime.repository.createInviteToken({
      label: "R1-Alice",
      dailyMinutesLimit: 10,
    });
    const authHeaders = {
      authorization: `Bearer ${alice.plaintextCode}`,
      "content-type": "application/json",
    };

    const createRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        presetId: "rainy_cafe_roleplay",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createRes.status, 202);
    const ep = (await createRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(ep.id);

    const origRecord = runtime.repository.getEpisodeRecord(ep.id)!;
    const origAudioKey = origRecord.audioKey!;
    const origMp3Bytes = await readFile(baseStore.resolveFilePath(origAudioKey));
    const origSeg0WavBytes = await segmentStore.readSegmentWav(ep.id, 0);

    const getUsedMinutes = async (): Promise<number> => {
      const res = await runtime.app.request("/api/me", {
        headers: { authorization: `Bearer ${alice.plaintextCode}` },
      });
      return ((await res.json()) as { quota: { usedMinutes: number } }).quota
        .usedMinutes;
    };
    assert.equal(await getUsedMinutes(), 1);

    // === F3: Pre-aborted request exits early without invoking TTS or reserving quota ===
    const ttsBeforePreAbort = ttsCallCount;
    const ledgersBeforePreAbort =
      runtime.repository.listUsageLedgerForEpisode(ep.id).length;
    const preAbortedCtrl = new AbortController();
    preAbortedCtrl.abort(new DOMException("Already disconnected", "AbortError"));
    const preAbortRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "事前キャンセル" }),
        signal: preAbortedCtrl.signal,
      },
    );
    assert.equal(preAbortRes.status, 409);
    assert.equal(
      ((await preAbortRes.json()) as { error: { code: string } }).error.code,
      "SEGMENT_REGENERATION_ABORTED",
    );
    assert.equal(ttsCallCount, ttsBeforePreAbort);
    assert.equal(
      runtime.repository.listUsageLedgerForEpisode(ep.id).length,
      ledgersBeforePreAbort,
    );

    // === R1 Fault Path 1: Client aborts during putFile(nextAudioKey) ===
    nowMs += 1_000;
    const putAbortCtrl = new AbortController();
    let putAbortedKey = "";
    abortOnNextPutKey = (key) => {
      putAbortedKey = key;
      putAbortCtrl.abort(new DOMException("Disconnected during putFile", "AbortError"));
    };
    const putAbortRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "putFile中断テスト" }),
        signal: putAbortCtrl.signal,
      },
    );
    assert.equal(putAbortRes.status, 409);
    assert.ok(putAbortedKey && putAbortedKey !== origAudioKey);
    assert.equal(
      await baseStore.stat(putAbortedKey),
      null,
      "Unreferenced nextAudioKey must be cleaned up on putFile abort",
    );
    assert.deepEqual(
      await readFile(baseStore.resolveFilePath(origAudioKey)),
      origMp3Bytes,
    );
    assert.deepEqual(await segmentStore.readSegmentWav(ep.id, 0), origSeg0WavBytes);
    assert.equal(runtime.repository.getEpisodeRecord(ep.id)?.audioKey, origAudioKey);
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.segments?.[0]?.text,
      "元の台詞ゼロです。",
    );
    assert.equal(await getUsedMinutes(), 1);

    // === R1 Fault Path 2: segmentStore.writeSegmentWav fails after putFile(nextAudioKey) ===
    nowMs += 1_000;
    const keysBeforeSegFail = writtenKeys.length;
    failNextSegmentWrite = true;
    const segFailRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "段WAV書込失敗テスト" }),
      },
    );
    assert.equal(segFailRes.status, 500);
    const segFailNextKey = writtenKeys[keysBeforeSegFail]!;
    assert.ok(segFailNextKey && segFailNextKey !== origAudioKey);
    assert.equal(
      await baseStore.stat(segFailNextKey),
      null,
      "Unreferenced nextAudioKey must be cleaned up on writeSegmentWav failure",
    );
    assert.deepEqual(
      await readFile(baseStore.resolveFilePath(origAudioKey)),
      origMp3Bytes,
    );
    assert.deepEqual(await segmentStore.readSegmentWav(ep.id, 0), origSeg0WavBytes);
    assert.equal(runtime.repository.getEpisodeRecord(ep.id)?.audioKey, origAudioKey);
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.segments?.[0]?.text,
      "元の台詞ゼロです。",
    );
    assert.equal(await getUsedMinutes(), 1);

    // === R1 Fault Path 3: commitRegeneratedEpisode fails after putFile AND writeSegmentWav succeeded ===
    nowMs += 1_000;
    const keysBeforeCommitFail = writtenKeys.length;
    const originalCommit = runtime.repository.commitRegeneratedEpisode.bind(
      runtime.repository,
    );
    runtime.repository.commitRegeneratedEpisode = () => {
      throw new Error("Simulated SQLite commit failure");
    };
    const commitFailRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "SQLiteコミット失敗テスト" }),
      },
    );
    runtime.repository.commitRegeneratedEpisode = originalCommit;
    assert.equal(commitFailRes.status, 500);
    const commitFailNextKey = writtenKeys[keysBeforeCommitFail]!;
    assert.ok(commitFailNextKey && commitFailNextKey !== origAudioKey);
    assert.equal(
      await baseStore.stat(commitFailNextKey),
      null,
      "Unreferenced nextAudioKey must be cleaned up on SQLite commit failure",
    );
    assert.deepEqual(
      await readFile(baseStore.resolveFilePath(origAudioKey)),
      origMp3Bytes,
    );
    assert.deepEqual(
      await segmentStore.readSegmentWav(ep.id, 0),
      origSeg0WavBytes,
      "Original seg-000.wav must be rolled back verbatim after SQLite commit failure",
    );
    assert.equal(runtime.repository.getEpisodeRecord(ep.id)?.audioKey, origAudioKey);
    assert.equal(
      runtime.repository.getEpisodeRecord(ep.id)?.segments?.[0]?.text,
      "元の台詞ゼロです。",
    );
    assert.equal(await getUsedMinutes(), 1);

    // === R1 Happy Path: versioned audioKey committed, old key cleaned, new key playable & deleted on DELETE ===
    nowMs += 1_000;
    const okRegenRes = await runtime.app.request(
      `/api/episodes/${ep.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "無事に更新された台詞です。" }),
      },
    );
    assert.equal(okRegenRes.status, 200);
    const okBody = (await okRegenRes.json()) as RegenerateSegmentResponse;
    const newAudioKey = runtime.repository.getEpisodeRecord(ep.id)!.audioKey!;
    assert.notEqual(newAudioKey, origAudioKey);
    assert.equal(await baseStore.stat(origAudioKey), null);
    assert.ok(await baseStore.stat(newAudioKey));
    assert.equal(await getUsedMinutes(), 2);

    const playNewRes = await runtime.app.request(okBody.episode.audioUrl!);
    assert.equal(playNewRes.status, 200);
    assert.notDeepEqual(
      Buffer.from(await playNewRes.arrayBuffer()),
      origMp3Bytes,
    );

    // DELETE cleans up the new versioned audioKey and segments directory
    const delRes = await runtime.app.request(`/api/episodes/${ep.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(await baseStore.stat(newAudioKey), null);
    assert.equal(
      await pathExists(segmentStore.resolveEpisodeDir(ep.id)),
      false,
    );
  } finally {
    await runtime.close();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
