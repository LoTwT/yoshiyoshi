import { createHash, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AMBIENTS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESETS,
  SLEEP_TIMER_OPTIONS,
  VOICES,
  isAmbientId,
  isAmbientTrackId,
  isTerminalEpisodeStatus,
  parseGainStepParam,
  validateCreateEpisodeRequest,
  type AmbientTrackId,
  type ApiErrorResponse,
  type FfmpegHealthInfo,
  type GainStep,
  type HealthResponse,
  type ListEpisodesResponse,
  type PresetsResponse,
} from "@yoshiyoshi/shared";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { AudioMixer, AudioMixerError } from "./audio/mixer.ts";
import { probeFfmpeg } from "./ffmpeg.ts";
import { GeminiTtsClient, ScriptPlanner } from "./gemini/index.ts";
import { serveAudioFileWithRange } from "./http/range-stream.ts";
import {
  EpisodeRunner,
  type AudioMasterLike,
  type ScriptPlannerLike,
  type TtsClientLike,
} from "./pipeline/episode-runner.ts";
import { LocalAudioStore, type AudioStore } from "./storage/audio-store.ts";
import { EpisodeRepository } from "./storage/episode-repository.ts";

const DEFAULT_REPO_DATA_DIR = path.resolve(
  fileURLToPath(new URL("../../../data", import.meta.url)),
);

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_DEV_ORIGIN_PATTERN =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.0\.2\.2)(?::\d{1,5})?$/i;

