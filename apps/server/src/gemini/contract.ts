import {
  ALLOWED_INLINE_TAGS,
  isAllowedInlineTag,
  isVoiceId,
  type AllowedInlineTag,
  type DurationTier,
  type VoiceId,
} from "@yoshiyoshi/shared";

export { ALLOWED_INLINE_TAGS, isAllowedInlineTag, type AllowedInlineTag };

export const GEMINI_V1BETA_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta" as const;
export const GEMINI_TTS_MODEL = "gemini-3.8-flash-tts" as const;
export const GEMINI_FLASH_MODEL = "gemini-3.8-flash" as const;

export const PROTOBUF_INT32_MIN = -2_147_483_648 as const;
export const PROTOBUF_INT32_MAX = 2_147_483_647 as const;

export const TTS_AUDIO_FORMAT = {
  mimeType: "audio/wav",
  container: "wav",
  sampleRate: 24_000,
  numChannels: 1,
  bitsPerSample: 16,
  audioTokensPerSecond: 25,
} as const;

/**
 * Empirically calibrated rate-limiting, retry, segment-sizing, and per-tier timeout
 * parameters for PR2c `GeminiTtsClient` and `ScriptPlanner`.
 *
 * Note: `generativelanguage.googleapis.com/v1beta` omits `x-ratelimit-*` headers on
 * HTTP 200 responses, so proactive token-bucket pacing on the server is mandatory.
 */
export const TTS_RATE_CONFIG = {
  /** Proactive token-bucket steady refill rate (requests per minute). */
  refillRpm: 20,
  /** Minimum interval in ms per refilled token (60_000 / refillRpm). */
  refillIntervalMs: 3_000,
  /** Initial token-bucket burst capacity for cold-start episodes. */
  burstCapacity: 4,
  /** Maximum concurrent in-flight TTS requests across all active jobs. */
  maxConcurrentRequests: 2,
  /** Per-segment HTTP timeout for `gemini-3.8-flash-tts` (2.5x P95 of ~200-char segments). */
  perSegmentTimeoutMs: 30_000,
  /** Script planning HTTP timeout for `gemini-3.8-flash` structured JSON output. */
  scriptPlanTimeoutMs: 30_000,
  /** Retry budget for transient 429 / 5xx / timeout errors. */
  maxRetries: 3,
  initialBackoffMs: 1_500,
  maxBackoffMs: 30_000,
  backoffMultiplier: 2,
  jitterRatio: 0.2,
  /** Recommended Japanese effective character bounds per synthesized segment. */
  segmentJaChars: {
    min: 35,
    recommendedMin: 65,
    recommendedMax: 150,
    hardMax: 220,
  },
  /** Observed Japanese whisper cadence bounds (effective chars / second) for per-segment QA. */
  qaCharsPerSec: {
    min: 2.0,
    baseline: 3.85,
    max: 6.5,
  },
  /** End-to-end episode pipeline timeout budgets (ms) indexed by `DurationTier` minutes. */
  episodeTimeoutMsByTier: {
    1: 90_000,
    3: 180_000,
    5: 300_000,
    10: 540_000,
  } satisfies Readonly<Record<DurationTier, number>>,
  /** Honest UI estimated generation wait ranges (seconds) indexed by `DurationTier` minutes. */
  estimatedWaitSecByTier: {
    1: [15, 30],
    3: [35, 65],
    5: [60, 105],
    10: [120, 195],
  } satisfies Readonly<Record<DurationTier, readonly [number, number]>>,
} as const;

export interface BuildTtsRequestInput {
  readonly text: string;
  readonly voiceName: VoiceId;
  /** Server-locked delivery style; never includes `speaker` in single-speaker mode. */
  readonly style?: string;
  /** Optional sampling temperature in [0, 2]; `v1beta` verified `0.2` HTTP 200. */
  readonly temperature?: number;
  /** Optional best-effort deterministic integer seed; `v1beta` verified HTTP 200. */
  readonly seed?: number;
}

export interface GeminiTtsContentPart {
  readonly text: string;
  readonly speechMetadata?: {
    readonly style: string;
  };
}

export interface GeminiTtsRequestBody {
  readonly contents: readonly [
    {
      readonly role: "user";
      readonly parts: readonly [GeminiTtsContentPart];
    },
  ];
  readonly generationConfig: {
    readonly responseModalities: readonly ["AUDIO"];
    readonly temperature?: number;
    readonly seed?: number;
    readonly speechConfig: {
      readonly voiceConfig: {
        readonly prebuiltVoiceConfig: {
          readonly voiceName: VoiceId;
        };
      };
    };
  };
}

