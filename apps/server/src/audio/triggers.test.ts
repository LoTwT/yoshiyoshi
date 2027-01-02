import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_TRIGGER_OFFSET_MS } from "@yoshiyoshi/shared";
import {
  MAX_TRIGGER_TAIL_FLUSH_SEC,
  renderBinauralEpisodeToWav,
} from "./binaural-dsp.ts";
import {
  FfmpegMaster,
  parseLoudnormPass1Stats,
  runSubprocess,
} from "./ffmpeg-master.ts";
import {
  FileTriggerAssetLoader,
  MAX_TRIGGER_DURATION_SEC,
  MAX_TRIGGER_FILE_BYTES,
  TriggerAssetError,
  resolveSafeTriggerWavPath,
  softClipSample,
  validateTriggerCueStrict,
  type TriggerWarning,
} from "./triggers.ts";
import {
  encodeFloat32WavBuffer,
  parseWavBuffer,
  pcmS16LeToChannelFloat32,
} from "./wav.ts";

function computeWindowRms(
  samples: Float32Array,
  startFrame: number,
  endFrame: number,
): number {
  const s = Math.max(0, startFrame);
  const e = Math.min(samples.length, endFrame);
  let sumSq = 0;
  for (let i = s; i < e; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, e - s));
}

/**
 * Estimates sub-sample interaural lag in ms (positive => right lags behind left)
 * via cross-correlation with parabolic peak interpolation.
 */
function estimateWindowLagMs(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  startFrame: number,
  endFrame: number,
  maxSearchMs = 1.5,
): number {
  const maxLag = Math.ceil((maxSearchMs / 1000) * sampleRate);
  const s = Math.max(maxLag, startFrame);
  const e = Math.min(left.length - maxLag, endFrame);

  let bestLag = 0;
  let bestCorr = -Infinity;
  const scores = new Map<number, number>();

  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let corr = 0;
    for (let n = s; n < e; n += 1) {
      corr += (left[n] ?? 0) * (right[n + lag] ?? 0);
    }
    scores.set(lag, corr);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  const prev = scores.get(bestLag - 1) ?? bestCorr;
  const next = scores.get(bestLag + 1) ?? bestCorr;
  const denom = prev - 2 * bestCorr + next;
  const frac = Math.abs(denom) > 1e-12 ? (0.5 * (prev - next)) / denom : 0;
  return ((bestLag + frac) / sampleRate) * 1000;
}

function makeBroadbandTriggerMono(
  sampleRate: number,
  durationSec: number,
  seed: number,
  amplitude = 0.45,
): Float32Array {
  const frames = Math.round(durationSec * sampleRate);
  const out = new Float32Array(frames);
  let rng = seed >>> 0;
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    rng = (1664525 * rng + 1013904223) >>> 0;
    const white = (rng / 0xffff_ffff) * 2 - 1;
    const env =
      Math.sin(Math.PI * Math.min(1, t / durationSec)) *
      (0.65 + 0.35 * Math.sin(2 * Math.PI * 5 * t));
    const harmonic =
      0.45 * Math.sin(2 * Math.PI * 280 * t) +
      0.3 * Math.sin(2 * Math.PI * 830 * t + 0.4) +
      0.25 * white;
    out[i] = amplitude * env * harmonic;
  }
  return out;
}

function makeQuietWhisperMono(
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
    const env =
      Math.sin(Math.PI * Math.min(1, t / durationSec)) *
      (0.75 + 0.25 * Math.sin(2 * Math.PI * 2.1 * t));
    const voiced =
      0.55 * Math.sin(2 * Math.PI * 180 * t) +
      0.3 * Math.sin(2 * Math.PI * 360 * t + 0.3) +
      0.15 * Math.sin(2 * Math.PI * 540 * t + 0.8);
    out[i] = 0.085 * env * (0.78 * voiced + 0.22 * white);
  }
  return out;
}