export const AUDIO_CORS_ALLOW_METHODS = [
  "GET",
  "HEAD",
  "POST",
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

export interface ResolvedServerConfig {
  readonly host: string;
  readonly port: number;
  readonly isLoopback: boolean;
  readonly devToken: string | null;
  readonly corsOrigins: readonly string[] | "*" | null;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly ambientDir: string;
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

  // Phase 1 fail-closed guard: binding any non-loopback address strictly requires YOSHI_DEV_TOKEN.
  if (!isLoopback && devToken === null) {
    throw new Error(
      `Refusing to bind non-loopback YOSHI_HOST (${rawHost}) without a non-empty YOSHI_DEV_TOKEN`,
    );
  }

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

  return {
    host,
    port: parsedPort,
    isLoopback,
    devToken,
    corsOrigins,
    dataDir,
    dbPath,
    ambientDir,
    // Strictly read standard GEMINI_API_KEY only; never hardcode FURIFURI_* fallback.
    geminiApiKeyConfigured: Boolean(env.GEMINI_API_KEY?.trim()),
  };
}

export function verifyBearerTokenTimingSafe(
  authorizationHeader: string | null | undefined,
  expectedToken: string,
): boolean {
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

export interface ServerAppOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly ffmpegProbe?: () => Promise<FfmpegHealthInfo>;
  readonly version?: string;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly ambientDir?: string;
  readonly repository?: EpisodeRepository;
  readonly audioStore?: AudioStore;
  readonly mixer?: AudioMixer;
  readonly scriptPlanner?: ScriptPlannerLike;
  readonly ttsClient?: TtsClientLike;
  readonly ffmpegMaster?: AudioMasterLike;
  readonly maxPipelineConcurrency?: number;
  readonly episodeTimeoutMsOverride?: number;
}

export interface ServerRuntime {
  readonly app: Hono;
  readonly config: ResolvedServerConfig;
  readonly repository: EpisodeRepository;
  readonly audioStore: AudioStore;
  readonly mixer: AudioMixer;
  readonly runner: EpisodeRunner;
  close(): Promise<void>;
}

function jsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 415 | 500 | 503,
  code: string,
  message: string,
): Response {
  const body: ApiErrorResponse = {
    error: {
      code,
      message,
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

async function resolveAmbientFile(
  ambientDir: string,
  trackId: AmbientTrackId,
): Promise<
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly code: "FORBIDDEN_AMBIENT_FORMAT" | "AMBIENT_NOT_FOUND"; readonly message: string }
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
  const ffmpegProbe = options.ffmpegProbe ?? (() => probeFfmpeg());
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
  const effectiveDbPath =
    options.dbPath ??
    (hasExplicitDiskPersistence
      ? env.YOSHI_DB_PATH?.trim()
        ? config.dbPath
        : path.join(effectiveDataDir, "yoshiyoshi.sqlite")
      : ":memory:");

  const ownsRepository = options.repository === undefined;
  const repository = options.repository ?? new EpisodeRepository(effectiveDbPath);
  const audioStore =
    options.audioStore ??
    new LocalAudioStore(path.join(effectiveDataDir, "episodes"));
  const mixer =
    options.mixer ??
    new AudioMixer({
      cacheDir: path.join(effectiveDataDir, "mix-cache"),
      ambientDir: effectiveAmbientDir,
    });

  const hasCustomGeminiClients =
    options.scriptPlanner !== undefined && options.ttsClient !== undefined;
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

  const runner = new EpisodeRunner({
    repository,
    audioStore,
    tempDir: path.join(effectiveDataDir, "tmp"),
    scriptPlanner,
    ttsClient,
    ffmpegMaster: options.ffmpegMaster,
    maxConcurrency: options.maxPipelineConcurrency,
    episodeTimeoutMsOverride: options.episodeTimeoutMsOverride,
  });

  const app = new Hono();

  const configuredOriginSet =
    Array.isArray(config.corsOrigins) ? new Set(config.corsOrigins) : null;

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
      allowHeaders: [...AUDIO_CORS_ALLOW_HEADERS],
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

  const enforceWriteAuth = (c: Context): Response | null => {
    if (config.devToken === null) {
      return null;
    }
    const authHeader = c.req.header("authorization");
    if (!verifyBearerTokenTimingSafe(authHeader, config.devToken)) {
      c.header("WWW-Authenticate", 'Bearer realm="yoshiyoshi"');
      return jsonError(
        c,
        401,
        "UNAUTHORIZED",
        "Missing or invalid Authorization Bearer token",
      );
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
      timestamp: new Date().toISOString(),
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
      gainSteps: GAIN_STEPS,
      durationTiers: DURATION_TIERS,
      playbackModes: PLAYBACK_MODES,
      sleepTimerOptions: SLEEP_TIMER_OPTIONS,
    };
    return c.json(body, 200);
  });

  app.get("/api/episodes", (c) => {
    const body: ListEpisodesResponse = {
      episodes: repository.listEpisodes(),
    };
    return c.json(body, 200);
  });

  app.post("/api/episodes", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authErr = enforceWriteAuth(c);
    if (authErr !== null) {
      return authErr;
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

    const validated = validateCreateEpisodeRequest(rawBody);
    if (!validated.ok) {
      return jsonError(c, 400, "VALIDATION_ERROR", validated.error);
    }

    if (!hasCustomGeminiClients && !resolveGeminiKey()) {
      return jsonError(
        c,
        503,
        "GEMINI_API_KEY_MISSING",
        "Server GEMINI_API_KEY is not configured",
      );
    }

    const episode = runner.enqueue(validated.value);
    return c.json(episode, 202);
  });

  app.get("/api/episodes/:id", (c) => {
    const id = c.req.param("id");
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }
    const detail = repository.getEpisodeDetail(id);
    if (!detail) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }
    return c.json(detail, 200);
  });

  app.delete("/api/episodes/:id", async (c) => {
    const originErr = enforceWriteOrigin(c);
    if (originErr !== null) {
      return originErr;
    }

    const authErr = enforceWriteAuth(c);
    if (authErr !== null) {
      return authErr;
    }

    const id = c.req.param("id");
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    const existing = repository.getEpisodeRecord(id);
    if (!existing) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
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

    repository.deleteEpisode(id);
    if (existing.audioKey) {
      await audioStore.delete(existing.audioKey).catch(() => false);
    }
    await mixer.invalidateEpisode(id).catch(() => 0);

    return c.json({ ok: true, id }, 200);
  });

  app.on(["GET", "HEAD"], "/api/audio/:id", async (c) => {
    const id = c.req.param("id");
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }
    if (record.status !== "ready" || !record.audioKey) {
      return jsonError(
        c,
        409,
        "EPISODE_NOT_READY",
        `Episode audio is not ready (status=${record.status})`,
      );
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
      cacheControl: "private, max-age=3600",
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
    const id = c.req.param("id");
    if (!SAFE_EPISODE_ID_PATTERN.test(id)) {
      return jsonError(c, 400, "INVALID_EPISODE_ID", "Invalid episode id");
    }

    const rawAmbient = c.req.query("ambient");
    if (!isAmbientId(rawAmbient)) {
      return jsonError(
        c,
        400,
        "INVALID_AMBIENT",
        "Query parameter ambient must be one of: none | rain | fireplace | night_breeze",
      );
    }

    const rawGainStep = c.req.query("gainStep");
    let gainStep: GainStep | null;
    if (rawAmbient === "none" && rawGainStep === undefined) {
      gainStep = 0;
    } else {
      gainStep = parseGainStepParam(rawGainStep);
    }
    if (gainStep === null) {
      return jsonError(
        c,
        400,
        "INVALID_GAIN_STEP",
        "Query parameter gainStep must be one of: 0 | 20 | 40 | 60 | 80",
      );
    }

    const rawDownload = c.req.query("download");
    if (
      rawDownload !== undefined &&
      rawDownload !== "0" &&
      rawDownload !== "1"
    ) {
      return jsonError(
        c,
        400,
        "INVALID_DOWNLOAD_PARAM",
        "Query parameter download must be 0 or 1",
      );
    }
    const isDownload = rawDownload === "1";

    const record = repository.getEpisodeRecord(id);
    if (!record) {
      return jsonError(c, 404, "EPISODE_NOT_FOUND", `Episode not found: ${id}`);
    }
    if (record.status !== "ready" || !record.audioKey) {
      return jsonError(
        c,
        409,
        "EPISODE_NOT_READY",
        `Episode audio is not ready for mixing (status=${record.status})`,
      );
    }

    const voiceInfo = await audioStore.stat(record.audioKey);
    if (!voiceInfo) {
      return jsonError(
        c,
        404,
        "AUDIO_NOT_FOUND",
        `Primary voice MP3 missing for episode: ${id}`,
      );
    }

    try {
      const mixed = await mixer.mix({
        episodeId: record.id,
        voiceMp3Path: voiceInfo.filePath,
        ambient: rawAmbient,
        gainStep,
        signal: c.req.raw.signal,
      });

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
        cacheControl: "private, max-age=3600",
        ...(isDownload
          ? {
              contentDisposition: `attachment; filename="yoshiyoshi-${record.id}.mp3"`,
            }
          : {}),
      });

      if (!response) {
        return jsonError(
          c,
          500,
          "MIX_OUTPUT_MISSING",
          "Mixed MP3 file could not be read",
        );
      }
      return response;
    } catch (error) {
      if (error instanceof AudioMixerError) {
        const status =
          error.code === "AMBIENT_NOT_FOUND" || error.code === "VOICE_NOT_FOUND"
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
    }
  });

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
    audioStore,
    mixer,
    runner,
    async close(): Promise<void> {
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