/**
 * Verified `gemini-3.8-flash` low-latency thinking modes.
 * `"MINIMAL"` is intentionally excluded because `v1beta` rejects it on `gemini-3.8-flash`
 * with `HTTP 400 INVALID_ARGUMENT`.
 */
export type ScriptPlanThinkingMode = "LOW" | "ZERO_BUDGET";

export interface BuildScriptPlanRequestInput {
  readonly prompt: string;
  readonly systemInstruction?: string;
  readonly pauseMinMs?: number;
  readonly pauseMaxMs?: number;
  readonly minSegments?: number;
  readonly maxSegments?: number;
  readonly temperature?: number;
  readonly thinkingMode?: ScriptPlanThinkingMode;
  readonly maxOutputTokens?: number;
}

export interface GeminiJsonSchemaProperty {
  readonly type: string;
  readonly description?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly items?: GeminiJsonSchemaObject;
}

export interface GeminiJsonSchemaObject {
  readonly type: "object";
  readonly properties: Readonly<
    Record<string, GeminiJsonSchemaProperty | GeminiJsonSchemaObject>
  >;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export interface GeminiScriptPlanRequestBody {
  readonly systemInstruction?: {
    readonly parts: readonly [{ readonly text: string }];
  };
  readonly contents: readonly [
    {
      readonly role: "user";
      readonly parts: readonly [{ readonly text: string }];
    },
  ];
  readonly generationConfig: {
    readonly temperature: number;
    readonly maxOutputTokens?: number;
    readonly responseMimeType: "application/json";
    readonly responseJsonSchema: GeminiJsonSchemaObject;
    readonly thinkingConfig:
      | { readonly thinkingLevel: "LOW" }
      | { readonly thinkingBudget: 0 };
  };
}

export type GeminiErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "SAFETY_BLOCKED"
  | "RATE_LIMITED"
  | "SERVER_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "INVALID_RESPONSE"
  | "CLIENT_ERROR";

export interface GeminiContractErrorOptions {
  readonly code: GeminiErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly refundQuota: boolean;
  readonly httpStatus?: number | null;
  readonly retryAfterMs?: number | null;
  readonly finishReason?: string | null;
  readonly upstreamStatus?: string | null;
  readonly redactSecret?: string;
  readonly cause?: unknown;
}

export class GeminiContractError extends Error {
  readonly code: GeminiErrorCode;
  readonly retryable: boolean;
  readonly refundQuota: boolean;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly finishReason: string | null;
  readonly upstreamStatus: string | null;

  constructor(options: GeminiContractErrorOptions) {
    super(redactPotentialApiKeys(options.message, options.redactSecret), {
      cause: options.cause,
    });
    this.name = "GeminiContractError";
    this.code = options.code;
    this.retryable = options.retryable;
    this.refundQuota = options.refundQuota;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.finishReason = options.finishReason ?? null;
    this.upstreamStatus = options.upstreamStatus ?? null;
  }
}

export type GeminiHeadersInput =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface GeminiHttpContext {
  readonly httpStatus?: number;
  readonly headers?: GeminiHeadersInput;
  readonly nowMs?: number;
  readonly redactSecret?: string;
}

export interface ExtractedTtsAudio {
  /** Pure 16-bit signed LE PCM buffer with RIFF headers and trailing C2PA metadata stripped. */
  readonly pcmBuffer: Buffer;
  /** Canonical 44-byte RIFF/WAVE buffer wrapping `pcmBuffer`. */
  readonly wavBuffer: Buffer;
  readonly mimeType: string;
  readonly container: "wav" | "raw_pcm";
  readonly sampleRate: number;
  readonly numChannels: number;
  readonly bitsPerSample: number;
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly audioPartCount: number;
  readonly ignoredTextPartCount: number;
  readonly strippedTrailingMetadataBytes: number;
  readonly finishReason: string | null;
  readonly modelVersion: string | null;
  readonly responseId: string | null;
}

const SAFETY_FINISH_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "RECITATION",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY",
]);

const API_KEY_PATTERN = /AIza[0-9A-Za-z_-]{20,}/g;

