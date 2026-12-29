import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CROSS_EAR_MIN_PAUSE_MS,
} from "@yoshiyoshi/shared";
import {
  dbfsToLinear,
  inspectSegmentAudio,
  processBinauralSegment,
  renderBinauralEpisodeToWav,
  trimGentleEdgeSilence,
} from "./binaural-dsp.ts";
import { parseWavBuffer, pcmS16LeToChannelFloat32 } from "./wav.ts";

function computeRms(
  samples: Float32Array,
  start = 0,
  end = samples.length,
): number {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / count);
}

/**
 * Estimates sub-sample lag (positive => `right` lags behind `left`) via
 * cross-correlation with parabolic peak interpolation.
 */
function estimateInterauralLagMs(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  maxSearchMs = 1.5,
): number {
  const maxLagSamples = Math.ceil((maxSearchMs / 1000) * sampleRate);
  const margin = Math.max(maxLagSamples + 64, Math.round(0.05 * sampleRate));
  const start = margin;
  const end = left.length - margin;

  let bestLag = 0;
  let bestCorr = -Infinity;
  const scores = new Map<number, number>();

  for (let lag = -maxLagSamples; lag <= maxLagSamples; lag += 1) {
    let corr = 0;
    for (let n = start; n < end; n += 1) {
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
  const subSampleOffset =
    Math.abs(denom) > 1e-12 ? (0.5 * (prev - next)) / denom : 0;

  return ((bestLag + subSampleOffset) / sampleRate) * 1000;
}

test("trimGentleEdgeSilence trims only deep silence exceeding 250ms while preserving breath tails", () => {
  const sampleRate = 24_000;
  const leadSilenceFrames = Math.round(0.6 * sampleRate); // 600ms -> trim 350ms, keep 250ms
  const breathFrames = Math.round(0.1 * sampleRate); // -48 dBFS soft breath (> -55 dBFS)
  const voiceFrames = Math.round(0.4 * sampleRate);
  const trailSilenceFrames = Math.round(0.15 * sampleRate); // 150ms (< 250ms) -> keep all

  const total =
    leadSilenceFrames + breathFrames + voiceFrames + trailSilenceFrames;
  const buf = new Float32Array(total);
  const breathAmp = dbfsToLinear(-48);

  for (let i = 0; i < breathFrames; i += 1) {
    buf[leadSilenceFrames + i] =
      breathAmp * Math.sin((2 * Math.PI * 300 * i) / sampleRate);
  }
  for (let i = 0; i < voiceFrames; i += 1) {
    buf[leadSilenceFrames + breathFrames + i] =
      0.3 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
  }

  const trimmed = trimGentleEdgeSilence(buf, sampleRate);
  // 300Hz sine starting at phase 0 crosses -55 dBFS at sample i=6 (~0.25ms after onset)
  const expectedTrimLead = Math.round(0.35 * sampleRate);
  assert.equal(trimmed.hasActiveAudio, true);
  assert.ok(
    Math.abs(trimmed.trimmedLeadingFrames - expectedTrimLead) <= 8,
    `Expected trimmedLeadingFrames ~${expectedTrimLead}, got ${trimmed.trimmedLeadingFrames}`,
  );
  assert.equal(trimmed.trimmedTrailingFrames, 0);
});

test("processBinauralSegment sweeps pan -0.8 -> +0.8 across zero with zero click impulse", () => {
  const sampleRate = 24_000;
  const durationSec = 4.5; // |1.6| / 4.5 = 0.355 pan/s <= 0.4 pan/s (completes full zero-crossing sweep)
  const frameCount = Math.round(durationSec * sampleRate);
  const freqHz = 440;
  const amp = 0.65;

  const mono = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    mono[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }

  const out = processBinauralSegment(mono, sampleRate, -0.8, 0.8, {
    playbackMode: "headphones",
    trimEdgeSilence: false,
  });

  assert.ok(Math.abs(out.effectivePanStart - -0.8) < 1e-6);
  assert.ok(Math.abs(out.effectivePanEnd - 0.8) < 1e-6);

  // Theoretical max 1st difference of 440Hz sine (amp<=0.65) at 24kHz is ~0.075;
  // Theoretical max 2nd difference is ~0.0087. Any zero-crossing filter switch click causes a huge spike.
  let maxDiff1L = 0;
  let maxDiff1R = 0;
  let maxDiff2L = 0;
  let maxDiff2R = 0;

  for (let i = 2; i < frameCount; i += 1) {
    const l0 = out.left[i] ?? 0;
    const l1 = out.left[i - 1] ?? 0;
    const l2 = out.left[i - 2] ?? 0;
    const r0 = out.right[i] ?? 0;
    const r1 = out.right[i - 1] ?? 0;
    const r2 = out.right[i - 2] ?? 0;

    maxDiff1L = Math.max(maxDiff1L, Math.abs(l0 - l1));
    maxDiff1R = Math.max(maxDiff1R, Math.abs(r0 - r1));
    maxDiff2L = Math.max(maxDiff2L, Math.abs(l0 - 2 * l1 + l2));
    maxDiff2R = Math.max(maxDiff2R, Math.abs(r0 - 2 * r1 + r2));
  }

  assert.ok(
    maxDiff1L < 0.09 && maxDiff1R < 0.09,
    `Expected smooth 1st difference (<0.09), got L=${maxDiff1L}, R=${maxDiff1R}`,
  );
  assert.ok(
    maxDiff2L < 0.012 && maxDiff2R < 0.012,
    `Expected zero click impulse in 2nd difference (<0.012), got L=${maxDiff2L}, R=${maxDiff2R}`,
  );
});

test("processBinauralSegment localizes pan=-0.8 with ILD + 0.4~0.6ms ITD in headphones mode and zero ITD in speaker mode", () => {
  const sampleRate = 48_000;
  const frameCount = Math.round(1.2 * sampleRate);
  const mono = new Float32Array(frameCount);

  // Broadband multi-harmonic + AM envelope waveform so cross-correlation lag is unambiguous
  for (let i = 0; i < frameCount; i += 1) {
    const t = i / sampleRate;
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 7 * t);
    const wave =
      0.5 * Math.sin(2 * Math.PI * 190 * t) +
      0.3 * Math.sin(2 * Math.PI * 610 * t + 0.4) +
      0.2 * Math.sin(2 * Math.PI * 1730 * t + 1.1);
    mono[i] = 0.7 * env * wave;
  }

  const margin = Math.round(0.05 * sampleRate);
  const headphones = processBinauralSegment(mono, sampleRate, -0.8, -0.8, {
    playbackMode: "headphones",
    trimEdgeSilence: false,
  });

  const rmsHeadL = computeRms(headphones.left, margin, frameCount - margin);
  const rmsHeadR = computeRms(headphones.right, margin, frameCount - margin);
  assert.ok(
    rmsHeadL > rmsHeadR * 4,
    `Expected Left RMS (${rmsHeadL}) >> Right RMS (${rmsHeadR}) at pan=-0.8`,
  );
  assert.ok(
    rmsHeadR / rmsHeadL >= 0.12,
    `Expected >=12% contralateral diffraction bleed, got ratio=${rmsHeadR / rmsHeadL}`,
  );

  const headphonesLagMs = estimateInterauralLagMs(
    headphones.left,
    headphones.right,
    sampleRate,
  );
  assert.ok(
    headphonesLagMs >= 0.4 && headphonesLagMs <= 0.6,
    `Expected Right channel to lag Left by 0.4~0.6ms in headphones mode, got ${headphonesLagMs.toFixed(4)}ms`,
  );

  const speaker = processBinauralSegment(mono, sampleRate, -0.8, -0.8, {
    playbackMode: "speaker",
    trimEdgeSilence: false,
  });
  const rmsSpkL = computeRms(speaker.left, margin, frameCount - margin);
  const rmsSpkR = computeRms(speaker.right, margin, frameCount - margin);
  assert.ok(
    rmsSpkL > rmsSpkR && rmsSpkL < rmsSpkR * 2.2,
    `Expected mild stereo level difference in speaker mode, got L=${rmsSpkL}, R=${rmsSpkR}`,
  );

  const speakerLagMs = estimateInterauralLagMs(
    speaker.left,
    speaker.right,
    sampleRate,
  );
  assert.ok(
    Math.abs(speakerLagMs) < 0.02,
    `Expected zero ITD lag in speaker mode, got ${speakerLagMs.toFixed(4)}ms`,
  );

  // Verify 2.4kHz head-shadow low-pass attenuates 5kHz more than 250Hz on distal ear in headphones mode,
  // while speaker mode disables head-shadow filtering.
  const makeSine = (hz: number): Float32Array => {
    const arr = new Float32Array(Math.round(0.4 * sampleRate));
    for (let i = 0; i < arr.length; i += 1) {
      arr[i] = 0.6 * Math.sin((2 * Math.PI * hz * i) / sampleRate);
    }
    return arr;
  };
  const lowHead = processBinauralSegment(makeSine(250), sampleRate, -0.8, -0.8, {
    playbackMode: "headphones",
    trimEdgeSilence: false,
  });
  const highHead = processBinauralSegment(
    makeSine(5000),
    sampleRate,
    -0.8,
    -0.8,
    {
      playbackMode: "headphones",
      trimEdgeSilence: false,
    },
  );
  const toneMargin = Math.round(0.04 * sampleRate);
  const lowDistalRatio =
    computeRms(lowHead.right, toneMargin, lowHead.frameCount - toneMargin) /
    computeRms(lowHead.left, toneMargin, lowHead.frameCount - toneMargin);
  const highDistalRatio =
    computeRms(highHead.right, toneMargin, highHead.frameCount - toneMargin) /
    computeRms(highHead.left, toneMargin, highHead.frameCount - toneMargin);
  assert.ok(
    highDistalRatio < lowDistalRatio * 0.6,
    `Expected 2.4kHz head-shadow HF attenuation on distal ear (5kHz ratio=${highDistalRatio} vs 250Hz ratio=${lowDistalRatio})`,
  );

  const lowSpk = processBinauralSegment(makeSine(250), sampleRate, -0.8, -0.8, {
    playbackMode: "speaker",
    trimEdgeSilence: false,
  });
  const highSpk = processBinauralSegment(makeSine(5000), sampleRate, -0.8, -0.8, {
    playbackMode: "speaker",
    trimEdgeSilence: false,
  });
  const lowSpkRatio =
    computeRms(lowSpk.right, toneMargin, lowSpk.frameCount - toneMargin) /
    computeRms(lowSpk.left, toneMargin, lowSpk.frameCount - toneMargin);
  const highSpkRatio =
    computeRms(highSpk.right, toneMargin, highSpk.frameCount - toneMargin) /
    computeRms(highSpk.left, toneMargin, highSpk.frameCount - toneMargin);
  assert.ok(Math.abs(highSpkRatio - lowSpkRatio) < 1e-3);
});

test("processBinauralSegment clamps pan to [-0.85, +0.85] and limits sweep speed to prevent Doppler shift", () => {
  const sampleRate = 24_000;
  const mono = new Float32Array(sampleRate); // 1.0s segment
  mono.fill(0.2);

  const out = processBinauralSegment(mono, sampleRate, -1.5, 1.5, {
    trimEdgeSilence: false,
    maxPanSpeedPerSec: 0.4,
  });

  assert.equal(out.effectivePanStart, -0.85);
  assert.ok(Math.abs(out.effectivePanEnd - -0.45) < 1e-6);
});

test("renderBinauralEpisodeToWav enforces >=1500ms pause on cross-ear jumps without crossfading speech", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshiyoshi-dsp-ep-"));
  const wavPath = path.join(tmpDir, "episode.wav");

  try {
    const sampleRate = 24_000;
    const segFrames = Math.round(0.5 * sampleRate);
    const makeTone = (freq: number): Float32Array => {
      const arr = new Float32Array(segFrames);
      for (let i = 0; i < segFrames; i += 1) {
        arr[i] = 0.4 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
      }
      return arr;
    };

    const result = await renderBinauralEpisodeToWav({
      outputWavPath: wavPath,
      trimEdgeSilence: false,
      segments: [
        {
          audio: { samples: makeTone(240), sampleRate },
          panStart: -0.75,
          panEnd: -0.75,
          pauseAfterMs: 400, // Cross-ear jump to +0.75 (|Δpan|=1.5 > 0.6) -> auto-upgraded to 1500ms
        },
        {
          audio: { samples: makeTone(320), sampleRate },
          panStart: 0.75,
          panEnd: 0.6,
          pauseAfterMs: 500, // Small delta to +0.4 (|Δpan|=0.2 <= 0.6) -> stays 500ms
        },
        {
          audio: { samples: makeTone(280), sampleRate },
          panStart: 0.4,
          panEnd: 0.2,
          pauseAfterMs: 300,
        },
      ],
    });

    assert.equal(result.segments.length, 3);
    assert.equal(result.segments[0]?.crossEarGuardApplied, true);
    assert.equal(
      result.segments[0]?.effectivePauseAfterMs,
      CROSS_EAR_MIN_PAUSE_MS,
    );
    assert.equal(result.segments[1]?.crossEarGuardApplied, false);
    assert.equal(result.segments[1]?.effectivePauseAfterMs, 500);
    assert.equal(result.segments[2]?.effectivePauseAfterMs, 300);

    const expectedPauseFrames =
      Math.round((1500 / 1000) * sampleRate) +
      Math.round((500 / 1000) * sampleRate) +
      Math.round((300 / 1000) * sampleRate);
    const expectedTotalFrames = segFrames * 3 + expectedPauseFrames;
    assert.equal(result.wav.totalFrames, expectedTotalFrames);

    // Verify the 1500ms inter-segment pause contains exact zeroes (zero crossfade bleed)
    const parsed = parseWavBuffer(await readFile(wavPath));
    const [left, right] = pcmS16LeToChannelFloat32(parsed);
    assert.ok(left && right);
    const gapStart = segFrames;
    const gapEnd = segFrames + Math.round((1500 / 1000) * sampleRate);
    for (let i = gapStart; i < gapEnd; i += 97) {
      assert.equal(left[i], 0);
      assert.equal(right[i], 0);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("inspectSegmentAudio validates RMS, clipping ratio, and spoken character rate", () => {
  const sampleRate = 24_000;
  const healthy = new Float32Array(sampleRate * 2); // 2.0s
  for (let i = 0; i < healthy.length; i += 1) {
    healthy[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
  }

  const okReport = inspectSegmentAudio(
    { samples: healthy, sampleRate },
    { expectedCharCount: 7 }, // 3.5 chars/s
  );
  assert.equal(okReport.ok, true);
  assert.deepEqual(okReport.issues, []);

  // Speech rate must use activeDurationSec, not edge-silence-padded total durationSec:
  // 1) 2.0s active speech (7 chars -> 3.5 chars/s) padded with 6.0s of leading/trailing silence (8.0s total) remains valid
  const paddedHealthy = new Float32Array(sampleRate * 8);
  paddedHealthy.set(healthy, sampleRate * 3);
  const paddedReport = inspectSegmentAudio(
    { samples: paddedHealthy, sampleRate },
    { expectedCharCount: 7 },
  );
  assert.equal(paddedReport.ok, true);
  assert.ok(
    paddedReport.charsPerSec !== null &&
      Math.abs(paddedReport.charsPerSec - 3.5) < 0.05,
    `Expected charsPerSec ~3.5 based on activeDurationSec, got ${String(paddedReport.charsPerSec)}`,
  );

  // 2) Truncated 0.2s burst + 2.8s trailing silence (3.0s total) for 10 chars -> 50 chars/s -> ABNORMAL_SPEECH_RATE
  const truncatedWithTailSilence = new Float32Array(sampleRate * 3);
  const burstFrames = Math.round(0.2 * sampleRate);
  for (let i = 0; i < burstFrames; i += 1) {
    truncatedWithTailSilence[i] =
      0.5 * Math.sin((2 * Math.PI * 240 * i) / sampleRate);
  }
  const truncatedReport = inspectSegmentAudio(
    { samples: truncatedWithTailSilence, sampleRate },
    { expectedCharCount: 10 },
  );
  assert.equal(truncatedReport.ok, false);
  assert.ok(truncatedReport.issues.includes("ABNORMAL_SPEECH_RATE"));

  const silent = new Float32Array(sampleRate);
  const silentReport = inspectSegmentAudio({ samples: silent, sampleRate });
  assert.equal(silentReport.ok, false);
  assert.ok(silentReport.issues.includes("SILENT_OR_LOW_RMS"));

  const clipped = new Float32Array(sampleRate);
  clipped.fill(1.0);
  const clippedReport = inspectSegmentAudio({ samples: clipped, sampleRate });
  assert.equal(clippedReport.ok, false);
  assert.ok(clippedReport.issues.includes("EXCESSIVE_CLIPPING"));
});
