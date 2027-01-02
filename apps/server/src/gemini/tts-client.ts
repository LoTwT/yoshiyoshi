import { isDesignedVoiceId, type AnyVoiceId } from "@yoshiyoshi/shared";
import {
  inspectSegmentAudio,
  type SegmentAudioInspectOptions,
  type SegmentAudioInspection,
  type SegmentAudioIssueCode,
} from "../audio/binaural-dsp.ts";
import { AsyncSemaphore } from "../audio/mixer.ts";
import type { ParsedPcmAudio } from "../audio/wav.ts";
import {
  GEMINI_TTS_MODEL,
  GEMINI_V1BETA_BASE_URL,
  GeminiContractError,
  PROTOBUF_INT32_MAX,
  TTS_RATE_CONFIG,
  buildGeminiAuthHeaders,
  buildTtsRequestBody,
  classifyGeminiError,
  extractTtsAudioParts,
  redactPotentialApiKeys,
  type ExtractedTtsAudio,
} from "./contract.ts";
import { countEffectiveJapaneseChars } from "./script-planner.ts";
import { buildCustomVoiceTtsRequestBody } from "./voice-design.ts";

export const DEFAULT_TTS_TEMPERATURE = 0.2;
export const DEFAULT_MAX_SEGMENT_QA_RETRIES = 2;

export type TtsSegmentQaFailureReason = SegmentAudioIssueCode | "MAX_TOKENS";

export class GeminiTtsQaError extends Error {
  readonly code = "TTS_SEGMENT_QA_FAILED" as const;
  readonly reasons: readonly TtsSegmentQaFailureReason[];
  readonly attempts: number;
  readonly inspection: SegmentAudioInspection | null;

  constructor(params: {
    readonly message: string;
    readonly reasons: readonly TtsSegmentQaFailureReason[];
    readonly attempts: number;
    readonly inspection?: SegmentAudioInspection | null;
    readonly redactSecret?: string;
    readonly cause?: unknown;
  }) {
    super(redactPotentialApiKeys(params.message, params.redactSecret), {
      cause: params.cause,
    });
    this.name = "GeminiTtsQaError";
    this.reasons = params.reasons;
    this.attempts = params.attempts;
    this.inspection = params.inspection ?? null;
  }
}

/**
 * Derives a deterministic positive 32-bit signed integer seed in `[1, 2_147_483_647]`
 * from `(episodeId, voice)` (and optional `qaRetryAttempt` offset so QA retries vary prosody)
 * using 32-bit FNV-1a hashing.
 */