export function redactPotentialApiKeys(
  input: string,
  explicitSecret?: string,
): string {
  let sanitized = input;
  if (explicitSecret && explicitSecret.length > 0) {
    const trimmedSecret = explicitSecret.trim();
    if (explicitSecret !== trimmedSecret) {
      sanitized = sanitized.split(explicitSecret).join("[REDACTED_API_KEY]");
    }
    if (trimmedSecret.length > 0) {
      sanitized = sanitized.split(trimmedSecret).join("[REDACTED_API_KEY]");
    }
  }
  return sanitized.replace(API_KEY_PATTERN, "[REDACTED_API_KEY]");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildGeminiAuthHeaders(apiKey: string): Record<string, string> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new GeminiContractError({
      code: "UNAUTHORIZED",
      message: "GEMINI_API_KEY must be a non-empty string",
      retryable: false,
      refundQuota: true,
    });
  }
  return {
    "content-type": "application/json",
    "x-goog-api-key": trimmed,
  };
}

export function buildTtsRequestBody(
  input: BuildTtsRequestInput,
): GeminiTtsRequestBody {
  const trimmedText = input.text.trim();
  if (!trimmedText) {
    throw new RangeError("TTS segment text must not be empty");
  }
  if (!isVoiceId(input.voiceName)) {
    throw new RangeError(`Unsupported Gemini TTS voiceName: ${String(input.voiceName)}`);
  }
  if (input.temperature !== undefined) {
    if (
      typeof input.temperature !== "number" ||
      !Number.isFinite(input.temperature) ||
      input.temperature < 0 ||
      input.temperature > 2
    ) {
      throw new RangeError(
        `TTS temperature must be between 0 and 2 (got ${String(input.temperature)})`,
      );
    }
  }
  if (input.seed !== undefined) {
    if (
      !Number.isInteger(input.seed) ||
      input.seed < PROTOBUF_INT32_MIN ||
      input.seed > PROTOBUF_INT32_MAX
    ) {
      throw new RangeError(
        `TTS seed must be a 32-bit signed integer in [${PROTOBUF_INT32_MIN}, ${PROTOBUF_INT32_MAX}] (got ${String(input.seed)})`,
      );
    }
  }

  const trimmedStyle = input.style?.trim();
  const part: GeminiTtsContentPart =
    trimmedStyle && trimmedStyle.length > 0
      ? {
          text: input.text,
          speechMetadata: {
            style: trimmedStyle,
          },
        }
      : {
          text: input.text,
        };

  return {
    contents: [
      {
        role: "user",
        parts: [part],
      },
    ],
    generationConfig: {
      responseModalities: ["AUDIO"],
      ...(input.temperature !== undefined
        ? { temperature: input.temperature }
        : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: input.voiceName,
          },
        },
      },
    },
  };
}

export function buildScriptPlanRequestBody(
  input: BuildScriptPlanRequestInput,
): GeminiScriptPlanRequestBody {
  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new RangeError("Script plan prompt must not be empty");
  }

  const pauseMinMs = input.pauseMinMs ?? 400;
  const pauseMaxMs = input.pauseMaxMs ?? 2_500;
  if (
    !Number.isInteger(pauseMinMs) ||
    !Number.isInteger(pauseMaxMs) ||
    pauseMinMs < 0 ||
    pauseMaxMs < pauseMinMs
  ) {
    throw new RangeError(
      `Invalid pause bounds: [${String(pauseMinMs)}, ${String(pauseMaxMs)}]`,
    );
  }

  const minSegments = input.minSegments ?? 2;
  const maxSegments = input.maxSegments ?? 30;
  if (
    !Number.isInteger(minSegments) ||
    !Number.isInteger(maxSegments) ||
    minSegments < 1 ||
    maxSegments < minSegments
  ) {
    throw new RangeError(
      `Invalid segment count bounds: [${String(minSegments)}, ${String(maxSegments)}]`,
    );
  }

  const temperature = input.temperature ?? 0.7;
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new RangeError(
      `Script plan temperature must be between 0 and 2 (got ${String(temperature)})`,
    );
  }

  if (
    input.maxOutputTokens !== undefined &&
    (!Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 1)
  ) {
    throw new RangeError(
      `maxOutputTokens must be a positive integer (got ${String(input.maxOutputTokens)})`,
    );
  }

  const thinkingMode: ScriptPlanThinkingMode = input.thinkingMode ?? "LOW";
  if (thinkingMode !== "LOW" && thinkingMode !== "ZERO_BUDGET") {
    throw new RangeError(
      `Unsupported gemini-3.8-flash thinkingMode: ${String(thinkingMode)}`,
    );
  }
  const thinkingConfig =
    thinkingMode === "ZERO_BUDGET"
      ? ({ thinkingBudget: 0 } as const)
      : ({ thinkingLevel: "LOW" } as const);

  const responseJsonSchema: GeminiJsonSchemaObject = {
    type: "object",
    properties: {
      title: {
        type: "string",
        minLength: 1,
      },
      segments: {
        type: "array",
        minItems: minSegments,
        maxItems: maxSegments,
        items: {
          type: "object",
          properties: {
            text: {
              type: "string",
              minLength: 1,
            },
            pauseAfterMs: {
              type: "integer",
              minimum: pauseMinMs,
              maximum: pauseMaxMs,
            },
          },
          required: ["text", "pauseAfterMs"],
          additionalProperties: false,
        },
      },
    },
    required: ["title", "segments"],
    additionalProperties: false,
  };

  const trimmedSystem = input.systemInstruction?.trim();

  return {
    ...(trimmedSystem
      ? {
          systemInstruction: {
            parts: [{ text: trimmedSystem }],
          },
        }
      : {}),
    contents: [
      {
        role: "user",
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: {
      temperature,
      ...(input.maxOutputTokens !== undefined
        ? { maxOutputTokens: input.maxOutputTokens }
        : {}),
      responseMimeType: "application/json",
      responseJsonSchema,
      thinkingConfig,
    },
  };
}

function readHeaderCaseInsensitive(
  headers: GeminiHeadersInput | undefined,
  targetName: string,
): string | null {
  if (!headers) {
    return null;
  }
  if (headers instanceof Headers) {
    return headers.get(targetName);
  }
  const lowerTarget = targetName.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget) {
      if (typeof val === "string") {
        return val;
      }
      if (Array.isArray(val) && typeof val[0] === "string") {
        return val[0];
      }
    }
  }
  return null;
}