test("renderBinauralEpisodeToWav mixes left (-0.8) and right (+0.8) binaural triggers at exact timestamps with ILD/ITD, zero clipping, and -18±1.5 LUFS mastering", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-triggers-dsp-"));
  const triggersDir = path.join(tmpDir, "triggers");
  const silentWavPath = path.join(tmpDir, "silent-with-triggers.wav");
  const speakerWavPath = path.join(tmpDir, "speaker-with-triggers.wav");
  const episodeWavPath = path.join(tmpDir, "whisper-with-triggers.wav");
  const masteredMp3Path = path.join(tmpDir, "whisper-with-triggers.mp3");

  try {
    const sampleRate = 24_000;
    const leftTrigger = makeBroadbandTriggerMono(sampleRate, 0.8, 901, 0.25);
    const rightTrigger = makeBroadbandTriggerMono(sampleRate, 0.8, 902, 0.25);

    await writeFile(
      path.join(tmpDir, "dummy"),
      "",
    ).catch(() => undefined);
    await (await import("node:fs/promises")).mkdir(triggersDir, {
      recursive: true,
    });
    await writeFile(
      path.join(triggersDir, "soft_tapping.wav"),
      encodeFloat32WavBuffer([leftTrigger], sampleRate),
    );
    await writeFile(
      path.join(triggersDir, "brush_sweep.wav"),
      encodeFloat32WavBuffer([rightTrigger], sampleRate),
    );

    // 1) Pure-silence 4.0s bed with left trigger at 0.5s (pan=-0.8) and right trigger at 2.2s (pan=+0.8)
    const silentBed = new Float32Array(sampleRate * 4);
    const headphonesRes = await renderBinauralEpisodeToWav({
      outputWavPath: silentWavPath,
      playbackMode: "headphones",
      trimEdgeSilence: false,
      triggersDir,
      segments: [
        {
          audio: { samples: silentBed, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 400,
          triggers: [
            {
              triggerId: "soft_tapping",
              offsetMs: 500,
              panStart: -0.8,
              panEnd: -0.8,
              gainDb: -9,
            },
            {
              triggerId: "brush_sweep",
              offsetMs: 2200,
              panStart: 0.8,
              panEnd: 0.8,
              gainDb: -9,
            },
          ],
        },
      ],
    });

    assert.equal(headphonesRes.triggerStats.renderedCount, 2);
    assert.equal(headphonesRes.triggerStats.skippedMissingCount, 0);

    const parsedHead = parseWavBuffer(await readFile(silentWavPath));
    const [headL, headR] = pcmS16LeToChannelFloat32(parsedHead);
    assert.ok(headL && headR);

    // Quiet pre-trigger window [0.05s, 0.40s] remains near digital zero
    const quietRms = computeWindowRms(
      headL,
      Math.round(0.05 * sampleRate),
      Math.round(0.4 * sampleRate),
    );
    assert.ok(quietRms < 1e-4, `Expected silent pre-window, got RMS=${quietRms}`);

    // Left-ear trigger window [0.60s, 1.20s]: energy strongly elevated, L >> R, Right lags Left (~0.4-0.6ms)
    const win1Start = Math.round(0.6 * sampleRate);
    const win1End = Math.round(1.2 * sampleRate);
    const win1RmsL = computeWindowRms(headL, win1Start, win1End);
    const win1RmsR = computeWindowRms(headR, win1Start, win1End);
    assert.ok(
      win1RmsL > 0.01,
      `Expected strong energy lift in left trigger window, got L=${win1RmsL}`,
    );
    assert.ok(
      win1RmsL > win1RmsR * 3.5,
      `Expected pan=-0.8 ILD L >> R (L=${win1RmsL}, R=${win1RmsR})`,
    );
    assert.ok(
      win1RmsR / win1RmsL >= 0.12,
      `Expected >=12% contralateral diffraction bleed, got ${win1RmsR / win1RmsL}`,
    );
    const lag1Ms = estimateWindowLagMs(
      headL,
      headR,
      sampleRate,
      win1Start,
      win1End,
    );
    assert.ok(
      lag1Ms >= 0.35 && lag1Ms <= 0.65,
      `Expected Right to lag Left by ~0.4-0.6ms at pan=-0.8, got ${lag1Ms.toFixed(4)}ms`,
    );

    // Inter-trigger gap [1.45s, 2.05s] returns to silence
    const gapRms = computeWindowRms(
      headL,
      Math.round(1.45 * sampleRate),
      Math.round(2.05 * sampleRate),
    );
    assert.ok(gapRms < 1e-4, `Expected silent gap between triggers, got RMS=${gapRms}`);

    // Right-ear trigger window [2.30s, 2.90s]: energy strongly elevated, R >> L, Left lags Right (~-0.4 to -0.6ms)
    const win2Start = Math.round(2.3 * sampleRate);
    const win2End = Math.round(2.9 * sampleRate);
    const win2RmsL = computeWindowRms(headL, win2Start, win2End);
    const win2RmsR = computeWindowRms(headR, win2Start, win2End);
    assert.ok(
      win2RmsR > 0.01,
      `Expected strong energy lift in right trigger window, got R=${win2RmsR}`,
    );
    assert.ok(
      win2RmsR > win2RmsL * 3.5,
      `Expected pan=+0.8 ILD R >> L (L=${win2RmsL}, R=${win2RmsR})`,
    );
    const lag2Ms = estimateWindowLagMs(
      headL,
      headR,
      sampleRate,
      win2Start,
      win2End,
    );
    assert.ok(
      lag2Ms <= -0.35 && lag2Ms >= -0.65,
      `Expected Left to lag Right by ~0.4-0.6ms at pan=+0.8, got ${lag2Ms.toFixed(4)}ms`,
    );

    // Verify speaker mode disables ITD while retaining mild stereo ILD
    await renderBinauralEpisodeToWav({
      outputWavPath: speakerWavPath,
      playbackMode: "speaker",
      trimEdgeSilence: false,
      triggersDir,
      segments: [
        {
          audio: { samples: silentBed, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 200,
          triggers: [
            {
              triggerId: "soft_tapping",
              offsetMs: 500,
              panStart: -0.8,
              panEnd: -0.8,
              gainDb: -9,
            },
          ],
        },
      ],
    });
    const [spkL, spkR] = pcmS16LeToChannelFloat32(
      parseWavBuffer(await readFile(speakerWavPath)),
    );
    assert.ok(spkL && spkR);
    const spkLagMs = estimateWindowLagMs(
      spkL,
      spkR,
      sampleRate,
      win1Start,
      win1End,
    );
    assert.ok(
      Math.abs(spkLagMs) < 0.05,
      `Expected zero ITD lag for triggers in speaker mode, got ${spkLagMs.toFixed(4)}ms`,
    );

    // 2) Whisper episode + binaural triggers -> zero clipping -> FfmpegMaster stays within -18 ± 1.5 LUFS
    await renderBinauralEpisodeToWav({
      outputWavPath: episodeWavPath,
      playbackMode: "headphones",
      triggersDir,
      segments: [
        {
          audio: { samples: makeQuietWhisperMono(sampleRate, 2.5, 301), sampleRate },
          panStart: -0.6,
          panEnd: -0.25,
          pauseAfterMs: 900,
          triggers: [
            {
              triggerId: "soft_tapping",
              offsetMs: 1400,
              panStart: -0.75,
              panEnd: -0.5,
              gainDb: -12,
            },
          ],
        },
        {
          audio: { samples: makeQuietWhisperMono(sampleRate, 2.6, 302), sampleRate },
          panStart: -0.25,
          panEnd: 0.45,
          pauseAfterMs: 800,
          triggers: [
            {
              triggerId: "brush_sweep",
              offsetMs: 1500,
              panStart: 0.75,
              panEnd: 0.35,
              gainDb: -9,
            },
          ],
        },
      ],
    });

    const [epL, epR] = pcmS16LeToChannelFloat32(
      parseWavBuffer(await readFile(episodeWavPath)),
    );
    assert.ok(epL && epR);
    let maxAbs = 0;
    for (let i = 0; i < epL.length; i += 1) {
      maxAbs = Math.max(maxAbs, Math.abs(epL[i] ?? 0), Math.abs(epR[i] ?? 0));
    }
    assert.ok(maxAbs < 0.995, `Expected no digital clipping, got peak=${maxAbs}`);

    const master = new FfmpegMaster();
    const mastered = await master.masterWavToMp3({
      inputWavPath: episodeWavPath,
      outputMp3Path: masteredMp3Path,
    });
    assert.equal(mastered.pass2?.normalizationType, "linear");

    const verifyOut = await runSubprocess("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-i",
      masteredMp3Path,
      "-af",
      "loudnorm=I=-18:TP=-2:LRA=9:print_format=json",
      "-f",
      "null",
      "-",
    ]);
    const measured = parseLoudnormPass1Stats(verifyOut.stderr);
    assert.ok(
      Math.abs(measured.measuredI - -18) <= 1.5,
      `Expected mastered loudness within -18 ± 1.5 LUFS, got ${measured.measuredI} LUFS`,
    );
    assert.ok(
      measured.measuredTp <= -1.5,
      `Expected mastered true peak <= -1.5 dBTP, got ${measured.measuredTp} dBTP`,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Trigger loader degrades gracefully on missing assets, enforces path-traversal/symlink guards, and rejects invalid triggerId/gainDb", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-triggers-guard-"));
  const emptyTriggersDir = path.join(tmpDir, "empty-triggers");
  const outsideFile = path.join(tmpDir, "outside.wav");
  const wavOutPath = path.join(tmpDir, "fallback-episode.wav");

  try {
    const sampleRate = 24_000;
    const tone = makeQuietWhisperMono(sampleRate, 1.0, 11);
    await writeFile(outsideFile, encodeFloat32WavBuffer([tone], sampleRate));

    // 1) Missing asset degrades gracefully without crashing rendering and emits clear warning
    const warnings: TriggerWarning[] = [];
    const res = await renderBinauralEpisodeToWav({
      outputWavPath: wavOutPath,
      triggersDir: emptyTriggersDir,
      onTriggerWarning: (w) => warnings.push(w),
      segments: [
        {
          audio: { samples: tone, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 300,
          triggers: [
            {
              triggerId: "ear_fluff",
              offsetMs: 200,
              panStart: -0.5,
              panEnd: -0.2,
              gainDb: -14,
            },
          ],
        },
      ],
    });
    assert.equal(res.triggerStats.renderedCount, 0);
    assert.equal(res.triggerStats.skippedMissingCount, 1);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.code, "TRIGGER_ASSET_MISSING");
    assert.equal(warnings[0]?.triggerId, "ear_fluff");

    // 2) Reject illegal triggerId and out-of-bounds gainDb strictly
    assert.throws(
      () =>
        validateTriggerCueStrict({
          triggerId: "../outside" as unknown as "soft_tapping",
          offsetMs: 0,
          panStart: 0,
          panEnd: 0,
          gainDb: -12,
        }),
      (err: unknown) =>
        err instanceof TriggerAssetError && err.code === "INVALID_TRIGGER_ID",
    );
    assert.throws(
      () =>
        resolveSafeTriggerWavPath(
          emptyTriggersDir,
          "../outside" as unknown as "soft_tapping",
        ),
      (err: unknown) =>
        err instanceof TriggerAssetError && err.code === "INVALID_TRIGGER_ID",
    );
    assert.throws(
      () =>
        validateTriggerCueStrict({
          triggerId: "soft_tapping",
          offsetMs: 0,
          panStart: 0,
          panEnd: 0,
          gainDb: 2,
        }),
      (err: unknown) =>
        err instanceof TriggerAssetError && err.code === "INVALID_TRIGGER_GAIN",
    );
    assert.throws(
      () =>
        validateTriggerCueStrict({
          triggerId: "soft_tapping",
          offsetMs: 0,
          panStart: 0,
          panEnd: 0,
          gainDb: -30,
        }),
      (err: unknown) =>
        err instanceof TriggerAssetError && err.code === "INVALID_TRIGGER_GAIN",
    );

    // 3) Symlink escaping triggersDir is blocked with PATH_TRAVERSAL
    const symlinkDir = path.join(tmpDir, "sym-triggers");
    await (await import("node:fs/promises")).mkdir(symlinkDir, {
      recursive: true,
    });
    await symlink(outsideFile, path.join(symlinkDir, "page_turn.wav"));
    const loader = new FileTriggerAssetLoader({ triggersDir: symlinkDir });
    await assert.rejects(
      () => loader.loadMonoTrigger("page_turn"),
      (err: unknown) =>
        err instanceof TriggerAssetError && err.code === "PATH_TRAVERSAL",
    );

    // 4) Soft clipper is transparent below threshold and strictly bounds loud peaks < 1.0
    assert.equal(softClipSample(0.5), 0.5);
    assert.equal(softClipSample(-0.85), -0.85);
    assert.ok(softClipSample(3.0) > 0.85 && softClipSample(3.0) < 1.0);
    assert.ok(softClipSample(-3.0) < -0.85 && softClipSample(-3.0) > -1.0);

    // 5) offsetMs exceeding MAX_TRIGGER_OFFSET_MS is rejected strictly
    assert.throws(
      () =>
        validateTriggerCueStrict({
          triggerId: "soft_tapping",
          offsetMs: MAX_TRIGGER_OFFSET_MS + 1,
          panStart: 0,
          panEnd: 0,
          gainDb: -12,
        }),
      (err: unknown) =>
        err instanceof TriggerAssetError && err.code === "INVALID_TRIGGER_CUE",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("FileTriggerAssetLoader enforces file size (before readFile) and duration caps, degrading with TRIGGER_ASSET_CORRUPT", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-triggers-caps-"));
  const triggersDir = path.join(tmpDir, "triggers");
  const bigFilePath = path.join(triggersDir, "soft_tapping.wav");
  const longWavPath = path.join(triggersDir, "brush_sweep.wav");

  try {
    await mkdir(triggersDir, { recursive: true });

    // 1) Oversized file (> MAX_TRIGGER_FILE_BYTES) with mode 0o000:
    //    `stat()` sees oversized bytes and skips BEFORE `readFile()` (which would throw EACCES).
    const handle = await open(bigFilePath, "w");
    try {
      await handle.truncate(MAX_TRIGGER_FILE_BYTES + 4096);
    } finally {
      await handle.close();
    }
    await chmod(bigFilePath, 0o000);

    // 2) Overlong WAV (> MAX_TRIGGER_DURATION_SEC = 10s, yet small ~504 KiB < 4 MiB)
    const sampleRate = 24_000;
    const longSamples = new Float32Array(
      Math.round((MAX_TRIGGER_DURATION_SEC + 0.5) * sampleRate),
    );
    longSamples.fill(0.1);
    await writeFile(
      longWavPath,
      encodeFloat32WavBuffer([longSamples], sampleRate),
    );

    const warnings: TriggerWarning[] = [];
    const loader = new FileTriggerAssetLoader({
      triggersDir,
      onWarning: (w) => warnings.push(w),
    });

    const bigAsset = await loader.loadMonoTrigger("soft_tapping");
    assert.equal(bigAsset, null);
    // Repeated lookup hits cache without re-emitting warnings
    assert.equal(await loader.loadMonoTrigger("soft_tapping"), null);

    const longAsset = await loader.loadMonoTrigger("brush_sweep");
    assert.equal(longAsset, null);
    assert.equal(await loader.loadMonoTrigger("brush_sweep"), null);

    assert.equal(warnings.length, 2);
    assert.equal(warnings[0]?.code, "TRIGGER_ASSET_CORRUPT");
    assert.equal(warnings[0]?.triggerId, "soft_tapping");
    assert.equal(warnings[1]?.code, "TRIGGER_ASSET_CORRUPT");
    assert.equal(warnings[1]?.triggerId, "brush_sweep");
  } finally {
    await chmod(bigFilePath, 0o644).catch(() => undefined);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("renderBinauralEpisodeToWav supports cross-segment overlap, smooth truncated tail fade-out, and skips renderedCount for out-of-range cues", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-triggers-tail-"));
  const triggersDir = path.join(tmpDir, "triggers");
  const crossSegWavPath = path.join(tmpDir, "cross-segment.wav");
  const tailExtWavPath = path.join(tmpDir, "tail-extend.wav");
  const tailTruncWavPath = path.join(tmpDir, "tail-truncate.wav");
  const outOfRangeWavPath = path.join(tmpDir, "out-of-range.wav");

  try {
    await mkdir(triggersDir, { recursive: true });
    const sampleRate = 24_000;

    // Steady 2.2s sine trigger (for cross-segment spanning & normal tail extension)
    const makeSteadyTone = (durationSec: number, hz = 320): Float32Array => {
      const frames = Math.round(durationSec * sampleRate);
      const buf = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) {
        buf[i] = 0.35 * Math.sin((2 * Math.PI * hz * i) / sampleRate);
      }
      return buf;
    };

    await writeFile(
      path.join(triggersDir, "page_turn.wav"),
      encodeFloat32WavBuffer([makeSteadyTone(2.2, 320)], sampleRate),
    );
    // Steady 7.5s trigger (< 10s loader cap, > MAX_TRIGGER_TAIL_FLUSH_SEC=5s) to exercise tail truncation fade
    await writeFile(
      path.join(triggersDir, "ear_fluff.wav"),
      encodeFloat32WavBuffer([makeSteadyTone(7.5, 260)], sampleRate),
    );

    const silent1s = new Float32Array(sampleRate);

    // 1) Cross-segment continuity: trigger starts at 0.6s in seg0 (1.0s), spans pause (0.5s), and continues into seg1 (1.0s) until 2.8s
    const crossRes = await renderBinauralEpisodeToWav({
      outputWavPath: crossSegWavPath,
      playbackMode: "headphones",
      trimEdgeSilence: false,
      triggersDir,
      segments: [
        {
          audio: { samples: silent1s, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 500,
          triggers: [
            {
              triggerId: "page_turn",
              offsetMs: 600,
              panStart: -0.6,
              panEnd: -0.6,
              gainDb: -9,
            },
          ],
        },
        {
          audio: { samples: silent1s, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 600,
        },
      ],
    });
    assert.equal(crossRes.triggerStats.renderedCount, 1);

    const [crossL] = pcmS16LeToChannelFloat32(
      parseWavBuffer(await readFile(crossSegWavPath)),
    );
    assert.ok(crossL);
    // Active in seg0 [0.7s..0.95s], inside pause [1.05s..1.45s], and inside seg1 [1.55s..2.5s]
    const rmsSeg0 = computeWindowRms(
      crossL,
      Math.round(0.7 * sampleRate),
      Math.round(0.95 * sampleRate),
    );
    const rmsPause = computeWindowRms(
      crossL,
      Math.round(1.05 * sampleRate),
      Math.round(1.45 * sampleRate),
    );
    const rmsSeg1 = computeWindowRms(
      crossL,
      Math.round(1.55 * sampleRate),
      Math.round(2.5 * sampleRate),
    );
    assert.ok(rmsSeg0 > 0.04, `Expected active trigger inside seg0, got ${rmsSeg0}`);
    assert.ok(rmsPause > 0.04, `Expected active trigger across pause, got ${rmsPause}`);
    assert.ok(rmsSeg1 > 0.04, `Expected active trigger continuing into seg1, got ${rmsSeg1}`);

    // Verify zero click discontinuity across seg0->pause (1.0s) and pause->seg1 (1.5s) boundaries
    for (const boundaryFrame of [sampleRate, Math.round(1.5 * sampleRate)]) {
      let maxBoundaryDiff2 = 0;
      for (let i = boundaryFrame - 16; i <= boundaryFrame + 16; i += 1) {
        const d2 = Math.abs(
          (crossL[i] ?? 0) - 2 * (crossL[i - 1] ?? 0) + (crossL[i - 2] ?? 0),
        );
        maxBoundaryDiff2 = Math.max(maxBoundaryDiff2, d2);
      }
      assert.ok(
        maxBoundaryDiff2 < 0.015,
        `Expected click-free cross-segment boundary at frame ${boundaryFrame}, got maxDiff2=${maxBoundaryDiff2}`,
      );
    }

    // 2) Normal episode-end tail flush (within MAX_TRIGGER_TAIL_FLUSH_SEC): 1.0s seg + 0.2s pause + cue starting at 0.8s (2.2s -> ends at 3.0s)
    const extRes = await renderBinauralEpisodeToWav({
      outputWavPath: tailExtWavPath,
      playbackMode: "headphones",
      trimEdgeSilence: false,
      triggersDir,
      segments: [
        {
          audio: { samples: silent1s, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 200,
          triggers: [
            {
              triggerId: "page_turn",
              offsetMs: 800,
              panStart: 0,
              panEnd: 0,
              gainDb: -9,
            },
          ],
        },
      ],
    });
    assert.equal(extRes.triggerStats.renderedCount, 1);
    assert.equal(extRes.wav.totalFrames, Math.round(3.0 * sampleRate));

    // 3) Truncated tail (> MAX_TRIGGER_TAIL_FLUSH_SEC): 1.0s seg + 0.2s pause + 7.5s cue starting at 0.8s
    //    Would end at 8.3s, but caps at 1.2s + 5.0s = 6.2s with smooth 20ms cosine fade-out to zero!
    const truncRes = await renderBinauralEpisodeToWav({
      outputWavPath: tailTruncWavPath,
      playbackMode: "headphones",
      trimEdgeSilence: false,
      triggersDir,
      segments: [
        {
          audio: { samples: silent1s, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 200,
          triggers: [
            {
              triggerId: "ear_fluff",
              offsetMs: 800,
              panStart: 0,
              panEnd: 0,
              gainDb: -9,
            },
          ],
        },
      ],
    });
    assert.equal(truncRes.triggerStats.renderedCount, 1);
    const expectedCappedFrames = Math.round(
      (1.2 + MAX_TRIGGER_TAIL_FLUSH_SEC) * sampleRate,
    );
    assert.equal(truncRes.wav.totalFrames, expectedCappedFrames);

    const [truncL, truncR] = pcmS16LeToChannelFloat32(
      parseWavBuffer(await readFile(tailTruncWavPath)),
    );
    assert.ok(truncL && truncR);
    // Mid-tail is actively audible, while final sample reaches exact zero smoothly (no hard step click)
    const midTailRms = computeWindowRms(
      truncL,
      expectedCappedFrames - Math.round(0.2 * sampleRate),
      expectedCappedFrames - Math.round(0.05 * sampleRate),
    );
    assert.ok(midTailRms > 0.03, `Expected audible tail before truncation fade, got ${midTailRms}`);
    assert.equal(truncL[expectedCappedFrames - 1], 0);
    assert.equal(truncR[expectedCappedFrames - 1], 0);
    const final5msRms = computeWindowRms(
      truncL,
      expectedCappedFrames - Math.round(0.005 * sampleRate),
      expectedCappedFrames,
    );
    assert.ok(
      final5msRms < midTailRms * 0.25,
      `Expected smooth 20ms cosine fade-out on truncated tail (final5msRms=${final5msRms} vs midTailRms=${midTailRms})`,
    );

    // 4) Out-of-range cue starting strictly after episode end (offsetMs=20_000 on 1.2s episode) is NOT flushed and NOT counted in renderedCount
    const oorRes = await renderBinauralEpisodeToWav({
      outputWavPath: outOfRangeWavPath,
      playbackMode: "headphones",
      trimEdgeSilence: false,
      triggersDir,
      segments: [
        {
          audio: { samples: silent1s, sampleRate },
          panStart: 0,
          panEnd: 0,
          pauseAfterMs: 200,
          triggers: [
            {
              triggerId: "page_turn",
              offsetMs: 20_000,
              panStart: 0,
              panEnd: 0,
              gainDb: -12,
            },
          ],
        },
      ],
    });
    assert.equal(oorRes.triggerStats.renderedCount, 0);
    assert.equal(oorRes.wav.totalFrames, Math.round(1.2 * sampleRate));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
