import {
  GEMINI_TTS_MODEL,
  GEMINI_V1BETA_BASE_URL,
  GeminiContractError,
  PROTOBUF_INT32_MAX,
  PROTOBUF_INT32_MIN,
  buildCanonicalWavBuffer,
  classifyGeminiError,
  type GeminiHttpContext,
  type GeminiTtsContentPart,
} from "./contract.ts";

export const VOICE_DESIGN_MODEL = GEMINI_TTS_MODEL;
export const VOICE_DESIGN_TYPE = "prompted" as const;

/**
 * Empirically calibrated constraints and operational budgets for `v1beta/voices`.
 *
 * Note: live probing confirmed `POST /v1beta/voices` takes ~24.5s for a normal ~170-char
 * voice prompt (and accepts overly long prompts up to 6,400+ chars, generating an 88s /
 * 4.2 MB WAV preview in ~31.7s). The server-side prompt length cap below protects
 * latency, memory, and token cost in PR6b.
 */
export const VOICE_DESIGN_LIMITS = {
  minDisplayNameChars: 1,
  maxDisplayNameChars: 80,
  minPromptChars: 1,
  maxPromptChars: 500,
  createTimeoutMs: 60_000,
  listTimeoutMs: 15_000,
  detailTimeoutMs: 15_000,
  deleteTimeoutMs: 15_000,
  projectVoiceQuota: 200,
  defaultListPageSize: 50,
  maxListPageSize: 100,
} as const;

/**
 * Strict pattern for custom designed voice IDs returned by `POST /v1beta/voices`
 * (empirically observed format: `voice_<12 lowercase alphanumerics>`, e.g. `voice_zwjl3eg2nahv`).
 * Max total length is capped at 128 chars (`6 + 122`) to guarantee the subset invariant
 * `isDesignedVoiceId(x) => isValidVoicePathId(x)`.
 */
const DESIGNED_VOICE_ID_PATTERN = /^voice_[a-zA-Z0-9_-]{4,122}$/;

/**
 * Strict single-segment path identifier for `/v1beta/voices/{id}` endpoints.
 * Rejects dots, slashes, percent-encoding, query/fragment delimiters, and whitespace
 * to prevent URL path traversal or parameter injection.
 */
const VOICE_PATH_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,127}$/;

/**
 * WAV PCM bounds aligned with `apps/server/src/audio/wav.ts` (`parseWavBuffer`) to prevent
 * downstream contract mismatches and uint32/uint16 overflow in `buildCanonicalWavBuffer()`.
 */
const WAV_HEADER_BYTES = 44;
const MIN_WAV_RIFF_CHUNK_SIZE = 36;
const MIN_WAV_SAMPLE_RATE = 1_000;
const MAX_WAV_SAMPLE_RATE = 384_000;
const MIN_WAV_CHANNELS = 1;
const MAX_WAV_CHANNELS = 8;
const MAX_WAV_PCM_BYTES = 0xffff_ffff - 36;

// ASCII control characters (excluding \t, \n, \r for multi-line prompts).
const DISPLAY_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PROMPT_DISALLOWED_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export type DesignedVoiceId = `voice_${string}`;

export function isDesignedVoiceId(value: unknown): value is DesignedVoiceId {
  return typeof value === "string" && DESIGNED_VOICE_ID_PATTERN.test(value);
}

export function isValidVoicePathId(value: unknown): value is string {
  return typeof value === "string" && VOICE_PATH_ID_PATTERN.test(value);
}

export function normalizeVoiceId(rawId: string): string {
  const trimmed = rawId.trim();
  const stripped = trimmed.startsWith("voices/")
    ? trimmed.slice("voices/".length)
    : trimmed;
  if (!isValidVoicePathId(stripped)) {
    throw new RangeError(
      `Invalid Gemini voice ID (must match single path segment): ${JSON.stringify(rawId)}`,
    );
  }
  return stripped;
}

export interface ListVoicesUrlOptions {
  readonly baseUrl?: string;
  readonly pageSize?: number;
  readonly pageToken?: string;
}

function normalizeBaseUrl(baseUrl?: string): string {
  const resolved = (baseUrl ?? GEMINI_V1BETA_BASE_URL).trim().replace(/\/+$/, "");
  if (!resolved) {
    throw new RangeError("Gemini baseUrl must not be empty");
  }
  return resolved;
}

