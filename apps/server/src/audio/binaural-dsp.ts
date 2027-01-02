import {
  BINAURAL_PAN_BOUNDS,
  CROSS_EAR_MIN_PAUSE_MS,
  CROSS_EAR_PAN_DELTA_THRESHOLD,
  DEFAULT_PLAYBACK_MODE,
  isPlaybackMode,
  type PlaybackMode,
  type TriggerCue,
} from "@yoshiyoshi/shared";
import {
  DEFAULT_SOFT_CLIP_THRESHOLD,
  FileTriggerAssetLoader,
  applySoftClipStereo,
  validateTriggerCueStrict,
  type TriggerAssetLoaderLike,
  type TriggerWarning,
} from "./triggers.ts";
import {
  AudioFormatError,
  StereoWavFileWriter,
  pcmS16LeToMonoFloat32,
  validateSampleRate,
  type ParsedPcmAudio,
  type StereoWavFinalizeResult,
} from "./wav.ts";

export const DEFAULT_EDGE_SILENCE_THRESHOLD_DBFS = -55;
export const DEFAULT_MAX_EDGE_SILENCE_MS = 250;
export const DEFAULT_SEGMENT_FADE_MS = 20;
export const DEFAULT_HEAD_SHADOW_CUTOFF_HZ = 2400;
// Pure fractional delay cap (0.54ms) + 2.4kHz 1st-order low-pass group delay (~0.06ms) <= 0.60ms total ITD
export const DEFAULT_MAX_ITD_MS = 0.54;
export const DEFAULT_MIN_CONTRALATERAL_GAIN = 0.18;
export const DEFAULT_MAX_PAN_SPEED_PER_SEC = 0.4;
export const SPEAKER_MAX_PAN_ANGLE_RAD = 0.25;

const ITD_ZERO_SMOOTH_EPSILON = 0.08;
const ITD_ZERO_SMOOTH_NORM = Math.sqrt(
  1 + ITD_ZERO_SMOOTH_EPSILON * ITD_ZERO_SMOOTH_EPSILON,
);

export interface GentleTrimOptions {
  /** Deep-silence threshold in dBFS. Defaults to `-55`. */
  readonly silenceThresholdDbfs?: number;
  /** Maximum leading/trailing silence retained in ms. Defaults to `250`. */
  readonly maxEdgeSilenceMs?: number;
}

export interface GentleTrimResult {
  readonly samples: Float32Array;
  readonly trimmedLeadingFrames: number;
  readonly trimmedTrailingFrames: number;
  readonly hasActiveAudio: boolean;
}

export interface BinauralSegmentDspOptions extends GentleTrimOptions {
  readonly playbackMode?: PlaybackMode;
  readonly trimEdgeSilence?: boolean;
  readonly fadeMs?: number;
  readonly headShadowCutoffHz?: number;
  readonly maxItdMs?: number;
  readonly minContralateralGain?: number;
  /** Maximum average pan sweep speed (pan units / second) to prevent Doppler pitch shift. */
  readonly maxPanSpeedPerSec?: number;
}

export interface BinauralProcessedSegment {
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly sampleRate: number;
  readonly frameCount: number;
  readonly durationSec: number;
  readonly effectivePanStart: number;
  readonly effectivePanEnd: number;
  readonly trimmedLeadingFrames: number;
  readonly trimmedTrailingFrames: number;
}

export interface BinauralEpisodeSegmentInput {
  readonly audio:
    | ParsedPcmAudio
    | { readonly samples: Float32Array; readonly sampleRate: number };
  readonly panStart: number;
  readonly panEnd: number;
  readonly pauseAfterMs: number;
  readonly triggers?: readonly TriggerCue[];
}

export interface ScheduledSegmentMeta {
  readonly index: number;
  readonly frameCount: number;
  readonly durationSec: number;
  readonly requestedPanStart: number;
  readonly requestedPanEnd: number;
  readonly effectivePanStart: number;
  readonly effectivePanEnd: number;
  readonly requestedPauseAfterMs: number;
  readonly effectivePauseAfterMs: number;
  readonly crossEarGuardApplied: boolean;
}

export interface RenderBinauralEpisodeOptions extends BinauralSegmentDspOptions {
  readonly outputWavPath: string;
  readonly segments:
    | Iterable<BinauralEpisodeSegmentInput>
    | AsyncIterable<BinauralEpisodeSegmentInput>;
  /** Optional output WAV sample rate; defaults to the first segment's sample rate. */
  readonly targetSampleRate?: number;
  /** Optional directory containing whitelisted mono WAV trigger assets (`<triggerId>.wav`). */
  readonly triggersDir?: string;
  /** Optional custom trigger loader override (defaults to `FileTriggerAssetLoader` when `triggersDir` is set). */
  readonly triggerLoader?: TriggerAssetLoaderLike;
  /** Optional callback receiving non-fatal trigger warnings (e.g. missing asset skip). */
  readonly onTriggerWarning?: (warning: TriggerWarning) => void;
  /** Soft-clipper knee threshold applied when trigger cues overlay stereo windows (default `0.85`). */
  readonly triggerSoftClipThreshold?: number;
}

