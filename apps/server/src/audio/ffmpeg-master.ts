import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export const MASTER_PRE_FILTER_CHAIN =
  "highpass=f=60,equalizer=f=180:t=q:w=1.2:g=1.5,deesser=i=0.35:m=0.5:f=0.5,alimiter=limit=-2dB:level=false";

export const DEFAULT_TARGET_LUFS = -18;
export const DEFAULT_TARGET_TRUE_PEAK_DBTP = -2;
export const DEFAULT_TARGET_LRA = 9;
export const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000;

const MAX_CAPTURED_OUTPUT_BYTES = 256 * 1024;
const KILL_ESCALATION_MS = 2_000;

export type FfmpegMasterErrorCode =
  | "INPUT_NOT_FOUND"
  | "SUBPROCESS_TIMEOUT"
  | "SUBPROCESS_FAILED"
  | "LOUDNORM_PARSE_ERROR"
  | "SILENT_INPUT"
  | "EMPTY_OUTPUT";

export class FfmpegMasterError extends Error {
  readonly code: FfmpegMasterErrorCode;

  constructor(
    code: FfmpegMasterErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "FfmpegMasterError";
    this.code = code;
  }
}

export interface LoudnormMeasuredStats {
  readonly measuredI: number;
  readonly measuredTp: number;
  readonly measuredLra: number;
  readonly measuredThresh: number;
  readonly offset: number;
  readonly normalizationType: string | null;
}

export interface LoudnormPass2Summary {
  readonly inputI: number;
  readonly inputTp: number;
  readonly outputI: number;
  readonly outputTp: number;
  readonly outputLra: number;
  readonly normalizationType: string | null;
}

export interface SubprocessResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunSubprocessOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface FfmpegMasterOptions {
  readonly ffmpegBinary?: string;
  readonly timeoutMs?: number;
  readonly targetLufs?: number;
  readonly targetTruePeakDbtp?: number;
  readonly targetLra?: number;
}

export interface MasterWavToMp3Request {
  readonly inputWavPath: string;
  readonly outputMp3Path: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MasterWavToMp3Result {
  readonly outputMp3Path: string;
  readonly sizeBytes: number;
  readonly pass1: LoudnormMeasuredStats;
  readonly pass2: LoudnormPass2Summary | null;
}

export function resolveRemainingSubprocessTimeoutMs(
  deadlineMs: number | null,
  totalTimeoutMs: number,
  binary: string,
): number {
  if (deadlineMs === null) {
    return totalTimeoutMs;
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new FfmpegMasterError(
      "SUBPROCESS_TIMEOUT",
      `${binary} timed out after ${totalTimeoutMs}ms`,
    );
  }
  return remainingMs;
}

function appendBoundedChunk(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
): number {
  chunks.push(chunk);
  let total = currentBytes + chunk.byteLength;
  while (total > MAX_CAPTURED_OUTPUT_BYTES && chunks.length > 1) {
    const removed = chunks.shift();
    total -= removed?.byteLength ?? 0;
  }
  return total;
}

/**
 * Spawns an external binary with a strict argument array (`shell: false`),
 * bounded stdout/stderr capture, and deterministic timeout + abort cleanup.
 */
export function runSubprocess(
  binary: string,
  args: readonly string[],
  options: RunSubprocessOptions = {},
): Promise<SubprocessResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        new FfmpegMasterError(
          "SUBPROCESS_FAILED",
          `Subprocess ${binary} aborted before spawn`,
        ),
      );
      return;
    }

    const child = spawn(binary, [...args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killEscalationTimer: NodeJS.Timeout | null = null;

    const terminateChild = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      if (killEscalationTimer !== null) {
        return;
      }
      child.kill("SIGTERM");
      killEscalationTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, KILL_ESCALATION_MS);
      killEscalationTimer.unref();
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChild();
          }, timeoutMs)
        : null;
    timer?.unref();

    const onAbort = (): void => {
      terminateChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanupTimers = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (killEscalationTimer !== null) {
        clearTimeout(killEscalationTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBoundedChunk(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = appendBoundedChunk(stderrChunks, stderrBytes, chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(
        new FfmpegMasterError(
          "SUBPROCESS_FAILED",
          `Failed to spawn ${binary}: ${err.message}`,
          { cause: err },
        ),
      );
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanupTimers();

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (timedOut) {
        reject(
          new FfmpegMasterError(
            "SUBPROCESS_TIMEOUT",
            `${binary} timed out after ${timeoutMs}ms`,
          ),
        );
        return;
      }

      if (options.signal?.aborted) {
        reject(
          new FfmpegMasterError(
            "SUBPROCESS_FAILED",
            `${binary} was aborted`,
          ),
        );
        return;
      }

      if (code !== 0) {
        const tail = stderr.trim().slice(-600);
        reject(
          new FfmpegMasterError(
            "SUBPROCESS_FAILED",
            `${binary} exited with code=${String(code)} signal=${String(signal)}${tail ? `: ${tail}` : ""}`,
          ),
        );
        return;
      }

      resolve({ stdout, stderr });
    });
  });
}

