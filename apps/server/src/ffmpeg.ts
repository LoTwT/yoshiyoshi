import { execFile } from "node:child_process";
import type { FfmpegHealthInfo } from "@yoshiyoshi/shared";

const FFMPEG_PROBE_TIMEOUT_MS = 3000;
export const DEFAULT_FFMPEG_PROBE_CACHE_TTL_MS = 30_000;

export function parseFfmpegVersionLine(output: string): string | null {
  const firstLine = output.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine) {
    return null;
  }
  const match = /^ffmpeg version\s+([^\s]+)/i.exec(firstLine);
  return match?.[1] ?? firstLine;
}

export function probeFfmpeg(binary = "ffmpeg"): Promise<FfmpegHealthInfo> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ["-version"],
      { timeout: FFMPEG_PROBE_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          resolve({ available: false, version: null });
          return;
        }
        resolve({
          available: true,
          version: parseFfmpegVersionLine(stdout),
        });
      },
    );
  });
}

export interface CachedFfmpegProbeOptions {
  readonly ttlMs?: number;
  readonly probe?: () => Promise<FfmpegHealthInfo>;
  readonly now?: () => number;
}

/**
 * Wraps `probeFfmpeg` with a short TTL cache (default 30s) and concurrent
 * single-flight coalescing so burst `/api/health` checks do not fork redundant
 * `ffmpeg -version` child processes.
 */
export function createCachedFfmpegProbe(
  options: CachedFfmpegProbeOptions = {},
): () => Promise<FfmpegHealthInfo> {
  const ttlMs = options.ttlMs ?? DEFAULT_FFMPEG_PROBE_CACHE_TTL_MS;
  const runProbe = options.probe ?? (() => probeFfmpeg());
  const now = options.now ?? (() => Date.now());

  let cachedResult: FfmpegHealthInfo | null = null;
  let cachedExpiresAtMs = 0;
  let inFlight: Promise<FfmpegHealthInfo> | null = null;

  return (): Promise<FfmpegHealthInfo> => {
    const currentMs = now();
    if (cachedResult !== null && currentMs < cachedExpiresAtMs) {
      return Promise.resolve(cachedResult);
    }
    if (inFlight !== null) {
      return inFlight;
    }

    const flight = Promise.resolve()
      .then(() => runProbe())
      .then((result) => {
        if (ttlMs > 0) {
          cachedResult = result;
          cachedExpiresAtMs = now() + ttlMs;
        }
        return result;
      })
      .finally(() => {
        if (inFlight === flight) {
          inFlight = null;
        }
      });

    inFlight = flight;
    return flight;
  };
}