export interface RenderTriggerMixStats {
  readonly renderedCount: number;
  readonly skippedMissingCount: number;
  readonly warnings: readonly TriggerWarning[];
}

export interface RenderBinauralEpisodeResult {
  readonly wav: StereoWavFinalizeResult;
  readonly playbackMode: PlaybackMode;
  readonly segments: readonly ScheduledSegmentMeta[];
  readonly triggerStats: RenderTriggerMixStats;
}

export type SegmentAudioIssueCode =
  | "TOO_SHORT"
  | "TOO_LONG"
  | "SILENT_OR_LOW_RMS"
  | "EXCESSIVE_CLIPPING"
  | "ABNORMAL_SPEECH_RATE";

export interface SegmentAudioInspectOptions {
  readonly minDurationSec?: number;
  readonly maxDurationSec?: number;
  readonly minRmsDbfs?: number;
  readonly maxClippingRatio?: number;
  readonly clipSampleThreshold?: number;
  /** Optional spoken character count for speech-rate sanity checking. */
  readonly expectedCharCount?: number;
  readonly minCharsPerSec?: number;
  readonly maxCharsPerSec?: number;
}

export interface SegmentAudioInspection {
  readonly ok: boolean;
  readonly issues: readonly SegmentAudioIssueCode[];
  readonly sampleRate: number;
  readonly frameCount: number;
  readonly durationSec: number;
  readonly activeDurationSec: number;
  readonly rms: number;
  readonly rmsDbfs: number;
  readonly peak: number;
  readonly peakDbfs: number;
  readonly clippedSamples: number;
  readonly clippingRatio: number;
  readonly charsPerSec: number | null;
}

export function dbfsToLinear(dbfs: number): number {
  return Math.pow(10, dbfs / 20);
}

export function linearToDbfs(amplitude: number): number {
  if (!(amplitude > 0)) {
    return -120;
  }
  return Math.max(-120, 20 * Math.log10(amplitude));
}

export function clampPan(
  pan: number,
  bounds: readonly [number, number] = BINAURAL_PAN_BOUNDS,
): number {
  if (!Number.isFinite(pan)) {
    return 0;
  }
  const [minPan, maxPan] = bounds;
  if (pan < minPan) return minPan;
  if (pan > maxPan) return maxPan;
  return pan;
}

/**
 * Computes the exact -3 dB discrete-time coefficient `alpha` in `(0, 1]`
 * for the first-order low-pass filter `y[n] = y[n-1] + alpha * (x[n] - y[n-1])`.
 */
export function computeFirstOrderLowPassAlpha(
  cutoffHz: number,
  sampleRate: number,
): number {
  validateSampleRate(sampleRate);
  if (!Number.isFinite(cutoffHz) || cutoffHz <= 0) {
    throw new RangeError(`Invalid low-pass cutoffHz: ${String(cutoffHz)}`);
  }
  if (cutoffHz >= sampleRate * 0.499) {
    return 1;
  }
  const omega = (2 * Math.PI * cutoffHz) / sampleRate;
  const y = 1 - Math.cos(omega);
  const alpha = -y + Math.sqrt(y * y + 2 * y);
  return Math.max(1e-4, Math.min(1, alpha));
}

/**
 * Gently trims only leading/trailing deep silence exceeding `250ms` below `-55 dBFS`,
 * preserving natural whisper breath onsets and room decay tails.
 */
export function trimGentleEdgeSilence(
  samples: Float32Array,
  sampleRate: number,
  options: GentleTrimOptions = {},
): GentleTrimResult {
  validateSampleRate(sampleRate);
  const totalFrames = samples.length;
  if (totalFrames === 0) {
    return {
      samples,
      trimmedLeadingFrames: 0,
      trimmedTrailingFrames: 0,
      hasActiveAudio: false,
    };
  }

  const thresholdDbfs =
    options.silenceThresholdDbfs ?? DEFAULT_EDGE_SILENCE_THRESHOLD_DBFS;
  const maxEdgeSilenceMs =
    options.maxEdgeSilenceMs ?? DEFAULT_MAX_EDGE_SILENCE_MS;
  const thresholdLinear = dbfsToLinear(thresholdDbfs);
  const keepFrames = Math.max(
    0,
    Math.round((maxEdgeSilenceMs / 1000) * sampleRate),
  );

  let firstActive = -1;
  for (let i = 0; i < totalFrames; i += 1) {
    if (Math.abs(samples[i] ?? 0) > thresholdLinear) {
      firstActive = i;
      break;
    }
  }

  if (firstActive === -1) {
    const retained = Math.min(totalFrames, Math.max(1, keepFrames));
    return {
      samples: samples.subarray(0, retained),
      trimmedLeadingFrames: 0,
      trimmedTrailingFrames: totalFrames - retained,
      hasActiveAudio: false,
    };
  }

  let lastActive = firstActive;
  for (let i = totalFrames - 1; i >= firstActive; i -= 1) {
    if (Math.abs(samples[i] ?? 0) > thresholdLinear) {
      lastActive = i;
      break;
    }
  }

  const startFrame = Math.max(0, firstActive - keepFrames);
  const endFrame = Math.min(totalFrames, lastActive + 1 + keepFrames);

  return {
    samples: samples.subarray(startFrame, endFrame),
    trimmedLeadingFrames: startFrame,
    trimmedTrailingFrames: totalFrames - endFrame,
    hasActiveAudio: true,
  };
}