/**
 * Constructs `GET /v1beta/voices` (with verified `page_size` / `page_token` query params)
 * or `POST /v1beta/voices` collection endpoint URL.
 */
export function getVoicesCollectionUrl(options: ListVoicesUrlOptions = {}): string {
  const base = normalizeBaseUrl(options.baseUrl);
  const url = new URL(`${base}/voices`);

  if (options.pageSize !== undefined) {
    if (
      !Number.isInteger(options.pageSize) ||
      options.pageSize < 1 ||
      options.pageSize > VOICE_DESIGN_LIMITS.maxListPageSize
    ) {
      throw new RangeError(
        `pageSize must be an integer in [1, ${VOICE_DESIGN_LIMITS.maxListPageSize}] (got ${String(options.pageSize)})`,
      );
    }
    url.searchParams.set("page_size", String(options.pageSize));
  }

  if (options.pageToken !== undefined) {
    const trimmedToken = options.pageToken.trim();
    if (!trimmedToken) {
      throw new RangeError("pageToken must not be empty when provided");
    }
    url.searchParams.set("page_token", trimmedToken);
  }

  return url.toString();
}

/**
 * Constructs `GET/DELETE /v1beta/voices/{voiceId}` with strict path-segment validation
 * to prevent path traversal (`..`, `/`, `%2f`, `?`, `#`, etc.).
 */
export function getVoiceEndpointUrl(
  voiceId: string,
  baseUrl?: string,
): string {
  if (!isValidVoicePathId(voiceId)) {
    throw new RangeError(
      `Invalid voiceId for /v1beta/voices/{id}: ${JSON.stringify(voiceId)}`,
    );
  }
  const base = normalizeBaseUrl(baseUrl);
  return `${base}/voices/${voiceId}`;
}

export interface BuildCreateDesignedVoiceInput {
  readonly displayName: string;
  readonly prompt: string;
  /** Persist voice under the project's 200-voice quota for reuse in `:generateContent` (default `true`). */
  readonly store?: boolean;
  readonly model?: typeof VOICE_DESIGN_MODEL;
}

export interface CreateDesignedVoiceRequestBody {
  readonly store: boolean;
  readonly voice: {
    readonly model: typeof VOICE_DESIGN_MODEL;
    readonly type: typeof VOICE_DESIGN_TYPE;
    readonly display_name: string;
    readonly prompted: {
      readonly input: string;
    };
  };
}

/**
 * Builds the empirically verified `POST /v1beta/voices` JSON payload (`snake_case`).
 */
export function buildCreateDesignedVoiceRequestBody(
  input: BuildCreateDesignedVoiceInput,
): CreateDesignedVoiceRequestBody {
  if (typeof input.displayName !== "string") {
    throw new RangeError("Voice displayName must be a string");
  }
  const displayName = input.displayName.trim();
  if (
    displayName.length < VOICE_DESIGN_LIMITS.minDisplayNameChars ||
    displayName.length > VOICE_DESIGN_LIMITS.maxDisplayNameChars
  ) {
    throw new RangeError(
      `Voice displayName length must be between ${VOICE_DESIGN_LIMITS.minDisplayNameChars} and ${VOICE_DESIGN_LIMITS.maxDisplayNameChars} characters (got ${displayName.length})`,
    );
  }
  if (DISPLAY_NAME_CONTROL_CHARS.test(displayName)) {
    throw new RangeError("Voice displayName must not contain control characters");
  }

  if (typeof input.prompt !== "string") {
    throw new RangeError("Voice design prompt must be a string");
  }
  const prompt = input.prompt.trim();
  if (
    prompt.length < VOICE_DESIGN_LIMITS.minPromptChars ||
    prompt.length > VOICE_DESIGN_LIMITS.maxPromptChars
  ) {
    throw new RangeError(
      `Voice design prompt length must be between ${VOICE_DESIGN_LIMITS.minPromptChars} and ${VOICE_DESIGN_LIMITS.maxPromptChars} characters (got ${prompt.length})`,
    );
  }
  if (PROMPT_DISALLOWED_CONTROL_CHARS.test(prompt)) {
    throw new RangeError("Voice design prompt contains disallowed control characters");
  }

  const store = input.store ?? true;
  if (typeof store !== "boolean") {
    throw new RangeError("Voice design store flag must be a boolean");
  }

  const model = input.model ?? VOICE_DESIGN_MODEL;
  if (model !== VOICE_DESIGN_MODEL) {
    throw new RangeError(
      `Unsupported Voice Design model: ${String(model)} (expected ${VOICE_DESIGN_MODEL})`,
    );
  }

  return {
    store,
    voice: {
      model,
      type: VOICE_DESIGN_TYPE,
      display_name: displayName,
      prompted: {
        input: prompt,
      },
    },
  };
}

