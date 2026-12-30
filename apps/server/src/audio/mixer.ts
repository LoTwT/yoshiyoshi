import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import {
  gainStepToLinear,
  isAmbientId,
  isGainStep,
  parseGainStepParam,
  type AmbientId,
  type AmbientTrackId,
  type GainStep,
} from "@yoshiyoshi/shared";
import {
  DEFAULT_FFMPEG_TIMEOUT_MS,
  FfmpegMasterError,
  resolveRemainingSubprocessTimeoutMs,
  runSubprocess,
} from "./ffmpeg-master.ts";

export const DEFAULT_MIX_CACHE_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB
export const DEFAULT_MIX_MAX_CONCURRENCY = 2;
export const DEFAULT_MIX_TAIL_FADE_SEC = 1.5;

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type AudioMixerErrorCode =
  | "INVALID_EPISODE_ID"
  | "INVALID_AMBIENT"
  | "INVALID_GAIN_STEP"
  | "VOICE_NOT_FOUND"
  | "AMBIENT_NOT_FOUND"
  | "FORBIDDEN_AMBIENT_FORMAT"
  | "INVALID_CONFIG"
  | "MIX_RENDER_FAILED";

export class AudioMixerError extends Error {
  readonly code: AudioMixerErrorCode;

  constructor(
    code: AudioMixerErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "AudioMixerError";
    this.code = code;
  }
}

