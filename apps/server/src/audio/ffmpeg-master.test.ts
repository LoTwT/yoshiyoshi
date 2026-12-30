import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderBinauralEpisodeToWav } from "./binaural-dsp.ts";
import {
  FfmpegMaster,
  FfmpegMasterError,
  parseLoudnormPass1Stats,
  runSubprocess,
} from "./ffmpeg-master.ts";
import {
  encodeFloat32WavBuffer,
  parseWavBuffer,
  pcmS16LeToMonoFloat32,
} from "./wav.ts";

/**
 * Deterministically synthesizes a natural whisper-like mono waveform (voiced harmonics + gentle breath noise)
 * with realistic dynamic contour so two-pass linear loudnorm can be verified end-to-end offline.
 */
function synthesizeWhisperPhrase(
  sampleRate: number,
  durationSec: number,
  seed: number,
): Float32Array {
  const frames = Math.round(durationSec * sampleRate);
  const out = new Float32Array(frames);
  let rng = seed >>> 0;

  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    rng = (1664525 * rng + 1013904223) >>> 0;
    const white = (rng / 0xffff_ffff) * 2 - 1;
    const phraseEnv =
      Math.sin(Math.PI * Math.min(1, t / durationSec)) *
      (0.75 + 0.25 * Math.sin(2 * Math.PI * 2.2 * t));
    const voiced =
      0.55 * Math.sin(2 * Math.PI * 175 * t) +
      0.28 * Math.sin(2 * Math.PI * 350 * t + 0.3) +
      0.14 * Math.sin(2 * Math.PI * 525 * t + 0.9);
    // Quiet raw whisper level (~ -26 LUFS before mastering)
    out[i] = 0.085 * phraseEnv * (0.75 * voiced + 0.25 * white);
  }
  return out;
}

interface FfprobeOutput {
  readonly streams?: ReadonlyArray<{
    readonly codec_name?: string;
    readonly sample_rate?: string;
    readonly channels?: number;
    readonly bit_rate?: string;
  }>;
  readonly format?: {
    readonly format_name?: string;
    readonly duration?: string;
    readonly bit_rate?: string;
  };
}