export function deriveEpisodeTtsSeed(
  episodeId: string,
  voice: AnyVoiceId,
  qaRetryAttempt = 0,
  seedSalt?: string,
): number {
  const baseKey = seedSalt
    ? `${episodeId}:${voice}:${seedSalt}`
    : `${episodeId}:${voice}`;
  const key =
    qaRetryAttempt > 0 ? `${baseKey}:qa_retry_${qaRetryAttempt}` : baseKey;
  const bytes = Buffer.from(key, "utf8");
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const positiveInt32 = hash & PROTOBUF_INT32_MAX;
  return positiveInt32 === 0 ? 1 : positiveInt32;
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Aborted", "AbortError");
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toAbortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(toAbortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ProactiveTokenBucketOptions {
  readonly burstCapacity?: number;
  readonly refillIntervalMs?: number;
  readonly maxConcurrentRequests?: number;
  readonly nowFn?: () => number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Global proactive token-bucket rate limiter + concurrency gate for `gemini-3.8-flash-tts`:
 * - `burstCapacity`: default `4` tokens;
 * - `refillIntervalMs`: default `3000ms` (`20 RPM`);
 * - `maxConcurrentRequests`: default `2` concurrent in-flight HTTP calls.
 */
export class ProactiveTokenBucket {
  readonly burstCapacity: number;
  readonly refillIntervalMs: number;
  private readonly semaphore: AsyncSemaphore;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  private tokens: number;
  private lastRefillMs: number;
  private reservationChain: Promise<void> = Promise.resolve();

  constructor(options: ProactiveTokenBucketOptions = {}) {
    this.burstCapacity = options.burstCapacity ?? TTS_RATE_CONFIG.burstCapacity;
    this.refillIntervalMs =
      options.refillIntervalMs ?? TTS_RATE_CONFIG.refillIntervalMs;
    if (this.burstCapacity < 1 || !Number.isFinite(this.burstCapacity)) {
      throw new RangeError(`Invalid burstCapacity: ${String(this.burstCapacity)}`);
    }
    if (this.refillIntervalMs < 0 || !Number.isFinite(this.refillIntervalMs)) {
      throw new RangeError(
        `Invalid refillIntervalMs: ${String(this.refillIntervalMs)}`,
      );
    }

    this.semaphore = new AsyncSemaphore(
      options.maxConcurrentRequests ?? TTS_RATE_CONFIG.maxConcurrentRequests,
    );
    this.nowFn = options.nowFn ?? Date.now;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.tokens = this.burstCapacity;
    this.lastRefillMs = this.nowFn();
  }

  get activeCount(): number {
    return this.semaphore.activeCount;
  }

  get availableTokens(): number {
    this.refillTokens();
    return this.tokens;
  }

  private refillTokens(): void {
    const now = this.nowFn();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    if (elapsed > 0) {
      if (this.refillIntervalMs === 0) {
        this.tokens = this.burstCapacity;
      } else {
        this.tokens = Math.min(
          this.burstCapacity,
          this.tokens + elapsed / this.refillIntervalMs,
        );
      }
      this.lastRefillMs = now;
    }
  }

  get pendingCount(): number {
    return this.semaphore.pendingCount;
  }

  private consumeOneToken(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal));
    }

    let cancelled = false;

    return new Promise<void>((resolve, reject) => {
      const onEarlyAbort = (): void => {
        if (cancelled) return;
        cancelled = true;
        reject(toAbortError(signal!));
      };

      signal?.addEventListener("abort", onEarlyAbort, { once: true });

      const step = this.reservationChain.then(async () => {
        if (cancelled || signal?.aborted) {
          signal?.removeEventListener("abort", onEarlyAbort);
          if (!cancelled && signal?.aborted) {
            cancelled = true;
            reject(toAbortError(signal));
          }
          return;
        }

        this.refillTokens();
        if (this.tokens >= 1) {
          this.tokens -= 1;
          signal?.removeEventListener("abort", onEarlyAbort);
          resolve();
          return;
        }

        const deficit = 1 - this.tokens;
        const waitMs = Math.ceil(deficit * this.refillIntervalMs);
        try {
          await this.sleepFn(waitMs, signal);
        } catch (sleepError) {
          signal?.removeEventListener("abort", onEarlyAbort);
          if (!cancelled) {
            cancelled = true;
            reject(sleepError);
          }
          return;
        }

        if (cancelled || signal?.aborted) {
          signal?.removeEventListener("abort", onEarlyAbort);
          if (!cancelled && signal?.aborted) {
            cancelled = true;
            reject(toAbortError(signal));
          }
          return;
        }

        this.refillTokens();
        this.tokens = Math.max(0, this.tokens - 1);
        signal?.removeEventListener("abort", onEarlyAbort);
        resolve();
      });

      // Keep the reservation queue alive even if an individual caller aborts.
      this.reservationChain = step.catch(() => undefined);
    });
  }

  async acquireSlot(signal?: AbortSignal): Promise<() => void> {
    const releaseSemaphore = await this.semaphore.acquire(signal);
    try {
      await this.consumeOneToken(signal);
      return releaseSemaphore;
    } catch (error) {
      releaseSemaphore();
      throw error;
    }
  }
}

export interface SynthesizeSegmentInput {
  readonly episodeId: string;
  readonly segmentIndex: number;
  readonly text: string;
  readonly voice: AnyVoiceId;
  readonly style: string;
  /** Optional per-regeneration salt so re-synthesizing a segment samples a fresh seed. */
  readonly seedSalt?: string;
  /** Optional per-request BYOK Gemini API key override; bypasses hosted ProactiveTokenBucket. */
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
}

export interface SynthesizeSegmentResult {
  readonly extracted: ExtractedTtsAudio;
  readonly parsedAudio: ParsedPcmAudio;
  readonly inspection: SegmentAudioInspection;
  readonly seed: number;
  readonly qaAttempts: number;
}

export interface GeminiTtsClientOptions {
  readonly apiKey: string | (() => string);
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly rateLimiter?: ProactiveTokenBucket;
  readonly temperature?: number;
  readonly perSegmentTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly maxQaRetries?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly qaOptions?: SegmentAudioInspectOptions;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomFn?: () => number;
}

function countInlinePauseTags(text: string): number {
  const matches = text.match(/<(?:short pause|sigh|breath)>/g);
  return matches ? matches.length : 0;
}