export interface MixRenderJobParams {
  readonly episodeId: string;
  readonly voiceMp3Path: string;
  readonly ambient: AmbientTrackId;
  readonly ambientTrackPath: string;
  readonly gainStep: Exclude<GainStep, 0>;
  readonly linearGain: number;
  readonly outputTempMp3Path: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type MixRenderExecutor = (params: MixRenderJobParams) => Promise<void>;

export interface AudioMixerOptions {
  readonly cacheDir: string;
  /** Directory containing `<ambient>.mp3` or `<ambient>.m4a` loops (never `.ogg`). */
  readonly ambientDir?: string;
  /** Optional custom resolver overriding `ambientDir` lookup. */
  readonly resolveAmbientTrackPath?: (
    ambient: AmbientTrackId,
  ) => Promise<string> | string;
  /** Maximum disk bytes retained in `cacheDir` before LRU eviction. Defaults to `500 MiB`. */
  readonly maxCacheBytes?: number;
  /** Global concurrent `ffmpeg` mix semaphore limit. Defaults to `2`. */
  readonly maxConcurrency?: number;
  readonly ffmpegBinary?: string;
  readonly ffprobeBinary?: string;
  readonly timeoutMs?: number;
  readonly tailFadeSec?: number;
  /** Optional injectable renderer for deterministic concurrency tests; defaults to real `ffmpeg`. */
  readonly renderMix?: MixRenderExecutor;
}

export interface AcquiredVoiceAudio {
  readonly filePath: string;
  readonly cleanup?: () => Promise<void>;
}

export type VoiceAudioProvider = (
  signal?: AbortSignal,
) => Promise<AcquiredVoiceAudio | null>;

export interface MixEpisodeAudioRequest {
  readonly episodeId: string;
  readonly voiceMp3Path?: string;
  /**
   * Lazy voice file provider (e.g. R2 object downloader):
   * - Not invoked when a non-passthrough mix hits the 500 MiB LRU disk cache;
   * - Invoked once per coalesced single-flight render under the flight's own `AbortSignal`
   *   and cleaned up in the coalesced job's `finally` block.
   */
  readonly acquireVoiceMp3?: VoiceAudioProvider;
  readonly ambient: unknown;
  readonly gainStep: unknown;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ValidatedMixSelection {
  readonly episodeId: string;
  readonly ambient: AmbientId;
  readonly gainStep: GainStep;
}

export interface MixEpisodeAudioResult {
  readonly filePath: string;
  readonly passthrough: boolean;
  readonly cacheHit: boolean;
  readonly cacheKey: string | null;
  readonly sizeBytes: number;
  /** Present when `passthrough === true` acquired a temporary file that the caller must release after streaming. */
  readonly cleanup?: () => Promise<void>;
}

export interface MixCacheStats {
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly inFlightCount: number;
  readonly activeMixCount: number;
}

interface CachedMixEntry {
  readonly key: string;
  readonly episodeId: string;
  readonly filePath: string;
  readonly sizeBytes: number;
}

interface InFlightMixState {
  readonly episodeId: string;
  readonly promise: Promise<MixEpisodeAudioResult>;
  readonly controller: AbortController;
  waiters: number;
}

interface SemaphoreWaiter {
  readonly grant: () => void;
}

function toSemaphoreAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Aborted", "AbortError");
}

/**
 * FIFO semaphore bounding concurrent heavy jobs with `AbortSignal` queue cancellation.
 */
export class AsyncSemaphore {
  readonly capacity: number;
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new AudioMixerError(
        "INVALID_CONFIG",
        `Invalid semaphore capacity: ${String(capacity)}`,
      );
    }
    this.capacity = capacity;
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  private createReleaseCallback(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next !== undefined) {
        next.grant();
      } else {
        this.active -= 1;
      }
    };
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(toSemaphoreAbortError(signal));
    }

    if (this.active < this.capacity) {
      this.active += 1;
      return Promise.resolve(this.createReleaseCallback());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        const idx = this.queue.indexOf(waiter);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        reject(toSemaphoreAbortError(signal!));
      };

      const waiter: SemaphoreWaiter = {
        grant: (): void => {
          if (settled) {
            const next = this.queue.shift();
            if (next !== undefined) {
              next.grant();
            } else {
              this.active -= 1;
            }
            return;
          }
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(this.createReleaseCallback());
        },
      };

      this.queue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function validateMixSelection(input: {
  readonly episodeId: unknown;
  readonly ambient: unknown;
  readonly gainStep: unknown;
}): ValidatedMixSelection {
  if (
    typeof input.episodeId !== "string" ||
    !SAFE_EPISODE_ID_PATTERN.test(input.episodeId)
  ) {
    throw new AudioMixerError(
      "INVALID_EPISODE_ID",
      `Invalid episodeId: ${JSON.stringify(input.episodeId)}`,
    );
  }

  if (!isAmbientId(input.ambient)) {
    throw new AudioMixerError(
      "INVALID_AMBIENT",
      `Invalid ambient: ${JSON.stringify(input.ambient)} (allowed: none | rain | fireplace | night_breeze)`,
    );
  }

  const parsedGainStep =
    typeof input.gainStep === "number"
      ? isGainStep(input.gainStep)
        ? input.gainStep
        : null
      : typeof input.gainStep === "string"
        ? parseGainStepParam(input.gainStep)
        : null;

  if (parsedGainStep === null) {
    throw new AudioMixerError(
      "INVALID_GAIN_STEP",
      `Invalid discrete gainStep: ${JSON.stringify(input.gainStep)} (allowed: 0 | 20 | 40 | 60 | 80)`,
    );
  }

  return {
    episodeId: input.episodeId,
    ambient: input.ambient,
    gainStep: parsedGainStep,
  };
}

function buildCacheKey(
  episodeId: string,
  ambient: AmbientTrackId,
  gainStep: Exclude<GainStep, 0>,
): string {
  return `${episodeId}--${ambient}--g${gainStep}`;
}

function parseCacheKeyFromFileName(
  fileName: string,
): { readonly key: string; readonly episodeId: string } | null {
  if (!fileName.endsWith(".mp3") || fileName.endsWith(".tmp.mp3")) {
    return null;
  }
  const stem = fileName.slice(0, -4);
  const match = /^([A-Za-z0-9_-]{1,128})--(rain|fireplace|night_breeze)--g(20|40|60|80)$/.exec(
    stem,
  );
  if (!match) {
    return null;
  }
  return {
    key: stem,
    episodeId: match[1]!,
  };
}

async function probeAudioDurationSec(
  ffprobeBinary: string,
  audioPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number> {
  const out = await runSubprocess(
    ffprobeBinary,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      "-i",
      audioPath,
    ],
    { timeoutMs, signal },
  );
  const parsed = Number(out.stdout.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AudioMixerError(
      "MIX_RENDER_FAILED",
      `ffprobe returned invalid audio duration (${JSON.stringify(out.stdout.trim())}) for ${audioPath}`,
    );
  }
  return parsed;
}

