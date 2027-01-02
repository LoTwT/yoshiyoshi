import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  BINAURAL_PAN_BOUNDS,
  MAX_TRIGGER_OFFSET_MS,
  TRIGGER_GAIN_DB_BOUNDS,
  isTriggerId,
  type TriggerCue,
  type TriggerId,
} from "@yoshiyoshi/shared";
import {
  AudioFormatError,
  parseWavBuffer,
  pcmS16LeToMonoFloat32,
} from "./wav.ts";

export const DEFAULT_SOFT_CLIP_THRESHOLD = 0.85;
/** Hard file-size ceiling (4 MiB) enforced via `stat()` before `readFile()` to preserve bounded O(segment) heap. */
export const MAX_TRIGGER_FILE_BYTES = 4 * 1024 * 1024;
/** Hard decoded duration ceiling (10 seconds) for trigger clips. */
export const MAX_TRIGGER_DURATION_SEC = 10;

export type TriggerAssetErrorCode =
  | "INVALID_TRIGGER_ID"
  | "INVALID_TRIGGER_GAIN"
  | "INVALID_TRIGGER_CUE"
  | "PATH_TRAVERSAL";

export class TriggerAssetError extends Error {
  readonly code: TriggerAssetErrorCode;

  constructor(
    code: TriggerAssetErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "TriggerAssetError";
    this.code = code;
  }
}

export interface LoadedTriggerAsset {
  readonly triggerId: TriggerId;
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly durationSec: number;
}

export interface TriggerWarning {
  readonly code: "TRIGGER_ASSET_MISSING" | "TRIGGER_ASSET_CORRUPT";
  readonly triggerId: TriggerId;
  readonly message: string;
}

export interface TriggerAssetLoaderLike {
  loadMonoTrigger(triggerId: TriggerId): Promise<LoadedTriggerAsset | null>;
}

export interface FileTriggerAssetLoaderOptions {
  readonly triggersDir: string;
  readonly onWarning?: (warning: TriggerWarning) => void;
  readonly maxFileBytes?: number;
  readonly maxDurationSec?: number;
}