/**
 * Enforces cross-ear pan continuity guard: when `|nextPanStart - prevPanEnd| > 0.6`,
 * guarantees at least `1500ms` of silence between segments.
 */
export function resolveInterSegmentPauseMs(params: {
  readonly requestedPauseAfterMs: number;
  readonly prevPanEnd: number;
  readonly prevEffectivePanEnd?: number;
  readonly nextPanStart: number;
  readonly crossEarThreshold?: number;
  readonly crossEarMinPauseMs?: number;
}): {
  readonly effectivePauseAfterMs: number;
  readonly crossEarGuardApplied: boolean;
} {
  const basePauseMs = Number.isFinite(params.requestedPauseAfterMs)
    ? Math.max(0, params.requestedPauseAfterMs)
    : 0;
  const threshold =
    params.crossEarThreshold ?? CROSS_EAR_PAN_DELTA_THRESHOLD;
  const minCrossPause = params.crossEarMinPauseMs ?? CROSS_EAR_MIN_PAUSE_MS;

  const prevDeclared = clampPan(params.prevPanEnd);
  const prevActual =
    params.prevEffectivePanEnd !== undefined
      ? clampPan(params.prevEffectivePanEnd)
      : prevDeclared;
  const nextStart = clampPan(params.nextPanStart);

  const delta = Math.max(
    Math.abs(nextStart - prevDeclared),
    Math.abs(nextStart - prevActual),
  );
  if (delta > threshold && basePauseMs < minCrossPause) {
    return {
      effectivePauseAfterMs: minCrossPause,
      crossEarGuardApplied: true,
    };
  }
  return {
    effectivePauseAfterMs: basePauseMs,
    crossEarGuardApplied: false,
  };
}

function resampleMonoLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) {
    return input;
  }
  const outLength = Math.max(
    1,
    Math.round((input.length * toRate) / fromRate),
  );
  const out = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  const maxIdx = input.length - 1;

  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx0 = Math.min(maxIdx, Math.floor(srcPos));
    const idx1 = Math.min(maxIdx, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = input[idx0] ?? 0;
    const s1 = input[idx1] ?? 0;
    out[i] = s0 + frac * (s1 - s0);
  }
  return out;
}

function readFractionalDelay(
  mono: Float32Array,
  index: number,
  delaySamples: number,
): number {
  if (delaySamples <= 0) {
    return mono[index] ?? 0;
  }
  const readPos = index - delaySamples;
  const idx0 = Math.floor(readPos);
  const idx1 = idx0 + 1;
  const frac = readPos - idx0;
  const s0 = idx0 >= 0 ? (mono[idx0] ?? 0) : 0;
  const s1 = idx1 >= 0 ? (mono[idx1] ?? 0) : 0;
  return s0 + frac * (s1 - s0);
}

function applySegmentEdgeFades(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  fadeMs: number,
): void {
  const frameCount = left.length;
  if (frameCount === 0 || fadeMs <= 0) {
    return;
  }
  const requestedFadeFrames = Math.round((fadeMs / 1000) * sampleRate);
  const fadeFrames = Math.min(requestedFadeFrames, Math.floor(frameCount / 2));
  if (fadeFrames <= 0) {
    return;
  }
  if (fadeFrames === 1) {
    left[0] = 0;
    right[0] = 0;
    left[frameCount - 1] = 0;
    right[frameCount - 1] = 0;
    return;
  }

  const denom = fadeFrames - 1;
  for (let i = 0; i < fadeFrames; i += 1) {
    const u = i / denom;
    const gain = 0.5 - 0.5 * Math.cos(Math.PI * u);
    left[i] = (left[i] ?? 0) * gain;
    right[i] = (right[i] ?? 0) * gain;

    const tailIdx = frameCount - 1 - i;
    left[tailIdx] = (left[tailIdx] ?? 0) * gain;
    right[tailIdx] = (right[tailIdx] ?? 0) * gain;
  }
}

/**
 * Renders a single mono segment into click-free binaural (`headphones`) or mild stereo (`speaker`) PCM:
 * - Optional gentle edge silence trimming (`> 250ms` below `-55 dBFS`);
 * - Cosine S-curve pan interpolation clamped to `[-0.85, +0.85]` with anti-Doppler slew-rate limit;
 * - Continuous symmetric 1st-order low-pass head-shadow filter on BOTH channels (`alpha = 1.0` on near ear,
 *   smoothly descending to `2.4kHz` cutoff on far ear, with C1 derivative continuity across `pan = 0`);
 * - Constant-power ILD preserving `>= 12%` contralateral diffraction bleed + `0 ~ 0.60ms` fractional ITD;
 * - `20ms` segment fade-in and `20ms` segment fade-out (never crossfading speech).
 */
