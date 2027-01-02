import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AMBIENTS,
  BYOK_API_KEY_HEADER,
  DEFAULT_BYOK_CONCURRENCY,
  DEFAULT_DAILY_GLOBAL_MINUTES,
  DEFAULT_DAILY_USER_MINUTES,
  DEFAULT_LOCALE,
  DEFAULT_MAX_CUSTOM_VOICES_GLOBAL,
  DEFAULT_MAX_CUSTOM_VOICES_PER_USER,
  DEFAULT_MAX_PRIVATE_EPISODES_PER_USER,
  DEFAULT_QUOTA_TIMEZONE,
  DURATION_TIERS,
  GAIN_STEPS,
  MAX_BYOK_CONCURRENCY_CEILING,
  MAX_PRIVATE_EPISODES_PER_USER_CEILING,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_MAP,
  SLEEP_TIMER_OPTIONS,
  TRIGGERS,
  TRIGGER_INTENSITIES,
  VOICES,
  isAmbientId,
  isAmbientTrackId,
  isDesignedVoiceId,
  isTerminalEpisodeStatus,
  parseGainStepParam,
  validateByokApiKey,
  validateCreateCustomVoiceRequest,
  validateCreateEpisodeRequest,
  validatePatchEpisodeRequest,
  validateRegenerateSegmentRequest,
  type AmbientId,
  type AmbientTrackId,
  type ApiErrorResponse,
  type AuthMeResponse,
  type AuthMode,
  type AuthRole,
  type CreateCustomVoiceResponse,
  type CustomVoiceSummary,
  type EpisodeDetail,
  type EpisodeSummary,
  type FfmpegHealthInfo,
  type GainStep,
  type HealthResponse,
  type ListCustomVoicesResponse,
  type ListEpisodesResponse,
  type MixUrlResponse,
  type PresetsResponse,
  type RegenerateSegmentResponse,
  type ScriptSegment,
} from "@yoshiyoshi/shared";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import {
  renderBinauralEpisodeToWav,
  type BinauralEpisodeSegmentInput,
} from "./audio/binaural-dsp.ts";
import { FfmpegMaster, FfmpegMasterError } from "./audio/ffmpeg-master.ts";
import { AudioMixer, AudioMixerError } from "./audio/mixer.ts";
import { TriggerAssetError } from "./audio/triggers.ts";
import {
  transcodeVoiceSampleWavToMp3,
  type VoiceSampleTranscoder,
} from "./audio/voice-sample.ts";
import { AudioFormatError, parseWavBuffer } from "./audio/wav.ts";
import {
  MIN_SIGNING_SECRET_CHARS,
  MediaUrlSigner,
} from "./auth/media-signer.ts";
import {
  computeQuotaDayBucket,
  validateQuotaTimeZone,
} from "./auth/quota-date.ts";
import {
  SlidingWindowAuthRateLimiter,
  type AuthRateLimiterOptions,
} from "./auth/rate-limiter.ts";
import { createCachedFfmpegProbe } from "./ffmpeg.ts";
import {
  GeminiContractError,
  GeminiTtsClient,
  GeminiTtsQaError,
  GeminiVoiceDesignClient,
  ScriptPlanner,
  redactPotentialApiKeys,
  type VoiceDesignClientLike,
} from "./gemini/index.ts";
import {
  serveAudioFileWithRange,
  serveAudioHeadFromMetadata,
} from "./http/range-stream.ts";
import { createStaticWebMiddleware } from "./http/static-web.ts";
import {
  EpisodeRunner,
  type AudioMasterLike,
  type ScriptPlannerLike,
  type TtsClientLike,
} from "./pipeline/episode-runner.ts";
import {
  R2AudioStoreError,
  audioKeyForEpisodeVersion,
  audioKeyForVoiceSample,
  createAudioStore,
  resolveAudioStoreKind,
  resolveR2ConfigFromEnv,
  type AudioStore,
  type AudioStoreKind,
  type ResolvedR2Config,
} from "./storage/audio-store.ts";
import {
  DEFAULT_GLOBAL_CONCURRENCY_LIMIT,
  DEFAULT_USER_CONCURRENCY_LIMIT,
  EpisodeRepository,
  type StoredEpisodeRecord,
} from "./storage/episode-repository.ts";
import { MAX_SEGMENT_INDEX, SegmentStore } from "./storage/segment-store.ts";
import {
  VoiceRepository,
  validateMaxVoicesConfig,
  type StoredCustomVoiceRecord,
} from "./storage/voice-repository.ts";

const DEFAULT_REPO_DATA_DIR = path.resolve(
  fileURLToPath(new URL("../../../data", import.meta.url)),
);

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const STRICT_SEGMENT_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;
const DEFAULT_DEV_ORIGIN_PATTERN =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.0\.2\.2)(?::\d{1,5})?$/i;

export const DEFAULT_TTL_CLEANUP_INTERVAL_MS = 15 * 60_000;

export const AUDIO_CORS_ALLOW_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

export const AUDIO_CORS_ALLOW_HEADERS = [
  "Range",
  "If-Range",
  "Authorization",
  "Content-Type",
] as const;

export const AUDIO_CORS_EXPOSE_HEADERS = [
  "Accept-Ranges",
  "Content-Range",
  "Content-Length",
  "Content-Disposition",
] as const;

const LOOPBACK_BLOCK_LIST = new BlockList();
LOOPBACK_BLOCK_LIST.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK_BLOCK_LIST.addAddress("::1", "ipv6");

export function normalizeBindHost(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    if (isIP(inner) === 6) {
      return inner;
    }
  }
  return trimmed;
}

export function formatListenHostForUrl(address: string): string {
  const trimmed = address.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeBindHost(host).toLowerCase();
  if (normalized === "localhost") {
    return true;
  }
  const ipVersion = isIP(normalized);
  if (ipVersion === 4) {
    return LOOPBACK_BLOCK_LIST.check(normalized, "ipv4");
  }
  if (ipVersion === 6) {
    return LOOPBACK_BLOCK_LIST.check(normalized, "ipv6");
  }
  return false;
}

/**
 * Normalizes a socket or proxy header IP candidate:
 * - Strips surrounding IPv6 brackets (`[::1]` or `[::1]:12345`);
 * - Strips `::ffff:` IPv4-mapped IPv6 prefix when followed by a valid IPv4 literal;
 * - Validates strictly via `node:net` `isIP(...) !== 0`, returning `null` on invalid input.
 */
export function normalizeClientIpCandidate(
  rawIp: string | null | undefined,
): string | null {
  if (typeof rawIp !== "string") {
    return null;
  }
  let candidate = rawIp.trim();
  if (candidate.length === 0 || candidate.length > 128) {
    return null;
  }

  if (candidate.startsWith("[")) {
    if (candidate.endsWith("]")) {
      candidate = candidate.slice(1, -1).trim();
    } else {
      const bracketPortIdx = candidate.indexOf("]:");
      if (bracketPortIdx > 1) {
        const portPart = candidate.slice(bracketPortIdx + 2);
        if (/^\d{1,5}$/.test(portPart)) {
          candidate = candidate.slice(1, bracketPortIdx).trim();
        }
      }
    }
  }

  if (/^::ffff:/i.test(candidate)) {
    const mappedIpv4 = candidate.slice(7);
    if (isIP(mappedIpv4) === 4) {
      return mappedIpv4;
    }
  }

  const version = isIP(candidate);
  if (version === 4) {
    return candidate;
  }
  if (version === 6) {
    return candidate.toLowerCase();
  }
  return null;
}

export const MAX_FORWARDED_FOR_SEGMENT_RAW_CHARS = 256;

/**
 * Extracts the rightmost proxy-appended client IP from `X-Forwarded-For` in O(1)
 * without arbitrary header-length cutoffs or full-array string splitting,
 * pre-rejecting oversized raw trailing segments before allocating/trimming.
 */
export function extractRightmostForwardedIp(
  xffHeader: string | null | undefined,
): string | null {
  if (typeof xffHeader !== "string" || xffHeader.length === 0) {
    return null;
  }
  const lastCommaIdx = xffHeader.lastIndexOf(",");
  const segmentStart = lastCommaIdx === -1 ? 0 : lastCommaIdx + 1;
  if (xffHeader.length - segmentStart > MAX_FORWARDED_FOR_SEGMENT_RAW_CHARS) {
    return null;
  }
  const rightmostSegment =
    lastCommaIdx === -1 ? xffHeader : xffHeader.slice(segmentStart);
  return normalizeClientIpCandidate(rightmostSegment);
}

function attachStreamCleanup(
  response: Response,
  cleanup: () => Promise<void>,
): Response {
  if (response.body === null) {
    void cleanup();
    return response;
  }
  const reader = response.body.getReader();
  let settled = false;
  const runCleanupOnce = async (): Promise<void> => {
    if (settled) return;
    settled = true;
    await cleanup().catch(() => undefined);
  };

  const wrappedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          await runCleanupOnce();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (err) {
        await runCleanupOnce();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await runCleanupOnce();
      }
    },
  });

  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export interface ResolvedServerConfig {
  readonly host: string;
  readonly port: number;
  readonly isLoopback: boolean;
  readonly authMode: AuthMode;
  readonly signingSecret: string | null;
  readonly devToken: string | null;
  readonly quotaTimezone: string;
  readonly dailyGlobalMinutes: number;
  readonly defaultDailyUserMinutes: number;
  readonly maxVoicesPerUser: number;
  readonly maxVoicesGlobal: number;
  readonly allowByok: boolean;
  readonly maxPrivateEpisodesPerUser: number;
  readonly byokConcurrency: number;
  readonly trustProxy: boolean;
  readonly corsOrigins: readonly string[] | "*" | null;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly ambientDir: string;
  readonly triggersDir: string;
  readonly webDir: string | null;
  readonly audioStoreKind: AudioStoreKind;
  readonly r2: ResolvedR2Config | null;
  readonly geminiApiKeyConfigured: boolean;
}