function clampToBounds(value: number, bounds: readonly [number, number]): number {
  const [min, max] = bounds;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Strictly validates a `TriggerCue` before binaural rendering:
 * - Rejects non-whitelisted `triggerId` (`INVALID_TRIGGER_ID`);
 * - Rejects out-of-bounds or non-finite `gainDb` (`INVALID_TRIGGER_GAIN`);
 * - Rejects negative/non-finite `offsetMs` or non-finite pan values (`INVALID_TRIGGER_CUE`);
 * - Clamps finite `panStart` / `panEnd` into `BINAURAL_PAN_BOUNDS` (`[-0.85, +0.85]`).
 */
export function validateTriggerCueStrict(cue: TriggerCue): TriggerCue {
  if (!cue || typeof cue !== "object") {
    throw new TriggerAssetError(
      "INVALID_TRIGGER_CUE",
      "Trigger cue must be an object",
    );
  }
  if (!isTriggerId(cue.triggerId)) {
    throw new TriggerAssetError(
      "INVALID_TRIGGER_ID",
      `Unsupported triggerId: ${String(cue.triggerId)}`,
    );
  }
  if (
    typeof cue.offsetMs !== "number" ||
    !Number.isFinite(cue.offsetMs) ||
    cue.offsetMs < 0 ||
    cue.offsetMs > MAX_TRIGGER_OFFSET_MS
  ) {
    throw new TriggerAssetError(
      "INVALID_TRIGGER_CUE",
      `Invalid trigger offsetMs: ${String(cue.offsetMs)} (expected finite in [0, ${MAX_TRIGGER_OFFSET_MS}])`,
    );
  }
  if (
    typeof cue.panStart !== "number" ||
    !Number.isFinite(cue.panStart) ||
    typeof cue.panEnd !== "number" ||
    !Number.isFinite(cue.panEnd)
  ) {
    throw new TriggerAssetError(
      "INVALID_TRIGGER_CUE",
      `Invalid trigger pan range: [${String(cue.panStart)}, ${String(cue.panEnd)}]`,
    );
  }
  const [minGainDb, maxGainDb] = TRIGGER_GAIN_DB_BOUNDS;
  if (
    typeof cue.gainDb !== "number" ||
    !Number.isFinite(cue.gainDb) ||
    cue.gainDb < minGainDb ||
    cue.gainDb > maxGainDb
  ) {
    throw new TriggerAssetError(
      "INVALID_TRIGGER_GAIN",
      `Trigger gainDb (${String(cue.gainDb)}) is outside allowed range [${minGainDb}, ${maxGainDb}] dB`,
    );
  }

  return {
    triggerId: cue.triggerId,
    offsetMs: cue.offsetMs,
    panStart: clampToBounds(cue.panStart, BINAURAL_PAN_BOUNDS),
    panEnd: clampToBounds(cue.panEnd, BINAURAL_PAN_BOUNDS),
    gainDb: cue.gainDb,
  };
}

/**
 * Resolves a whitelisted `<triggerId>.wav` path strictly inside `triggersDir`,
 * preventing any path traversal or unsupported extension access.
 */
export function resolveSafeTriggerWavPath(
  triggersDir: string,
  triggerId: TriggerId,
): string {
  if (!isTriggerId(triggerId)) {
    throw new TriggerAssetError(
      "INVALID_TRIGGER_ID",
      `Unsupported triggerId: ${String(triggerId)}`,
    );
  }
  const resolvedBase = path.resolve(triggersDir);
  const fileName = `${triggerId}.wav`;
  const candidate = path.resolve(resolvedBase, fileName);
  const relative = path.relative(resolvedBase, candidate);
  if (
    relative !== fileName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new TriggerAssetError(
      "PATH_TRAVERSAL",
      `Refusing trigger path outside triggersDir: ${candidate}`,
    );
  }
  return candidate;
}

/**
 * C1-smooth soft-clipper: exact linear pass-through for `|x| <= threshold`
 * (zero harmonic coloration on quiet whisper audio), smoothly saturating
 * via `tanh` toward `±1.0` above `threshold` to prevent digital clipping.
 */
export function softClipSample(
  sample: number,
  threshold: number = DEFAULT_SOFT_CLIP_THRESHOLD,
): number {
  const abs = Math.abs(sample);
  if (abs <= threshold) {
    return sample;
  }
  const headroom = 1 - threshold;
  if (headroom <= 0) {
    return Math.max(-1, Math.min(1, sample));
  }
  const excess = (abs - threshold) / headroom;
  const shaped = threshold + headroom * Math.tanh(excess);
  return sample < 0 ? -shaped : shaped;
}

export function applySoftClipStereo(
  left: Float32Array,
  right: Float32Array,
  threshold: number = DEFAULT_SOFT_CLIP_THRESHOLD,
): void {
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    left[i] = softClipSample(left[i] ?? 0, threshold);
    right[i] = softClipSample(right[i] ?? 0, threshold);
  }
}

function isFsNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as { readonly code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Whitelist-only, path-traversal-proof mono WAV trigger asset loader with
 * per-render caching and graceful missing/corrupt asset degradation.
 */
export class FileTriggerAssetLoader implements TriggerAssetLoaderLike {
  readonly triggersDir: string;
  readonly maxFileBytes: number;
  readonly maxDurationSec: number;
  private readonly onWarning: (warning: TriggerWarning) => void;
  private readonly cache = new Map<TriggerId, LoadedTriggerAsset | null>();

  constructor(options: FileTriggerAssetLoaderOptions) {
    this.triggersDir = path.resolve(options.triggersDir);
    this.maxFileBytes = options.maxFileBytes ?? MAX_TRIGGER_FILE_BYTES;
    this.maxDurationSec = options.maxDurationSec ?? MAX_TRIGGER_DURATION_SEC;
    this.onWarning =
      options.onWarning ??
      ((warning) => {
        console.warn(`[yoshiyoshi-triggers] ${warning.message}`);
      });
  }

  async loadMonoTrigger(
    triggerId: TriggerId,
  ): Promise<LoadedTriggerAsset | null> {
    if (!isTriggerId(triggerId)) {
      throw new TriggerAssetError(
        "INVALID_TRIGGER_ID",
        `Unsupported triggerId: ${String(triggerId)}`,
      );
    }

    if (this.cache.has(triggerId)) {
      return this.cache.get(triggerId) ?? null;
    }

    const candidatePath = resolveSafeTriggerWavPath(
      this.triggersDir,
      triggerId,
    );

    let baseReal: string;
    let fileReal: string;
    try {
      baseReal = await realpath(this.triggersDir);
      fileReal = await realpath(candidatePath);
    } catch (error) {
      if (isFsNotFoundError(error)) {
        this.emitAndCacheMissing(
          triggerId,
          `Trigger WAV asset missing for '${triggerId}' at ${candidatePath}; skipping cue`,
        );
        return null;
      }
      throw error;
    }

    const relReal = path.relative(baseReal, fileReal);
    if (
      relReal.length === 0 ||
      relReal.startsWith("..") ||
      path.isAbsolute(relReal)
    ) {
      throw new TriggerAssetError(
        "PATH_TRAVERSAL",
        `Trigger asset symlink resolves outside triggersDir: ${candidatePath}`,
      );
    }

    const fileStat = await stat(fileReal).catch((error: unknown) => {
      if (isFsNotFoundError(error)) {
        return null;
      }
      throw error;
    });
    if (!fileStat || !fileStat.isFile() || fileStat.size === 0) {
      this.emitAndCacheMissing(
        triggerId,
        `Trigger WAV asset is missing or empty for '${triggerId}' at ${candidatePath}; skipping cue`,
      );
      return null;
    }

    if (fileStat.size > this.maxFileBytes) {
      this.emitAndCacheCorrupt(
        triggerId,
        `Trigger WAV asset for '${triggerId}' exceeds max file size (${fileStat.size} > ${this.maxFileBytes} bytes); skipping cue`,
      );
      return null;
    }

    try {
      const bytes = await readFile(fileReal);
      const parsed = parseWavBuffer(bytes);
      if (parsed.durationSec > this.maxDurationSec) {
        this.emitAndCacheCorrupt(
          triggerId,
          `Trigger WAV asset for '${triggerId}' exceeds max duration (${parsed.durationSec.toFixed(2)}s > ${this.maxDurationSec}s); skipping cue`,
        );
        return null;
      }
      const samples = pcmS16LeToMonoFloat32(parsed);
      if (samples.length === 0) {
        this.emitAndCacheMissing(
          triggerId,
          `Trigger WAV asset has zero PCM frames for '${triggerId}'; skipping cue`,
        );
        return null;
      }
      const loaded: LoadedTriggerAsset = {
        triggerId,
        samples,
        sampleRate: parsed.sampleRate,
        durationSec: parsed.durationSec,
      };
      this.cache.set(triggerId, loaded);
      return loaded;
    } catch (error) {
      if (error instanceof AudioFormatError) {
        this.emitAndCacheCorrupt(
          triggerId,
          `Trigger WAV asset for '${triggerId}' failed WAV validation (${error.code}: ${error.message}); skipping cue`,
        );
        return null;
      }
      throw error;
    }
  }

  private emitAndCacheMissing(triggerId: TriggerId, message: string): void {
    this.cache.set(triggerId, null);
    this.onWarning({
      code: "TRIGGER_ASSET_MISSING",
      triggerId,
      message,
    });
  }

  private emitAndCacheCorrupt(triggerId: TriggerId, message: string): void {
    this.cache.set(triggerId, null);
    this.onWarning({
      code: "TRIGGER_ASSET_CORRUPT",
      triggerId,
      message,
    });
  }
}