export class GeminiTtsClient {
  private readonly resolveApiKey: () => string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  readonly rateLimiter: ProactiveTokenBucket;
  private readonly temperature: number;
  private readonly perSegmentTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxQaRetries: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly qaOptions: SegmentAudioInspectOptions;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(options: GeminiTtsClientOptions) {
    this.resolveApiKey =
      typeof options.apiKey === "function"
        ? options.apiKey
        : () => options.apiKey as string;
    this.baseUrl = (options.baseUrl ?? GEMINI_V1BETA_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.rateLimiter =
      options.rateLimiter ??
      new ProactiveTokenBucket({
        sleepFn: this.sleepFn,
      });
    this.temperature = options.temperature ?? DEFAULT_TTS_TEMPERATURE;
    this.perSegmentTimeoutMs =
      options.perSegmentTimeoutMs ?? TTS_RATE_CONFIG.perSegmentTimeoutMs;
    this.maxRetries = options.maxRetries ?? TTS_RATE_CONFIG.maxRetries;
    this.maxQaRetries = options.maxQaRetries ?? DEFAULT_MAX_SEGMENT_QA_RETRIES;
    this.initialBackoffMs =
      options.initialBackoffMs ?? TTS_RATE_CONFIG.initialBackoffMs;
    this.maxBackoffMs = options.maxBackoffMs ?? TTS_RATE_CONFIG.maxBackoffMs;
    this.qaOptions = options.qaOptions ?? {};
    this.randomFn = options.randomFn ?? Math.random;
  }

  async synthesizeSegment(
    input: SynthesizeSegmentInput,
  ): Promise<SynthesizeSegmentResult> {
    const effectiveChars = countEffectiveJapaneseChars(input.text);
    const inlineTagCount = countInlinePauseTags(input.text);
    const totalQaBudget = 1 + this.maxQaRetries;

    for (let qaAttempt = 0; qaAttempt < totalQaBudget; qaAttempt += 1) {
      const seed = deriveEpisodeTtsSeed(
        input.episodeId,
        input.voice,
        qaAttempt,
        input.seedSalt,
      );
      const requestBody = isDesignedVoiceId(input.voice)
        ? buildCustomVoiceTtsRequestBody({
            text: input.text,
            voiceId: input.voice,
            style: input.style,
            temperature: this.temperature,
            seed,
          })
        : buildTtsRequestBody({
            text: input.text,
            voiceName: input.voice,
            style: input.style,
            temperature: this.temperature,
            seed,
          });

      let extracted: ExtractedTtsAudio;
      try {
        extracted = await this.executeTtsHttpWithRetry(
          requestBody,
          input.signal,
          input.apiKey,
        );
      } catch (error) {
        if (
          error instanceof GeminiContractError &&
          error.finishReason === "MAX_TOKENS"
        ) {
          if (qaAttempt + 1 < totalQaBudget) {
            continue;
          }
          throw new GeminiTtsQaError({
            message: `Segment ${input.segmentIndex} truncated with finishReason=MAX_TOKENS after ${qaAttempt + 1} QA attempt(s)`,
            reasons: ["MAX_TOKENS"],
            attempts: qaAttempt + 1,
            redactSecret: input.apiKey,
            cause: error,
          });
        }
        throw error;
      }

      if (extracted.bitsPerSample !== 16) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Unsupported TTS PCM bit depth: ${extracted.bitsPerSample}`,
          retryable: false,
          refundQuota: true,
        });
      }

      const parsedAudio: ParsedPcmAudio = {
        sampleRate: extracted.sampleRate,
        channels: extracted.numChannels,
        bitsPerSample: 16,
        frameCount: extracted.sampleCount,
        durationSec: extracted.durationSec,
        pcmS16Le: extracted.pcmBuffer,
      };

      const inspection = this.inspectDecodedSegment(
        parsedAudio,
        effectiveChars,
        inlineTagCount,
      );

      if (inspection.ok) {
        return {
          extracted,
          parsedAudio,
          inspection,
          seed,
          qaAttempts: qaAttempt + 1,
        };
      }

      if (qaAttempt + 1 >= totalQaBudget) {
        throw new GeminiTtsQaError({
          message: `Segment ${input.segmentIndex} failed audio QA (${inspection.issues.join(", ")}) after ${qaAttempt + 1} attempt(s)`,
          reasons: inspection.issues,
          attempts: qaAttempt + 1,
          inspection,
        });
      }
    }

    throw new GeminiTtsQaError({
      message: `Segment ${input.segmentIndex} exhausted QA retry budget`,
      reasons: [],
      attempts: totalQaBudget,
    });
  }

  private inspectDecodedSegment(
    parsedAudio: ParsedPcmAudio,
    effectiveChars: number,
    inlineTagCount: number,
  ): SegmentAudioInspection {
    // Allow natural slower overall cadence when segments contain intentional <short pause> / <sigh>
    // or very short bedtime closing phrases (< 30 chars).
    const defaultMinRate =
      inlineTagCount > 0 || effectiveChars < 30
        ? Math.min(1.2, TTS_RATE_CONFIG.qaCharsPerSec.min)
        : TTS_RATE_CONFIG.qaCharsPerSec.min;
    const defaultMaxRate =
      effectiveChars < 30
        ? Math.max(8.0, TTS_RATE_CONFIG.qaCharsPerSec.max)
        : TTS_RATE_CONFIG.qaCharsPerSec.max;

    return inspectSegmentAudio(parsedAudio, {
      minDurationSec: this.qaOptions.minDurationSec ?? 0.35,
      maxDurationSec: this.qaOptions.maxDurationSec ?? 120,
      minRmsDbfs: this.qaOptions.minRmsDbfs ?? -50,
      maxClippingRatio: this.qaOptions.maxClippingRatio ?? 0.002,
      clipSampleThreshold: this.qaOptions.clipSampleThreshold ?? 0.999,
      expectedCharCount:
        this.qaOptions.expectedCharCount ??
        (effectiveChars > 0 ? effectiveChars : undefined),
      minCharsPerSec: this.qaOptions.minCharsPerSec ?? defaultMinRate,
      maxCharsPerSec: this.qaOptions.maxCharsPerSec ?? defaultMaxRate,
    });
  }

  private async executeTtsHttpWithRetry(
    requestBody: unknown,
    callerSignal?: AbortSignal,
    apiKeyOverride?: string,
  ): Promise<ExtractedTtsAudio> {
    const isByok =
      typeof apiKeyOverride === "string" && apiKeyOverride.trim().length > 0;
    const apiKey = isByok ? apiKeyOverride.trim() : this.resolveApiKey();
    const headers = buildGeminiAuthHeaders(apiKey);
    const url = `${this.baseUrl}/models/${GEMINI_TTS_MODEL}:generateContent`;

    for (let transportAttempt = 0; ; transportAttempt += 1) {
      if (callerSignal?.aborted) {
        throw classifyGeminiError({
          cause:
            callerSignal.reason instanceof Error
              ? callerSignal.reason
              : new DOMException("Operation aborted", "AbortError"),
          redactSecret: apiKey,
        });
      }

      // BYOK requests bypass the hosted 20 RPM ProactiveTokenBucket so BYOK users never throttle hosted traffic.
      const releaseSlot = isByok
        ? null
        : await this.rateLimiter.acquireSlot(callerSignal);
      const timeoutController = new AbortController();
      let timedOutBySegmentTimer = false;
      const timer = setTimeout(() => {
        timedOutBySegmentTimer = true;
        timeoutController.abort(
          new DOMException("TTS segment synthesis timed out", "TimeoutError"),
        );
      }, this.perSegmentTimeoutMs);
      timer.unref?.();

      const onCallerAbort = (): void => {
        timeoutController.abort(callerSignal?.reason);
      };
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

      let classifiedError: GeminiContractError | null = null;

      try {
        const response = await this.fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          signal: timeoutController.signal,
        });

        const rawText = await response.text();
        let parsedBody: unknown;
        try {
          parsedBody =
            rawText.length > 0 ? (JSON.parse(rawText) as unknown) : {};
        } catch {
          parsedBody = {
            rawPreview: redactPotentialApiKeys(rawText.slice(0, 400), apiKey),
          };
        }

        return extractTtsAudioParts(parsedBody, {
          httpStatus: response.status,
          headers: response.headers,
          redactSecret: apiKey,
        });
      } catch (rawError) {
        if (callerSignal?.aborted && !timedOutBySegmentTimer) {
          throw classifyGeminiError({
            cause:
              callerSignal.reason instanceof Error
                ? callerSignal.reason
                : rawError,
            redactSecret: apiKey,
          });
        }

        classifiedError = classifyGeminiError({
          cause: rawError,
          redactSecret: apiKey,
        });

        if (!classifiedError.retryable || transportAttempt >= this.maxRetries) {
          throw classifiedError;
        }
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCallerAbort);
        releaseSlot?.();
      }

      const delayMs = this.computeBackoffMs(
        transportAttempt,
        classifiedError.retryAfterMs,
      );
      await this.sleepFn(delayMs, callerSignal);
    }
  }

  private computeBackoffMs(
    attempt: number,
    retryAfterMs: number | null,
  ): number {
    if (retryAfterMs !== null && retryAfterMs > 0) {
      return retryAfterMs;
    }
    const exp = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs *
        Math.pow(TTS_RATE_CONFIG.backoffMultiplier, attempt),
    );
    const jitterSpan = exp * TTS_RATE_CONFIG.jitterRatio;
    const jitterOffset = (this.randomFn() * 2 - 1) * jitterSpan;
    return Math.max(1, Math.round(exp + jitterOffset));
  }
}
