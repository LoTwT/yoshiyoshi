import {
  AMBIENTS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESETS,
  SLEEP_TIMER_OPTIONS,
  VOICES,
  type ApiErrorResponse,
  type FfmpegHealthInfo,
  type HealthResponse,
  type PresetsResponse,
} from "@yoshiyoshi/shared";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { probeFfmpeg } from "./ffmpeg.ts";

export interface ServerAppOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly ffmpegProbe?: () => Promise<FfmpegHealthInfo>;
  readonly version?: string;
}

export function resolveServerConfig(env: NodeJS.ProcessEnv = process.env): {
  readonly host: string;
  readonly port: number;
  readonly geminiApiKeyConfigured: boolean;
} {
  const host = env.YOSHI_HOST?.trim() || env.HOST?.trim() || "127.0.0.1";
  const rawPort = env.YOSHI_PORT?.trim() || env.PORT?.trim() || "8787";
  const parsedPort = Number(rawPort);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new RangeError(`Invalid server port: ${rawPort}`);
  }
  return {
    host,
    port: parsedPort,
    // Strictly read standard GEMINI_API_KEY only; never hardcode FURIFURI_* fallback.
    geminiApiKeyConfigured: Boolean(env.GEMINI_API_KEY?.trim()),
  };
}

export function createApp(options: ServerAppOptions = {}): Hono {
  const env = options.env ?? process.env;
  const ffmpegProbe = options.ffmpegProbe ?? (() => probeFfmpeg());
  const version = options.version ?? "0.1.0";

  const app = new Hono();

  app.use(
    "/api/*",
    cors({
      origin: "*",
      allowMethods: ["GET", "HEAD", "POST", "OPTIONS"],
      exposeHeaders: ["Accept-Ranges", "Content-Range", "Content-Length"],
    }),
  );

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

  app.notFound((c) => {
    const body: ApiErrorResponse = {
      error: {
        code: "NOT_FOUND",
        message: `Route not found: ${c.req.method} ${c.req.path}`,
      },
    };
    return c.json(body, 404);
  });

  return app;
}
