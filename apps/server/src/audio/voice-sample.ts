import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FfmpegMasterError,
  runSubprocess,
} from "./ffmpeg-master.ts";

export const DEFAULT_VOICE_SAMPLE_MAX_DURATION_SEC = 20;
export const DEFAULT_VOICE_SAMPLE_FADE_OUT_SEC = 1.2;
export const DEFAULT_VOICE_SAMPLE_TIMEOUT_MS = 30_000;

export interface TranscodeVoiceSampleRequest {
  readonly wavBuffer: Buffer;
  readonly sourceDurationSec: number;
  readonly outputMp3Path: string;
  readonly maxDurationSec?: number;
  readonly ffmpegBinary?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface TranscodeVoiceSampleResult {
  readonly outputMp3Path: string;
  readonly sizeBytes: number;
  readonly durationSec: number;
}

export type VoiceSampleTranscoder = (
  request: TranscodeVoiceSampleRequest,
) => Promise<TranscodeVoiceSampleResult>;

/**
 * Builds the lightweight `ffmpeg 9.1` filter graph for Voice Design sample previews:
 * - Caps overly long previews (`> maxDurationSec`, default `20s`) with a smooth tail fade-out
 *   so 96kbps CBR MP3 stays compact (`< 300 KiB`) and loads fast;
 * - Applies gentle high-pass, limiter, and single-pass EBU R128 loudness normalization
 *   matching the calm bedtime baseline.
 */
export function buildVoiceSampleFilterChain(
  sourceDurationSec: number,
  maxDurationSec: number = DEFAULT_VOICE_SAMPLE_MAX_DURATION_SEC,
): { readonly filter: string; readonly effectiveDurationSec: number } {
  const safeDuration =
    Number.isFinite(sourceDurationSec) && sourceDurationSec > 0
      ? sourceDurationSec
      : maxDurationSec;
  const effectiveDurationSec = Math.min(safeDuration, maxDurationSec);
  const filters: string[] = [];

  if (safeDuration > maxDurationSec) {
    filters.push(`atrim=0:${maxDurationSec.toFixed(2)}`);
    filters.push("asetpts=PTS-STARTPTS");
    const fadeDur = Math.min(
      DEFAULT_VOICE_SAMPLE_FADE_OUT_SEC,
      Math.max(0.25, maxDurationSec * 0.15),
    );
    const fadeStart = Math.max(0, maxDurationSec - fadeDur);
    filters.push(`afade=t=out:st=${fadeStart.toFixed(2)}:d=${fadeDur.toFixed(2)}`);
  } else if (safeDuration >= 0.4) {
    const gentleFade = Math.min(0.15, safeDuration * 0.1);
    const fadeStart = Math.max(0, safeDuration - gentleFade);
    filters.push(`afade=t=out:st=${fadeStart.toFixed(2)}:d=${gentleFade.toFixed(2)}`);
  }

  filters.push("highpass=f=60");
  filters.push("alimiter=limit=-2dB:level=false");
  filters.push("loudnorm=I=-18:TP=-2:LRA=9");

  return {
    filter: filters.join(","),
    effectiveDurationSec: Number(effectiveDurationSec.toFixed(2)),
  };
}

/**
 * Transcodes a canonical C2PA-stripped Voice Design preview WAV into a compact
 * 96kbps CBR 44.1kHz stereo MP3 with Xing seek header (`-write_xing 1`, never `-cbr 1`).
 */
export async function transcodeVoiceSampleWavToMp3(
  request: TranscodeVoiceSampleRequest,
): Promise<TranscodeVoiceSampleResult> {
  if (request.wavBuffer.byteLength < 44) {
    throw new FfmpegMasterError(
      "INPUT_NOT_FOUND",
      "Voice sample WAV buffer is too small",
    );
  }

  const maxDurationSec =
    request.maxDurationSec ?? DEFAULT_VOICE_SAMPLE_MAX_DURATION_SEC;
  const ffmpegBinary = request.ffmpegBinary ?? "ffmpeg";
  const timeoutMs = request.timeoutMs ?? DEFAULT_VOICE_SAMPLE_TIMEOUT_MS;

  const outputDir = path.dirname(request.outputMp3Path);
  await mkdir(outputDir, { recursive: true });

  const token = randomUUID();
  const tempWavPath = path.join(outputDir, `.voice-sample-${token}.tmp.wav`);
  const tempMp3Path = path.join(outputDir, `.voice-sample-${token}.tmp.mp3`);

  const { filter, effectiveDurationSec } = buildVoiceSampleFilterChain(
    request.sourceDurationSec,
    maxDurationSec,
  );

  try {
    await writeFile(tempWavPath, request.wavBuffer);

    await runSubprocess(
      ffmpegBinary,
      [
        "-nostdin",
        "-hide_banner",
        "-y",
        "-i",
        tempWavPath,
        "-af",
        filter,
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
        tempMp3Path,
      ],
      {
        timeoutMs,
        signal: request.signal,
      },
    );

    const outStat = await stat(tempMp3Path).catch((cause: unknown) => {
      throw new FfmpegMasterError(
        "EMPTY_OUTPUT",
        `Transcoded voice sample MP3 missing: ${tempMp3Path}`,
        { cause },
      );
    });
    if (!outStat.isFile() || outStat.size === 0) {
      throw new FfmpegMasterError(
        "EMPTY_OUTPUT",
        "Transcoded voice sample MP3 is empty",
      );
    }

    await rename(tempMp3Path, request.outputMp3Path);
    return {
      outputMp3Path: request.outputMp3Path,
      sizeBytes: outStat.size,
      durationSec: effectiveDurationSec,
    };
  } finally {
    await rm(tempWavPath, { force: true }).catch(() => undefined);
    await rm(tempMp3Path, { force: true }).catch(() => undefined);
  }
}