export function processBinauralSegment(
  monoInput: Float32Array,
  sampleRate: number,
  panStart: number,
  panEnd: number,
  options: BinauralSegmentDspOptions = {},
): BinauralProcessedSegment {
  validateSampleRate(sampleRate);
  const playbackMode = options.playbackMode ?? DEFAULT_PLAYBACK_MODE;
  if (!isPlaybackMode(playbackMode)) {
    throw new RangeError(`Invalid playbackMode: ${String(playbackMode)}`);
  }
  const shouldTrim = options.trimEdgeSilence ?? true;
  const fadeMs = options.fadeMs ?? DEFAULT_SEGMENT_FADE_MS;
  const headShadowCutoffHz =
    options.headShadowCutoffHz ?? DEFAULT_HEAD_SHADOW_CUTOFF_HZ;
  const maxItdMs = options.maxItdMs ?? DEFAULT_MAX_ITD_MS;
  const minContralateralGain =
    options.minContralateralGain ?? DEFAULT_MIN_CONTRALATERAL_GAIN;
  const maxPanSpeedPerSec =
    options.maxPanSpeedPerSec ?? DEFAULT_MAX_PAN_SPEED_PER_SEC;

  if (minContralateralGain < 0.12 || minContralateralGain >= 0.7) {
    throw new RangeError(
      `minContralateralGain (${minContralateralGain}) must be within [0.12, 0.7) to preserve >= 12% contralateral bleed`,
    );
  }
  if (!Number.isFinite(maxItdMs) || maxItdMs < 0 || maxItdMs > 1.5) {
    throw new RangeError(`Invalid maxItdMs: ${String(maxItdMs)}`);
  }
  if (!Number.isFinite(maxPanSpeedPerSec) || maxPanSpeedPerSec <= 0) {
    throw new RangeError(
      `Invalid maxPanSpeedPerSec: ${String(maxPanSpeedPerSec)}`,
    );
  }

  const trimResult = shouldTrim
    ? trimGentleEdgeSilence(monoInput, sampleRate, options)
    : {
        samples: monoInput,
        trimmedLeadingFrames: 0,
        trimmedTrailingFrames: 0,
        hasActiveAudio: monoInput.length > 0,
      };

  const mono = trimResult.samples;
  const frameCount = mono.length;
  const durationSec = frameCount / sampleRate;

  const clampedStart = clampPan(panStart);
  const clampedEnd = clampPan(panEnd);
  const requestedDelta = clampedEnd - clampedStart;
  const maxAllowedDelta = maxPanSpeedPerSec * durationSec;
  const effectiveDelta =
    Math.abs(requestedDelta) > maxAllowedDelta
      ? Math.sign(requestedDelta) * maxAllowedDelta
      : requestedDelta;
  const effectivePanStart = clampedStart;
  const effectivePanEnd = clampPan(clampedStart + effectiveDelta);

  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);

  if (frameCount === 0) {
    return {
      left,
      right,
      sampleRate,
      frameCount: 0,
      durationSec: 0,
      effectivePanStart,
      effectivePanEnd,
      trimmedLeadingFrames: trimResult.trimmedLeadingFrames,
      trimmedTrailingFrames: trimResult.trimmedTrailingFrames,
    };
  }

  const maxAbsPan = BINAURAL_PAN_BOUNDS[1];
  const minHeadShadowAlpha = computeFirstOrderLowPassAlpha(
    headShadowCutoffHz,
    sampleRate,
  );
  const maxItdSamples = (maxItdMs / 1000) * sampleRate;
  const headphonesMaxPanAngle =
    Math.PI / 4 - Math.asin(minContralateralGain);
  const maxPanAngle =
    playbackMode === "headphones"
      ? headphonesMaxPanAngle
      : SPEAKER_MAX_PAN_ANGLE_RAD;
  const quarterPi = Math.PI / 4;

  let lpStateL = 0;
  let lpStateR = 0;
  const denom = frameCount > 1 ? frameCount - 1 : 1;
  const panSpan = effectivePanEnd - effectivePanStart;

  for (let n = 0; n < frameCount; n += 1) {
    const u = n / denom;
    const sCurve = 0.5 - 0.5 * Math.cos(Math.PI * u);
    const pan = effectivePanStart + panSpan * sCurve;
    const normPan = Math.max(-1, Math.min(1, pan / maxAbsPan));
    const absNormPan = Math.abs(normPan);

    let delaySamplesL = 0;
    let delaySamplesR = 0;
    let alphaL = 1;
    let alphaR = 1;

    if (playbackMode === "headphones" && absNormPan > 0) {
      // C1-smooth ITD and head-shadow curves across pan = 0 (zero derivative discontinuity at center).
      const itdFactor =
        ((absNormPan * absNormPan) /
          Math.sqrt(
            absNormPan * absNormPan +
              ITD_ZERO_SMOOTH_EPSILON * ITD_ZERO_SMOOTH_EPSILON,
          )) *
        ITD_ZERO_SMOOTH_NORM;
      const farDelaySamples = maxItdSamples * itdFactor;

      const shadowSmooth =
        absNormPan * absNormPan * (3 - 2 * absNormPan);
      const farAlpha = 1 - (1 - minHeadShadowAlpha) * shadowSmooth;

      if (pan < 0) {
        // Sound on Left: Left ear is proximal (alpha=1, delay=0), Right ear is distal.
        delaySamplesR = farDelaySamples;
        alphaR = farAlpha;
      } else {
        // Sound on Right: Right ear is proximal (alpha=1, delay=0), Left ear is distal.
        delaySamplesL = farDelaySamples;
        alphaL = farAlpha;
      }
    }

    const xL = readFractionalDelay(mono, n, delaySamplesL);
    const xR = readFractionalDelay(mono, n, delaySamplesR);

    // Both channels run the exact same 1st-order filter continuously;
    // when alpha === 1.0, lpState === x (exact zero-phase pass-through + hot state tracking).
    lpStateL += alphaL * (xL - lpStateL);
    lpStateR += alphaR * (xR - lpStateR);

    const panAngle = normPan * maxPanAngle;
    const gainL = Math.cos(quarterPi + panAngle);
    const gainR = Math.sin(quarterPi + panAngle);

    left[n] = lpStateL * gainL;
    right[n] = lpStateR * gainR;
  }

  applySegmentEdgeFades(left, right, sampleRate, fadeMs);

  return {
    left,
    right,
    sampleRate,
    frameCount,
    durationSec,
    effectivePanStart,
    effectivePanEnd,
    trimmedLeadingFrames: trimResult.trimmedLeadingFrames,
    trimmedTrailingFrames: trimResult.trimmedTrailingFrames,
  };
}