/**
 * Discrete `gainStep` pre-mix audio cache & renderer:
 * - Strict whitelist enforcement for `ambient` (`none | rain | fireplace | night_breeze`)
 *   and `gainStep` (`0 | 20 | 40 | 60 | 80`);
 * - Zero-re-encode direct passthrough when `ambient === "none"` or `gainStep === 0`;
 * - Single-flight request coalescing per `(episodeId, ambient, gainStep)` key;
 * - Global concurrency semaphore (default `2` concurrent `ffmpeg` mixes);
 * - Disk-backed LRU cache eviction (default `500 MiB` ceiling).
 */
export class AudioMixer {
  private readonly cacheDir: string;
  private readonly ambientDir: string | null;
  private readonly resolveAmbientTrackPathFn:
    | ((ambient: AmbientTrackId) => Promise<string> | string)
    | null;
  private readonly maxCacheBytes: number;
  private readonly semaphore: AsyncSemaphore;
  private readonly ffmpegBinary: string;
  private readonly ffprobeBinary: string;
  private readonly timeoutMs: number;
  private readonly tailFadeSec: number;
  private readonly renderMixExecutor: MixRenderExecutor;

  private readonly lruEntries = new Map<string, CachedMixEntry>();
  private readonly inFlight = new Map<string, InFlightMixState>();
  private readonly pinnedKeys = new Map<string, number>();
  private readonly unpinWaiters = new Map<string, Array<() => void>>();
  private readonly pendingDeletions = new Map<string, Promise<void>>();
  private totalCachedBytes = 0;
  private initPromise: Promise<void> | null = null;

  constructor(options: AudioMixerOptions) {
    this.cacheDir = path.resolve(options.cacheDir);
    this.ambientDir = options.ambientDir
      ? path.resolve(options.ambientDir)
      : null;
    this.resolveAmbientTrackPathFn = options.resolveAmbientTrackPath ?? null;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MIX_CACHE_MAX_BYTES;
    if (!Number.isInteger(this.maxCacheBytes) || this.maxCacheBytes <= 0) {
      throw new AudioMixerError(
        "INVALID_CONFIG",
        `Invalid maxCacheBytes: ${String(this.maxCacheBytes)}`,
      );
    }
    this.semaphore = new AsyncSemaphore(
      options.maxConcurrency ?? DEFAULT_MIX_MAX_CONCURRENCY,
    );
    this.ffmpegBinary = options.ffmpegBinary ?? "ffmpeg";
    this.ffprobeBinary = options.ffprobeBinary ?? "ffprobe";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
    this.tailFadeSec = options.tailFadeSec ?? DEFAULT_MIX_TAIL_FADE_SEC;
    if (!Number.isFinite(this.tailFadeSec) || this.tailFadeSec < 0) {
      throw new AudioMixerError(
        "INVALID_CONFIG",
        `Invalid tailFadeSec: ${String(this.tailFadeSec)}`,
      );
    }

    this.renderMixExecutor =
      options.renderMix ?? ((job) => this.renderWithFfmpeg(job));
  }