export function resolveServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedServerConfig {
  const rawHost = env.YOSHI_HOST?.trim() || "127.0.0.1";
  const host = normalizeBindHost(rawHost);
  const rawPort = env.YOSHI_PORT?.trim() || "8787";
  const parsedPort = Number(rawPort);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new RangeError(`Invalid server port: ${rawPort}`);
  }

  const isLoopback = isLoopbackHost(host);
  const devToken = env.YOSHI_DEV_TOKEN?.trim() || null;

  const rawAuthMode = env.YOSHI_AUTH_MODE?.trim().toLowerCase() ?? "";
  if (rawAuthMode !== "" && rawAuthMode !== "dev" && rawAuthMode !== "invite") {
    throw new Error(
      `Invalid YOSHI_AUTH_MODE: ${String(env.YOSHI_AUTH_MODE)} (expected 'dev' or 'invite')`,
    );
  }
  if (!isLoopback && rawAuthMode === "dev") {
    throw new Error(
      `Refusing YOSHI_AUTH_MODE=dev on non-loopback YOSHI_HOST (${rawHost}); strict invite mode is mandatory`,
    );
  }
  const authMode: AuthMode =
    !isLoopback || rawAuthMode === "invite" ? "invite" : "dev";

  const rawSigningSecret = env.YOSHI_SIGNING_SECRET?.trim() ?? "";
  if (authMode === "invite") {
    if (rawSigningSecret.length < MIN_SIGNING_SECRET_CHARS) {
      throw new Error(
        `Refusing to start in invite auth mode (YOSHI_HOST=${rawHost}) without YOSHI_SIGNING_SECRET of at least ${MIN_SIGNING_SECRET_CHARS} characters`,
      );
    }
    if (/^replace-with-/i.test(rawSigningSecret)) {
      throw new Error(
        `Refusing to start in invite auth mode (YOSHI_HOST=${rawHost}) with example placeholder YOSHI_SIGNING_SECRET ('replace-with-*'); generate a real secret via: openssl rand -base64 32`,
      );
    }
  }
  if (
    authMode === "dev" &&
    rawSigningSecret.length > 0 &&
    rawSigningSecret.length < MIN_SIGNING_SECRET_CHARS
  ) {
    throw new Error(
      `YOSHI_SIGNING_SECRET must be at least ${MIN_SIGNING_SECRET_CHARS} characters when provided`,
    );
  }
  const signingSecret =
    rawSigningSecret.length >= MIN_SIGNING_SECRET_CHARS
      ? rawSigningSecret
      : null;

  const quotaTimezone = validateQuotaTimeZone(
    env.YOSHI_QUOTA_TIMEZONE?.trim() || DEFAULT_QUOTA_TIMEZONE,
  );

  const rawGlobalMinutes = env.YOSHI_DAILY_GLOBAL_MINUTES?.trim();
  let dailyGlobalMinutes: number = DEFAULT_DAILY_GLOBAL_MINUTES;
  if (rawGlobalMinutes !== undefined && rawGlobalMinutes.length > 0) {
    const parsedGlobal = Number(rawGlobalMinutes);
    if (!Number.isInteger(parsedGlobal) || parsedGlobal < 1) {
      throw new RangeError(
        `Invalid YOSHI_DAILY_GLOBAL_MINUTES: ${rawGlobalMinutes} (expected positive integer)`,
      );
    }
    dailyGlobalMinutes = parsedGlobal;
  }

  let maxVoicesPerUser: number = DEFAULT_MAX_CUSTOM_VOICES_PER_USER;
  const rawMaxVoicesPerUser = env.YOSHI_MAX_VOICES_PER_USER?.trim();
  if (rawMaxVoicesPerUser !== undefined && rawMaxVoicesPerUser.length > 0) {
    maxVoicesPerUser = Number(rawMaxVoicesPerUser);
  }

  let maxVoicesGlobal: number = DEFAULT_MAX_CUSTOM_VOICES_GLOBAL;
  const rawMaxVoicesGlobal = env.YOSHI_MAX_VOICES_GLOBAL?.trim();
  if (rawMaxVoicesGlobal !== undefined && rawMaxVoicesGlobal.length > 0) {
    maxVoicesGlobal = Number(rawMaxVoicesGlobal);
  }
  validateMaxVoicesConfig(maxVoicesPerUser, maxVoicesGlobal);

  const rawAllowByok = env.YOSHI_ALLOW_BYOK?.trim().toLowerCase() ?? "";
  let allowByok = false;
  if (rawAllowByok === "" || rawAllowByok === "false" || rawAllowByok === "0") {
    allowByok = false;
  } else if (rawAllowByok === "true" || rawAllowByok === "1") {
    allowByok = true;
  } else {
    throw new Error(
      `Invalid YOSHI_ALLOW_BYOK: ${String(env.YOSHI_ALLOW_BYOK)} (expected 'true'|'1'|'false'|'0')`,
    );
  }

  let maxPrivateEpisodesPerUser: number = DEFAULT_MAX_PRIVATE_EPISODES_PER_USER;
  const rawMaxPrivate = env.YOSHI_MAX_PRIVATE_EPISODES_PER_USER?.trim();
  if (rawMaxPrivate !== undefined && rawMaxPrivate.length > 0) {
    if (!/^\d+$/.test(rawMaxPrivate)) {
      throw new RangeError(
        `Invalid YOSHI_MAX_PRIVATE_EPISODES_PER_USER: ${rawMaxPrivate} (expected integer in 1..${MAX_PRIVATE_EPISODES_PER_USER_CEILING})`,
      );
    }
    const parsedMaxPrivate = Number(rawMaxPrivate);
    if (
      !Number.isSafeInteger(parsedMaxPrivate) ||
      parsedMaxPrivate < 1 ||
      parsedMaxPrivate > MAX_PRIVATE_EPISODES_PER_USER_CEILING
    ) {
      throw new RangeError(
        `Invalid YOSHI_MAX_PRIVATE_EPISODES_PER_USER: ${rawMaxPrivate} (expected integer in 1..${MAX_PRIVATE_EPISODES_PER_USER_CEILING})`,
      );
    }
    maxPrivateEpisodesPerUser = parsedMaxPrivate;
  }

  let byokConcurrency: number = DEFAULT_BYOK_CONCURRENCY;
  const rawByokConcurrency = env.YOSHI_BYOK_CONCURRENCY?.trim();
  if (rawByokConcurrency !== undefined && rawByokConcurrency.length > 0) {
    if (!/^\d+$/.test(rawByokConcurrency)) {
      throw new RangeError(
        `Invalid YOSHI_BYOK_CONCURRENCY: ${rawByokConcurrency} (expected integer in 1..${MAX_BYOK_CONCURRENCY_CEILING})`,
      );
    }
    const parsedByokConcurrency = Number(rawByokConcurrency);
    if (
      !Number.isSafeInteger(parsedByokConcurrency) ||
      parsedByokConcurrency < 1 ||
      parsedByokConcurrency > MAX_BYOK_CONCURRENCY_CEILING
    ) {
      throw new RangeError(
        `Invalid YOSHI_BYOK_CONCURRENCY: ${rawByokConcurrency} (expected integer in 1..${MAX_BYOK_CONCURRENCY_CEILING})`,
      );
    }
    byokConcurrency = parsedByokConcurrency;
  }

  const rawTrustProxy = env.YOSHI_TRUST_PROXY?.trim().toLowerCase() ?? "";
  const trustProxy = rawTrustProxy === "1" || rawTrustProxy === "true";

  const rawCors = env.YOSHI_CORS_ORIGINS?.trim() ?? "";
  let corsOrigins: readonly string[] | "*" | null = null;
  if (rawCors === "*") {
    corsOrigins = "*";
  } else if (rawCors.length > 0) {
    corsOrigins = rawCors
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }

  const dataDir = path.resolve(
    env.YOSHI_DATA_DIR?.trim() || DEFAULT_REPO_DATA_DIR,
  );
  const dbPath = path.resolve(
    env.YOSHI_DB_PATH?.trim() || path.join(dataDir, "yoshiyoshi.sqlite"),
  );
  const ambientDir = path.resolve(
    env.YOSHI_AMBIENT_DIR?.trim() || path.join(dataDir, "ambient"),
  );
  const triggersDir = path.resolve(
    env.YOSHI_TRIGGERS_DIR?.trim() || path.join(dataDir, "triggers"),
  );

  const rawWebDir = env.YOSHI_WEB_DIR?.trim() ?? "";
  const webDir = rawWebDir.length > 0 ? path.resolve(rawWebDir) : null;

  const audioStoreKind = resolveAudioStoreKind(env.YOSHI_AUDIO_STORE);
  const r2 = audioStoreKind === "r2" ? resolveR2ConfigFromEnv(env) : null;

  return {
    host,
    port: parsedPort,
    isLoopback,
    authMode,
    signingSecret,
    devToken,
    quotaTimezone,
    dailyGlobalMinutes,
    defaultDailyUserMinutes: DEFAULT_DAILY_USER_MINUTES,
    maxVoicesPerUser,
    maxVoicesGlobal,
    allowByok,
    maxPrivateEpisodesPerUser,
    byokConcurrency,
    trustProxy,
    corsOrigins,
    dataDir,
    dbPath,
    ambientDir,
    triggersDir,
    webDir,
    audioStoreKind,
    r2,
    // Strictly read standard GEMINI_API_KEY only; never hardcode FURIFURI_* fallback.
    geminiApiKeyConfigured: Boolean(env.GEMINI_API_KEY?.trim()),
  };
}

export function verifyBearerTokenTimingSafe(
  authorizationHeader: string | null | undefined,
  expectedToken: string,
): boolean {
  if (!expectedToken) {
    return false;
  }
  if (!authorizationHeader) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) {
    return false;
  }
  const provided = match[1];
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");

  const providedHash = createHash("sha256").update(providedBuf).digest();
  const expectedHash = createHash("sha256").update(expectedBuf).digest();
  const hashesMatch = timingSafeEqual(providedHash, expectedHash);
  return hashesMatch && providedBuf.byteLength === expectedBuf.byteLength;
}

export interface CleanupExpiredEpisodesResult {
  readonly scannedCount: number;
  readonly deletedIds: readonly string[];
}

export interface ServerAppOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly ffmpegProbe?: () => Promise<FfmpegHealthInfo>;
  readonly version?: string;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly ambientDir?: string;
  readonly triggersDir?: string;
  readonly webDir?: string | null;
  readonly repository?: EpisodeRepository;
  readonly voiceRepository?: VoiceRepository;
  readonly audioStore?: AudioStore;
  readonly segmentStore?: SegmentStore;
  readonly mixer?: AudioMixer;
  readonly scriptPlanner?: ScriptPlannerLike;
  readonly ttsClient?: TtsClientLike;
  readonly voiceDesignClient?: VoiceDesignClientLike;
  readonly voiceSampleTranscoder?: VoiceSampleTranscoder;
  readonly ffmpegMaster?: AudioMasterLike;
  readonly maxVoicesPerUser?: number;
  readonly maxVoicesGlobal?: number;
  readonly allowByok?: boolean;
  readonly maxPrivateEpisodesPerUser?: number;
  readonly byokConcurrency?: number;
  readonly byokUserConcurrencyLimit?: number;
  readonly maxPipelineConcurrency?: number;
  readonly userConcurrencyLimit?: number;
  readonly globalConcurrencyLimit?: number;
  readonly episodeTimeoutMsOverride?: number;
  readonly ttlCleanupIntervalMs?: number | null;
  readonly authRateLimiterOptions?: AuthRateLimiterOptions;
  readonly resolveClientIp?: (c: Context) => string;
  readonly now?: () => number;
}

export interface ServerRuntime {
  readonly app: Hono;
  readonly config: ResolvedServerConfig;
  readonly repository: EpisodeRepository;
  readonly voiceRepository: VoiceRepository;
  readonly audioStore: AudioStore;
  readonly segmentStore: SegmentStore;
  readonly mixer: AudioMixer;
  readonly runner: EpisodeRunner;
  readonly signer: MediaUrlSigner;
  cleanupExpiredPrivateEpisodes(
    nowOverride?: Date,
  ): Promise<CleanupExpiredEpisodesResult>;
  close(): Promise<void>;
}

interface ResolvedCallerIdentity {
  readonly authenticated: boolean;
  readonly role: AuthRole;
  readonly ownerId: string | null;
  readonly inviteTokenId: string | null;
  readonly label: string | null;
  readonly dailyLimitMinutes: number | null;
}

function jsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 415 | 429 | 500 | 502 | 503 | 504,
  code: string,
  message: string,
  redactSecret?: string,
): Response {
  const body: ApiErrorResponse = {
    error: {
      code,
      message: redactPotentialApiKeys(message, redactSecret),
    },
  };
  return c.json(body, status);
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) {
    return false;
  }
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

function parseMixQueryValues(input: {
  readonly rawAmbient: unknown;
  readonly rawGainStep: unknown;
  readonly rawDownload: unknown;
}):
  | {
      readonly ok: true;
      readonly ambient: AmbientId;
      readonly gainStep: GainStep;
      readonly download: 0 | 1;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    } {
  if (!isAmbientId(input.rawAmbient)) {
    return {
      ok: false,
      code: "INVALID_AMBIENT",
      message:
        "Parameter ambient must be one of: none | rain | fireplace | night_breeze",
    };
  }

  let gainStep: GainStep | null;
  if (input.rawAmbient === "none" && input.rawGainStep === undefined) {
    gainStep = 0;
  } else if (
    typeof input.rawGainStep === "string" ||
    typeof input.rawGainStep === "number"
  ) {
    gainStep = parseGainStepParam(input.rawGainStep);
  } else {
    gainStep = null;
  }

  if (gainStep === null) {
    return {
      ok: false,
      code: "INVALID_GAIN_STEP",
      message: "Parameter gainStep must be one of: 0 | 20 | 40 | 60 | 80",
    };
  }

  let download: 0 | 1 = 0;
  if (input.rawDownload !== undefined) {
    if (input.rawDownload === 0 || input.rawDownload === "0") {
      download = 0;
    } else if (input.rawDownload === 1 || input.rawDownload === "1") {
      download = 1;
    } else {
      return {
        ok: false,
        code: "INVALID_DOWNLOAD_PARAM",
        message: "Parameter download must be 0 or 1",
      };
    }
  }

  return {
    ok: true,
    ambient: input.rawAmbient,
    gainStep,
    download,
  };
}

async function resolveAmbientFile(
  ambientDir: string,
  trackId: AmbientTrackId,
): Promise<
  | { readonly ok: true; readonly filePath: string }
  | {
      readonly ok: false;
      readonly code: "FORBIDDEN_AMBIENT_FORMAT" | "AMBIENT_NOT_FOUND";
      readonly message: string;
    }