function extractMonoAndRate(
  audio: BinauralEpisodeSegmentInput["audio"],
): { readonly samples: Float32Array; readonly sampleRate: number } {
  if ("pcmS16Le" in audio) {
    return {
      samples: pcmS16LeToMonoFloat32(audio),
      sampleRate: audio.sampleRate,
    };
  }
  validateSampleRate(audio.sampleRate);
  return audio;
}

async function* toAsyncIterable<T>(
  source: Iterable<T> | AsyncIterable<T>,
): AsyncIterable<T> {
  if (Symbol.asyncIterator in source) {
    for await (const item of source) {
      yield item;
    }
    return;
  }
  for (const item of source) {
    yield item;
  }
}

const TRIGGER_STREAM_CHUNK_FRAMES = 16_384;
const TRIGGER_EDGE_FADE_MS = 15;
export const MAX_TRIGGER_TAIL_FLUSH_SEC = 5;
const TRIGGER_TAIL_TRUNCATION_FADE_MS = 20;

interface ActiveRenderedTriggerCue {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly linearGain: number;
  mixedIntoOutput: boolean;
}

/**
 * Streams an entire multi-segment episode through `processBinauralSegment` and writes
 * directly to a stereo 16-bit PCM WAV file one segment at a time (bounded O(segment) heap).
 * Optional per-segment `TriggerCue`s are rendered through the exact same binaural DSP
 * engine and overlap-added into the streaming output windows with soft-clip protection.
 * Never crossfades speech; enforces `>= 1500ms` pause on cross-ear jumps (`|Δpan| > 0.6`).
 */