export interface CustomVoiceTtsSpeechConfig {
  readonly voiceConfig: {
    /**
     * Empirically verified custom designed voice selector on `v1beta` `:generateContent`.
     * Note: `prebuiltVoiceConfig.voiceName` also returns HTTP 200 on `v1beta`, whereas
     * `customVoiceConfig.*`, `voiceId`, and `replicatedVoiceConfig.voiceId` return HTTP 400.
     * `voiceConfig.voice` is preferred for custom `voice_...` IDs to avoid misleading
     * prebuilt naming while strictly validating unknown IDs (HTTP 404).
     */
    readonly voice: DesignedVoiceId;
  };
}

export function buildCustomVoiceTtsConfig(
  voiceId: string,
): CustomVoiceTtsSpeechConfig {
  if (!isDesignedVoiceId(voiceId)) {
    throw new RangeError(
      `Custom TTS voiceId must match designed voice format (voice_...): ${JSON.stringify(voiceId)}`,
    );
  }
  return {
    voiceConfig: {
      voice: voiceId,
    },
  };
}

export interface BuildCustomVoiceTtsRequestInput {
  readonly text: string;
  readonly voiceId: DesignedVoiceId;
  /** Server-locked delivery style; never includes `speaker` in single-speaker mode. */
  readonly style?: string;
  /** Optional sampling temperature in [0, 2]; `v1beta` verified `0.2` HTTP 200. */
  readonly temperature?: number;
  /** Optional best-effort deterministic int32 seed; `v1beta` verified HTTP 200. */
  readonly seed?: number;
}

export interface GeminiCustomVoiceTtsRequestBody {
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
    readonly speechConfig: CustomVoiceTtsSpeechConfig;
  };
}

/**
 * Builds a single-speaker `POST /v1beta/models/gemini-3.8-flash-tts:generateContent`
 * request body targeting a custom designed `voice_...` ID.
 */
export function buildCustomVoiceTtsRequestBody(
  input: BuildCustomVoiceTtsRequestInput,
): GeminiCustomVoiceTtsRequestBody {
  const trimmedText = input.text.trim();
  if (!trimmedText) {
    throw new RangeError("TTS segment text must not be empty");
  }

  const speechConfig = buildCustomVoiceTtsConfig(input.voiceId);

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
      speechConfig,
    },
  };
}

export interface VoiceDesignModalityTokenCount {
  readonly modality: string;
  readonly tokens: number;
}

export interface VoiceDesignUsage {
  readonly totalTokens: number | null;
  readonly totalInputTokens: number | null;
  readonly totalOutputTokens: number | null;
  readonly totalThoughtTokens: number | null;
  readonly totalCachedTokens: number | null;
  readonly inputTokensByModality: readonly VoiceDesignModalityTokenCount[];
  readonly outputTokensByModality: readonly VoiceDesignModalityTokenCount[];
}

export interface DecodedVoiceSampleAudio {
  /** Pure 16-bit signed LE PCM buffer with RIFF headers and trailing C2PA chunk stripped. */
  readonly pcmBuffer: Buffer;
  /** Canonical 44-byte RIFF/WAVE buffer wrapping `pcmBuffer` (no trailing C2PA bytes). */
  readonly wavBuffer: Buffer;
  readonly mimeType: string;
  readonly sampleRate: number;
  readonly numChannels: number;
  readonly bitsPerSample: number;
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly strippedTrailingMetadataBytes: number;
}

export interface ParsedDesignedVoice {
  readonly voiceId: DesignedVoiceId;
  readonly model: string | null;
  readonly type: typeof VOICE_DESIGN_TYPE;
  readonly displayName: string;
  readonly prompt: string;
  readonly expireTime: string | null;
  readonly usage: VoiceDesignUsage | null;
  readonly sampleAudio: DecodedVoiceSampleAudio;
}