test("FfmpegMaster masters binaural WAV into 96kbps 44.1kHz stereo MP3 at -18±1.5 LUFS and TP <= -1.5 dBTP", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-ffmpeg-master-"),
  );
  const inputWavPath = path.join(tmpDir, "binaural-raw.wav");
  const outputMp3Path = path.join(tmpDir, "episode-master.mp3");

  try {
    const sampleRate = 24_000;
    await renderBinauralEpisodeToWav({
      outputWavPath: inputWavPath,
      playbackMode: "headphones",
      segments: [
        {
          audio: {
            samples: synthesizeWhisperPhrase(sampleRate, 2.6, 101),
            sampleRate,
          },
          panStart: -0.65,
          panEnd: -0.35,
          pauseAfterMs: 450,
        },
        {
          audio: {
            samples: synthesizeWhisperPhrase(sampleRate, 2.8, 202),
            sampleRate,
          },
          panStart: -0.35,
          panEnd: 0.45,
          pauseAfterMs: 400,
        },
      ],
    });

    const master = new FfmpegMaster();
    const mastered = await master.masterWavToMp3({
      inputWavPath,
      outputMp3Path,
    });

    assert.equal(mastered.outputMp3Path, outputMp3Path);
    assert.ok(mastered.sizeBytes > 10_000);
    assert.ok(Number.isFinite(mastered.pass1.measuredI));
    assert.equal(mastered.pass2?.normalizationType, "linear");

    // Verify no leftover temporary files remain in output directory
    const dirEntries = await readdir(tmpDir);
    assert.equal(
      dirEntries.some((name) => name.includes(".tmp.")),
      false,
      `Unexpected leftover temporary files: ${dirEntries.join(", ")}`,
    );

    // 1. Inspect codec, sample rate, stereo channels, and ~96kbps bitrate via ffprobe
    const probeOut = await runSubprocess("ffprobe", [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-of",
      "json",
      outputMp3Path,
    ]);
    const probeJson = JSON.parse(probeOut.stdout) as FfprobeOutput;
    const stream = probeJson.streams?.[0];
    assert.ok(stream, "Expected audio stream in ffprobe output");
    assert.equal(stream.codec_name, "mp3");
    assert.equal(stream.sample_rate, "44100");
    assert.equal(stream.channels, 2);

    const streamBitrate = Number(
      stream.bit_rate ?? probeJson.format?.bit_rate ?? "0",
    );
    assert.ok(
      streamBitrate >= 90_000 && streamBitrate <= 104_000,
      `Expected ~96kbps CBR MP3 bitrate, got ${streamBitrate} bps`,
    );

    // 2. Independently measure rendered MP3 integrated LUFS and true peak via loudnorm & ebur128
    const verifyOut = await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-i",
      outputMp3Path,
      "-af",
      "loudnorm=I=-18:TP=-2:LRA=9:print_format=json",
      "-f",
      "null",
      "-",
    ]);
    const measuredMp3 = parseLoudnormPass1Stats(verifyOut.stderr);

    assert.ok(
      Math.abs(measuredMp3.measuredI - -18) <= 1.5,
      `Expected integrated loudness within -18 ± 1.5 LUFS, got ${measuredMp3.measuredI} LUFS`,
    );
    assert.ok(
      measuredMp3.measuredTp <= -1.5,
      `Expected true peak <= -1.5 dBTP, got ${measuredMp3.measuredTp} dBTP`,
    );

    const eburOut = await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-i",
      outputMp3Path,
      "-af",
      "ebur128=peak=true",
      "-f",
      "null",
      "-",
    ]);
    const eburIMatch = /Integrated loudness:\s+I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(
      eburOut.stderr,
    );
    const eburPeakMatch = /True peak:\s+Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/.exec(
      eburOut.stderr,
    );
    assert.ok(eburIMatch && eburPeakMatch, "Expected ebur128 summary metrics");
    const eburIntegratedLufs = Number(eburIMatch[1]);
    const eburTruePeakDbtp = Number(eburPeakMatch[1]);
    assert.ok(
      Math.abs(eburIntegratedLufs - -18) <= 1.5,
      `Expected ebur128 integrated loudness within -18 ± 1.5 LUFS, got ${eburIntegratedLufs} LUFS`,
    );
    assert.ok(
      eburTruePeakDbtp <= -1.5,
      `Expected ebur128 true peak <= -1.5 dBTP, got ${eburTruePeakDbtp} dBTP`,
    );

    // 3. Verify CBR MP3 structure (`-write_xing 1` CBR "Info" index header + 313/314-byte CBR frames)
    const mp3Bytes = await readFile(outputMp3Path);
    const headerWindow = mp3Bytes.subarray(0, 2048);
    assert.ok(
      headerWindow.includes(Buffer.from("Info", "ascii")),
      'Expected CBR "-write_xing 1" MP3 header to contain "Info" index tag',
    );
    assert.equal(
      headerWindow.includes(Buffer.from("Xing", "ascii")),
      false,
      'Expected CBR MP3 header not to contain VBR "Xing" tag',
    );

    const packetsOut = await runSubprocess("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_packets",
      "-of",
      "json",
      outputMp3Path,
    ]);
    const packetsJson = JSON.parse(packetsOut.stdout) as {
      readonly packets?: ReadonlyArray<{ readonly size?: string }>;
    };
    const packets = packetsJson.packets ?? [];
    assert.ok(packets.length > 50, "Expected multiple MP3 audio frames");
    for (const pkt of packets) {
      const byteSize = Number(pkt.size ?? "0");
      assert.ok(
        byteSize === 313 || byteSize === 314,
        `Expected 96kbps/44.1kHz CBR frame size (313 or 314 bytes), got ${byteSize}`,
      );
    }

    // 4. Verify accurate MP3 seek (`ffmpeg -ss <offset>`) within MP3 frame tolerance (<= 0.08s)
    const fullDecodedWavPath = path.join(tmpDir, "decoded-full.wav");
    const seekDecodedWavPath = path.join(tmpDir, "decoded-seek.wav");
    const seekOffsetSec = 2.4;

    await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-i",
      outputMp3Path,
      "-c:a",
      "pcm_s16le",
      fullDecodedWavPath,
    ]);
    await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-ss",
      seekOffsetSec.toFixed(2),
      "-i",
      outputMp3Path,
      "-c:a",
      "pcm_s16le",
      seekDecodedWavPath,
    ]);

    const fullDecoded = parseWavBuffer(await readFile(fullDecodedWavPath));
    const seekDecoded = parseWavBuffer(await readFile(seekDecodedWavPath));
    const expectedRemainingSec = fullDecoded.durationSec - seekOffsetSec;
    assert.ok(
      Math.abs(seekDecoded.durationSec - expectedRemainingSec) <= 0.08,
      `Expected seeked remaining duration ~${expectedRemainingSec.toFixed(3)}s (±0.08s), got ${seekDecoded.durationSec.toFixed(3)}s`,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("FfmpegMaster actively attenuates ~6kHz sibilance bursts relative to low-frequency fundamental", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-ffmpeg-deess-"),
  );
  const sibilantWavPath = path.join(tmpDir, "sibilant.wav");
  const masteredMp3Path = path.join(tmpDir, "deessed.mp3");
  const decodedWavPath = path.join(tmpDir, "deessed-decoded.wav");

  try {
    const sampleRate = 24_000;
    const durationSec = 4.0;
    const totalFrames = sampleRate * durationSec;
    const mono = new Float32Array(totalFrames);

    // First half (0.3s..1.7s): 220Hz voiced fundamental; Second half (2.3s..3.7s): ~6.2kHz sibilance bursts
    for (let i = 0; i < totalFrames; i += 1) {
      const t = i / sampleRate;
      if (t >= 0.3 && t <= 1.7) {
        mono[i] = 0.16 * Math.sin(2 * Math.PI * 220 * t);
      } else if (t >= 2.3 && t <= 3.7) {
        const burstGate = Math.sin(2 * Math.PI * 6 * t) > 0.15 ? 1 : 0;
        mono[i] = 0.22 * burstGate * Math.sin(2 * Math.PI * 6200 * t);
      }
    }

    const computeWindowRms = (
      buf: Float32Array,
      rate: number,
      startSec: number,
      endSec: number,
    ): number => {
      const startIdx = Math.round(startSec * rate);
      const endIdx = Math.min(buf.length, Math.round(endSec * rate));
      let sumSq = 0;
      for (let i = startIdx; i < endIdx; i += 1) {
        const v = buf[i] ?? 0;
        sumSq += v * v;
      }
      return Math.sqrt(sumSq / Math.max(1, endIdx - startIdx));
    };

    const preFundamentalRms = computeWindowRms(mono, sampleRate, 0.4, 1.6);
    const preSibilanceRms = computeWindowRms(mono, sampleRate, 2.4, 3.6);
    const preRatio = preSibilanceRms / preFundamentalRms;

    await writeFile(
      sibilantWavPath,
      encodeFloat32WavBuffer([mono, mono], sampleRate),
    );

    const master = new FfmpegMaster();
    const res = await master.masterWavToMp3({
      inputWavPath: sibilantWavPath,
      outputMp3Path: masteredMp3Path,
    });
    assert.equal(res.pass2?.normalizationType, "linear");

    await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-i",
      masteredMp3Path,
      "-c:a",
      "pcm_s16le",
      decodedWavPath,
    ]);

    const decoded = parseWavBuffer(await readFile(decodedWavPath));
    const postMono = pcmS16LeToMonoFloat32(decoded);
    const postFundamentalRms = computeWindowRms(
      postMono,
      decoded.sampleRate,
      0.4,
      1.6,
    );
    const postSibilanceRms = computeWindowRms(
      postMono,
      decoded.sampleRate,
      2.4,
      3.6,
    );
    const postRatio = postSibilanceRms / postFundamentalRms;

    assert.ok(
      postRatio < preRatio * 0.55,
      `Expected active de-esser attenuation on 6.2kHz sibilance bursts (postRatio=${postRatio.toFixed(4)} vs preRatio=${preRatio.toFixed(4)})`,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("FfmpegMaster rejects pure-silence input cleanly without leaking temporary files", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-ffmpeg-silent-"),
  );
  const silentWavPath = path.join(tmpDir, "silent.wav");
  const outMp3Path = path.join(tmpDir, "out.mp3");

  try {
    const silent = new Float32Array(24_000 * 2);
    await writeFile(
      silentWavPath,
      encodeFloat32WavBuffer([silent, silent], 24_000),
    );

    const master = new FfmpegMaster();
    await assert.rejects(
      () =>
        master.masterWavToMp3({
          inputWavPath: silentWavPath,
          outputMp3Path: outMp3Path,
        }),
      (err: unknown) =>
        err instanceof FfmpegMasterError && err.code === "SILENT_INPUT",
    );

    const files = await readdir(tmpDir);
    assert.deepEqual(files, ["silent.wav"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("FfmpegMaster shares a single deadline budget across Pass 1 + Pass 2 and deduplicates child kill escalation on timeout + abort", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-ffmpeg-deadline-"),
  );
  const inputWavPath = path.join(tmpDir, "in.wav");
  const outMp3Path = path.join(tmpDir, "out.mp3");
  const fakeFfmpegSh = path.join(tmpDir, "fake-ffmpeg.sh");
  const callsLogPath = path.join(tmpDir, "ffmpeg-calls.log");

  try {
    const tone = synthesizeWhisperPhrase(24_000, 0.5, 7);
    await writeFile(
      inputWavPath,
      encodeFloat32WavBuffer([tone, tone], 24_000),
    );

    await writeFile(
      fakeFfmpegSh,
      [
        "#!/bin/sh",
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        `printf 'call\\n' >> "${callsLogPath}"`,
        "sleep 0.14",
        'printf \'%s\\n\' \'{"input_i":"-23.0","input_tp":"-4.0","input_lra":"5.0","input_thresh":"-33.0","target_offset":"0.5","normalization_type":"linear"}\' >&2',
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    // Warm macOS vnode exec policy cache once so timing measures only Pass 1 + Pass 2 budget
    await runSubprocess(fakeFfmpegSh, ["--warmup"]);

    // Each pass sleeps 140ms: Pass 1 (< 220ms) succeeds, Pass 2 only gets ~80ms remaining budget and times out!
    const scriptedMaster = new FfmpegMaster({
      ffmpegBinary: fakeFfmpegSh,
      timeoutMs: 220,
    });

    const startedMs = Date.now();
    await assert.rejects(
      () =>
        scriptedMaster.masterWavToMp3({
          inputWavPath,
          outputMp3Path: outMp3Path,
        }),
      (err: unknown) =>
        err instanceof FfmpegMasterError && err.code === "SUBPROCESS_TIMEOUT",
    );
    const elapsedMs = Date.now() - startedMs;
    const callCount = (await readFile(callsLogPath, "utf8"))
      .trim()
      .split(/\r?\n/).length;
    assert.equal(callCount, 2, "Expected Pass 1 to succeed and Pass 2 to start");
    assert.ok(
      elapsedMs < 360,
      `Expected Pass 1 + Pass 2 shared 220ms deadline to abort Pass 2 early (elapsed=${elapsedMs}ms)`,
    );

    // Simultaneous timeout + AbortSignal.abort() on a SIGTERM-ignoring process must cleanly settle once without duplicate escalation timers
    const abortCtrl = new AbortController();
    const stubbornTask = runSubprocess(
      process.execPath,
      [
        "-e",
        'process.on("SIGTERM", () => { console.error("SIGTERM"); setTimeout(() => process.exit(0), 60); }); setInterval(() => {}, 1000);',
      ],
      { timeoutMs: 25, signal: abortCtrl.signal },
    );
    setTimeout(() => abortCtrl.abort(), 30);
    await assert.rejects(
      () => stubbornTask,
      (err: unknown) =>
        err instanceof FfmpegMasterError && err.code === "SUBPROCESS_TIMEOUT",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