  getCacheStats(): MixCacheStats {
    return {
      entryCount: this.lruEntries.size,
      totalBytes: this.totalCachedBytes,
      maxBytes: this.maxCacheBytes,
      inFlightCount: this.inFlight.size,
      activeMixCount: this.semaphore.activeCount,
    };
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initPromise === null) {
      this.initPromise = this.initializeCacheFromDisk().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  private async initializeCacheFromDisk(): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true });
    const names = await readdir(this.cacheDir);
    const hydrated: Array<{
      readonly entry: CachedMixEntry;
      readonly mtimeMs: number;
    }> = [];

    for (const name of names) {
      const fullPath = path.join(this.cacheDir, name);
      if (name.endsWith(".tmp.mp3") && name.startsWith(".")) {
        await rm(fullPath, { force: true }).catch(() => undefined);
        continue;
      }

      const parsed = parseCacheKeyFromFileName(name);
      if (parsed === null) {
        continue;
      }

      const st = await stat(fullPath).catch(() => null);
      if (st === null || !st.isFile() || st.size <= 0) {
        continue;
      }
      hydrated.push({
        entry: {
          key: parsed.key,
          episodeId: parsed.episodeId,
          filePath: fullPath,
          sizeBytes: st.size,
        },
        mtimeMs: st.mtimeMs,
      });
    }

    hydrated.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of hydrated) {
      this.lruEntries.set(item.entry.key, item.entry);
      this.totalCachedBytes += item.entry.sizeBytes;
    }

    await this.evictIfNeeded();
  }

  private pinKey(key: string): void {
    this.pinnedKeys.set(key, (this.pinnedKeys.get(key) ?? 0) + 1);
  }

  private unpinKey(key: string): void {
    const next = (this.pinnedKeys.get(key) ?? 0) - 1;
    if (next <= 0) {
      this.pinnedKeys.delete(key);
      const waiters = this.unpinWaiters.get(key);
      if (waiters !== undefined) {
        this.unpinWaiters.delete(key);
        for (const notify of waiters) {
          notify();
        }
      }
    } else {
      this.pinnedKeys.set(key, next);
    }
  }

  private waitForUnpinned(key: string): Promise<void> {
    if ((this.pinnedKeys.get(key) ?? 0) <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const list = this.unpinWaiters.get(key);
      if (list !== undefined) {
        list.push(resolve);
      } else {
        this.unpinWaiters.set(key, [resolve]);
      }
    });
  }

  private touchEntry(entry: CachedMixEntry): void {
    this.lruEntries.delete(entry.key);
    this.lruEntries.set(entry.key, entry);
  }

  private removeEntryFromIndex(key: string): CachedMixEntry | null {
    const existing = this.lruEntries.get(key);
    if (!existing) {
      return null;
    }
    this.lruEntries.delete(key);
    this.totalCachedBytes = Math.max(
      0,
      this.totalCachedBytes - existing.sizeBytes,
    );
    return existing;
  }

  private scheduleEntryFileDeletion(entry: CachedMixEntry): Promise<void> {
    const prior = this.pendingDeletions.get(entry.key) ?? Promise.resolve();
    const task = prior
      .then(() => rm(entry.filePath, { force: true }))
      .catch(() => undefined)
      .finally(() => {
        if (this.pendingDeletions.get(entry.key) === task) {
          this.pendingDeletions.delete(entry.key);
        }
      });
    this.pendingDeletions.set(entry.key, task);
    return task;
  }

  private async evictIfNeeded(): Promise<void> {
    if (this.totalCachedBytes <= this.maxCacheBytes) {
      return;
    }
    const candidates: CachedMixEntry[] = [];
    for (const [key, entry] of this.lruEntries) {
      if (this.totalCachedBytes <= this.maxCacheBytes) {
        break;
      }
      if ((this.pinnedKeys.get(key) ?? 0) > 0) {
        continue;
      }
      this.removeEntryFromIndex(key);
      candidates.push(entry);
    }

    await Promise.all(
      candidates.map((entry) => this.scheduleEntryFileDeletion(entry)),
    );
  }

  private async tryReadCacheHit(
    cacheKey: string,
  ): Promise<MixEpisodeAudioResult | null> {
    const existing = this.lruEntries.get(cacheKey);
    if (!existing) {
      return null;
    }

    this.pinKey(cacheKey);
    try {
      const st = await stat(existing.filePath).catch(() => null);
      if (st === null || !st.isFile() || st.size <= 0) {
        if (this.lruEntries.get(cacheKey) === existing) {
          this.removeEntryFromIndex(cacheKey);
        }
        return null;
      }
      if (this.lruEntries.get(cacheKey) !== existing) {
        return null;
      }

      this.touchEntry(existing);
      const now = new Date();
      await utimes(existing.filePath, now, now).catch(() => undefined);
      if (this.lruEntries.get(cacheKey) !== existing) {
        return null;
      }

      return {
        filePath: existing.filePath,
        passthrough: false,
        cacheHit: true,
        cacheKey,
        sizeBytes: st.size,
      };
    } finally {
      this.unpinKey(cacheKey);
    }
  }

  private async resolveAmbientPath(ambient: AmbientTrackId): Promise<string> {
    let candidates: string[];
    if (this.resolveAmbientTrackPathFn !== null) {
      const resolved = await this.resolveAmbientTrackPathFn(ambient);
      candidates = [path.resolve(resolved)];
    } else if (this.ambientDir !== null) {
      candidates = [
        path.join(this.ambientDir, `${ambient}.mp3`),
        path.join(this.ambientDir, `${ambient}.m4a`),
      ];
    } else {
      throw new AudioMixerError(
        "AMBIENT_NOT_FOUND",
        `No ambientDir or resolveAmbientTrackPath configured for ambient=${ambient}`,
      );
    }

    for (const candidate of candidates) {
      if (candidate.toLowerCase().endsWith(".ogg")) {
        throw new AudioMixerError(
          "FORBIDDEN_AMBIENT_FORMAT",
          `Ambient asset format .ogg is strictly prohibited: ${candidate}`,
        );
      }
      const st = await stat(candidate).catch(() => null);
      if (st !== null && st.isFile() && st.size > 0) {
        return candidate;
      }
    }

    throw new AudioMixerError(
      "AMBIENT_NOT_FOUND",
      `Ambient audio loop not found for ${ambient} (checked: ${candidates.join(", ")})`,
    );
  }

  private async renderWithFfmpeg(job: MixRenderJobParams): Promise<void> {
    const deadlineMs = job.timeoutMs > 0 ? Date.now() + job.timeoutMs : null;
    try {
      const voiceDurationSec = await probeAudioDurationSec(
        this.ffprobeBinary,
        job.voiceMp3Path,
        resolveRemainingSubprocessTimeoutMs(
          deadlineMs,
          job.timeoutMs,
          this.ffprobeBinary,
        ),
        job.signal,
      );

      const fadeDurationSec =
        this.tailFadeSec > 0
          ? Math.min(
              this.tailFadeSec,
              Math.max(0.05, voiceDurationSec * 0.5),
            )
          : 0;
      const fadeStartSec = Math.max(0, voiceDurationSec - fadeDurationSec);

      const fadeChain =
        fadeDurationSec > 0
          ? `,afade=t=out:st=${fadeStartSec.toFixed(4)}:d=${fadeDurationSec.toFixed(4)}`
          : "";

      const filterComplex =
        `[0:a]aformat=sample_rates=44100:channel_layouts=stereo[vox];` +
        `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,` +
        `volume=${job.linearGain.toFixed(2)},` +
        `atrim=0:${voiceDurationSec.toFixed(4)},asetpts=PTS-STARTPTS[amb];` +
        `[vox][amb]amix=inputs=2:duration=first:dropout_transition=0:normalize=false` +
        `${fadeChain},alimiter=limit=-1.5dB:level=false[out]`;

      await runSubprocess(
        this.ffmpegBinary,
        [
          "-nostdin",
          "-hide_banner",
          "-y",
          "-i",
          job.voiceMp3Path,
          "-stream_loop",
          "-1",
          "-i",
          job.ambientTrackPath,
          "-filter_complex",
          filterComplex,
          "-map",
          "[out]",
          "-vn",
          "-sn",
          "-dn",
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
          job.outputTempMp3Path,
        ],
        {
          timeoutMs: resolveRemainingSubprocessTimeoutMs(
            deadlineMs,
            job.timeoutMs,
            this.ffmpegBinary,
          ),
          signal: job.signal,
        },
      );
    } catch (error) {
      if (error instanceof AudioMixerError) {
        throw error;
      }
      const message =
        error instanceof FfmpegMasterError || error instanceof Error
          ? error.message
          : String(error);
      throw new AudioMixerError(
        "MIX_RENDER_FAILED",
        `Failed to mix episode=${job.episodeId} ambient=${job.ambient} gainStep=${job.gainStep}: ${message}`,
        { cause: error },
      );
    }
  }

  async mix(request: MixEpisodeAudioRequest): Promise<MixEpisodeAudioResult> {
    const selection = validateMixSelection({
      episodeId: request.episodeId,
      ambient: request.ambient,
      gainStep: request.gainStep,
    });

    if (
      request.voiceMp3Path === undefined &&
      request.acquireVoiceMp3 === undefined
    ) {
      throw new AudioMixerError(
        "VOICE_NOT_FOUND",
        `Neither voiceMp3Path nor acquireVoiceMp3 provided for episode=${selection.episodeId}`,
      );
    }

    // Fast path: zero re-encoding when ambient is disabled or gainStep is 0
    if (selection.ambient === "none" || selection.gainStep === 0) {
      if (request.voiceMp3Path !== undefined) {
        const voiceStat = await stat(request.voiceMp3Path).catch(
          (cause: unknown) => {
            throw new AudioMixerError(
              "VOICE_NOT_FOUND",
              `Voice MP3 file does not exist: ${request.voiceMp3Path}`,
              { cause },
            );
          },
        );
        if (!voiceStat.isFile() || voiceStat.size <= 0) {
          throw new AudioMixerError(
            "VOICE_NOT_FOUND",
            `Voice MP3 file is empty or not a regular file: ${request.voiceMp3Path}`,
          );
        }
        return {
          filePath: request.voiceMp3Path,
          passthrough: true,
          cacheHit: false,
          cacheKey: null,
          sizeBytes: voiceStat.size,
        };
      }

      if (request.signal?.aborted) {
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          `Mix request aborted before start for episode=${selection.episodeId}`,
        );
      }

      const acquired = await request.acquireVoiceMp3!(request.signal);
      if (acquired === null) {
        throw new AudioMixerError(
          "VOICE_NOT_FOUND",
          `Voice MP3 object not found for episode=${selection.episodeId}`,
        );
      }
      const acquiredStat = await stat(acquired.filePath).catch(
        async (cause: unknown) => {
          await acquired.cleanup?.().catch(() => undefined);
          throw new AudioMixerError(
            "VOICE_NOT_FOUND",
            `Voice MP3 file does not exist: ${acquired.filePath}`,
            { cause },
          );
        },
      );
      if (!acquiredStat.isFile() || acquiredStat.size <= 0) {
        await acquired.cleanup?.().catch(() => undefined);
        throw new AudioMixerError(
          "VOICE_NOT_FOUND",
          `Voice MP3 file is empty or not a regular file: ${acquired.filePath}`,
        );
      }
      return {
        filePath: acquired.filePath,
        passthrough: true,
        cacheHit: false,
        cacheKey: null,
        sizeBytes: acquiredStat.size,
        ...(acquired.cleanup ? { cleanup: acquired.cleanup } : {}),
      };
    }

    if (request.voiceMp3Path !== undefined) {
      const voiceStat = await stat(request.voiceMp3Path).catch(
        (cause: unknown) => {
          throw new AudioMixerError(
            "VOICE_NOT_FOUND",
            `Voice MP3 file does not exist: ${request.voiceMp3Path}`,
            { cause },
          );
        },
      );
      if (!voiceStat.isFile() || voiceStat.size <= 0) {
        throw new AudioMixerError(
          "VOICE_NOT_FOUND",
          `Voice MP3 file is empty or not a regular file: ${request.voiceMp3Path}`,
        );
      }
    }

    await this.ensureInitialized();

    const ambientTrack: AmbientTrackId = selection.ambient;
    const nonZeroGain: Exclude<GainStep, 0> = selection.gainStep;
    const cacheKey = buildCacheKey(
      selection.episodeId,
      ambientTrack,
      nonZeroGain,
    );

    if (request.signal?.aborted) {
      throw new AudioMixerError(
        "MIX_RENDER_FAILED",
        `Mix request aborted before start for episode=${selection.episodeId}`,
      );
    }

    const hit = await this.tryReadCacheHit(cacheKey);
    if (hit !== null) {
      return hit;
    }

    // Single-flight coalescing: concurrent identical requests await the exact same job,
    // while isolating individual caller aborts and immediately evicting aborted flights.
    let flight = this.inFlight.get(cacheKey);
    if (flight === undefined || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const jobPromise = this.runCoalescedMixJob({
        cacheKey,
        episodeId: selection.episodeId,
        voiceMp3Path: request.voiceMp3Path,
        acquireVoiceMp3: request.acquireVoiceMp3,
        ambient: ambientTrack,
        gainStep: nonZeroGain,
        timeoutMs: request.timeoutMs ?? this.timeoutMs,
        signal: controller.signal,
      });
      const createdFlight: InFlightMixState = {
        episodeId: selection.episodeId,
        promise: jobPromise,
        controller,
        waiters: 0,
      };
      this.inFlight.set(cacheKey, createdFlight);
      void jobPromise
        .finally(() => {
          if (this.inFlight.get(cacheKey) === createdFlight) {
            this.inFlight.delete(cacheKey);
          }
        })
        .catch(() => undefined);
      flight = createdFlight;
    }

    return this.awaitInFlightWithCallerSignal(
      cacheKey,
      flight,
      selection.episodeId,
      request.signal,
    );
  }

  private async awaitInFlightWithCallerSignal(
    cacheKey: string,
    flight: InFlightMixState,
    episodeId: string,
    callerSignal?: AbortSignal,
  ): Promise<MixEpisodeAudioResult> {
    flight.waiters += 1;
    if (!callerSignal) {
      try {
        return await flight.promise;
      } finally {
        flight.waiters -= 1;
      }
    }

    let settled = false;
    return new Promise<MixEpisodeAudioResult>((resolve, reject) => {
      const onCallerAbort = (): void => {
        if (settled) return;
        settled = true;
        flight.waiters -= 1;
        if (flight.waiters <= 0) {
          flight.controller.abort();
          if (this.inFlight.get(cacheKey) === flight) {
            this.inFlight.delete(cacheKey);
          }
        }
        reject(
          new AudioMixerError(
            "MIX_RENDER_FAILED",
            `Mix request aborted for episode=${episodeId}`,
          ),
        );
      };

      if (callerSignal.aborted) {
        onCallerAbort();
        return;
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });

      flight.promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener("abort", onCallerAbort);
          flight.waiters -= 1;
          resolve(result);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener("abort", onCallerAbort);
          flight.waiters -= 1;
          reject(error);
        },
      );
    });
  }

  private async runCoalescedMixJob(params: {
    readonly cacheKey: string;
    readonly episodeId: string;
    readonly voiceMp3Path?: string;
    readonly acquireVoiceMp3?: VoiceAudioProvider;
    readonly ambient: AmbientTrackId;
    readonly gainStep: Exclude<GainStep, 0>;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<MixEpisodeAudioResult> {
    const ambientTrackPath = await this.resolveAmbientPath(params.ambient);
    const targetMp3Path = path.join(this.cacheDir, `${params.cacheKey}.mp3`);
    if (path.dirname(targetMp3Path) !== this.cacheDir) {
      throw new AudioMixerError(
        "INVALID_EPISODE_ID",
        `Unsafe cache target path for episodeId=${params.episodeId}`,
      );
    }

    const releaseSemaphore = await this.semaphore.acquire(params.signal);
    this.pinKey(params.cacheKey);
    const tempMp3Path = path.join(
      this.cacheDir,
      `.${params.cacheKey}.${randomUUID()}.tmp.mp3`,
    );
    let acquiredVoice: AcquiredVoiceAudio | null = null;

    try {
      const pendingDelete = this.pendingDeletions.get(params.cacheKey);
      if (pendingDelete !== undefined) {
        await pendingDelete;
      }

      if (params.signal?.aborted) {
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          `Mix job aborted before render for episode=${params.episodeId}`,
        );
      }

      const doubleCheckedHit = await this.tryReadCacheHit(params.cacheKey);
      if (doubleCheckedHit !== null) {
        return doubleCheckedHit;
      }

      let resolvedVoicePath: string;
      if (params.voiceMp3Path !== undefined) {
        resolvedVoicePath = params.voiceMp3Path;
      } else {
        acquiredVoice = await params.acquireVoiceMp3!(params.signal);
        if (acquiredVoice === null) {
          throw new AudioMixerError(
            "VOICE_NOT_FOUND",
            `Voice MP3 object not found for episode=${params.episodeId}`,
          );
        }
        const voiceStat = await stat(acquiredVoice.filePath).catch(
          (cause: unknown) => {
            throw new AudioMixerError(
              "VOICE_NOT_FOUND",
              `Acquired voice MP3 does not exist: ${acquiredVoice!.filePath}`,
              { cause },
            );
          },
        );
        if (!voiceStat.isFile() || voiceStat.size <= 0) {
          throw new AudioMixerError(
            "VOICE_NOT_FOUND",
            `Acquired voice MP3 is empty: ${acquiredVoice.filePath}`,
          );
        }
        resolvedVoicePath = acquiredVoice.filePath;
      }

      await this.renderMixExecutor({
        episodeId: params.episodeId,
        voiceMp3Path: resolvedVoicePath,
        ambient: params.ambient,
        ambientTrackPath,
        gainStep: params.gainStep,
        linearGain: gainStepToLinear(params.gainStep),
        outputTempMp3Path: tempMp3Path,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });

      if (params.signal?.aborted) {
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          `Mix job aborted before cache commit for episode=${params.episodeId}`,
        );
      }

      const outStat = await stat(tempMp3Path).catch((cause: unknown) => {
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          `Mixed temporary MP3 missing after render: ${tempMp3Path}`,
          { cause },
        );
      });
      if (!outStat.isFile() || outStat.size <= 0) {
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          "Mixed MP3 output is empty",
        );
      }

      if (params.signal?.aborted) {
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          `Mix job aborted before rename for episode=${params.episodeId}`,
        );
      }

      await rename(tempMp3Path, targetMp3Path);

      if (params.signal?.aborted) {
        await rm(targetMp3Path, { force: true }).catch(() => undefined);
        throw new AudioMixerError(
          "MIX_RENDER_FAILED",
          `Mix job aborted after rename for episode=${params.episodeId}`,
        );
      }

      this.removeEntryFromIndex(params.cacheKey);
      const entry: CachedMixEntry = {
        key: params.cacheKey,
        episodeId: params.episodeId,
        filePath: targetMp3Path,
        sizeBytes: outStat.size,
      };
      this.lruEntries.set(params.cacheKey, entry);
      this.totalCachedBytes += entry.sizeBytes;

      await this.evictIfNeeded();

      return {
        filePath: targetMp3Path,
        passthrough: false,
        cacheHit: false,
        cacheKey: params.cacheKey,
        sizeBytes: outStat.size,
      };
    } finally {
      if (acquiredVoice?.cleanup) {
        await acquiredVoice.cleanup().catch(() => undefined);
      }
      await rm(tempMp3Path, { force: true }).catch(() => undefined);
      this.unpinKey(params.cacheKey);
      releaseSemaphore();
    }
  }

  /**
   * Aborts and drains any in-flight mix renders for `episodeId`, then removes all
   * cached mixes belonging to that episode from index and disk.
   */
  async invalidateEpisode(episodeId: string): Promise<number> {
    if (!SAFE_EPISODE_ID_PATTERN.test(episodeId)) {
      throw new AudioMixerError(
        "INVALID_EPISODE_ID",
        `Invalid episodeId: ${JSON.stringify(episodeId)}`,
      );
    }
    await this.ensureInitialized();

    const inFlightToAwait: Array<Promise<MixEpisodeAudioResult>> = [];
    for (const [key, flight] of this.inFlight) {
      if (flight.episodeId === episodeId) {
        flight.controller.abort();
        this.inFlight.delete(key);
        inFlightToAwait.push(flight.promise);
      }
    }
    if (inFlightToAwait.length > 0) {
      await Promise.allSettled(inFlightToAwait);
    }

    const toDelete: CachedMixEntry[] = [];
    for (const [key, entry] of this.lruEntries) {
      if (entry.episodeId === episodeId) {
        this.removeEntryFromIndex(key);
        toDelete.push(entry);
      }
    }
    await Promise.all(
      toDelete.map(async (entry) => {
        await this.waitForUnpinned(entry.key);
        await this.scheduleEntryFileDeletion(entry);
      }),
    );
    return toDelete.length;
  }
}