function extractLastLoudnormJsonRecord(
  stderr: string,
): Record<string, unknown> {
  const matches = stderr.match(/\{[\s\S]*?\}/g);
  if (!matches || matches.length === 0) {
    throw new FfmpegMasterError(
      "LOUDNORM_PARSE_ERROR",
      "No loudnorm JSON block found in ffmpeg output",
    );
  }

  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i];
    if (!candidate || !candidate.includes('"input_i"')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Continue scanning earlier blocks if trailing braces were unrelated.
    }
  }

  throw new FfmpegMasterError(
    "LOUDNORM_PARSE_ERROR",
    "Failed to parse loudnorm JSON stats from ffmpeg stderr",
  );
}

function parseLoudnormNumber(
  record: Record<string, unknown>,
  key: string,
): number {
  const raw = record[key];
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new FfmpegMasterError(
      "LOUDNORM_PARSE_ERROR",
      `Missing loudnorm field ${JSON.stringify(key)}`,
    );
  }
  const str = String(raw).trim().toLowerCase();
  if (str === "-inf" || str === "inf" || str === "+inf" || str === "nan") {
    return str.startsWith("-") ? -Infinity : Infinity;
  }
  const num = Number(raw);
  if (Number.isNaN(num)) {
    throw new FfmpegMasterError(
      "LOUDNORM_PARSE_ERROR",
      `Invalid numeric loudnorm field ${key}=${JSON.stringify(raw)}`,
    );
  }
  return num;
}

