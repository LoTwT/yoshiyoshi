import { execFile } from "node:child_process";
import type { FfmpegHealthInfo } from "@yoshiyoshi/shared";

const FFMPEG_PROBE_TIMEOUT_MS = 3000;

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