export function parseRetryAfterMs(
  headers?: GeminiHeadersInput,
  errorBody?: unknown,
  nowMs: number = Date.now(),
): number | null {
  const headerVal = readHeaderCaseInsensitive(headers, "retry-after")?.trim();
  if (headerVal) {
    if (/^\d+(\.\d+)?$/.test(headerVal)) {
      const seconds = Number(headerVal);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.ceil(seconds * 1_000);
      }
    } else {
      const parsedDateMs = Date.parse(headerVal);
      if (Number.isFinite(parsedDateMs)) {
        return Math.max(0, parsedDateMs - nowMs);
      }
    }
  }

  if (isRecord(errorBody)) {
    const errObj = isRecord(errorBody.error) ? errorBody.error : errorBody;
    if (Array.isArray(errObj.details)) {
      for (const detail of errObj.details) {
        if (
          isRecord(detail) &&
          typeof detail.retryDelay === "string"
        ) {
          const trimmedDelay = detail.retryDelay.trim();
          const secMatch = /^(\d+(?:\.\d+)?)s$/i.exec(trimmedDelay);
          if (secMatch?.[1]) {
            const seconds = Number(secMatch[1]);
            if (Number.isFinite(seconds) && seconds >= 0) {
              return Math.ceil(seconds * 1_000);
            }
          }
          const msMatch = /^(\d+(?:\.\d+)?)ms$/i.exec(trimmedDelay);
          if (msMatch?.[1]) {
            const millis = Number(msMatch[1]);
            if (Number.isFinite(millis) && millis >= 0) {
              return Math.ceil(millis);
            }
          }
        }
      }
    }
  }

  return null;
}

function extractGoogleErrorEnvelope(body: unknown): {
  readonly code: number | null;
  readonly status: string | null;
  readonly message: string | null;
} {
  if (!isRecord(body) || !isRecord(body.error)) {
    return { code: null, status: null, message: null };
  }
  const err = body.error;
  return {
    code: typeof err.code === "number" ? err.code : null,
    status: typeof err.status === "string" ? err.status : null,
    message: typeof err.message === "string" ? err.message : null,
  };
}