> {
  const mp3Path = path.join(ambientDir, `${trackId}.mp3`);
  const mp3Stat = await stat(mp3Path).catch(() => null);
  if (mp3Stat !== null && mp3Stat.isFile() && mp3Stat.size > 0) {
    return { ok: true, filePath: mp3Path };
  }

  const m4aPath = path.join(ambientDir, `${trackId}.m4a`);
  const m4aStat = await stat(m4aPath).catch(() => null);
  if (m4aStat !== null && m4aStat.isFile() && m4aStat.size > 0) {
    return { ok: true, filePath: m4aPath };
  }

  const oggPath = path.join(ambientDir, `${trackId}.ogg`);
  const oggStat = await stat(oggPath).catch(() => null);
  if (oggStat !== null && oggStat.isFile()) {
    return {
      ok: false,
      code: "FORBIDDEN_AMBIENT_FORMAT",
      message: `Ambient asset format .ogg is prohibited (${trackId}.ogg)`,
    };
  }

  return {
    ok: false,
    code: "AMBIENT_NOT_FOUND",
    message: `Ambient loop asset not found for ${trackId}`,
  };
}

export function createServerRuntime(
  options: ServerAppOptions = {},
): ServerRuntime {
  const env = options.env ?? process.env;
  const config = resolveServerConfig(env);
  const nowFn = options.now ?? (() => Date.now());
  const ffmpegProbe =
    options.ffmpegProbe ??
    createCachedFfmpegProbe({
      now: nowFn,
    });
  const version = options.version ?? "0.1.0";

  const hasExplicitDiskPersistence = Boolean(
    options.dataDir ||
      options.dbPath ||
      env.YOSHI_DATA_DIR?.trim() ||
      env.YOSHI_DB_PATH?.trim(),
  );
  const effectiveDataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : config.dataDir;
  const effectiveAmbientDir = options.ambientDir
    ? path.resolve(options.ambientDir)
    : options.dataDir
      ? path.join(effectiveDataDir, "ambient")
      : config.ambientDir;
  const effectiveTriggersDir = options.triggersDir
    ? path.resolve(options.triggersDir)
    : options.dataDir
      ? path.join(effectiveDataDir, "triggers")
      : config.triggersDir;
  const effectiveDbPath = options.dbPath
    ? options.dbPath === ":memory:"
      ? ":memory:"
      : path.resolve(options.dbPath)
    : options.dataDir
      ? path.join(effectiveDataDir, "yoshiyoshi.sqlite")
      : hasExplicitDiskPersistence
        ? env.YOSHI_DB_PATH?.trim()
          ? config.dbPath
          : path.join(effectiveDataDir, "yoshiyoshi.sqlite")
        : ":memory:";

  const ownsRepository = options.repository === undefined;
  const repository = options.repository ?? new EpisodeRepository(effectiveDbPath);
  const voiceRepository =
    options.voiceRepository ??
    new VoiceRepository(repository, {
      maxPerUser: options.maxVoicesPerUser ?? config.maxVoicesPerUser,
      maxGlobal: options.maxVoicesGlobal ?? config.maxVoicesGlobal,
    });
  const audioStore =
    options.audioStore ??
    createAudioStore({
      kind: config.audioStoreKind,
      localDir: path.join(effectiveDataDir, "episodes"),
      r2: config.r2,
      now: nowFn,
    });
  const segmentStore =
    options.segmentStore ??
    new SegmentStore(path.join(effectiveDataDir, "segments"));
  const effectiveWebDir =
    options.webDir !== undefined
      ? options.webDir && options.webDir.trim().length > 0
        ? path.resolve(options.webDir.trim())
        : null
      : config.webDir;
  const mixer =
    options.mixer ??
    new AudioMixer({
      cacheDir: path.join(effectiveDataDir, "mix-cache"),
      ambientDir: effectiveAmbientDir,
    });

  const effectiveSigningSecret =
    config.signingSecret ?? randomBytes(32).toString("base64url");
  const signer = new MediaUrlSigner({
    secret: effectiveSigningSecret,
    now: nowFn,
  });

  const authRateLimiter = new SlidingWindowAuthRateLimiter({
    now: nowFn,
    ...options.authRateLimiterOptions,
  });

  const effectiveAllowByok = options.allowByok ?? config.allowByok;
  const effectiveMaxPrivateEpisodesPerUser =
    options.maxPrivateEpisodesPerUser ?? config.maxPrivateEpisodesPerUser;
  const effectiveByokConcurrency =
    options.byokConcurrency ?? config.byokConcurrency;
  const effectiveByokUserConcurrencyLimit =
    options.byokUserConcurrencyLimit ??
    options.userConcurrencyLimit ??
    DEFAULT_USER_CONCURRENCY_LIMIT;

  const userConcurrencyLimit =
    options.userConcurrencyLimit ?? DEFAULT_USER_CONCURRENCY_LIMIT;
  const globalConcurrencyLimit =
    options.globalConcurrencyLimit ??
    options.maxPipelineConcurrency ??
    DEFAULT_GLOBAL_CONCURRENCY_LIMIT;

  const hasCustomGeminiClients =
    options.scriptPlanner !== undefined && options.ttsClient !== undefined;
  const hasCustomVoiceDesignClient = options.voiceDesignClient !== undefined;
  const resolveGeminiKey = (): string => env.GEMINI_API_KEY?.trim() ?? "";

  const scriptPlanner =
    options.scriptPlanner ??
    new ScriptPlanner({
      apiKey: resolveGeminiKey,
    });
  const ttsClient =
    options.ttsClient ??
    new GeminiTtsClient({
      apiKey: resolveGeminiKey,
    });
  const voiceDesignClient: VoiceDesignClientLike =
    options.voiceDesignClient ??
    new GeminiVoiceDesignClient({
      apiKey: resolveGeminiKey,
    });
  const voiceSampleTranscoder: VoiceSampleTranscoder =
    options.voiceSampleTranscoder ?? transcodeVoiceSampleWavToMp3;

  const ffmpegMaster: AudioMasterLike =
    options.ffmpegMaster ?? new FfmpegMaster();

  const runner = new EpisodeRunner({
    repository,
    audioStore,
    segmentStore,
    tempDir: path.join(effectiveDataDir, "tmp"),
    triggersDir: effectiveTriggersDir,
    scriptPlanner,
    ttsClient,
    ffmpegMaster,
    maxConcurrency:
      options.maxPipelineConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY_LIMIT,
    byokConcurrency: effectiveByokConcurrency,
    episodeTimeoutMsOverride: options.episodeTimeoutMsOverride,
  });

  interface ActiveRegenerationEntry {
    readonly controller: AbortController;
    readonly promise: Promise<void>;
    deleteRequested: boolean;
  }
  const activeRegenerations = new Map<string, ActiveRegenerationEntry>();
  const activeByokRegensByOwner = new Map<string, number>();
  let activeByokRegensTotal = 0;

  const acquireByokRegenAccounting = (ownerId: string): (() => void) => {
    activeByokRegensByOwner.set(
      ownerId,
      (activeByokRegensByOwner.get(ownerId) ?? 0) + 1,
    );
    activeByokRegensTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeByokRegensTotal = Math.max(0, activeByokRegensTotal - 1);
      const current = activeByokRegensByOwner.get(ownerId) ?? 0;
      if (current <= 1) {
        activeByokRegensByOwner.delete(ownerId);
      } else {
        activeByokRegensByOwner.set(ownerId, current - 1);
      }
    };
  };

  let closed = false;
  let activeCleanupPromise: Promise<CleanupExpiredEpisodesResult> | null = null;

  const runTtlCleanupOnce = async (
    nowOverride?: Date,
  ): Promise<CleanupExpiredEpisodesResult> => {
    if (closed) {
      return { scannedCount: 0, deletedIds: [] };
    }
    const effectiveNow = nowOverride ?? new Date(nowFn());
    const candidates =
      repository.listExpiredUnfavoritedPrivateCandidates(effectiveNow);
    const deletedIds: string[] = [];

    for (const candidate of candidates) {
      if (
        closed ||
        runner.isEpisodeActive(candidate.id) ||
        activeRegenerations.has(candidate.id)
      ) {
        continue;
      }
      const deleted = repository.deleteExpiredUnfavoritedPrivateEpisode(
        candidate.id,
        effectiveNow,
      );
      if (!deleted) {
        continue;
      }
      deletedIds.push(deleted.id);
      if (deleted.audioKey) {
        await audioStore.delete(deleted.audioKey).catch(() => false);
      }
      await segmentStore.deleteEpisodeSegments(deleted.id).catch(() => false);
      await mixer.invalidateEpisode(deleted.id).catch(() => 0);
    }

    return {
      scannedCount: candidates.length,
      deletedIds,
    };
  };

  const cleanupExpiredPrivateEpisodes = (
    nowOverride?: Date,
  ): Promise<CleanupExpiredEpisodesResult> => {
    const prior = activeCleanupPromise ?? Promise.resolve({ scannedCount: 0, deletedIds: [] });
    const next = prior.then(
      () => runTtlCleanupOnce(nowOverride),
      () => runTtlCleanupOnce(nowOverride),
    );
    const tracked = next.finally(() => {
      if (activeCleanupPromise === tracked) {
        activeCleanupPromise = null;
      }
    });
    activeCleanupPromise = tracked;
    return tracked;
  };

  // Initial synchronous-candidate check + periodic background TTL cleanup timer.
  if (
    repository.listExpiredUnfavoritedPrivateCandidates(new Date(nowFn()))
      .length > 0
  ) {
    void cleanupExpiredPrivateEpisodes().catch(() => undefined);
  }

  const cleanupIntervalMs =
    options.ttlCleanupIntervalMs === undefined
      ? DEFAULT_TTL_CLEANUP_INTERVAL_MS
      : options.ttlCleanupIntervalMs;
  let ttlTimer: ReturnType<typeof setInterval> | null = null;
  if (cleanupIntervalMs !== null && cleanupIntervalMs > 0) {
    ttlTimer = setInterval(() => {
      void cleanupExpiredPrivateEpisodes().catch(() => undefined);
    }, cleanupIntervalMs);
    ttlTimer.unref?.();
  }

  const app = new Hono();

  const configuredOriginSet = Array.isArray(config.corsOrigins)
    ? new Set(config.corsOrigins)
    : null;

  const isAllowedOrigin = (reqOrigin: string): boolean => {
    if (config.corsOrigins === "*") {
      return true;
    }
    if (!reqOrigin) {
      return false;
    }
    if (configuredOriginSet !== null) {
      return configuredOriginSet.has(reqOrigin);
    }
    return DEFAULT_DEV_ORIGIN_PATTERN.test(reqOrigin);
  };

  const resolveClientIp = (c: Context): string => {
    if (options.resolveClientIp) {
      return options.resolveClientIp(c);
    }
    const envWithIncoming = c.env as
      | {
          readonly incoming?: {
            readonly socket?: { readonly remoteAddress?: string };
          };
        }
      | undefined;
    const normalizedSocket =
      normalizeClientIpCandidate(
        envWithIncoming?.incoming?.socket?.remoteAddress,
      ) ?? "unknown";

    if (!config.trustProxy) {
      return normalizedSocket;
    }

    const rawXff = c.req.header("x-forwarded-for");
    if (rawXff !== undefined) {
      return extractRightmostForwardedIp(rawXff) ?? normalizedSocket;
    }

    const realIp = normalizeClientIpCandidate(c.req.header("x-real-ip"));
    if (realIp !== null) {
      return realIp;
    }

    return normalizedSocket;
  };

  const resolveCallerAuth = (
    c: Context,
  ):
    | { readonly ok: true; readonly identity: ResolvedCallerIdentity }
    | { readonly ok: false; readonly response: Response } => {
    const rawAuthHeader = c.req.header("authorization");
    if (rawAuthHeader !== undefined && rawAuthHeader.trim().length > 0) {
      const clientIp = resolveClientIp(c);
      const preCheck = authRateLimiter.check(clientIp);
      if (preCheck.blocked) {
        c.header("Retry-After", String(preCheck.retryAfterSec));
        return {
          ok: false,
          response: jsonError(
            c,
            429,
            "TOO_MANY_AUTH_FAILURES",
            "Too many failed authentication attempts; please retry later",
          ),
        };
      }

      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(rawAuthHeader.trim());
      const providedToken = bearerMatch?.[1] ?? null;

      if (providedToken !== null) {
        // 1) In both `invite` and `dev` modes, a valid active invite code runs under its real identity & quota.
        const inviteRecord = repository.authenticateInviteCode(providedToken);
        if (inviteRecord !== null) {
          return {
            ok: true,
            identity: {
              authenticated: true,
              role: inviteRecord.isAdmin ? "admin" : "invite",
              ownerId: inviteRecord.id,
              inviteTokenId: inviteRecord.id,
              label: inviteRecord.label,
              dailyLimitMinutes: inviteRecord.dailyMinutesLimit,
            },
          };
        }

        // 2) In loopback `dev` mode with `YOSHI_DEV_TOKEN`, accept constant-time matching dev token.
        if (
          config.authMode === "dev" &&
          config.devToken !== null &&
          verifyBearerTokenTimingSafe(rawAuthHeader, config.devToken)
        ) {
          return {
            ok: true,
            identity: {
              authenticated: true,
              role: "dev",
              ownerId: "dev:token",
              inviteTokenId: null,
              label: "開発トークン",
              dailyLimitMinutes: config.defaultDailyUserMinutes,
            },
          };
        }
      }

      const failedState = authRateLimiter.recordFailure(clientIp);
      if (failedState.blocked) {
        c.header("Retry-After", String(failedState.retryAfterSec));
        return {
          ok: false,
          response: jsonError(
            c,
            429,
            "TOO_MANY_AUTH_FAILURES",
            "Too many failed authentication attempts; please retry later",
          ),
        };
      }

      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      return {
        ok: false,
        response: jsonError(
          c,
          401,
          "UNAUTHORIZED",
          "Invalid or revoked Authorization Bearer token",
        ),
      };
    }

    // No Authorization header provided:
    if (config.authMode === "dev" && config.devToken === null) {
      return {
        ok: true,
        identity: {
          authenticated: true,
          role: "dev",
          ownerId: "dev:local",
          inviteTokenId: null,
          label: "ローカル開発",
          dailyLimitMinutes: config.defaultDailyUserMinutes,
        },
      };
    }

    return {
      ok: true,
      identity: {
        authenticated: false,
        role: "visitor",
        ownerId: null,
        inviteTokenId: null,
        label: null,
        dailyLimitMinutes: null,
      },
    };
  };

  const getEpisodeAudioVersion = (record: StoredEpisodeRecord): string => {
    const parsedMs = Date.parse(record.updatedAt);
    return Number.isFinite(parsedMs) ? String(parsedMs) : "0";
  };

  const resolveSignedAudioUrlForRecord = (
    record: StoredEpisodeRecord,
  ): string | null => {
    if (record.status !== "ready" || record.audioKey === null) {
      return null;
    }
    if (record.visibility === "public_curated") {
      return `/api/audio/${encodeURIComponent(record.id)}`;
    }
    return signer.signAudioUrl({
      episodeId: record.id,
      audioKey: record.audioKey,
      durationSec: record.durationActualSec,
      durationTargetMin: record.durationTargetMin,
      version: getEpisodeAudioVersion(record),
    }).url;
  };

  const formatEpisodeSummary = (
    record: StoredEpisodeRecord,
    isFavorite: boolean,
  ): EpisodeSummary =>
    repository.toEpisodeSummary(record, {
      isFavorite,
      audioUrlOverride: resolveSignedAudioUrlForRecord(record),
    });

  const formatEpisodeDetail = (
    record: StoredEpisodeRecord,
    isFavorite: boolean,
    canRegenerateSegments?: boolean,
  ): EpisodeDetail =>
    repository.toEpisodeDetail(record, {
      isFavorite,
      audioUrlOverride: resolveSignedAudioUrlForRecord(record),
      ...(canRegenerateSegments !== undefined ? { canRegenerateSegments } : {}),
    });

  const computeCanRegenerateSegments = async (
    record: StoredEpisodeRecord,
    identity: ResolvedCallerIdentity,
  ): Promise<boolean> => {
    if (
      record.status !== "ready" ||
      record.visibility !== "private" ||
      !identity.authenticated ||
      identity.ownerId === null ||
      record.ownerId !== identity.ownerId ||
      !record.segments ||
      record.segments.length === 0
    ) {
      return false;
    }
    return segmentStore.hasAllSegments(record.id, record.segments.length);
  };

  const formatCustomVoiceSummary = (
    record: StoredCustomVoiceRecord,
  ): CustomVoiceSummary => {
    const signedSample = signer.signVoiceSampleUrl({
      voiceId: record.id,
      sampleAudioKey: record.sampleAudioKey,
      durationSec: record.sampleDurationSec,
    });
    return voiceRepository.toCustomVoiceSummary(record, signedSample.url);
  };

  const corsAllowHeaders = effectiveAllowByok
    ? [...AUDIO_CORS_ALLOW_HEADERS, BYOK_API_KEY_HEADER]
    : [...AUDIO_CORS_ALLOW_HEADERS];

  app.use(
    "/api/*",
    cors({
      origin: (reqOrigin) => {
        if (config.corsOrigins === "*") {
          return "*";
        }
        if (!reqOrigin) {
          return null;
        }
        return isAllowedOrigin(reqOrigin) ? reqOrigin : null;
      },
      allowMethods: [...AUDIO_CORS_ALLOW_METHODS],
      allowHeaders: corsAllowHeaders,
      exposeHeaders: [...AUDIO_CORS_EXPOSE_HEADERS],
    }),
  );

  // Ensure audio range/disposition headers are always exposed even on non-CORS / wildcard calls.
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Access-Control-Expose-Headers")) {
      c.res.headers.set(
        "Access-Control-Expose-Headers",
        AUDIO_CORS_EXPOSE_HEADERS.join(", "),
      );
    }
  });

  const enforceWriteOrigin = (c: Context): Response | null => {
    const reqOrigin = c.req.header("origin");
    if (reqOrigin !== undefined && config.corsOrigins !== "*") {
      if (!isAllowedOrigin(reqOrigin.trim())) {
        return jsonError(
          c,
          403,
          "FORBIDDEN_ORIGIN",
          `Origin is not permitted for state-changing requests: ${reqOrigin}`,
        );
      }
    }
    return null;
  };

  app.get("/api/health", async (c) => {
    const ffmpeg = await ffmpegProbe();
    const { geminiApiKeyConfigured } = resolveServerConfig(env);
    const body: HealthResponse = {
      ok: ffmpeg.available,
      service: "yoshiyoshi-server",
      version,
      timestamp: new Date(nowFn()).toISOString(),
      capabilities: {
        ffmpeg,
        geminiApiKeyConfigured,
      },
    };
    return c.json(body, 200);
  });

  app.get("/api/presets", (c) => {
    const body: PresetsResponse = {
      locale: DEFAULT_LOCALE,
      presets: PRESETS,
      voices: VOICES,
      ambients: AMBIENTS,
      triggers: TRIGGERS,
      triggerIntensities: TRIGGER_INTENSITIES,
      gainSteps: GAIN_STEPS,
      durationTiers: DURATION_TIERS,
      playbackModes: PLAYBACK_MODES,
      sleepTimerOptions: SLEEP_TIMER_OPTIONS,
    };
    return c.json(body, 200);
  });

  /**
   * Enforces strict authenticated BYOK guard whenever `X-Gemini-Api-Key` header is explicitly present
   * (including empty or whitespace-only values — never silently falls back to hosted billing):
   * 1. `allowByok !== true` -> `403 BYOK_DISABLED`;
   * 2. Unauthenticated caller -> `401 BYOK_AUTH_REQUIRED` (zero anonymous BYOK; preserves 429 rate-limit);
   * 3. Malformed / empty key (not 16..256 visible ASCII chars) -> `400 INVALID_BYOK_KEY` (zero raw key echo).
   */
  const resolveAuthAndOptionalByok = (
    c: Context,
    unauthenticatedMessage: string,
  ):
    | {
        readonly ok: true;
        readonly identity: ResolvedCallerIdentity & {
          readonly authenticated: true;
          readonly ownerId: string;
        };
        readonly byokApiKey: string | null;
      }
    | { readonly ok: false; readonly response: Response } => {
    const rawByokHeader = c.req.header(BYOK_API_KEY_HEADER);
    const hasExplicitByokHeader = rawByokHeader !== undefined;

    if (hasExplicitByokHeader && !effectiveAllowByok) {
      return {
        ok: false,
        response: jsonError(
          c,
          403,
          "BYOK_DISABLED",
          "Bring-your-own-key (BYOK) mode is disabled on this server",
        ),
      };
    }

    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      if (hasExplicitByokHeader && authOutcome.response.status === 401) {
        c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
        return {
          ok: false,
          response: jsonError(
            c,
            401,
            "BYOK_AUTH_REQUIRED",
            "Valid authentication is required to use BYOK mode",
          ),
        };
      }
      return authOutcome;
    }

    const { identity } = authOutcome;
    if (!identity.authenticated || identity.ownerId === null) {
      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      if (hasExplicitByokHeader) {
        return {
          ok: false,
          response: jsonError(
            c,
            401,
            "BYOK_AUTH_REQUIRED",
            "Valid authentication is required to use BYOK mode",
          ),
        };
      }
      return {
        ok: false,
        response: jsonError(c, 401, "UNAUTHORIZED", unauthenticatedMessage),
      };
    }

    let byokApiKey: string | null = null;
    if (hasExplicitByokHeader) {
      const keyCheck = validateByokApiKey(rawByokHeader);
      if (!keyCheck.ok) {
        return {
          ok: false,
          response: jsonError(
            c,
            400,
            "INVALID_BYOK_KEY",
            "Invalid X-Gemini-Api-Key header format (expected 16..256 visible ASCII characters without whitespace)",
          ),
        };
      }
      byokApiKey = keyCheck.value;
    }

    return {
      ok: true,
      identity: {
        ...identity,
        authenticated: true,
        ownerId: identity.ownerId,
      },
      byokApiKey,
    };
  };

  app.get("/api/me", (c) => {
    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;
    const dayBucket = computeQuotaDayBucket(
      new Date(nowFn()),
      config.quotaTimezone,
    );
    const quota =
      identity.authenticated &&
      identity.ownerId !== null &&
      identity.dailyLimitMinutes !== null
        ? repository.getQuotaSnapshot({
            ownerId: identity.ownerId,
            dayBucket,
            timezone: config.quotaTimezone,
            dailyLimitMinutes: identity.dailyLimitMinutes,
          })
        : null;
    const privateEpisodeCount =
      identity.authenticated && identity.ownerId !== null
        ? repository.countPrivateEpisodesByOwner(identity.ownerId)
        : 0;

    const body: AuthMeResponse = {
      authenticated: identity.authenticated,
      authMode: config.authMode,
      role: identity.role,
      ownerId: identity.ownerId,
      label: identity.label,
      quota,
      byokEnabled: effectiveAllowByok,
      privateEpisodeCount,
      maxPrivateEpisodesPerUser: effectiveMaxPrivateEpisodesPerUser,
    };
    return c.json(body, 200);
  });

  // ==================== CUSTOM VOICES (VOICE DESIGN STUDIO) ====================

  app.get("/api/voices", (c) => {
    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;
    if (!identity.authenticated || identity.ownerId === null) {
      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      return jsonError(
        c,
        401,
        "UNAUTHORIZED",
        "Authentication Bearer token is required to list custom voices",
      );
    }

    const storedVoices = voiceRepository.listByOwner(identity.ownerId);
    const body: ListCustomVoicesResponse = {
      voices: storedVoices.map((record) => formatCustomVoiceSummary(record)),
      limits: voiceRepository.getLimitsForOwner(identity.ownerId),
    };
    return c.json(body, 200);
  });

  app.post("/api/voices", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authByok = resolveAuthAndOptionalByok(
      c,
      "Authentication Bearer token is required to design custom voices",
    );
    if (!authByok.ok) {
      return authByok.response;
    }
    const { identity, byokApiKey } = authByok;

    if (byokApiKey !== null) {
      return jsonError(
        c,
        400,
        "BYOK_NOT_SUPPORTED_FOR_VOICE_DESIGN",
        "BYOK mode is not supported for custom voice design; custom voices belong to the server's hosted Google project",
        byokApiKey,
      );
    }

    if (!isJsonContentType(c.req.header("content-type"))) {
      return jsonError(
        c,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return jsonError(c, 400, "INVALID_JSON", "Request body must be valid JSON");
    }

    const validated = validateCreateCustomVoiceRequest(rawBody);
    if (!validated.ok) {
      return jsonError(c, 400, "VALIDATION_ERROR", validated.error);
    }

    if (!hasCustomVoiceDesignClient && !resolveGeminiKey()) {
      return jsonError(
        c,
        503,
        "GEMINI_API_KEY_MISSING",
        "Server GEMINI_API_KEY is not configured",
      );
    }

    const reservation = voiceRepository.reserveCreationSlot(identity.ownerId);
    if (!reservation.ok) {
      return jsonError(
        c,
        reservation.status,
        reservation.code,
        reservation.message,
      );
    }

    let createdVoiceId: string | null = null;
    let sampleAudioKey: string | null = null;
    let sampleWriteAttempted = false;
    const tempVoiceDir = path.join(effectiveDataDir, "tmp");
    const tempSampleMp3Path = path.join(
      tempVoiceDir,
      `.voice-sample-${randomUUID()}.mp3`,
    );

    try {
      const created = await voiceDesignClient.createVoice({
        displayName: validated.value.displayName,
        prompt: validated.value.prompt,
        signal: c.req.raw.signal,
      });
      createdVoiceId = created.voiceId;
      sampleAudioKey =
        typeof audioStore.audioKeyForVoiceSample === "function"
          ? audioStore.audioKeyForVoiceSample(created.voiceId)
          : audioKeyForVoiceSample(created.voiceId);

      await audioStore.ensureReady();
      await mkdir(tempVoiceDir, { recursive: true });

      let transcodedDurationSec: number;
      if (typeof audioStore.putFile === "function") {
        const transcoded = await voiceSampleTranscoder({
          wavBuffer: created.sampleAudio.wavBuffer,
          sourceDurationSec: created.sampleAudio.durationSec,
          outputMp3Path: tempSampleMp3Path,
          signal: c.req.raw.signal,
        });
        transcodedDurationSec = transcoded.durationSec;
        sampleWriteAttempted = true;
        await audioStore.putFile(sampleAudioKey, transcoded.outputMp3Path, {
          contentType: "audio/mpeg",
          signal: c.req.raw.signal,
        });
      } else {
        const directTarget = audioStore.resolveFilePath(sampleAudioKey);
        await mkdir(path.dirname(directTarget), { recursive: true });
        sampleWriteAttempted = true;
        const transcoded = await voiceSampleTranscoder({
          wavBuffer: created.sampleAudio.wavBuffer,
          sourceDurationSec: created.sampleAudio.durationSec,
          outputMp3Path: directTarget,
          signal: c.req.raw.signal,
        });
        transcodedDurationSec = transcoded.durationSec;
      }

      const stored = reservation.slot.commit({
        id: created.voiceId,
        displayName: validated.value.displayName,
        prompt: validated.value.prompt,
        language: validated.value.language ?? DEFAULT_LOCALE,
        sampleAudioKey,
        sampleDurationSec: transcodedDurationSec,
        createdAt: new Date(nowFn()).toISOString(),
        expiresAt: created.expireTime,
      });

      const body: CreateCustomVoiceResponse = {
        voice: formatCustomVoiceSummary(stored),
        limits: voiceRepository.getLimitsForOwner(identity.ownerId),
      };
      return c.json(body, 201);
    } catch (error) {
      if (createdVoiceId !== null) {
        // Compensate immediately to reclaim Google's 200-voice project quota when
        // local transcoding, AudioStore upload, or SQLite persistence fails.
        await voiceDesignClient.deleteVoice(createdVoiceId).catch(() => undefined);
      }
      if (sampleWriteAttempted && sampleAudioKey !== null) {
        await audioStore.delete(sampleAudioKey).catch(() => false);
      }

      if (error instanceof GeminiContractError) {
        const status =
          error.code === "BAD_REQUEST"
            ? 400
            : error.code === "RATE_LIMITED"
              ? 429
              : error.code === "TIMEOUT"
                ? 504
                : 502;
        return jsonError(c, status, `GEMINI_${error.code}`, error.message);
      }

      return jsonError(
        c,
        500,
        "VOICE_CREATE_FAILED",
        error instanceof Error
          ? error.message
          : "Failed to create and persist custom voice",
      );
    } finally {
      reservation.slot.release();
      await rm(tempSampleMp3Path, { force: true }).catch(() => undefined);
    }
  });

  app.on(["GET", "HEAD"], "/api/voices/:id/sample", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!isDesignedVoiceId(id)) {
      return jsonError(c, 400, "INVALID_VOICE_ID", "Invalid custom voice id");
    }

    const record = voiceRepository.getById(id);
    if (!record) {
      return jsonError(
        c,
        404,
        "VOICE_NOT_FOUND",
        `Custom voice not found: ${id}`,
      );
    }

    if (
      !signer.verifyVoiceSampleSignature({
        voiceId: record.id,
        sampleAudioKey: record.sampleAudioKey,
        rawExp: c.req.query("exp"),
        rawSig: c.req.query("sig"),
      })
    ) {
      return jsonError(
        c,
        403,
        "INVALID_MEDIA_SIGNATURE",
        "Missing, invalid, or expired media signature for custom voice sample",
      );
    }

    if (typeof audioStore.resolveRedirectUrl === "function") {
      const method = c.req.method.toUpperCase() === "HEAD" ? "HEAD" : "GET";
      const redirectUrl = audioStore.resolveRedirectUrl(record.sampleAudioKey, {
        method,
        visibility: "private",
      });
      if (redirectUrl !== null) {
        const headers = new Headers();
        headers.set("Location", redirectUrl);
        headers.set("Cache-Control", "private, no-store");
        return new Response(null, {
          status: 302,
          headers,
        });
      }
    }

    const audioInfo = await audioStore.stat(record.sampleAudioKey);
    if (!audioInfo) {
      return jsonError(
        c,
        404,
        "AUDIO_NOT_FOUND",
        `Sample audio missing for custom voice: ${id}`,
      );
    }

    const response = await serveAudioFileWithRange({
      method: c.req.method,
      filePath: audioInfo.filePath,
      rangeHeader: c.req.header("range"),
      ifRangeHeader: c.req.header("if-range"),
      contentType: "audio/mpeg",
      cacheControl: "private, max-age=3600",
    });

    if (!response) {
      return jsonError(
        c,
        404,
        "AUDIO_NOT_FOUND",
        `Sample audio missing for custom voice: ${id}`,
      );
    }
    return response;
  });

  app.delete("/api/voices/:id", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;
    if (!identity.authenticated || identity.ownerId === null) {
      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      return jsonError(
        c,
        401,
        "UNAUTHORIZED",
        "Authentication Bearer token is required to delete custom voices",
      );
    }

    const id = c.req.param("id") ?? "";
    if (!isDesignedVoiceId(id)) {
      return jsonError(c, 400, "INVALID_VOICE_ID", "Invalid custom voice id");
    }

    const existing = voiceRepository.getById(id);
    if (!existing) {
      return jsonError(
        c,
        404,
        "VOICE_NOT_FOUND",
        `Custom voice not found: ${id}`,
      );
    }
    if (existing.ownerId !== identity.ownerId) {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "You do not have permission to delete this custom voice",
      );
    }

    if (!hasCustomVoiceDesignClient && !resolveGeminiKey()) {
      return jsonError(
        c,
        503,
        "GEMINI_API_KEY_MISSING",
        "Server GEMINI_API_KEY is not configured",
      );
    }

    try {
      // Upstream 200 & 404 both resolve as cleaned; non-404 errors throw so we keep
      // the local record for retry and avoid leaking Google's 200-voice quota.
      await voiceDesignClient.deleteVoice(existing.id, {
        signal: c.req.raw.signal,
      });
    } catch (error) {
      return jsonError(
        c,
        502,
        "UPSTREAM_VOICE_DELETE_FAILED",
        error instanceof Error
          ? error.message
          : "Failed to delete custom voice from Gemini",
      );
    }

    voiceRepository.deleteByIdForOwner(existing.id, identity.ownerId);
    await audioStore.delete(existing.sampleAudioKey).catch(() => false);

    return c.json(
      {
        ok: true,
        id: existing.id,
        limits: voiceRepository.getLimitsForOwner(identity.ownerId),
      },
      200,
    );
  });

  app.get("/api/episodes", (c) => {
    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const visibleRows = repository.listVisibleEpisodeRecords(
      authOutcome.identity.ownerId,
    );
    const body: ListEpisodesResponse = {
      episodes: visibleRows.map(({ record, isFavorite }) =>
        formatEpisodeSummary(record, isFavorite),
      ),
    };
    return c.json(body, 200);
  });

  app.post("/api/episodes", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authByok = resolveAuthAndOptionalByok(
      c,
      "Authentication Bearer token is required to create episodes",
    );
    if (!authByok.ok) {
      return authByok.response;
    }
    const { identity, byokApiKey } = authByok;

    if (!isJsonContentType(c.req.header("content-type"))) {
      return jsonError(
        c,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
        byokApiKey ?? undefined,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return jsonError(
        c,
        400,
        "INVALID_JSON",
        "Request body must be valid JSON",
        byokApiKey ?? undefined,
      );
    }

    const validated = validateCreateEpisodeRequest(rawBody);
    if (!validated.ok) {
      return jsonError(
        c,
        400,
        "VALIDATION_ERROR",
        validated.error,
        byokApiKey ?? undefined,
      );
    }

    let voiceDisplayName: string | undefined;
    if (isDesignedVoiceId(validated.value.voice)) {
      if (byokApiKey !== null) {
        return jsonError(
          c,
          400,
          "BYOK_PREBUILT_VOICES_ONLY",
          "BYOK mode supports prebuilt voices only; custom voices belong to the server's hosted Google project",
          byokApiKey,
        );
      }
      const customVoice = voiceRepository.getById(validated.value.voice);
      if (!customVoice) {
        return jsonError(
          c,
          404,
          "VOICE_NOT_FOUND",
          `Custom voice not found: ${validated.value.voice}`,
        );
      }
      if (customVoice.ownerId !== identity.ownerId) {
        return jsonError(
          c,
          403,
          "FORBIDDEN",
          "You do not have permission to use this custom voice",
        );
      }
      voiceDisplayName = customVoice.displayName;
    }

    const nowDate = new Date(nowFn());

    if (byokApiKey !== null) {
      const created = repository.createByokEpisode({
        ownerId: identity.ownerId,
        inviteTokenId: identity.inviteTokenId,
        maxPrivateEpisodesPerUser: effectiveMaxPrivateEpisodesPerUser,
        byokUserConcurrencyLimit: effectiveByokUserConcurrencyLimit,
        byokConcurrencyLimit: effectiveByokConcurrency,
        extraUserByokActive: activeByokRegensByOwner.get(identity.ownerId) ?? 0,
        extraGlobalByokActive: activeByokRegensTotal,
        now: nowDate,
        episode: validated.value,
      });

      if (!created.ok) {
        if (created.status === 401) {
          c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
        }
        return jsonError(
          c,
          created.status,
          created.code,
          created.message,
          byokApiKey,
        );
      }

      const episode = runner.enqueueReservedEpisode(created.record, {
        isFavorite: false,
        byokApiKey,
      });
      return c.json(episode, 202);
    }

    if (!hasCustomGeminiClients && !resolveGeminiKey()) {
      return jsonError(
        c,
        503,
        "GEMINI_API_KEY_MISSING",
        "Server GEMINI_API_KEY is not configured",
      );
    }

    const dayBucket = computeQuotaDayBucket(nowDate, config.quotaTimezone);
    const reserved = repository.reserveQuotaAndCreateEpisode({
      ownerId: identity.ownerId,
      inviteTokenId: identity.inviteTokenId,
      dayBucket,
      timezone: config.quotaTimezone,
      userDailyLimitMinutes:
        identity.dailyLimitMinutes ?? config.defaultDailyUserMinutes,
      globalDailyLimitMinutes: config.dailyGlobalMinutes,
      userConcurrencyLimit,
      globalConcurrencyLimit,
      maxPrivateEpisodesPerUser: effectiveMaxPrivateEpisodesPerUser,
      now: nowDate,
      episode: {
        ...validated.value,
        ...(voiceDisplayName !== undefined ? { voiceDisplayName } : {}),
      },
    });

    if (!reserved.ok) {
      if (reserved.status === 401) {
        c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      }
      return jsonError(c, reserved.status, reserved.code, reserved.message);
    }

    const episode = runner.enqueueReservedEpisode(reserved.record, {
      isFavorite: false,
    });
    return c.json(episode, 202);
  });

  app.get("/api/episodes/:id", async (c) => {
    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;

    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }
    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }

    if (
      record.visibility === "private" &&
      (!identity.authenticated || record.ownerId !== identity.ownerId)
    ) {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "You do not have permission to access this private episode",
      );
    }

    const isFavorite = repository.isEpisodeFavorited(identity.ownerId, id);
    const canRegenerateSegments = await computeCanRegenerateSegments(
      record,
      identity,
    );
    return c.json(
      formatEpisodeDetail(record, isFavorite, canRegenerateSegments),
      200,
    );
  });

  app.post("/api/episodes/:id/segments/:index/regenerate", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authByok = resolveAuthAndOptionalByok(
      c,
      "Authentication Bearer token is required to regenerate segments",
    );
    if (!authByok.ok) {
      return authByok.response;
    }
    const { identity } = authByok;
    let activeByokKey: string | null = authByok.byokApiKey;

    if (!isJsonContentType(c.req.header("content-type"))) {
      return jsonError(
        c,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
        activeByokKey ?? undefined,
      );
    }

    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(
        c,
        400,
        "INVALID_EPISODE_ID",
        "Invalid episode id",
        activeByokKey ?? undefined,
      );
    }

    const rawIndex = c.req.param("index") ?? "";
    if (!STRICT_SEGMENT_INDEX_PATTERN.test(rawIndex)) {
      return jsonError(
        c,
        400,
        "INVALID_SEGMENT_INDEX",
        `Segment index must be a non-negative integer: ${rawIndex}`,
        activeByokKey ?? undefined,
      );
    }
    const segmentIndex = Number(rawIndex);
    if (!Number.isSafeInteger(segmentIndex) || segmentIndex > MAX_SEGMENT_INDEX) {
      return jsonError(
        c,
        400,
        "INVALID_SEGMENT_INDEX",
        `Segment index out of supported range: ${rawIndex}`,
        activeByokKey ?? undefined,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return jsonError(
        c,
        400,
        "INVALID_JSON",
        "Request body must be valid JSON",
        activeByokKey ?? undefined,
      );
    }

    const validated = validateRegenerateSegmentRequest(rawBody);
    if (!validated.ok) {
      return jsonError(
        c,
        400,
        "VALIDATION_ERROR",
        validated.error,
        activeByokKey ?? undefined,
      );
    }

    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(
        c,
        404,
        "EPISODE_NOT_FOUND",
        `Episode not found: ${id}`,
        activeByokKey ?? undefined,
      );
    }

    if (record.visibility === "public_curated") {
      return jsonError(
        c,
        403,
        "CURATED_EPISODE_IMMUTABLE",
        "Public curated episodes cannot be edited or regenerated",
        activeByokKey ?? undefined,
      );
    }

    if (record.ownerId !== identity.ownerId) {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "You do not have permission to edit this private episode",
        activeByokKey ?? undefined,
      );
    }

    if (activeByokKey !== null && isDesignedVoiceId(record.voice)) {
      return jsonError(
        c,
        400,
        "BYOK_PREBUILT_VOICES_ONLY",
        "BYOK mode supports prebuilt voices only; custom voices belong to the server's hosted Google project",
        activeByokKey,
      );
    }

    if (
      record.status !== "ready" ||
      !record.audioKey ||
      runner.isEpisodeActive(id)
    ) {
      return jsonError(
        c,
        409,
        "EPISODE_NOT_READY",
        `Episode is not ready for segment regeneration (status=${record.status})`,
        activeByokKey ?? undefined,
      );
    }

    if (
      !record.segments ||
      record.segments.length === 0 ||
      segmentIndex >= record.segments.length
    ) {
      return jsonError(
        c,
        400,
        "INVALID_SEGMENT_INDEX",
        `Segment index ${segmentIndex} out of bounds (0..${Math.max(0, (record.segments?.length ?? 0) - 1)})`,
        activeByokKey ?? undefined,
      );
    }

    if (activeByokKey === null && !hasCustomGeminiClients && !resolveGeminiKey()) {
      return jsonError(
        c,
        503,
        "GEMINI_API_KEY_MISSING",
        "Server GEMINI_API_KEY is not configured",
      );
    }

    if (closed || c.req.raw.signal.aborted) {
      return jsonError(
        c,
        409,
        "SEGMENT_REGENERATION_ABORTED",
        "Request was already aborted or server is shutting down",
      );
    }

    if (activeRegenerations.has(id)) {
      return jsonError(
        c,
        409,
        "EPISODE_REGENERATING",
        "A segment regeneration is already in progress for this episode",
      );
    }

    const regenController = new AbortController();
    let resolveRegenDone!: () => void;
    const regenDonePromise = new Promise<void>((resolve) => {
      resolveRegenDone = resolve;
    });
    const regenEntry: ActiveRegenerationEntry = {
      controller: regenController,
      promise: regenDonePromise,
      deleteRequested: false,
    };
    activeRegenerations.set(id, regenEntry);

    const onClientAbort = (): void => {
      regenController.abort(
        c.req.raw.signal.reason ??
          new DOMException("Client disconnected", "AbortError"),
      );
    };
    c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });

    const regenTempDir = path.join(
      effectiveDataDir,
      "tmp",
      `regen-${record.id}-${randomUUID()}`,
    );
    const previousAudioKey = record.audioKey;
    let nextAudioKey: string | null = null;
    let nextAudioWritten = false;
    let prevSegmentWavBackup: Buffer | null = null;
    let segmentWavReplaced = false;
    let ledgerId: string | null = null;
    let ledgerCommitted = false;
    let releaseByokSlot: (() => void) | null = null;
    let releaseByokRegenAccounting: (() => void) | null = null;

    const rollbackUncommittedWrites = async (): Promise<void> => {
      if (ledgerCommitted) {
        return;
      }
      if (
        segmentWavReplaced &&
        prevSegmentWavBackup !== null &&
        !regenEntry.deleteRequested &&
        repository.getEpisodeRecord(id) !== null
      ) {
        await segmentStore
          .writeSegmentWav(record.id, segmentIndex, prevSegmentWavBackup)
          .catch(() => undefined);
        segmentWavReplaced = false;
      }
      if (nextAudioWritten && nextAudioKey !== null) {
        await audioStore.delete(nextAudioKey).catch(() => false);
        nextAudioWritten = false;
      }
    };

    try {
      const hasAllSegments = await segmentStore.hasAllSegments(
        record.id,
        record.segments.length,
      );
      if (regenEntry.deleteRequested || !repository.getEpisodeRecord(id)) {
        return jsonError(
          c,
          404,
          "EPISODE_NOT_FOUND",
          `Episode not found: ${id}`,
          activeByokKey ?? undefined,
        );
      }
      if (!hasAllSegments) {
        return jsonError(
          c,
          409,
          "SEGMENT_AUDIO_UNAVAILABLE",
          "Cached per-segment WAV audio is unavailable for this episode",
          activeByokKey ?? undefined,
        );
      }

      const regenSeedSalt = `regen:${record.id}:${randomUUID()}`;

      if (activeByokKey !== null) {
        const accessCheck = repository.verifyByokSegmentRegenerationAccess({
          episodeId: record.id,
          ownerId: identity.ownerId,
          inviteTokenId: identity.inviteTokenId,
          byokUserConcurrencyLimit: effectiveByokUserConcurrencyLimit,
          byokConcurrencyLimit: effectiveByokConcurrency,
          extraUserByokActive:
            activeByokRegensByOwner.get(identity.ownerId) ?? 0,
          extraGlobalByokActive: activeByokRegensTotal,
        });
        if (!accessCheck.ok) {
          if (accessCheck.status === 401) {
            c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
          }
          return jsonError(
            c,
            accessCheck.status,
            accessCheck.code,
            accessCheck.message,
            activeByokKey,
          );
        }
        // Reserve in-process BYOK accounting synchronously right after BEGIN IMMEDIATE verification.
        releaseByokRegenAccounting = acquireByokRegenAccounting(
          identity.ownerId,
        );
        releaseByokSlot = await runner.acquireByokSlot(regenController.signal);
      } else {
        const nowDate = new Date(nowFn());
        const dayBucket = computeQuotaDayBucket(nowDate, config.quotaTimezone);
        const reserved = repository.reserveSegmentRegenerationQuota({
          episodeId: record.id,
          ownerId: identity.ownerId,
          inviteTokenId: identity.inviteTokenId,
          dayBucket,
          timezone: config.quotaTimezone,
          userDailyLimitMinutes:
            identity.dailyLimitMinutes ?? config.defaultDailyUserMinutes,
          globalDailyLimitMinutes: config.dailyGlobalMinutes,
          now: nowDate,
        });

        if (!reserved.ok) {
          if (reserved.status === 401) {
            c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
          }
          return jsonError(c, reserved.status, reserved.code, reserved.message);
        }

        ledgerId = reserved.ledgerId;
      }

      const currentSegments = record.segments;
      const targetSeg = currentSegments[segmentIndex]!;
      const nextText = validated.value.text ?? targetSeg.text;
      const nextPanStart =
        validated.value.pan !== undefined
          ? validated.value.pan
          : targetSeg.panStart;
      const nextPanEnd =
        validated.value.pan !== undefined
          ? validated.value.pan
          : targetSeg.panEnd;
      const nextPauseAfterMs =
        validated.value.pauseAfterMs ?? targetSeg.pauseAfterMs;

      const updatedSegments: ScriptSegment[] = currentSegments.map((seg, i) =>
        i === segmentIndex
          ? {
              index: seg.index,
              text: nextText,
              pauseAfterMs: nextPauseAfterMs,
              panStart: nextPanStart,
              panEnd: nextPanEnd,
              ...(seg.triggers && seg.triggers.length > 0
                ? { triggers: seg.triggers }
                : {}),
            }
          : seg,
      );

      const lockedStyle = PRESET_MAP[record.presetId].lockedStyle;
      const synthesized = await ttsClient.synthesizeSegment({
        episodeId: record.id,
        segmentIndex,
        text: nextText,
        voice: record.voice,
        style: lockedStyle,
        seedSalt: ledgerId ?? regenSeedSalt,
        ...(activeByokKey !== null ? { apiKey: activeByokKey } : {}),
        signal: regenController.signal,
      });

      if (
        regenEntry.deleteRequested ||
        regenController.signal.aborted ||
        closed ||
        !repository.getEpisodeRecord(id)
      ) {
        throw new DOMException("Regeneration aborted", "AbortError");
      }

      await mkdir(regenTempDir, { recursive: true });
      await audioStore.ensureReady();

      // Stage new segment WAV in temporary directory first (original cached WAV remains untouched until full commit).
      const tempNewSegWavPath = path.join(regenTempDir, "seg-new.wav");
      await writeFile(tempNewSegWavPath, synthesized.extracted.wavBuffer);

      const episodeId = record.id;
      const binauralWavPath = path.join(regenTempDir, "binaural-stereo.wav");
      async function* streamUpdatedSegments(): AsyncIterable<BinauralEpisodeSegmentInput> {
        for (let i = 0; i < updatedSegments.length; i += 1) {
          if (regenEntry.deleteRequested || regenController.signal.aborted) {
            throw new DOMException("Regeneration aborted", "AbortError");
          }
          const segMeta = updatedSegments[i]!;
          const wavBytes =
            i === segmentIndex
              ? synthesized.extracted.wavBuffer
              : await segmentStore.readSegmentWav(episodeId, i);
          const parsedPcm = parseWavBuffer(wavBytes);
          yield {
            audio: parsedPcm,
            panStart: segMeta.panStart,
            panEnd: segMeta.panEnd,
            pauseAfterMs: segMeta.pauseAfterMs,
            ...(segMeta.triggers && segMeta.triggers.length > 0
              ? { triggers: segMeta.triggers }
              : {}),
          };
        }
      }

      const binauralResult = await renderBinauralEpisodeToWav({
        outputWavPath: binauralWavPath,
        segments: streamUpdatedSegments(),
        playbackMode: record.playbackMode,
        triggersDir: effectiveTriggersDir,
      });

      if (
        regenEntry.deleteRequested ||
        regenController.signal.aborted ||
        closed ||
        !repository.getEpisodeRecord(id)
      ) {
        throw new DOMException("Regeneration aborted", "AbortError");
      }

      // Master to a temporary MP3 first so any mastering failure leaves the original main MP3 intact.
      const tempMasteredMp3Path = path.join(regenTempDir, "mastered.mp3");
      await ffmpegMaster.masterWavToMp3({
        inputWavPath: binauralWavPath,
        outputMp3Path: tempMasteredMp3Path,
        signal: regenController.signal,
      });

      if (
        regenEntry.deleteRequested ||
        regenController.signal.aborted ||
        closed ||
        !repository.getEpisodeRecord(id)
      ) {
        throw new DOMException("Regeneration aborted", "AbortError");
      }

      // Compute a strictly new versioned audioKey so previousAudioKey is NEVER overwritten in place.
      const prevUpdatedMs = Date.parse(record.updatedAt);
      const commitNowMs = nowFn();
      const nextUpdatedMs = Number.isFinite(prevUpdatedMs)
        ? Math.max(commitNowMs, prevUpdatedMs + 1)
        : commitNowMs;
      let candidateAudioKey = audioKeyForEpisodeVersion(
        record.id,
        String(nextUpdatedMs),
      );
      if (candidateAudioKey === previousAudioKey) {
        candidateAudioKey = audioKeyForEpisodeVersion(
          record.id,
          `${nextUpdatedMs}_${randomBytes(4).toString("hex")}`,
        );
      }
      nextAudioKey = candidateAudioKey;

      // Read original segment WAV backup BEFORE mutating segment cache so rollback can restore it verbatim.
      prevSegmentWavBackup = await segmentStore.readSegmentWav(
        record.id,
        segmentIndex,
      );

      // Step 1: Publish mastered MP3 to the unreferenced versioned `nextAudioKey` (original `previousAudioKey` untouched).
      nextAudioWritten = true;
      if (typeof audioStore.putFile === "function") {
        await audioStore.putFile(nextAudioKey, tempMasteredMp3Path, {
          contentType: "audio/mpeg",
          signal: regenController.signal,
        });
      } else {
        const targetPath = audioStore.resolveFilePath(nextAudioKey);
        await mkdir(path.dirname(targetPath), { recursive: true });
        try {
          await rename(tempMasteredMp3Path, targetPath);
        } catch {
          await copyFile(tempMasteredMp3Path, targetPath);
        }
      }

      if (
        regenEntry.deleteRequested ||
        regenController.signal.aborted ||
        closed ||
        !repository.getEpisodeRecord(id)
      ) {
        throw new DOMException("Regeneration aborted", "AbortError");
      }

      // Step 2: Atomically replace cached segment WAV (original bytes backed up in `prevSegmentWavBackup`).
      await segmentStore.writeSegmentWav(
        record.id,
        segmentIndex,
        synthesized.extracted.wavBuffer,
      );
      segmentWavReplaced = true;

      // Step 3: Commit SQLite (`audio_key`, `script_json`, `duration_actual_sec`, `updated_at`, `usage_ledger='committed'`)
      // while re-checking abort/shutdown/delete inside `BEGIN IMMEDIATE`.
      const committed = repository.commitRegeneratedEpisode({
        episodeId: record.id,
        ownerId: identity.ownerId,
        ledgerId,
        inviteTokenId: identity.inviteTokenId,
        previousAudioKey,
        audioKey: nextAudioKey,
        segments: updatedSegments,
        durationActualSec: binauralResult.wav.durationSec,
        updatedAtMs: nextUpdatedMs,
        shouldAbort: () =>
          regenEntry.deleteRequested ||
          regenController.signal.aborted ||
          closed,
        now: new Date(nextUpdatedMs),
      });

      if (!committed.ok) {
        await rollbackUncommittedWrites();
        if (committed.reason === "ABORTED") {
          if (regenEntry.deleteRequested || !repository.getEpisodeRecord(id)) {
            return jsonError(
              c,
              404,
              "EPISODE_NOT_FOUND",
              `Episode was deleted during segment regeneration: ${id}`,
            );
          }
          return jsonError(
            c,
            409,
            "SEGMENT_REGENERATION_ABORTED",
            "Segment regeneration was aborted",
          );
        }
        return jsonError(
          c,
          committed.reason === "CONFLICT" ? 409 : 404,
          committed.reason === "CONFLICT"
            ? "EPISODE_CONFLICT"
            : "EPISODE_NOT_FOUND",
          committed.reason === "CONFLICT"
            ? `Episode audio changed concurrently: ${id}`
            : `Episode not found: ${id}`,
        );
      }
      ledgerCommitted = true;

      // Step 4: Invalidate old `/mix` cache and best-effort delete now-unreferenced `previousAudioKey`.
      await mixer.invalidateEpisode(record.id).catch(() => 0);
      if (previousAudioKey !== nextAudioKey) {
        await audioStore.delete(previousAudioKey).catch(() => false);
      }

      const isFavorite = repository.isEpisodeFavorited(
        identity.ownerId,
        record.id,
      );
      const responseBody: RegenerateSegmentResponse = {
        episode: formatEpisodeDetail(committed.record, isFavorite, true),
        regeneratedIndex: segmentIndex,
        audioVersion: committed.audioVersion,
      };
      return c.json(responseBody, 200);
    } catch (error) {
      await rollbackUncommittedWrites();
      if (ledgerId !== null && !ledgerCommitted) {
        repository.refundUsageLedgerById(ledgerId);
      }

      const redactKey = activeByokKey ?? undefined;

      if (regenEntry.deleteRequested || !repository.getEpisodeRecord(id)) {
        return jsonError(
          c,
          404,
          "EPISODE_NOT_FOUND",
          `Episode was deleted during segment regeneration: ${id}`,
          redactKey,
        );
      }

      if (error instanceof GeminiContractError) {
        if (
          (error.code === "NOT_FOUND" || error.httpStatus === 404) &&
          isDesignedVoiceId(record.voice)
        ) {
          return jsonError(
            c,
            404,
            "CUSTOM_VOICE_NOT_FOUND",
            `Custom voice no longer exists upstream: ${record.voice}`,
            redactKey,
          );
        }
        const status =
          error.code === "BAD_REQUEST" || error.code === "SAFETY_BLOCKED"
            ? 400
            : error.code === "RATE_LIMITED"
              ? 429
              : error.code === "TIMEOUT"
                ? 504
                : 502;
        return jsonError(
          c,
          status,
          `GEMINI_${error.code}`,
          error.message,
          redactKey,
        );
      }

      if (error instanceof GeminiTtsQaError) {
        return jsonError(c, 502, error.code, error.message, redactKey);
      }

      if (error instanceof FfmpegMasterError) {
        return jsonError(
          c,
          error.code === "SUBPROCESS_TIMEOUT" ? 504 : 500,
          `MASTER_${error.code}`,
          error.message,
          redactKey,
        );
      }

      if (error instanceof AudioFormatError) {
        return jsonError(
          c,
          500,
          `AUDIO_${error.code}`,
          error.message,
          redactKey,
        );
      }

      if (error instanceof TriggerAssetError) {
        return jsonError(
          c,
          500,
          `TRIGGER_${error.code}`,
          error.message,
          redactKey,
        );
      }

      if (error instanceof R2AudioStoreError) {
        return jsonError(c, 502, error.code, error.message, redactKey);
      }

      if (regenController.signal.aborted) {
        return jsonError(
          c,
          409,
          "SEGMENT_REGENERATION_ABORTED",
          "Segment regeneration was aborted",
          redactKey,
        );
      }

      return jsonError(
        c,
        500,
        "SEGMENT_REGENERATE_FAILED",
        error instanceof Error
          ? error.message
          : "Failed to regenerate segment",
        redactKey,
      );
    } finally {
      activeByokKey = null;
      const slotRelease = releaseByokSlot;
      releaseByokSlot = null;
      slotRelease?.();
      const accountingRelease = releaseByokRegenAccounting;
      releaseByokRegenAccounting = null;
      accountingRelease?.();
      if (ledgerId !== null && !ledgerCommitted) {
        repository.refundUsageLedgerById(ledgerId);
      }
      c.req.raw.signal.removeEventListener("abort", onClientAbort);
      await rm(regenTempDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (activeRegenerations.get(id) === regenEntry) {
        activeRegenerations.delete(id);
      }
      resolveRegenDone();
    }
  });

  app.patch("/api/episodes/:id", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;
    if (!identity.authenticated || identity.ownerId === null) {
      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      return jsonError(
        c,
        401,
        "UNAUTHORIZED",
        "Authentication Bearer token is required",
      );
    }

    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    if (!isJsonContentType(c.req.header("content-type"))) {
      return jsonError(
        c,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return jsonError(c, 400, "INVALID_JSON", "Request body must be valid JSON");
    }

    const validated = validatePatchEpisodeRequest(rawBody);
    if (!validated.ok) {
      return jsonError(c, 400, "VALIDATION_ERROR", validated.error);
    }

    const patched = repository.patchEpisode({
      id,
      ownerId: identity.ownerId,
      ...validated.value,
      nowIso: new Date(nowFn()).toISOString(),
    });

    if (!patched.ok) {
      if (patched.reason === "NOT_FOUND") {
        return jsonError(c, 404, "EPISODE_NOT_FOUND", patched.message);
      }
      return jsonError(c, 403, "FORBIDDEN", patched.message);
    }

    return c.json(
      formatEpisodeSummary(patched.record, patched.isFavorite),
      200,
    );
  });

  app.delete("/api/episodes/:id", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;
    if (!identity.authenticated || identity.ownerId === null) {
      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      return jsonError(
        c,
        401,
        "UNAUTHORIZED",
        "Missing or invalid Authorization Bearer token",
      );
    }

    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    const existing = repository.getEpisodeRecord(id);
    if (!existing) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }

    if (
      existing.visibility !== "private" ||
      existing.ownerId !== identity.ownerId
    ) {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        existing.visibility === "public_curated"
          ? "Public curated episodes cannot be deleted"
          : "Cannot delete another user's private episode",
      );
    }

    if (
      runner.isEpisodeActive(id) ||
      !isTerminalEpisodeStatus(existing.status)
    ) {
      return jsonError(
        c,
        409,
        "EPISODE_IN_PROGRESS",
        "Cannot delete episode while generation is still in progress",
      );
    }

    const inFlightRegen = activeRegenerations.get(id);
    if (inFlightRegen !== undefined) {
      inFlightRegen.deleteRequested = true;
      inFlightRegen.controller.abort(
        new DOMException("Episode deleted", "AbortError"),
      );
      await inFlightRegen.promise;
    }

    const deletedRecord = repository.deleteEpisode(id);
    const keysToDelete = new Set<string>();
    if (existing.audioKey) {
      keysToDelete.add(existing.audioKey);
    }
    if (deletedRecord?.audioKey) {
      keysToDelete.add(deletedRecord.audioKey);
    }
    for (const key of keysToDelete) {
      await audioStore.delete(key).catch(() => false);
    }
    await segmentStore.deleteEpisodeSegments(id).catch(() => false);
    await mixer.invalidateEpisode(id).catch(() => 0);

    return c.json({ ok: true, id }, 200);
  });

  const handleIssueMixUrl = async (c: Context): Promise<Response> => {
    if (c.req.method === "POST") {
      const originErr = enforceWriteOrigin(c);
      if (originErr !== null) {
        return originErr;
      }
    }

    const authOutcome = resolveCallerAuth(c);
    if (!authOutcome.ok) {
      return authOutcome.response;
    }
    const { identity } = authOutcome;

    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    let rawAmbient: unknown = c.req.query("ambient");
    let rawGainStep: unknown = c.req.query("gainStep");
    let rawDownload: unknown = c.req.query("download");

    if (c.req.method === "POST") {
      const contentTypeHeader = c.req.header("content-type");
      if (
        contentTypeHeader !== undefined &&
        !isJsonContentType(contentTypeHeader)
      ) {
        return jsonError(
          c,
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Content-Type must be application/json",
        );
      }

      const rawBodyText = await c.req.text();
      if (
        contentTypeHeader === undefined &&
        (rawBodyText.length > 0 || rawAmbient === undefined)
      ) {
        return jsonError(
          c,
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Content-Type must be application/json",
        );
      }

      if (
        rawBodyText.length > 0 ||
        (contentTypeHeader !== undefined && rawAmbient === undefined)
      ) {
        let rawBody: unknown;
        try {
          rawBody = JSON.parse(rawBodyText);
        } catch {
          return jsonError(
            c,
            400,
            "INVALID_JSON",
            "Request body must be valid JSON",
          );
        }
        if (
          rawAmbient === undefined &&
          typeof rawBody === "object" &&
          rawBody !== null
        ) {
          const rec = rawBody as Record<string, unknown>;
          rawAmbient = rec.ambient;
          rawGainStep = rec.gainStep;
          rawDownload = rec.download;
        }
      }
    }

    const parsedMix = parseMixQueryValues({
      rawAmbient,
      rawGainStep,
      rawDownload,
    });
    if (!parsedMix.ok) {
      return jsonError(c, 400, parsedMix.code, parsedMix.message);
    }

    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }

    if (
      record.visibility === "private" &&
      (!identity.authenticated || record.ownerId !== identity.ownerId)
    ) {
      return jsonError(
        c,
        403,
        "FORBIDDEN",
        "You do not have permission to sign mix URLs for this private episode",
      );
    }

    if (record.status !== "ready" || !record.audioKey) {
      return jsonError(
        c,
        409,
        "EPISODE_NOT_READY",
        `Episode audio is not ready for mixing (status=${record.status})`,
      );
    }

    if (record.visibility === "public_curated") {
      const query = new URLSearchParams({
        ambient: parsedMix.ambient,
        gainStep: String(parsedMix.gainStep),
        download: String(parsedMix.download),
      });
      const body: MixUrlResponse = {
        url: `/api/episodes/${encodeURIComponent(record.id)}/mix?${query.toString()}`,
        expiresAt: null,
      };
      return c.json(body, 200);
    }

    const signed = signer.signMixUrl({
      episodeId: record.id,
      audioKey: record.audioKey,
      ambient: parsedMix.ambient,
      gainStep: parsedMix.gainStep,
      download: parsedMix.download,
      durationSec: record.durationActualSec,
      durationTargetMin: record.durationTargetMin,
      version: getEpisodeAudioVersion(record),
    });

    const body: MixUrlResponse = {
      url: signed.url,
      expiresAt: signed.expiresAt,
    };
    return c.json(body, 200);
  };

  app.get("/api/episodes/:id/mix-url", handleIssueMixUrl);
  app.post("/api/episodes/:id/mix-url", handleIssueMixUrl);

  app.on(["GET", "HEAD"], "/api/audio/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }

    if (record.visibility === "private") {
      if (
        !record.audioKey ||
        !signer.verifyAudioSignature({
          episodeId: record.id,
          audioKey: record.audioKey,
          rawExp: c.req.query("exp"),
          rawSig: c.req.query("sig"),
        })
      ) {
        return jsonError(
          c,
          403,
          "INVALID_MEDIA_SIGNATURE",
          "Missing, invalid, or expired media signature for private audio",
        );
      }
    }

    if (record.status !== "ready" || !record.audioKey) {
      return jsonError(
        c,
        409,
        "EPISODE_NOT_READY",
        `Episode audio is not ready (status=${record.status})`,
      );
    }

    if (typeof audioStore.resolveRedirectUrl === "function") {
      const method = c.req.method.toUpperCase() === "HEAD" ? "HEAD" : "GET";
      const redirectUrl = audioStore.resolveRedirectUrl(record.audioKey, {
        method,
        visibility: record.visibility,
      });
      if (redirectUrl !== null) {
        const headers = new Headers();
        headers.set("Location", redirectUrl);
        headers.set("Cache-Control", "private, no-store");
        return new Response(null, {
          status: 302,
          headers,
        });
      }
    }

    const audioInfo = await audioStore.stat(record.audioKey);
    if (!audioInfo) {
      return jsonError(
        c,
        404,
        "AUDIO_NOT_FOUND",
        `Audio file missing for episode: ${id}`,
      );
    }

    const response = await serveAudioFileWithRange({
      method: c.req.method,
      filePath: audioInfo.filePath,
      rangeHeader: c.req.header("range"),
      ifRangeHeader: c.req.header("if-range"),
      contentType: "audio/mpeg",
      cacheControl:
        record.visibility === "public_curated"
          ? "public, max-age=3600"
          : "private, max-age=3600",
    });

    if (!response) {
      return jsonError(
        c,
        404,
        "AUDIO_NOT_FOUND",
        `Audio file missing for episode: ${id}`,
      );
    }
    return response;
  });

  app.on(["GET", "HEAD"], "/api/ambient/:id", async (c) => {
    const id = c.req.param("id");
    if (!isAmbientTrackId(id)) {
      return jsonError(
        c,
        400,
        "INVALID_AMBIENT",
        `Unsupported ambient track id: ${id} (allowed: rain | fireplace | night_breeze)`,
      );
    }

    const resolved = await resolveAmbientFile(effectiveAmbientDir, id);
    if (!resolved.ok) {
      const status = resolved.code === "AMBIENT_NOT_FOUND" ? 404 : 400;
      return jsonError(c, status, resolved.code, resolved.message);
    }

    const response = await serveAudioFileWithRange({
      method: c.req.method,
      filePath: resolved.filePath,
      rangeHeader: c.req.header("range"),
      ifRangeHeader: c.req.header("if-range"),
      cacheControl: "public, max-age=86400, immutable",
    });

    if (!response) {
      return jsonError(
        c,
        404,
        "AMBIENT_NOT_FOUND",
        `Ambient loop asset not found for ${id}`,
      );
    }
    return response;
  });

  app.on(["GET", "HEAD"], "/api/episodes/:id/mix", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    const parsedMix = parseMixQueryValues({
      rawAmbient: c.req.query("ambient"),
      rawGainStep: c.req.query("gainStep"),
      rawDownload: c.req.query("download"),
    });
    if (!parsedMix.ok) {
      const message = parsedMix.message.replace(/^Parameter /, "Query parameter ");
      return jsonError(c, 400, parsedMix.code, message);
    }
    const isDownload = parsedMix.download === 1;

    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }

    if (record.visibility === "private") {
      if (
        !record.audioKey ||
        !signer.verifyMixSignature({
          episodeId: record.id,
          audioKey: record.audioKey,
          ambient: parsedMix.ambient,
          gainStep: parsedMix.gainStep,
          download: parsedMix.download,
          rawExp: c.req.query("exp"),
          rawSig: c.req.query("sig"),
        })
      ) {
        return jsonError(
          c,
          403,
          "INVALID_MEDIA_SIGNATURE",
          "Missing, invalid, or expired media signature for private episode mix",
        );
      }
    }

    if (record.status !== "ready" || !record.audioKey) {
      return jsonError(
        c,
        409,
        "EPISODE_NOT_READY",
        `Episode audio is not ready for mixing (status=${record.status})`,
      );
    }

    const isHead = c.req.method.toUpperCase() === "HEAD";
    const isPassthroughSelection =
      parsedMix.ambient === "none" || parsedMix.gainStep === 0;
    const cacheControl =
      record.visibility === "public_curated"
        ? "public, max-age=3600"
        : "private, max-age=3600";
    const contentDisposition = isDownload
      ? `attachment; filename="yoshiyoshi-${record.id}.mp3"`
      : undefined;

    let passthroughCleanup: (() => Promise<void>) | undefined;
    let deferTempVoiceCleanupToStream = false;

    try {
      const audioKey = record.audioKey;
      const hasRemoteDownloader =
        typeof audioStore.downloadToTempFile === "function";

      // Fast metadata-only HEAD for R2 passthrough (`ambient=none` or `gainStep=0`): zero R2 GET bytes!
      if (isHead && isPassthroughSelection && hasRemoteDownloader) {
        const remoteStat = await audioStore.stat(audioKey);
        if (!remoteStat) {
          return jsonError(
            c,
            404,
            "AUDIO_NOT_FOUND",
            `Primary voice MP3 missing for episode: ${id}`,
          );
        }
        return serveAudioHeadFromMetadata({
          sizeBytes: remoteStat.sizeBytes,
          mtimeMs: remoteStat.mtimeMs,
          rangeHeader: c.req.header("range"),
          ifRangeHeader: c.req.header("if-range"),
          contentType: "audio/mpeg",
          cacheControl,
          ...(contentDisposition ? { contentDisposition } : {}),
        });
      }

      let localVoicePath: string | undefined;
      if (!hasRemoteDownloader) {
        const voiceInfo = await audioStore.stat(audioKey);
        if (!voiceInfo) {
          return jsonError(
            c,
            404,
            "AUDIO_NOT_FOUND",
            `Primary voice MP3 missing for episode: ${id}`,
          );
        }
        localVoicePath = voiceInfo.filePath;
      }

      const mixed = await mixer.mix({
        episodeId: record.id,
        ...(hasRemoteDownloader
          ? {
              acquireVoiceMp3: (jobSignal) =>
                audioStore.downloadToTempFile!(
                  audioKey,
                  path.join(effectiveDataDir, "tmp"),
                  jobSignal,
                ),
            }
          : { voiceMp3Path: localVoicePath }),
        ambient: parsedMix.ambient,
        gainStep: parsedMix.gainStep,
        signal: c.req.raw.signal,
      });
      passthroughCleanup = mixed.cleanup;

      if (!repository.getEpisodeRecord(id)) {
        await mixer.invalidateEpisode(id).catch(() => 0);
        return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
      }

      const response = await serveAudioFileWithRange({
        method: c.req.method,
        filePath: mixed.filePath,
        rangeHeader: c.req.header("range"),
        ifRangeHeader: c.req.header("if-range"),
        contentType: "audio/mpeg",
        cacheControl,
        ...(contentDisposition ? { contentDisposition } : {}),
      });

      if (!response) {
        return jsonError(
          c,
          500,
          "MIX_OUTPUT_MISSING",
          "Mixed MP3 file could not be read",
        );
      }

      if (
        passthroughCleanup !== undefined &&
        mixed.passthrough &&
        response.body !== null
      ) {
        deferTempVoiceCleanupToStream = true;
        return attachStreamCleanup(response, passthroughCleanup);
      }
      return response;
    } catch (error) {
      if (error instanceof AudioMixerError) {
        if (error.code === "VOICE_NOT_FOUND") {
          return jsonError(
            c,
            404,
            "AUDIO_NOT_FOUND",
            `Primary voice MP3 missing for episode: ${id}`,
          );
        }
        const status =
          error.code === "AMBIENT_NOT_FOUND"
            ? 404
            : error.code === "MIX_RENDER_FAILED"
              ? 500
              : 400;
        return jsonError(c, status, error.code, error.message);
      }
      return jsonError(
        c,
        500,
        "MIX_INTERNAL_ERROR",
        error instanceof Error ? error.message : "Failed to mix episode audio",
      );
    } finally {
      if (passthroughCleanup !== undefined && !deferTempVoiceCleanupToStream) {
        await passthroughCleanup().catch(() => undefined);
      }
    }
  });

  if (effectiveWebDir !== null) {
    app.use(
      "*",
      createStaticWebMiddleware({
        webDir: effectiveWebDir,
        extraMediaAndConnectOrigins: audioStore.allowedMediaOrigins,
      }),
    );
  }

  app.notFound((c) => {
    const body: ApiErrorResponse = {
      error: {
        code: "NOT_FOUND",
        message: `Route not found: ${c.req.method} ${c.req.path}`,
      },
    };
    return c.json(body, 404);
  });

  return {
    app,
    config,
    repository,
    voiceRepository,
    audioStore,
    segmentStore,
    mixer,
    runner,
    signer,
    cleanupExpiredPrivateEpisodes,
    async close(): Promise<void> {
      closed = true;
      if (ttlTimer !== null) {
        clearInterval(ttlTimer);
        ttlTimer = null;
      }
      for (const entry of activeRegenerations.values()) {
        entry.controller.abort(
          new DOMException("Server shutting down", "AbortError"),
        );
      }
      if (activeRegenerations.size > 0) {
        await Promise.allSettled(
          Array.from(activeRegenerations.values(), (entry) => entry.promise),
        );
      }
      if (activeCleanupPromise !== null) {
        await activeCleanupPromise.catch(() => undefined);
      }
      await runner.shutdown();
      if (ownsRepository) {
        repository.close();
      }
    },
  };
}

export function createApp(options: ServerAppOptions = {}): Hono {
  return createServerRuntime(options).app;
}