export interface PromptedVoiceCatalogEntry {
  readonly voiceId: DesignedVoiceId;
  readonly type: "prompted";
  readonly displayName: string;
  readonly model: string | null;
  readonly prompt: string | null;
  readonly expireTime: string | null;
}

export interface PrebuiltVoiceCatalogEntry {
  readonly voiceId: string;
  readonly type: "prebuilt";
  readonly displayName: string;
  readonly languageCode: string | null;
  readonly regionCode: string | null;
  readonly accent: string | null;
  readonly persona: string | null;
  readonly context: string | null;
  readonly gender: string | null;
  readonly pitch: string | null;
  readonly description: string | null;
}

export interface UnknownVoiceCatalogEntry {
  readonly voiceId: string;
  readonly type: "other";
  readonly rawType: string;
  readonly displayName: string;
}

export type VoiceCatalogEntry =
  | PromptedVoiceCatalogEntry
  | PrebuiltVoiceCatalogEntry
  | UnknownVoiceCatalogEntry;

export interface ParsedListVoicesResponse {
  readonly voices: readonly VoiceCatalogEntry[];
  readonly promptedVoices: readonly PromptedVoiceCatalogEntry[];
  readonly nextPageToken: string | null;
}

export interface ParsedDeleteVoiceResponse {
  readonly deleted: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(
  obj: Record<string, unknown>,
  ...keys: readonly string[]
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function readOptionalFiniteNumber(
  obj: Record<string, unknown>,
  ...keys: readonly string[]
): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function parseModalityCounts(
  raw: unknown,
): readonly VoiceDesignModalityTokenCount[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: VoiceDesignModalityTokenCount[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const modality = readOptionalString(item, "modality");
    const tokens = readOptionalFiniteNumber(item, "tokens", "tokenCount");
    if (modality !== null && tokens !== null) {
      out.push({ modality, tokens });
    }
  }
  return out;
}

function parseUsage(raw: unknown): VoiceDesignUsage | null {
  if (!isRecord(raw)) {
    return null;
  }
  return {
    totalTokens: readOptionalFiniteNumber(raw, "total_tokens", "totalTokens"),
    totalInputTokens: readOptionalFiniteNumber(
      raw,
      "total_input_tokens",
      "totalInputTokens",
    ),
    totalOutputTokens: readOptionalFiniteNumber(
      raw,
      "total_output_tokens",
      "totalOutputTokens",
    ),
    totalThoughtTokens: readOptionalFiniteNumber(
      raw,
      "total_thought_tokens",
      "totalThoughtTokens",
    ),
    totalCachedTokens: readOptionalFiniteNumber(
      raw,
      "total_cached_tokens",
      "totalCachedTokens",
    ),
    inputTokensByModality: parseModalityCounts(
      raw.input_tokens_by_modality ?? raw.inputTokensByModality,
    ),
    outputTokensByModality: parseModalityCounts(
      raw.output_tokens_by_modality ?? raw.outputTokensByModality,
    ),
  };
}

/**
 * Decodes `sample_audio` WAV bytes from `POST/GET /v1beta/voices`, strictly slicing the
 * RIFF `data` chunk by its declared byte length to strip trailing `C2PA` metadata (7,716 B)
 * and re-wrapping pure PCM16 into a canonical 44-byte WAV container.
 */
export function decodeVoiceSampleAudio(
  sampleAudio: unknown,
  httpStatus: number | null = 200,
): DecodedVoiceSampleAudio {
  if (!isRecord(sampleAudio)) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice Design response missing sample_audio object",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const mimeType = readOptionalString(sampleAudio, "mime_type", "mimeType");
  const base64Data = readOptionalString(sampleAudio, "data");
  if (!mimeType || !base64Data) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice Design sample_audio missing mime_type or base64 data",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const lowerMime = mimeType.toLowerCase();
  if (
    !lowerMime.startsWith("audio/wav") &&
    !lowerMime.startsWith("audio/x-wav") &&
    !lowerMime.startsWith("audio/wave")
  ) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Unsupported Voice Design sample_audio MIME type: ${mimeType}`,
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const buf = Buffer.from(base64Data, "base64");
  const hasRiffMagic =
    buf.byteLength >= WAV_HEADER_BYTES &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE";
  if (!hasRiffMagic) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Voice Design sample_audio is not a valid RIFF/WAVE payload (${String(buf.byteLength)} bytes)`,
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const riffChunkSize = buf.readUInt32LE(4);
  if (riffChunkSize < MIN_WAV_RIFF_CHUNK_SIZE) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Malformed RIFF chunk size in Voice Design sample_audio: ${String(riffChunkSize)}`,
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }
  const riffEnd = 8 + riffChunkSize;
  if (riffEnd > buf.byteLength) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Truncated RIFF payload in Voice Design sample_audio: header declares ${String(riffEnd)} bytes, buffer has ${String(buf.byteLength)}`,
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  let offset = 12;
  let foundFmt = false;
  let foundData = false;
  let numChannels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let dataOffset = 0;
  let declaredDataBytes = 0;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      throw new GeminiContractError({
        code: "INVALID_RESPONSE",
        message: `Truncated WAV chunk header in Voice Design sample_audio at byte offset ${String(offset)}`,
        retryable: false,
        refundQuota: true,
        httpStatus,
      });
    }

    const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;

    if (payloadEnd > riffEnd) {
      throw new GeminiContractError({
        code: "INVALID_RESPONSE",
        message: `Truncated WAV chunk ${JSON.stringify(chunkId)} in Voice Design sample_audio: needs ${String(payloadEnd)} bytes, RIFF ends at ${String(riffEnd)}`,
        retryable: false,
        refundQuota: true,
        httpStatus,
      });
    }

    const nextOffset = payloadEnd + (chunkSize & 1);
    if (nextOffset > riffEnd) {
      throw new GeminiContractError({
        code: "INVALID_RESPONSE",
        message: `Missing RIFF pad byte after odd-sized chunk ${JSON.stringify(chunkId)} in Voice Design sample_audio`,
        retryable: false,
        refundQuota: true,
        httpStatus,
      });
    }

    if (chunkId === "fmt ") {
      if (foundFmt) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: "Duplicate WAV fmt chunk in Voice Design sample_audio",
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (foundData) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: "WAV fmt chunk appeared after data chunk in Voice Design sample_audio",
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (chunkSize < 16) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Truncated WAV fmt chunk in Voice Design sample_audio (${String(chunkSize)} bytes)`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }

      const audioFormat = buf.readUInt16LE(payloadStart);
      const rawChannels = buf.readUInt16LE(payloadStart + 2);
      const rawSampleRate = buf.readUInt32LE(payloadStart + 4);
      const byteRate = buf.readUInt32LE(payloadStart + 8);
      const rawBlockAlign = buf.readUInt16LE(payloadStart + 12);
      const bitsPerSample = buf.readUInt16LE(payloadStart + 14);

      if (audioFormat !== 1 || bitsPerSample !== 16) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Unsupported Voice Design WAV encoding (format=${String(audioFormat)}, bits=${String(bitsPerSample)})`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (
        rawChannels < MIN_WAV_CHANNELS ||
        rawChannels > MAX_WAV_CHANNELS
      ) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Unsupported Voice Design WAV channel count: ${String(rawChannels)} (expected [${MIN_WAV_CHANNELS}, ${MAX_WAV_CHANNELS}])`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (
        rawSampleRate < MIN_WAV_SAMPLE_RATE ||
        rawSampleRate > MAX_WAV_SAMPLE_RATE
      ) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Unsupported Voice Design WAV sampleRate: ${String(rawSampleRate)} (expected [${MIN_WAV_SAMPLE_RATE}, ${MAX_WAV_SAMPLE_RATE}])`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }

      const expectedBlockAlign = rawChannels * 2;
      if (rawBlockAlign !== expectedBlockAlign) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Invalid WAV blockAlign in Voice Design sample_audio: ${String(rawBlockAlign)} (expected ${String(expectedBlockAlign)})`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      const expectedByteRate = rawSampleRate * expectedBlockAlign;
      if (byteRate !== expectedByteRate) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Invalid WAV byteRate in Voice Design sample_audio: ${String(byteRate)} (expected ${String(expectedByteRate)})`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }

      foundFmt = true;
      numChannels = rawChannels;
      sampleRate = rawSampleRate;
      blockAlign = rawBlockAlign;
    } else if (chunkId === "data") {
      if (!foundFmt) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: "WAV data chunk appeared before fmt chunk in Voice Design sample_audio",
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (foundData) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: "Duplicate WAV data chunk in Voice Design sample_audio",
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (chunkSize === 0) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: "Voice Design sample_audio contains empty PCM data chunk",
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (chunkSize % blockAlign !== 0) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Voice Design sample_audio data chunk (${String(chunkSize)} bytes) is not aligned to blockAlign (${String(blockAlign)})`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }
      if (chunkSize > MAX_WAV_PCM_BYTES) {
        throw new GeminiContractError({
          code: "INVALID_RESPONSE",
          message: `Voice Design sample_audio PCM payload (${String(chunkSize)} bytes) exceeds 32-bit RIFF limit`,
          retryable: false,
          refundQuota: true,
          httpStatus,
        });
      }

      foundData = true;
      dataOffset = payloadStart;
      declaredDataBytes = chunkSize;
    }

    offset = nextOffset;
  }

  if (!foundFmt || !foundData) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Missing fmt or data chunk in Voice Design sample_audio WAV",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const dataEnd = dataOffset + declaredDataBytes;
  const strippedTrailingMetadataBytes = Math.max(0, buf.byteLength - dataEnd);
  const pcmBuffer = Buffer.from(buf.subarray(dataOffset, dataEnd));
  const sampleCount = pcmBuffer.byteLength / blockAlign;
  const durationSec = Number((sampleCount / sampleRate).toFixed(6));
  const wavBuffer = buildCanonicalWavBuffer(
    pcmBuffer,
    sampleRate,
    numChannels,
    16,
  );

  return {
    pcmBuffer,
    wavBuffer,
    mimeType,
    sampleRate,
    numChannels,
    bitsPerSample: 16,
    sampleCount,
    durationSec,
    strippedTrailingMetadataBytes,
  };
}

/**
 * Classifies HTTP/network/envelope errors from `/v1beta/voices` endpoints into
 * `GeminiContractError` (reusing core Gemini classification and API-key redaction).
 */
export function classifyVoiceDesignError(input: {
  readonly httpStatus?: number;
  readonly headers?: GeminiHttpContext["headers"];
  readonly responseBody?: unknown;
  readonly cause?: unknown;
  readonly nowMs?: number;
}): GeminiContractError {
  return classifyGeminiError(input);
}

function assertSuccessJsonEnvelope(
  responseBody: unknown,
  context?: GeminiHttpContext,
): Record<string, unknown> {
  if (
    context?.httpStatus !== undefined &&
    (context.httpStatus < 200 || context.httpStatus >= 300)
  ) {
    throw classifyVoiceDesignError({
      httpStatus: context.httpStatus,
      headers: context.headers,
      responseBody,
      nowMs: context.nowMs,
    });
  }

  if (!isRecord(responseBody)) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice Design response body must be a JSON object",
      retryable: false,
      refundQuota: true,
      httpStatus: context?.httpStatus ?? null,
    });
  }

  if (isRecord(responseBody.error)) {
    throw classifyVoiceDesignError({
      httpStatus: context?.httpStatus,
      headers: context?.headers,
      responseBody,
      nowMs: context?.nowMs,
    });
  }

  return responseBody;
}

/**
 * Parses `POST /v1beta/voices` (and `GET /v1beta/voices/{id}`) responses for custom
 * designed voices, stripping trailing `C2PA` metadata from `sample_audio`.
 */
export function parseCreatedVoiceResponse(
  responseBody: unknown,
  context?: GeminiHttpContext,
): ParsedDesignedVoice {
  const record = assertSuccessJsonEnvelope(responseBody, context);
  const httpStatus = context?.httpStatus ?? 200;

  const rawId = readOptionalString(record, "id", "voice_id", "voiceId", "name");
  if (!rawId) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice Design response missing id field",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  let normalizedId: string;
  try {
    normalizedId = normalizeVoiceId(rawId);
  } catch (err) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message:
        err instanceof Error
          ? err.message
          : "Voice Design response contained invalid voice id",
      retryable: false,
      refundQuota: true,
      httpStatus,
      cause: err,
    });
  }

  if (!isDesignedVoiceId(normalizedId)) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Expected designed voice_... id, got ${JSON.stringify(normalizedId)}`,
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const voiceType = readOptionalString(record, "type");
  if (voiceType !== VOICE_DESIGN_TYPE) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: `Expected voice type "${VOICE_DESIGN_TYPE}", got ${JSON.stringify(voiceType)}`,
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const displayName = readOptionalString(record, "display_name", "displayName");
  if (!displayName) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice Design response missing display_name",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const promptedObj = isRecord(record.prompted) ? record.prompted : null;
  const prompt = promptedObj ? readOptionalString(promptedObj, "input") : null;
  if (!prompt) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice Design response missing prompted.input",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const sampleAudio = decodeVoiceSampleAudio(
    record.sample_audio ?? record.sampleAudio,
    httpStatus,
  );

  return {
    voiceId: normalizedId,
    model: readOptionalString(record, "model"),
    type: VOICE_DESIGN_TYPE,
    displayName,
    prompt,
    expireTime: readOptionalString(record, "expire_time", "expireTime"),
    usage: parseUsage(record.usage),
    sampleAudio,
  };
}