export async function renderBinauralEpisodeToWav(
  options: RenderBinauralEpisodeOptions,
): Promise<RenderBinauralEpisodeResult> {
  const playbackMode = options.playbackMode ?? DEFAULT_PLAYBACK_MODE;
  const softClipThreshold =
    options.triggerSoftClipThreshold ?? DEFAULT_SOFT_CLIP_THRESHOLD;
  if (options.targetSampleRate !== undefined) {
    validateSampleRate(options.targetSampleRate);
  }

  const triggerWarnings: TriggerWarning[] = [];
  const recordTriggerWarning = (warning: TriggerWarning): void => {
    triggerWarnings.push(warning);
    if (options.onTriggerWarning) {
      options.onTriggerWarning(warning);
    } else {
      console.warn(`[yoshiyoshi-triggers] ${warning.message}`);
    }
  };

  const triggerLoader: TriggerAssetLoaderLike | null =
    options.triggerLoader ??
    (options.triggersDir
      ? new FileTriggerAssetLoader({
          triggersDir: options.triggersDir,
          onWarning: recordTriggerWarning,
        })
      : null);

  let renderedTriggerCount = 0;
  let skippedMissingTriggerCount = 0;

  let writer: StereoWavFileWriter | null = null;
  const scheduledMeta: ScheduledSegmentMeta[] = [];
  const activeCues: ActiveRenderedTriggerCue[] = [];
  let currentOutputFrame = 0;

  const pruneFinishedCues = (): void => {
    for (let i = activeCues.length - 1; i >= 0; i -= 1) {
      if ((activeCues[i]?.endFrame ?? 0) <= currentOutputFrame) {
        activeCues.splice(i, 1);
      }
    }
  };

  const hasOverlappingCues = (windowStart: number, windowEnd: number): boolean => {
    for (let i = 0; i < activeCues.length; i += 1) {
      const cue = activeCues[i]!;
      if (cue.startFrame < windowEnd && cue.endFrame > windowStart) {
        return true;
      }
    }
    return false;
  };

  const mixActiveCuesIntoWindow = (
    left: Float32Array,
    right: Float32Array,
    windowStart: number,
    frameCount: number,
  ): boolean => {
    const windowEnd = windowStart + frameCount;
    let mixedAny = false;
    for (let i = 0; i < activeCues.length; i += 1) {
      const cue = activeCues[i]!;
      const overlapStart = Math.max(windowStart, cue.startFrame);
      const overlapEnd = Math.min(windowEnd, cue.endFrame);
      if (overlapStart >= overlapEnd) {
        continue;
      }
      mixedAny = true;
      if (!cue.mixedIntoOutput) {
        cue.mixedIntoOutput = true;
        renderedTriggerCount += 1;
      }
      const dstOffset = overlapStart - windowStart;
      const srcOffset = overlapStart - cue.startFrame;
      const count = overlapEnd - overlapStart;
      const gain = cue.linearGain;
      const cueLeft = cue.left;
      const cueRight = cue.right;
      for (let k = 0; k < count; k += 1) {
        left[dstOffset + k] =
          (left[dstOffset + k] ?? 0) + (cueLeft[srcOffset + k] ?? 0) * gain;
        right[dstOffset + k] =
          (right[dstOffset + k] ?? 0) + (cueRight[srcOffset + k] ?? 0) * gain;
      }
    }
    return mixedAny;
  };

  const writeStereoWindow = async (
    w: StereoWavFileWriter,
    left: Float32Array,
    right: Float32Array,
  ): Promise<void> => {
    const frameCount = left.length;
    if (frameCount === 0) {
      return;
    }
    if (
      activeCues.length > 0 &&
      mixActiveCuesIntoWindow(left, right, currentOutputFrame, frameCount)
    ) {
      applySoftClipStereo(left, right, softClipThreshold);
    }
    await w.appendStereoFloat32(left, right);
    currentOutputFrame += frameCount;
    pruneFinishedCues();
  };

  const writeSilenceFramesWithCues = async (
    w: StereoWavFileWriter,
    totalFrames: number,
    fadeOutLastFrames = 0,
  ): Promise<void> => {
    if (totalFrames <= 0) {
      return;
    }
    const windowEnd = currentOutputFrame + totalFrames;
    if (
      activeCues.length === 0 ||
      !hasOverlappingCues(currentOutputFrame, windowEnd)
    ) {
      await w.appendSilenceFrames(totalFrames);
      currentOutputFrame += totalFrames;
      pruneFinishedCues();
      return;
    }

    const effectiveFadeFrames = Math.min(
      totalFrames,
      Math.max(0, Math.round(fadeOutLastFrames)),
    );
    const fadeStartFrame = windowEnd - effectiveFadeFrames;

    const chunkSize = Math.min(TRIGGER_STREAM_CHUNK_FRAMES, totalFrames);
    const chunkLeft = new Float32Array(chunkSize);
    const chunkRight = new Float32Array(chunkSize);
    let remaining = totalFrames;

    while (remaining > 0) {
      const batch = Math.min(chunkSize, remaining);
      const sliceL =
        batch === chunkSize ? chunkLeft : chunkLeft.subarray(0, batch);
      const sliceR =
        batch === chunkSize ? chunkRight : chunkRight.subarray(0, batch);
      sliceL.fill(0);
      sliceR.fill(0);

      const batchStart = currentOutputFrame;
      if (mixActiveCuesIntoWindow(sliceL, sliceR, batchStart, batch)) {
        applySoftClipStereo(sliceL, sliceR, softClipThreshold);
      }

      if (effectiveFadeFrames > 0 && batchStart + batch > fadeStartFrame) {
        const localStart = Math.max(0, fadeStartFrame - batchStart);
        const fadeDenom = effectiveFadeFrames > 1 ? effectiveFadeFrames - 1 : 1;
        for (let k = localStart; k < batch; k += 1) {
          const absFrame = batchStart + k;
          const gain =
            effectiveFadeFrames === 1
              ? 0
              : 0.5 +
                0.5 *
                  Math.cos(
                    (Math.PI * (absFrame - fadeStartFrame)) / fadeDenom,
                  );
          sliceL[k] = (sliceL[k] ?? 0) * gain;
          sliceR[k] = (sliceR[k] ?? 0) * gain;
        }
      }

      await w.appendStereoFloat32(sliceL, sliceR);
      currentOutputFrame += batch;
      remaining -= batch;
      pruneFinishedCues();
    }
  };

  const writePauseMsWithCues = async (
    w: StereoWavFileWriter,
    pauseMs: number,
  ): Promise<void> => {
    if (!Number.isFinite(pauseMs) || pauseMs <= 0) {
      return;
    }
    const frames = Math.round((pauseMs / 1000) * w.sampleRate);
    await writeSilenceFramesWithCues(w, frames);
  };

  interface PendingSegmentTail {
    readonly index: number;
    readonly frameCount: number;
    readonly durationSec: number;
    readonly requestedPanStart: number;
    readonly requestedPanEnd: number;
    readonly effectivePanStart: number;
    readonly effectivePanEnd: number;
    readonly requestedPauseAfterMs: number;
  }

  let pendingTail: PendingSegmentTail | null = null;
  let segmentIndex = 0;

  try {
    for await (const seg of toAsyncIterable(options.segments)) {
      const extracted = extractMonoAndRate(seg.audio);
      const outRate = options.targetSampleRate ?? extracted.sampleRate;
      if (writer === null) {
        writer = await StereoWavFileWriter.open(options.outputWavPath, outRate);
      }

      if (pendingTail !== null) {
        const pauseResolution = resolveInterSegmentPauseMs({
          requestedPauseAfterMs: pendingTail.requestedPauseAfterMs,
          prevPanEnd: pendingTail.requestedPanEnd,
          prevEffectivePanEnd: pendingTail.effectivePanEnd,
          nextPanStart: seg.panStart,
        });
        await writePauseMsWithCues(writer, pauseResolution.effectivePauseAfterMs);
        scheduledMeta.push({
          ...pendingTail,
          effectivePauseAfterMs: pauseResolution.effectivePauseAfterMs,
          crossEarGuardApplied: pauseResolution.crossEarGuardApplied,
        });
      }

      const segmentStartFrame = currentOutputFrame;

      // Validate and schedule trigger cues anchored at (segmentStartFrame + offsetMs)
      if (seg.triggers && seg.triggers.length > 0) {
        for (const rawCue of seg.triggers) {
          const cue = validateTriggerCueStrict(rawCue);
          if (triggerLoader === null) {
            skippedMissingTriggerCount += 1;
            recordTriggerWarning({
              code: "TRIGGER_ASSET_MISSING",
              triggerId: cue.triggerId,
              message: `No triggersDir configured for trigger '${cue.triggerId}'; skipping cue`,
            });
            continue;
          }

          const asset = await triggerLoader.loadMonoTrigger(cue.triggerId);
          if (asset === null) {
            skippedMissingTriggerCount += 1;
            continue;
          }

          const triggerMono =
            asset.sampleRate === writer.sampleRate
              ? asset.samples
              : resampleMonoLinear(
                  asset.samples,
                  asset.sampleRate,
                  writer.sampleRate,
                );

          const renderedCue = processBinauralSegment(
            triggerMono,
            writer.sampleRate,
            cue.panStart,
            cue.panEnd,
            {
              playbackMode,
              trimEdgeSilence: false,
              fadeMs: TRIGGER_EDGE_FADE_MS,
              headShadowCutoffHz: options.headShadowCutoffHz,
              maxItdMs: options.maxItdMs,
              minContralateralGain: options.minContralateralGain,
              maxPanSpeedPerSec: options.maxPanSpeedPerSec,
            },
          );

          if (renderedCue.frameCount > 0) {
            const cueStartFrame =
              segmentStartFrame +
              Math.round((cue.offsetMs / 1000) * writer.sampleRate);
            activeCues.push({
              startFrame: cueStartFrame,
              endFrame: cueStartFrame + renderedCue.frameCount,
              left: renderedCue.left,
              right: renderedCue.right,
              linearGain: dbfsToLinear(cue.gainDb),
              mixedIntoOutput: false,
            });
          }
        }
      }

      const monoSamples =
        extracted.sampleRate === writer.sampleRate
          ? extracted.samples
          : resampleMonoLinear(
              extracted.samples,
              extracted.sampleRate,
              writer.sampleRate,
            );

      const processed = processBinauralSegment(
        monoSamples,
        writer.sampleRate,
        seg.panStart,
        seg.panEnd,
        {
          ...options,
          playbackMode,
        },
      );

      await writeStereoWindow(writer, processed.left, processed.right);

      pendingTail = {
        index: segmentIndex,
        frameCount: processed.frameCount,
        durationSec: processed.durationSec,
        requestedPanStart: seg.panStart,
        requestedPanEnd: seg.panEnd,
        effectivePanStart: processed.effectivePanStart,
        effectivePanEnd: processed.effectivePanEnd,
        requestedPauseAfterMs: seg.pauseAfterMs,
      };
      segmentIndex += 1;
    }

    if (writer === null || pendingTail === null) {
      throw new AudioFormatError(
        "INVALID_AUDIO_PARAMS",
        "Cannot render binaural episode from empty segment list",
      );
    }

    const finalPauseMs = Number.isFinite(pendingTail.requestedPauseAfterMs)
      ? Math.max(0, pendingTail.requestedPauseAfterMs)
      : 0;
    await writePauseMsWithCues(writer, finalPauseMs);
    scheduledMeta.push({
      ...pendingTail,
      effectivePauseAfterMs: finalPauseMs,
      crossEarGuardApplied: false,
    });

    // Smoothly finish any already-started trigger cue tails extending slightly beyond finalPauseMs.
    // When capped by MAX_TRIGGER_TAIL_FLUSH_SEC, apply a smooth 20ms cosine fade-out to zero to prevent clicks.
    if (activeCues.length > 0) {
      let maxActiveTailEnd = currentOutputFrame;
      for (const cue of activeCues) {
        if (cue.startFrame <= currentOutputFrame && cue.endFrame > maxActiveTailEnd) {
          maxActiveTailEnd = cue.endFrame;
        }
      }
      const rawTailFrames = Math.max(0, maxActiveTailEnd - currentOutputFrame);
      const maxFlushFrames = Math.round(
        MAX_TRIGGER_TAIL_FLUSH_SEC * writer.sampleRate,
      );
      const tailFrames = Math.min(maxFlushFrames, rawTailFrames);
      const truncated = rawTailFrames > tailFrames;
      if (tailFrames > 0) {
        const truncationFadeFrames = truncated
          ? Math.min(
              tailFrames,
              Math.max(
                2,
                Math.round(
                  (TRIGGER_TAIL_TRUNCATION_FADE_MS / 1000) * writer.sampleRate,
                ),
              ),
            )
          : 0;
        await writeSilenceFramesWithCues(
          writer,
          tailFrames,
          truncationFadeFrames,
        );
      }
    }

    const wav = await writer.finalize();
    writer = null;
    return {
      wav,
      playbackMode,
      segments: scheduledMeta,
      triggerStats: {
        renderedCount: renderedTriggerCount,
        skippedMissingCount: skippedMissingTriggerCount,
        warnings: triggerWarnings,
      },
    };
  } catch (error) {
    if (writer !== null) {
      await writer.abort();
    }
    throw error;
  }
}