function clampNumber(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function parseLoudnormPass1Stats(stderr: string): LoudnormMeasuredStats {
  const record = extractLastLoudnormJsonRecord(stderr);
  const rawI = parseLoudnormNumber(record, "input_i");
  const rawTp = parseLoudnormNumber(record, "input_tp");
  const rawLra = parseLoudnormNumber(record, "input_lra");
  const rawThresh = parseLoudnormNumber(record, "input_thresh");
  const rawOffset = parseLoudnormNumber(record, "target_offset");

  if (!Number.isFinite(rawI) || rawI <= -70 || !Number.isFinite(rawThresh)) {
    throw new FfmpegMasterError(
      "SILENT_INPUT",
      `Input audio is silent or below EBU R128 loudness gate (input_i=${String(record.input_i)})`,
    );
  }
  if (
    !Number.isFinite(rawTp) ||
    !Number.isFinite(rawLra) ||
    !Number.isFinite(rawOffset)
  ) {
    throw new FfmpegMasterError(
      "LOUDNORM_PARSE_ERROR",
      "Loudnorm Pass 1 produced non-finite measurement fields",
    );
  }

  return {
    measuredI: clampNumber(rawI, -99, 0),
    measuredTp: clampNumber(rawTp, -99, 99),
    measuredLra: clampNumber(rawLra, 0, 99),
    measuredThresh: clampNumber(rawThresh, -99, 0),
    offset: clampNumber(rawOffset, -99, 99),
    normalizationType:
      typeof record.normalization_type === "string"
        ? record.normalization_type
        : null,
  };
}

export function parseLoudnormPass2Summary(
  stderr: string,
): LoudnormPass2Summary | null {
  try {
    const record = extractLastLoudnormJsonRecord(stderr);
    const inputI = parseLoudnormNumber(record, "input_i");
    const inputTp = parseLoudnormNumber(record, "input_tp");
    const outputI = parseLoudnormNumber(record, "output_i");
    const outputTp = parseLoudnormNumber(record, "output_tp");
    const outputLra = parseLoudnormNumber(record, "output_lra");
    if (
      !Number.isFinite(inputI) ||
      !Number.isFinite(inputTp) ||
      !Number.isFinite(outputI) ||
      !Number.isFinite(outputTp) ||
      !Number.isFinite(outputLra)
    ) {
      return null;
    }
    return {
      inputI,
      inputTp,
      outputI,
      outputTp,
      outputLra,
      normalizationType:
        typeof record.normalization_type === "string"
          ? record.normalization_type
          : null,
    };
  } catch {
    return null;
  }
}

export function buildPass1MasterFilter(params: {
  readonly targetLufs: number;
  readonly targetTruePeakDbtp: number;
  readonly targetLra: number;
}): string {
  return `${MASTER_PRE_FILTER_CHAIN},loudnorm=I=${params.targetLufs}:TP=${params.targetTruePeakDbtp}:LRA=${params.targetLra}:print_format=json`;
}

export function buildPass2MasterFilter(
  params: {
    readonly targetLufs: number;
    readonly targetTruePeakDbtp: number;
    readonly targetLra: number;
  },
  measured: LoudnormMeasuredStats,
): string {
  const loudnormArgs = [
    `I=${params.targetLufs}`,
    `TP=${params.targetTruePeakDbtp}`,
    `LRA=${params.targetLra}`,
    `measured_I=${measured.measuredI.toFixed(2)}`,
    `measured_TP=${measured.measuredTp.toFixed(2)}`,
    `measured_LRA=${measured.measuredLra.toFixed(2)}`,
    `measured_thresh=${measured.measuredThresh.toFixed(2)}`,
    `offset=${measured.offset.toFixed(2)}`,
    "linear=true",
    "print_format=json",
  ].join(":");
  return `${MASTER_PRE_FILTER_CHAIN},loudnorm=${loudnormArgs}`;
}

/**
 * `ffmpeg 9.1` two-pass linear mastering engine:
 * - Pre-filter chain: `highpass=f=60,equalizer=f=180:t=q:w=1.2:g=1.5,deesser=i=0.35:m=0.5:f=0.5,alimiter=limit=-2dB:level=false`
 * - Pass 1: measures EBU R128 stats (`I=-18:TP=-2:LRA=9:print_format=json`)
 * - Pass 2: applies linear loudness normalization (`linear=true` + all `measured_*`) and encodes
 *   `96kbps` CBR `44.1kHz` stereo MP3 (`-c:a libmp3lame -b:a 96k -ar 44100 -write_xing 1`, never `-cbr 1`)
 *   via atomic temporary file rename with `finally` cleanup.
 */
export class FfmpegMaster {
  private readonly ffmpegBinary: string;
  private readonly timeoutMs: number;
  private readonly targetLufs: number;
  private readonly targetTruePeakDbtp: number;
  private readonly targetLra: number;

  constructor(options: FfmpegMasterOptions = {}) {
    this.ffmpegBinary = options.ffmpegBinary ?? "ffmpeg";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
    this.targetLufs = options.targetLufs ?? DEFAULT_TARGET_LUFS;
    this.targetTruePeakDbtp =
      options.targetTruePeakDbtp ?? DEFAULT_TARGET_TRUE_PEAK_DBTP;
    this.targetLra = options.targetLra ?? DEFAULT_TARGET_LRA;
  }

  async masterWavToMp3(
    request: MasterWavToMp3Request,
  ): Promise<MasterWavToMp3Result> {
    const { inputWavPath, outputMp3Path } = request;
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    const deadlineMs = timeoutMs > 0 ? Date.now() + timeoutMs : null;

    const inputStat = await stat(inputWavPath).catch((cause: unknown) => {
      throw new FfmpegMasterError(
        "INPUT_NOT_FOUND",
        `Input WAV file does not exist: ${inputWavPath}`,
        { cause },
      );
    });
    if (!inputStat.isFile() || inputStat.size === 0) {
      throw new FfmpegMasterError(
        "INPUT_NOT_FOUND",
        `Input WAV file is empty or not a regular file: ${inputWavPath}`,
      );
    }

    const targets = {
      targetLufs: this.targetLufs,
      targetTruePeakDbtp: this.targetTruePeakDbtp,
      targetLra: this.targetLra,
    };

    // Pass 1: loudness analysis into null muxer
    const pass1Filter = buildPass1MasterFilter(targets);
    const pass1Out = await runSubprocess(
      this.ffmpegBinary,
      [
        "-nostdin",
        "-hide_banner",
        "-i",
        inputWavPath,
        "-af",
        pass1Filter,
        "-vn",
        "-sn",
        "-dn",
        "-f",
        "null",
        "-",
      ],
      {
        timeoutMs: resolveRemainingSubprocessTimeoutMs(
          deadlineMs,
          timeoutMs,
          this.ffmpegBinary,
        ),
        signal: request.signal,
      },
    );

    const pass1Stats = parseLoudnormPass1Stats(pass1Out.stderr);
    const pass2Filter = buildPass2MasterFilter(targets, pass1Stats);

    const outputDir = path.dirname(outputMp3Path);
    await mkdir(outputDir, { recursive: true });
    const tempMp3Path = path.join(
      outputDir,
      `.${path.basename(outputMp3Path)}.${randomUUID()}.tmp.mp3`,
    );

    try {
      // Pass 2: linear loudness normalization + 96kbps 44.1kHz stereo CBR MP3 with Xing seek header
      const pass2Out = await runSubprocess(
        this.ffmpegBinary,
        [
          "-nostdin",
          "-hide_banner",
          "-y",
          "-i",
          inputWavPath,
          "-af",
          pass2Filter,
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
          timeoutMs: resolveRemainingSubprocessTimeoutMs(
            deadlineMs,
            timeoutMs,
            this.ffmpegBinary,
          ),
          signal: request.signal,
        },
      );

      const outStat = await stat(tempMp3Path).catch((cause: unknown) => {
        throw new FfmpegMasterError(
          "EMPTY_OUTPUT",
          `Mastered temporary MP3 missing after ffmpeg Pass 2: ${tempMp3Path}`,
          { cause },
        );
      });
      if (!outStat.isFile() || outStat.size === 0) {
        throw new FfmpegMasterError(
          "EMPTY_OUTPUT",
          "Mastered MP3 output is empty",
        );
      }

      await rename(tempMp3Path, outputMp3Path);
      return {
        outputMp3Path,
        sizeBytes: outStat.size,
        pass1: pass1Stats,
        pass2: parseLoudnormPass2Summary(pass2Out.stderr),
      };
    } finally {
      await rm(tempMp3Path, { force: true }).catch(() => undefined);
    }
  }
}