/**
 * Parses `GET /v1beta/voices` responses containing custom prompted voices (listed first,
 * without `sample_audio`) followed by prebuilt voices and pagination cursor `next_page_token`.
 */
export function parseListVoicesResponse(
  responseBody: unknown,
  context?: GeminiHttpContext,
): ParsedListVoicesResponse {
  const record = assertSuccessJsonEnvelope(responseBody, context);
  const httpStatus = context?.httpStatus ?? 200;

  if (record.voices !== undefined && !Array.isArray(record.voices)) {
    throw new GeminiContractError({
      code: "INVALID_RESPONSE",
      message: "Voice list response 'voices' field must be an array",
      retryable: false,
      refundQuota: true,
      httpStatus,
    });
  }

  const rawVoices = Array.isArray(record.voices) ? record.voices : [];
  const voices: VoiceCatalogEntry[] = [];
  const promptedVoices: PromptedVoiceCatalogEntry[] = [];

  for (const item of rawVoices) {
    if (!isRecord(item)) {
      continue;
    }
    const rawId = readOptionalString(item, "id", "voice_id", "voiceId", "name");
    if (!rawId) {
      continue;
    }
    let normalizedId: string;
    try {
      normalizedId = normalizeVoiceId(rawId);
    } catch {
      continue;
    }

    const type = readOptionalString(item, "type") ?? "unknown";
    const displayName =
      readOptionalString(item, "display_name", "displayName") ?? normalizedId;

    if (type === "prompted" && isDesignedVoiceId(normalizedId)) {
      const promptedObj = isRecord(item.prompted) ? item.prompted : null;
      const entry: PromptedVoiceCatalogEntry = {
        voiceId: normalizedId,
        type: "prompted",
        displayName,
        model: readOptionalString(item, "model"),
        prompt: promptedObj ? readOptionalString(promptedObj, "input") : null,
        expireTime: readOptionalString(item, "expire_time", "expireTime"),
      };
      voices.push(entry);
      promptedVoices.push(entry);
      continue;
    }

    if (type === "prebuilt") {
      voices.push({
        voiceId: normalizedId,
        type: "prebuilt",
        displayName,
        languageCode: readOptionalString(item, "language_code", "languageCode"),
        regionCode: readOptionalString(item, "region_code", "regionCode"),
        accent: readOptionalString(item, "accent"),
        persona: readOptionalString(item, "persona"),
        context: readOptionalString(item, "context"),
        gender: readOptionalString(item, "gender"),
        pitch: readOptionalString(item, "pitch"),
        description: readOptionalString(item, "description"),
      });
      continue;
    }

    voices.push({
      voiceId: normalizedId,
      type: "other",
      rawType: type,
      displayName,
    });
  }

  return {
    voices,
    promptedVoices,
    nextPageToken: readOptionalString(
      record,
      "next_page_token",
      "nextPageToken",
    ),
  };
}

/**
 * Parses `DELETE /v1beta/voices/{id}` responses (HTTP 200 `{}` on success;
 * HTTP 404 `NOT_FOUND` when voice does not exist or caller lacks access).
 */
export function parseDeleteVoiceResponse(
  responseBody: unknown,
  context?: GeminiHttpContext,
): ParsedDeleteVoiceResponse {
  if (
    context?.httpStatus !== undefined &&
    (context.httpStatus < 200 || context.httpStatus >= 300)
  ) {
    throw classifyVoiceDesignError({
      httpStatus: context.httpStatus,
      headers: context.headers,
      responseBody,
      nowMs: context.nowMs,
    });
  }

  if (responseBody === null || responseBody === undefined || responseBody === "") {
    return { deleted: true };
  }

  assertSuccessJsonEnvelope(responseBody, context);
  return { deleted: true };
}
