import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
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
import { encodeFloat32WavBuffer } from "./wav.ts";
import { writeFile } from "node:fs/promises";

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