/**
 * Inspects a decoded TTS segment for non-silent RMS, absence of severe clipping,
 * and duration / spoken-character rate sanity (reusable by PR2c per-segment QA).
 */
export function inspectSegmentAudio(
  audio:
    | ParsedPcmAudio
    | { readonly samples: Float32Array; readonly sampleRate: number },
  options: SegmentAudioInspectOptions = {},
): SegmentAudioInspection {
  const { samples, sampleRate } = extractMonoAndRate(audio);
  const minDurationSec = options.minDurationSec ?? 0.25;
  const maxDurationSec = options.maxDurationSec ?? 120;
  const minRmsDbfs = options.minRmsDbfs ?? -50;
  const maxClippingRatio = options.maxClippingRatio ?? 0.002;
  const clipSampleThreshold = options.clipSampleThreshold ?? 0.999;
  const minCharsPerSec = options.minCharsPerSec ?? 1.0;
  const maxCharsPerSec = options.maxCharsPerSec ?? 10.0;

  const frameCount = samples.length;
  const durationSec = frameCount / sampleRate;

  let sumSq = 0;
  let peak = 0;
  let clippedSamples = 0;

  for (let i = 0; i < frameCount; i += 1) {
    const abs = Math.abs(samples[i] ?? 0);
    sumSq += abs * abs;
    if (abs > peak) {
      peak = abs;
    }
    if (abs >= clipSampleThreshold) {
      clippedSamples += 1;
    }
  }

  const rms = frameCount > 0 ? Math.sqrt(sumSq / frameCount) : 0;
  const rmsDbfs = linearToDbfs(rms);
  const peakDbfs = linearToDbfs(peak);
  const clippingRatio = frameCount > 0 ? clippedSamples / frameCount : 0;

  const trimmed = trimGentleEdgeSilence(samples, sampleRate, {
    maxEdgeSilenceMs: 0,
  });
  const activeDurationSec = trimmed.hasActiveAudio
    ? trimmed.samples.length / sampleRate
    : 0;

  const issues: SegmentAudioIssueCode[] = [];
  if (durationSec < minDurationSec || activeDurationSec < minDurationSec * 0.5) {
    issues.push("TOO_SHORT");
  }
  if (durationSec > maxDurationSec) {
    issues.push("TOO_LONG");
  }
  if (!trimmed.hasActiveAudio || rmsDbfs < minRmsDbfs) {
    issues.push("SILENT_OR_LOW_RMS");
  }
  if (clippingRatio > maxClippingRatio) {
    issues.push("EXCESSIVE_CLIPPING");
  }

  let charsPerSec: number | null = null;
  if (
    options.expectedCharCount !== undefined &&
    Number.isFinite(options.expectedCharCount) &&
    options.expectedCharCount > 0
  ) {
    charsPerSec =
      activeDurationSec > 0
        ? options.expectedCharCount / activeDurationSec
        : Infinity;
    if (charsPerSec < minCharsPerSec || charsPerSec > maxCharsPerSec) {
      issues.push("ABNORMAL_SPEECH_RATE");
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    sampleRate,
    frameCount,
    durationSec,
    activeDurationSec,
    rms,
    rmsDbfs,
    peak,
    peakDbfs,
    clippedSamples,
    clippingRatio,
    charsPerSec,
  };
}
