import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runSubprocess } from "./ffmpeg-master.ts";
import { AudioMixer, AudioMixerError } from "./mixer.ts";
import { parseWavBuffer, pcmS16LeToMonoFloat32 } from "./wav.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test("AudioMixer enforces strict ambient/gainStep whitelists and returns zero-encode passthrough for none or gainStep=0", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-mixer-fast-"),
  );
  const cacheDir = path.join(tmpDir, "cache");
  const ambientDir = path.join(tmpDir, "ambient");
  const voicePath = path.join(tmpDir, "voice.mp3");

  try {
    await writeFile(voicePath, Buffer.alloc(4096, 0x55));

    let renderCalls = 0;
    const mixer = new AudioMixer({
      cacheDir,
      ambientDir,
      renderMix: async (job) => {
        renderCalls += 1;
        await writeFile(job.outputTempMp3Path, Buffer.alloc(2048, 0xaa));
      },
    });

    // Passthrough when ambient === "none"
    const resNone = await mixer.mix({
      episodeId: "ep_001",
      voiceMp3Path: voicePath,
      ambient: "none",
      gainStep: 60,
    });
    assert.equal(resNone.passthrough, true);
    assert.equal(resNone.cacheHit, false);
    assert.equal(resNone.filePath, voicePath);
    assert.equal(renderCalls, 0);

    // Passthrough when gainStep === 0
    const resZero = await mixer.mix({
      episodeId: "ep_001",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 0,
    });
    assert.equal(resZero.passthrough, true);
    assert.equal(resZero.cacheHit, false);
    assert.equal(resZero.filePath, voicePath);
    assert.equal(renderCalls, 0);

    // Strict rejections for non-whitelisted ambient, float/arbitrary gainStep, path traversal, and .ogg
    await assert.rejects(
      () =>
        mixer.mix({
          episodeId: "ep_001",
          voiceMp3Path: voicePath,
          ambient: "ocean_waves",
          gainStep: 40,
        }),
      (err: unknown) =>
        err instanceof AudioMixerError && err.code === "INVALID_AMBIENT",
    );

    await assert.rejects(
      () =>
        mixer.mix({
          episodeId: "ep_001",
          voiceMp3Path: voicePath,
          ambient: "rain",
          gainStep: 35,
        }),
      (err: unknown) =>
        err instanceof AudioMixerError && err.code === "INVALID_GAIN_STEP",
    );

    await assert.rejects(
      () =>
        mixer.mix({
          episodeId: "../traversal",
          voiceMp3Path: voicePath,
          ambient: "rain",
          gainStep: 40,
        }),
      (err: unknown) =>
        err instanceof AudioMixerError && err.code === "INVALID_EPISODE_ID",
    );

    const oggMixer = new AudioMixer({
      cacheDir,
      resolveAmbientTrackPath: () => path.join(tmpDir, "rain.ogg"),
    });
    await assert.rejects(
      () =>
        oggMixer.mix({
          episodeId: "ep_001",
          voiceMp3Path: voicePath,
          ambient: "rain",
          gainStep: 40,
        }),
      (err: unknown) =>
        err instanceof AudioMixerError &&
        err.code === "FORBIDDEN_AMBIENT_FORMAT",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("AudioMixer coalesces concurrent same-key requests (single-flight), caps global concurrency, and evicts oldest LRU files", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-mixer-lru-"),
  );
  const cacheDir = path.join(tmpDir, "cache");
  const voicePath = path.join(tmpDir, "voice.mp3");
  const ambientPath = path.join(tmpDir, "rain.mp3");

  try {
    await writeFile(voicePath, Buffer.alloc(4096, 0x11));
    await writeFile(ambientPath, Buffer.alloc(4096, 0x22));

    const FILE_BYTES = 10_000;
    let totalRenders = 0;
    let activeRenders = 0;
    let maxObservedConcurrency = 0;

    // Budget allows at most 2 cached files (25_000 bytes < 3 * 10_000)
    const mixer = new AudioMixer({
      cacheDir,
      resolveAmbientTrackPath: () => ambientPath,
      maxConcurrency: 2,
      maxCacheBytes: 25_000,
      renderMix: async (job) => {
        totalRenders += 1;
        activeRenders += 1;
        maxObservedConcurrency = Math.max(
          maxObservedConcurrency,
          activeRenders,
        );
        try {
          await delay(35);
          await writeFile(
            job.outputTempMp3Path,
            Buffer.alloc(FILE_BYTES, job.gainStep),
          );
        } finally {
          activeRenders -= 1;
        }
      },
    });

    // 1. Single-flight: 8 concurrent requests on identical key -> exactly 1 render execution
    const coalescedResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        mixer.mix({
          episodeId: "ep_sf",
          voiceMp3Path: voicePath,
          ambient: "rain",
          gainStep: 40,
        }),
      ),
    );
    assert.equal(totalRenders, 1);
    for (const r of coalescedResults) {
      assert.equal(r.passthrough, false);
      assert.equal(r.filePath, coalescedResults[0]?.filePath);
    }

    // Subsequent call is a verified disk cache hit (0 extra renders)
    const hitRes = await mixer.mix({
      episodeId: "ep_sf",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 40,
    });
    assert.equal(hitRes.cacheHit, true);
    assert.equal(totalRenders, 1);

    // Single-flight caller abort isolation: one impatient caller aborting must not fail sibling callers
    const abortCtrl = new AbortController();
    const abortedCaller = mixer.mix({
      episodeId: "ep_abort_iso",
      voiceMp3Path: voicePath,
      ambient: "fireplace",
      gainStep: 40,
      signal: abortCtrl.signal,
    });
    const healthySibling = mixer.mix({
      episodeId: "ep_abort_iso",
      voiceMp3Path: voicePath,
      ambient: "fireplace",
      gainStep: 40,
    });
    setTimeout(() => abortCtrl.abort(), 5);

    await assert.rejects(
      () => abortedCaller,
      (err: unknown) =>
        err instanceof AudioMixerError && err.code === "MIX_RENDER_FAILED",
    );
    const siblingRes = await healthySibling;
    assert.equal(siblingRes.passthrough, false);

    // All-waiters-abort cleanup: when all callers abort, immediate retry on the same key must spawn a fresh job and succeed
    const slowShutdownDir = path.join(tmpDir, "abort-reconnect-cache");
    let abortableAttempt = 0;
    const reconnectMixer = new AudioMixer({
      cacheDir: slowShutdownDir,
      resolveAmbientTrackPath: () => ambientPath,
      renderMix: async (job) => {
        abortableAttempt += 1;
        const attemptNum = abortableAttempt;
        if (attemptNum === 1) {
          // Simulate ffmpeg taking ~40ms to exit after SIGTERM/abort signal
          await new Promise<void>((_resolve, reject) => {
            const onAbort = (): void => {
              setTimeout(() => {
                reject(new Error("first render exited after abort grace window"));
              }, 40);
            };
            if (job.signal?.aborted) {
              onAbort();
              return;
            }
            job.signal?.addEventListener("abort", onAbort, { once: true });
          });
          return;
        }
        await delay(10);
        await writeFile(job.outputTempMp3Path, Buffer.alloc(FILE_BYTES, 0x33));
      },
    });

    const cancel1 = new AbortController();
    const cancel2 = new AbortController();
    const waiter1 = reconnectMixer.mix({
      episodeId: "ep_reconnect",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 40,
      signal: cancel1.signal,
    });
    const waiter2 = reconnectMixer.mix({
      episodeId: "ep_reconnect",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 40,
      signal: cancel2.signal,
    });
    await delay(5);
    cancel1.abort();
    cancel2.abort();
    await assert.rejects(() => waiter1);
    await assert.rejects(() => waiter2);

    // Retry immediately while attempt 1 is still inside its 40ms shutdown window
    const retryRes = await reconnectMixer.mix({
      episodeId: "ep_reconnect",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 40,
    });
    assert.equal(retryRes.passthrough, false);
    assert.equal(abortableAttempt, 2);
    const retryStat = await stat(retryRes.filePath);
    assert.equal(retryStat.size, FILE_BYTES);

    // 2. Global semaphore limit (maxConcurrency = 2) across 6 distinct keys
    const concurrencyBatch = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((idx) =>
        mixer.mix({
          episodeId: `ep_sem_${idx}`,
          voiceMp3Path: voicePath,
          ambient: "rain",
          gainStep: 60,
        }),
      ),
    );
    assert.equal(concurrencyBatch.length, 6);
    assert.equal(maxObservedConcurrency, 2);
    assert.ok(mixer.getCacheStats().totalBytes <= 25_000);

    // 3. Deterministic LRU eviction order verification on a fresh cache directory
    const lruCacheDir = path.join(tmpDir, "lru-order");
    const lruMixer = new AudioMixer({
      cacheDir: lruCacheDir,
      resolveAmbientTrackPath: () => ambientPath,
      maxCacheBytes: 25_000, // fits 2 files of 10_000 bytes
      renderMix: async (job) => {
        await writeFile(job.outputTempMp3Path, Buffer.alloc(FILE_BYTES, 0x7f));
      },
    });

    const mixA = await lruMixer.mix({
      episodeId: "ep_A",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 20,
    });
    const mixB = await lruMixer.mix({
      episodeId: "ep_B",
      voiceMp3Path: voicePath,
      ambient: "fireplace",
      gainStep: 40,
    });

    // Touch A so A becomes MRU and B becomes oldest LRU
    const touchA = await lruMixer.mix({
      episodeId: "ep_A",
      voiceMp3Path: voicePath,
      ambient: "rain",
      gainStep: 20,
    });
    assert.equal(touchA.cacheHit, true);

    // Adding C (30_000 > 25_000) must evict B while keeping A and C
    const mixC = await lruMixer.mix({
      episodeId: "ep_C",
      voiceMp3Path: voicePath,
      ambient: "night_breeze",
      gainStep: 80,
    });

    const statA = await stat(mixA.filePath).catch(() => null);
    const statB = await stat(mixB.filePath).catch(() => null);
    const statC = await stat(mixC.filePath).catch(() => null);

    assert.ok(statA !== null && statA.isFile(), "Expected touched MRU entry A to stay cached");
    assert.equal(statB, null, "Expected oldest LRU entry B to be evicted from disk");
    assert.ok(statC !== null && statC.isFile(), "Expected newest entry C to stay cached");
    assert.equal(lruMixer.getCacheStats().totalBytes, 20_000);

    // 4. Interleaved cache-hit read vs concurrent LRU eviction & invalidateEpisode must never resolve to an ENOENT path
    for (let round = 0; round < 15; round += 1) {
      const baseEp = `ep_race_${round}`;
      await lruMixer.mix({
        episodeId: baseEp,
        voiceMp3Path: voicePath,
        ambient: "rain",
        gainStep: 20,
      });
      await lruMixer.mix({
        episodeId: `ep_filler_${round}`,
        voiceMp3Path: voicePath,
        ambient: "fireplace",
        gainStep: 40,
      });

      const readAndVerifyTask = lruMixer
        .mix({
          episodeId: baseEp,
          voiceMp3Path: voicePath,
          ambient: "rain",
          gainStep: 20,
        })
        .then(async (res) => {
          const bytes = await readFile(res.filePath);
          assert.equal(bytes.byteLength, FILE_BYTES);
          return res;
        });

      // Trigger concurrent LRU eviction and episode invalidation across microtask/I/O boundaries
      // while `tryReadCacheHit` is in flight on `stat` / `utimes`.
      const delayedInvalidation = new Promise<number>((resolve, reject) => {
        setImmediate(() => {
          lruMixer.invalidateEpisode(baseEp).then(resolve, reject);
        });
      });

      const evictorTask = lruMixer
        .mix({
          episodeId: `ep_evictor_${round}`,
          voiceMp3Path: voicePath,
          ambient: "night_breeze",
          gainStep: 80,
        })
        .then(async (res) => {
          const bytes = await readFile(res.filePath);
          assert.equal(bytes.byteLength, FILE_BYTES);
          return res;
        });

      await Promise.all([readAndVerifyTask, evictorTask, delayedInvalidation]);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("AudioMixer renders real ffmpeg 96kbps stereo MP3 aligned to voice duration with looped ambient and 1.5s fade-out", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-mixer-ffmpeg-"),
  );
  const cacheDir = path.join(tmpDir, "cache");
  const ambientDir = path.join(tmpDir, "ambient");
  const voiceMp3Path = path.join(tmpDir, "voice-master.mp3");
  const rainMp3Path = path.join(ambientDir, "rain.mp3");

  try {
    await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=44100:duration=4.2",
      "-af",
      "aformat=channel_layouts=stereo,volume=-3dB",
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
      voiceMp3Path,
    ]);

    // Intentionally shorter 1.8s ambient loop to verify seamless `-stream_loop -1` wrapping to 4.2s
    await mkdir(ambientDir, { recursive: true });
    await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=c=pink:r=44100:d=1.8:seed=42",
      "-af",
      "aformat=channel_layouts=stereo,highpass=f=180,lowpass=f=6000,volume=-18dB",
      "-ac",
      "2",
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-write_xing",
      "1",
      rainMp3Path,
    ]);

    const mixer = new AudioMixer({
      cacheDir,
      ambientDir,
    });

    const mixed = await mixer.mix({
      episodeId: "ep_real_01",
      voiceMp3Path,
      ambient: "rain",
      gainStep: 40,
    });

    assert.equal(mixed.passthrough, false);
    assert.equal(mixed.cacheHit, false);
    assert.ok(mixed.sizeBytes > 15_000);

    const probeOut = await runSubprocess("ffprobe", [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-of",
      "json",
      mixed.filePath,
    ]);
    const parsed = JSON.parse(probeOut.stdout) as {
      readonly streams?: ReadonlyArray<{
        readonly codec_name?: string;
        readonly sample_rate?: string;
        readonly channels?: number;
        readonly bit_rate?: string;
      }>;
      readonly format?: {
        readonly duration?: string;
        readonly bit_rate?: string;
      };
    };

    const stream = parsed.streams?.[0];
    assert.ok(stream);
    assert.equal(stream.codec_name, "mp3");
    assert.equal(stream.sample_rate, "44100");
    assert.equal(stream.channels, 2);

    const bitrate = Number(stream.bit_rate ?? parsed.format?.bit_rate ?? "0");
    assert.ok(
      bitrate >= 90_000 && bitrate <= 104_000,
      `Expected ~96kbps mixed MP3, got ${bitrate} bps`,
    );

    const durationSec = Number(parsed.format?.duration ?? "0");
    assert.ok(
      Math.abs(durationSec - 4.2) <= 0.15,
      `Expected mixed MP3 duration aligned to 4.2s voice track, got ${durationSec}s`,
    );

    // Decode mixed MP3 back to WAV to verify 1.5s tail fade-out attenuated the final 100ms
    const decodedWavPath = path.join(tmpDir, "decoded-mix.wav");
    await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-y",
      "-i",
      mixed.filePath,
      "-c:a",
      "pcm_s16le",
      decodedWavPath,
    ]);
    const decoded = parseWavBuffer(await readFile(decodedWavPath));
    const monoMix = pcmS16LeToMonoFloat32(decoded);
    const midStart = Math.round(1.0 * decoded.sampleRate);
    const midEnd = Math.round(2.0 * decoded.sampleRate);
    const tailStart = Math.max(
      0,
      monoMix.length - Math.round(0.1 * decoded.sampleRate),
    );

    let midSq = 0;
    for (let i = midStart; i < midEnd; i += 1) {
      const v = monoMix[i] ?? 0;
      midSq += v * v;
    }
    const midRms = Math.sqrt(midSq / Math.max(1, midEnd - midStart));

    let tailSq = 0;
    for (let i = tailStart; i < monoMix.length; i += 1) {
      const v = monoMix[i] ?? 0;
      tailSq += v * v;
    }
    const tailRms = Math.sqrt(
      tailSq / Math.max(1, monoMix.length - tailStart),
    );
    assert.ok(
      tailRms < midRms * 0.15,
      `Expected 1.5s fade-out at mix tail (tailRms=${tailRms} vs midRms=${midRms})`,
    );

    const cacheFiles = await readdir(cacheDir);
    assert.equal(
      cacheFiles.some((f) => f.includes(".tmp.")),
      false,
      "No temporary files may remain in mix cacheDir",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("AudioMixer passes explicit -i to ffprobe (safe for leading-dash paths) and shares a single deadline across ffprobe + ffmpeg", async () => {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "yoshiyoshi-mixer-budget-"),
  );
  const cacheDir = path.join(tmpDir, "cache");
  const ambientDir = path.join(tmpDir, "ambient");
  const voiceFile = path.join(tmpDir, "-leading-dash-voice.mp3");
  const rainFile = path.join(ambientDir, "rain.mp3");
  const argsLogPath = path.join(tmpDir, "ffprobe-args.txt");
  const ffmpegStartedPath = path.join(tmpDir, "ffmpeg-started.txt");
  const fakeFfprobeSh = path.join(tmpDir, "fake-ffprobe.sh");
  const fakeFfmpegSh = path.join(tmpDir, "fake-ffmpeg.sh");

  try {
    await mkdir(ambientDir, { recursive: true });
    await writeFile(voiceFile, Buffer.alloc(1024, 0x41));
    await writeFile(rainFile, Buffer.alloc(1024, 0x42));

    await writeFile(
      fakeFfprobeSh,
      [
        "#!/bin/sh",
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        `for arg in "$@"; do printf '%s\\n' "$arg"; done > "${argsLogPath}"`,
        "sleep 0.13",
        "printf '12.5\\n'",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    await writeFile(
      fakeFfmpegSh,
      [
        "#!/bin/sh",
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        `printf 'started\\n' > "${ffmpegStartedPath}"`,
        "sleep 0.16",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    await runSubprocess(fakeFfprobeSh, ["--warmup"]);
    await runSubprocess(fakeFfmpegSh, ["--warmup"]);

    // Combined ffprobe (130ms) + ffmpeg (160ms) = 290ms > shared 220ms budget -> ffprobe finishes, ffmpeg times out!
    const mixer = new AudioMixer({
      cacheDir,
      ambientDir,
      ffprobeBinary: fakeFfprobeSh,
      ffmpegBinary: fakeFfmpegSh,
      timeoutMs: 220,
    });

    await assert.rejects(
      () =>
        mixer.mix({
          episodeId: "ep_budget_01",
          voiceMp3Path: voiceFile,
          ambient: "rain",
          gainStep: 40,
        }),
      (err: unknown) =>
        err instanceof AudioMixerError &&
        err.code === "MIX_RENDER_FAILED" &&
        /timed out/i.test(err.message),
    );

    assert.equal((await readFile(ffmpegStartedPath, "utf8")).trim(), "started");
    const recordedProbeArgs = (await readFile(argsLogPath, "utf8"))
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    const dashIIndex = recordedProbeArgs.indexOf("-i");
    assert.ok(
      dashIIndex >= 0,
      `Expected '-i' in ffprobe args: ${recordedProbeArgs.join(" ")}`,
    );
    assert.equal(recordedProbeArgs[dashIIndex + 1], voiceFile);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