export function classifyGeminiError(input: {
  readonly httpStatus?: number;
  readonly headers?: GeminiHeadersInput;
  readonly responseBody?: unknown;
  readonly cause?: unknown;
  readonly nowMs?: number;
  readonly redactSecret?: string;
}): GeminiContractError {
  if (input.cause instanceof GeminiContractError) {
    const existing = input.cause;
    const redactedMessage = redactPotentialApiKeys(
      existing.message,
      input.redactSecret,
    );
    if (redactedMessage === existing.message) {
      return existing;
    }
    return new GeminiContractError({
      code: existing.code,
      message: redactedMessage,
      retryable: existing.retryable,
      refundQuota: existing.refundQuota,
      httpStatus: existing.httpStatus,
      retryAfterMs: existing.retryAfterMs,
      finishReason: existing.finishReason,
      upstreamStatus: existing.upstreamStatus,
      redactSecret: input.redactSecret,
    });
  }

  const envelope = extractGoogleErrorEnvelope(input.responseBody);
  const httpStatus = input.httpStatus ?? envelope.code ?? null;
  const upstreamStatus = envelope.status;
  const retryAfterMs = parseRetryAfterMs(
    input.headers,
    input.responseBody,
    input.nowMs,
  );
  const rawBaseMsg =
    envelope.message ??
    (input.cause instanceof Error ? input.cause.message : null) ??
    `Gemini request failed${httpStatus !== null ? ` with HTTP ${String(httpStatus)}` : ""}`;
  const baseMsg = redactPotentialApiKeys(rawBaseMsg, input.redactSecret);
  const safeCause =
    input.redactSecret &&
    input.cause instanceof Error &&
    input.cause.message.includes(input.redactSecret)
      ? undefined
      : input.cause;

  if (
    httpStatus === 429 ||
    upstreamStatus === "RESOURCE_EXHAUSTED"
  ) {
    return new GeminiContractError({
      code: "RATE_LIMITED",
      message: baseMsg,
      retryable: true,
      refundQuota: false,
      httpStatus,
      retryAfterMs,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (
    httpStatus === 408 ||
    httpStatus === 504 ||
    upstreamStatus === "DEADLINE_EXCEEDED"
  ) {
    return new GeminiContractError({
      code: "TIMEOUT",
      message: baseMsg,
      retryable: true,
      refundQuota: false,
      httpStatus,
      retryAfterMs,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (
    (httpStatus !== null && httpStatus >= 500 && httpStatus <= 599) ||
    upstreamStatus === "INTERNAL" ||
    upstreamStatus === "UNAVAILABLE"
  ) {
    return new GeminiContractError({
      code: "SERVER_ERROR",
      message: baseMsg,
      retryable: true,
      refundQuota: false,
      httpStatus,
      retryAfterMs,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (httpStatus === 400 || upstreamStatus === "INVALID_ARGUMENT") {
    return new GeminiContractError({
      code: "BAD_REQUEST",
      message: baseMsg,
      retryable: false,
      refundQuota: true,
      httpStatus,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (httpStatus === 401 || upstreamStatus === "UNAUTHENTICATED") {
    return new GeminiContractError({
      code: "UNAUTHORIZED",
      message: baseMsg,
      retryable: false,
      refundQuota: true,
      httpStatus,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (httpStatus === 403 || upstreamStatus === "PERMISSION_DENIED") {
    return new GeminiContractError({
      code: "FORBIDDEN",
      message: baseMsg,
      retryable: false,
      refundQuota: true,
      httpStatus,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (httpStatus === 404 || upstreamStatus === "NOT_FOUND") {
    return new GeminiContractError({
      code: "NOT_FOUND",
      message: baseMsg,
      retryable: false,
      refundQuota: true,
      httpStatus,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (httpStatus !== null && httpStatus >= 400 && httpStatus <= 499) {
    return new GeminiContractError({
      code: "CLIENT_ERROR",
      message: baseMsg,
      retryable: false,
      refundQuota: true,
      httpStatus,
      upstreamStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  if (input.cause instanceof Error) {
    const errName = input.cause.name;
    const errCode = isRecord(input.cause) && typeof input.cause.code === "string"
      ? input.cause.code
      : "";
    const causeCode =
      isRecord(input.cause.cause) && typeof input.cause.cause.code === "string"
        ? input.cause.cause.code
        : "";
    const combinedCode = `${errCode} ${causeCode}`;
    if (
      errName === "AbortError" ||
      errName === "TimeoutError" ||
      /TIMEDOUT|TIMEOUT/i.test(combinedCode) ||
      /timed?\s*out|aborted/i.test(input.cause.message)
    ) {
      return new GeminiContractError({
        code: "TIMEOUT",
        message: baseMsg,
        retryable: true,
        refundQuota: false,
        httpStatus,
        redactSecret: input.redactSecret,
        cause: safeCause,
      });
    }
    return new GeminiContractError({
      code: "NETWORK_ERROR",
      message: baseMsg,
      retryable: true,
      refundQuota: false,
      httpStatus,
      redactSecret: input.redactSecret,
      cause: safeCause,
    });
  }

  return new GeminiContractError({
    code: "INVALID_RESPONSE",
    message: baseMsg,
    retryable: false,
    refundQuota: true,
    httpStatus,
    upstreamStatus,
    redactSecret: input.redactSecret,
    cause: safeCause,
  });
}

interface ParsedAudioChunk {
  readonly container: "wav" | "raw_pcm";
  readonly sampleRate: number;
  readonly numChannels: number;
  readonly bitsPerSample: number;
  readonly pcmSlice: Buffer;
  readonly strippedTrailingBytes: number;
}

function parseMimeSampleRate(mimeType: string): number {
  const match = /(?:^|;)\s*rate=([^\s;]+)/i.exec(mimeType);
  if (!match?.[1]) {
    return TTS_AUDIO_FORMAT.sampleRate;
  }
  if (!/^\d+$/.test(match[1])) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Invalid sampleRate in Gemini TTS MIME type: ${mimeType}`,
      retryable: false,
      refundQuota: true,
    });
  }
  const rate = Number(match[1]);
  if (!Number.isSafeInteger(rate) || rate < 1) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Invalid sampleRate (${String(rate)}) in Gemini TTS MIME type: ${mimeType}`,
      retryable: false,
      refundQuota: true,
    });
  }
  return rate;
}

function decodeAudioPartBytes(buf: Buffer, mimeType: string): ParsedAudioChunk {
  const lowerMime = mimeType.toLowerCase();
  const hasRiffMagic =
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE";

  if (hasRiffMagic) {
    let offset = 12;
    let foundFmt = false;
    let foundData = false;
    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate: number = TTS_AUDIO_FORMAT.sampleRate;
    let bitsPerSample = 16;
    let dataOffset = 0;
    let declaredDataBytes = 0;

    while (offset + 8 <= buf.byteLength) {
      const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buf.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;

      if (chunkId === "fmt ") {
        if (chunkSize < 16 || payloadStart + 16 > buf.byteLength) {
          throw new GeminiContractError({
            code: "INVALID_RESPONSE",
            message: "Truncated WAV fmt chunk in Gemini TTS audio part",
            retryable: false,
            refundQuota: true,
          });
        }
        foundFmt = true;
        audioFormat = buf.readUInt16LE(payloadStart);
        numChannels = buf.readUInt16LE(payloadStart + 2);
        sampleRate = buf.readUInt32LE(payloadStart + 4);
        bitsPerSample = buf.readUInt16LE(payloadStart + 14);
      } else if (chunkId === "data") {
        foundData = true;
        dataOffset = payloadStart;
        declaredDataBytes = chunkSize;
      }

      if (chunkSize === 0xffffffff || payloadStart + chunkSize > buf.byteLength) {
        break;
      }
      offset = payloadStart + chunkSize + (chunkSize % 2);
    }

    if (!foundFmt || !foundData) {
      throw new GeminiContractError({
        code: "INVALID_RESPONSE",
        message: "Missing fmt or data chunk in Gemini TTS WAV response",
        retryable: false,
        refundQuota: true,
      });
    }
    if (
      audioFormat !== 1 ||
      bitsPerSample !== 16 ||
      numChannels < 1 ||
      sampleRate < 1
    ) {
      throw new GeminiContractError({
        code: "INVALID_RESPONSE",
        message: `Unsupported WAV encoding (format=${String(audioFormat)}, channels=${String(numChannels)}, sampleRate=${String(sampleRate)}, bits=${String(bitsPerSample)})`,
        retryable: false,
        refundQuota: true,
      });
    }

    const availableBytes = Math.max(0, buf.byteLength - dataOffset);
    const extractedBytes =
      declaredDataBytes === 0xffffffff
        ? availableBytes
        : Math.min(declaredDataBytes, availableBytes);
    const frameBytes = numChannels * (bitsPerSample / 8);
    const alignedBytes = extractedBytes - (extractedBytes % frameBytes);
    const strippedTrailingBytes = Math.max(0, availableBytes - alignedBytes);

    return {
      container: "wav",
      sampleRate,
      numChannels,
      bitsPerSample,
      pcmSlice: buf.subarray(dataOffset, dataOffset + alignedBytes),
      strippedTrailingBytes,
    };
  }

  if (
    lowerMime.startsWith("audio/wav") ||
    lowerMime.startsWith("audio/x-wav") ||
    lowerMime.startsWith("audio/wave")
  ) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Expected RIFF/WAVE header for ${mimeType} (${String(buf.byteLength)} bytes)`,
      retryable: false,
      refundQuota: true,
    });
  }

  if (
    lowerMime.startsWith("audio/l16") ||
    lowerMime.startsWith("audio/pcm")
  ) {
    const alignedBytes = buf.byteLength - (buf.byteLength % 2);
    return {
      container: "raw_pcm",
      sampleRate: parseMimeSampleRate(mimeType),
      numChannels: 1,
      bitsPerSample: 16,
      pcmSlice: buf.subarray(0, alignedBytes),
      strippedTrailingBytes: buf.byteLength - alignedBytes,
    };
  }

  throw new GeminiContractError({
    code: "INVALID_RESPONSE",
    message: `Unsupported Gemini TTS audio MIME type: ${mimeType}`,
    retryable: false,
    refundQuota: true,
  });
}

export function buildCanonicalWavBuffer(
  pcmBuffer: Buffer,
  sampleRate: number,
  numChannels = 1,
  bitsPerSample = 16,
): Buffer {
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBuffer.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBuffer.byteLength, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function validateAndUnwrapCandidate(
  responseBody: unknown,
  context?: GeminiHttpContext,
): {
  readonly record: Record<string, unknown>;
  readonly candidate: Record<string, unknown>;
  readonly parts: readonly unknown[];
  readonly finishReason: string | null;
  readonly modelVersion: string | null;
  readonly responseId: string | null;
} {
  if (
    context?.httpStatus !== undefined &&
    (context.httpStatus < 200 || context.httpStatus >= 300)
  ) {
    throw classifyGeminiError({
      httpStatus: context.httpStatus,
      headers: context.headers,
      responseBody,
      nowMs: context.nowMs,
      redactSecret: context.redactSecret,
    });
  }

  if (!isRecord(responseBody)) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Gemini response body must be a JSON object",
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? null,
      redactSecret: context?.redactSecret,
    });
  }

  if (isRecord(responseBody.error)) {
    throw classifyGeminiError({
      httpStatus: context?.httpStatus,
      headers: context?.headers,
      responseBody,
      nowMs: context?.nowMs,
      redactSecret: context?.redactSecret,
    });
  }

  if (
    isRecord(responseBody.promptFeedback) &&
    typeof responseBody.promptFeedback.blockReason === "string" &&
    responseBody.promptFeedback.blockReason.length > 0
  ) {
    const blockReason = responseBody.promptFeedback.blockReason;
    throw new GeminiContractError({
      code: "SAFETY_BLOCKED",
      message: `Gemini prompt blocked by policy (${blockReason})`,
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
      finishReason: blockReason,
    });
  }

  const candidates = Array.isArray(responseBody.candidates)
    ? responseBody.candidates
    : [];
  const firstCandidate = candidates[0];
  if (!isRecord(firstCandidate)) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Gemini response contains no candidates",
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
    });
  }

  const finishReason =
    typeof firstCandidate.finishReason === "string"
      ? firstCandidate.finishReason
      : null;

  if (finishReason !== null && SAFETY_FINISH_REASONS.has(finishReason)) {
    throw new GeminiContractError({
      code: "SAFETY_BLOCKED",
      message: `Gemini candidate blocked with finishReason=${finishReason}`,
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
      finishReason,
    });
  }

  const content = isRecord(firstCandidate.content)
    ? firstCandidate.content
    : null;
  const parts = Array.isArray(content?.parts) ? content.parts : [];

  return {
    record: responseBody,
    candidate: firstCandidate,
    parts,
    finishReason,
    modelVersion:
      typeof responseBody.modelVersion === "string"
        ? responseBody.modelVersion
        : null,
    responseId:
      typeof responseBody.responseId === "string"
        ? responseBody.responseId
        : null,
  };
}

export function extractTtsAudioParts(
  responseBody: unknown,
  context?: GeminiHttpContext,
): ExtractedTtsAudio {
  const { parts, finishReason, modelVersion, responseId } =
    validateAndUnwrapCandidate(responseBody, context);

  if (finishReason === "MAX_TOKENS") {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Gemini TTS audio output was truncated by MAX_TOKENS",
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
      finishReason,
    });
  }

  const pcmSlices: Buffer[] = [];
  let primaryMimeType: string | null = null;
  let primaryContainer: "wav" | "raw_pcm" | null = null;
  let sampleRate: number | null = null;
  let numChannels: number | null = null;
  let bitsPerSample: number | null = null;
  let audioPartCount = 0;
  let ignoredTextPartCount = 0;
  let strippedTrailingMetadataBytes = 0;

  for (const rawPart of parts) {
    if (!isRecord(rawPart)) {
      continue;
    }

    if (isRecord(rawPart.inlineData)) {
      const mimeType =
        typeof rawPart.inlineData.mimeType === "string"
          ? rawPart.inlineData.mimeType.trim()
          : "";
      if (mimeType.toLowerCase().startsWith("audio/")) {
        const b64 =
          typeof rawPart.inlineData.data === "string"
            ? rawPart.inlineData.data.trim()
            : "";
        if (!b64) {
          continue;
        }
        const rawBytes = Buffer.from(b64, "base64");
        if (rawBytes.byteLength === 0) {
          continue;
        }
        const decoded = decodeAudioPartBytes(rawBytes, mimeType);
        if (decoded.pcmSlice.byteLength === 0) {
          continue;
        }

        if (sampleRate === null) {
          primaryMimeType = mimeType;
          primaryContainer = decoded.container;
          sampleRate = decoded.sampleRate;
          numChannels = decoded.numChannels;
          bitsPerSample = decoded.bitsPerSample;
        } else if (
          sampleRate !== decoded.sampleRate ||
          numChannels !== decoded.numChannels ||
          bitsPerSample !== decoded.bitsPerSample
        ) {
          throw new GeminiContractError({
            code: "INVALID_RESPONSE",
            message: `Inconsistent audio PCM parameters across parts (${String(sampleRate)}Hz/${String(numChannels)}ch vs ${String(decoded.sampleRate)}Hz/${String(decoded.numChannels)}ch)`,
            retryable: false,
            refundQuota: true,
            httpStatus: context?.httpStatus ?? 200,
            finishReason,
          });
        }

        pcmSlices.push(decoded.pcmSlice);
        audioPartCount += 1;
        strippedTrailingMetadataBytes += decoded.strippedTrailingBytes;
        continue;
      }
    }

    if (rawPart.thought === true) {
      ignoredTextPartCount += 1;
      continue;
    }

    if (typeof rawPart.text === "string") {
      if (rawPart.text.trim().length === 0) {
        ignoredTextPartCount += 1;
        continue;
      }
      // Non-empty diagnostic text frame is ignored if valid audio parts are also present;
      // if no audio parts exist at all, the final empty-audio check rejects the response.
      ignoredTextPartCount += 1;
    }
  }

  if (
    pcmSlices.length === 0 ||
    sampleRate === null ||
    numChannels === null ||
    bitsPerSample === null ||
    primaryMimeType === null ||
    primaryContainer === null
  ) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Gemini TTS response contained no non-empty audio/* parts (finishReason=${String(finishReason)})`,
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
      finishReason,
    });
  }

  const pcmBuffer =
    pcmSlices.length === 1 ? Buffer.from(pcmSlices[0]!) : Buffer.concat(pcmSlices);
  const frameBytes = numChannels * (bitsPerSample / 8);
  const sampleCount = pcmBuffer.byteLength / frameBytes;
  const durationSec = Number((sampleCount / sampleRate).toFixed(6));
  const wavBuffer = buildCanonicalWavBuffer(
    pcmBuffer,
    sampleRate,
    numChannels,
    bitsPerSample,
  );

  return {
    pcmBuffer,
    wavBuffer,
    mimeType: primaryMimeType,
    container: primaryContainer,
    sampleRate,
    numChannels,
    bitsPerSample,
    sampleCount,
    durationSec,
    audioPartCount,
    ignoredTextPartCount,
    strippedTrailingMetadataBytes,
    finishReason,
    modelVersion,
    responseId,
  };
}

export function extractScriptPlanText(
  responseBody: unknown,
  context?: GeminiHttpContext,
): string {
  const { parts, finishReason } = validateAndUnwrapCandidate(
    responseBody,
    context,
  );

  if (finishReason === "MAX_TOKENS") {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Gemini Flash script plan output was truncated by MAX_TOKENS",
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
      finishReason,
    });
  }

  const chunks: string[] = [];
  for (const rawPart of parts) {
    if (!isRecord(rawPart) || rawPart.thought === true) {
      continue;
    }
    if (typeof rawPart.text === "string" && rawPart.text.trim().length > 0) {
      chunks.push(rawPart.text);
    }
  }

  const combined = chunks.join("").trim();
  if (!combined) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Gemini Flash script plan response contained no JSON text part (finishReason=${String(finishReason)})`,
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? 200,
      finishReason,
    });
  }
  return combined;
}
