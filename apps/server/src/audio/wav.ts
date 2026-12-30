import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

export type AudioFormatErrorCode =
  | "INVALID_RIFF_HEADER"
  | "TRUNCATED_WAV"
  | "MALFORMED_FMT_CHUNK"
  | "UNSUPPORTED_WAV_FORMAT"
  | "MISSING_WAV_CHUNKS"
  | "INVALID_AUDIO_PARAMS"
  | "TRUNCATED_PCM_FRAME"
  | "UNSUPPORTED_MIME_TYPE"
  | "WAV_SIZE_OVERFLOW"
  | "WAV_WRITER_CLOSED";

export class AudioFormatError extends Error {
  readonly code: AudioFormatErrorCode;

  constructor(code: AudioFormatErrorCode, message: string) {
    super(message);
    this.name = "AudioFormatError";
    this.code = code;
  }
}

export interface ParsedPcmAudio {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: 16;
  readonly frameCount: number;
  readonly durationSec: number;
  /** Raw signed 16-bit little-endian interleaved PCM bytes. */
  readonly pcmS16Le: Uint8Array;
}

export interface L16ParseOptions {
  readonly sampleRate: number;
  readonly channels?: number;
  /**
   * Byte order of raw 16-bit PCM input.
   * Defaults to `true` (s16le, matching Gemini TTS `audio/L16;codec=pcm;rate=24000`).
   */
  readonly littleEndian?: boolean;
}

export interface StereoWavFinalizeResult {
  readonly filePath: string;
  readonly sampleRate: number;
  readonly channels: 2;
  readonly bitsPerSample: 16;
  readonly totalFrames: number;
  readonly totalDataBytes: number;
  readonly durationSec: number;
}

const WAV_HEADER_BYTES = 44;
const MIN_SAMPLE_RATE = 1000;
const MAX_SAMPLE_RATE = 384_000;
const MIN_CHANNELS = 1;
const MAX_CHANNELS = 8;
const STREAM_CHUNK_FRAMES = 16_384;
/** Maximum stereo s16le payload bytes addressable in a standard 32-bit RIFF container. */
const MAX_WAV_DATA_BYTES = Math.floor((0xffff_ffff - 36) / 4) * 4;

const KSDATAFORMAT_SUBTYPE_PCM_TAIL = new Uint8Array([
  0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

export function validateSampleRate(sampleRate: number): void {
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_SAMPLE_RATE ||
    sampleRate > MAX_SAMPLE_RATE
  ) {
    throw new AudioFormatError(
      "INVALID_AUDIO_PARAMS",
      `Invalid sampleRate: ${String(sampleRate)} (expected integer in [${MIN_SAMPLE_RATE}, ${MAX_SAMPLE_RATE}])`,
    );
  }
}

export function validateChannelCount(channels: number): void {
  if (
    !Number.isInteger(channels) ||
    channels < MIN_CHANNELS ||
    channels > MAX_CHANNELS
  ) {
    throw new AudioFormatError(
      "INVALID_AUDIO_PARAMS",
      `Invalid channel count: ${String(channels)} (expected integer in [${MIN_CHANNELS}, ${MAX_CHANNELS}])`,
    );
  }
}

function readFourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function isExtensiblePcmSubFormat(
  bytes: Uint8Array,
  view: DataView,
  fmtPayloadOffset: number,
  fmtChunkSize: number,
): boolean {
  if (fmtChunkSize < 40) {
    return false;
  }
  const cbSize = view.getUint16(fmtPayloadOffset + 16, true);
  if (cbSize < 22) {
    return false;
  }
  const validBitsPerSample = view.getUint16(fmtPayloadOffset + 18, true);
  if (validBitsPerSample !== 0 && validBitsPerSample !== 16) {
    return false;
  }
  const subFormatCode = view.getUint16(fmtPayloadOffset + 24, true);
  if (subFormatCode !== 1) {
    return false;
  }
  if (
    view.getUint16(fmtPayloadOffset + 26, true) !== 0 ||
    view.getUint16(fmtPayloadOffset + 28, true) !== 0
  ) {
    return false;
  }
  for (let i = 0; i < KSDATAFORMAT_SUBTYPE_PCM_TAIL.length; i += 1) {
    if (bytes[fmtPayloadOffset + 28 + i] !== KSDATAFORMAT_SUBTYPE_PCM_TAIL[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Strictly parses a 16-bit PCM RIFF/WAVE buffer, dynamically extracting
 * `sampleRate`, `channels`, and `pcmS16Le` while rejecting truncated or malformed headers.
 */
export function parseWavBuffer(input: Uint8Array): ParsedPcmAudio {
  if (input.byteLength < WAV_HEADER_BYTES) {
    throw new AudioFormatError(
      "TRUNCATED_WAV",
      `WAV buffer too short: ${input.byteLength} bytes (minimum ${WAV_HEADER_BYTES})`,
    );
  }

  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const riffId = readFourCc(input, 0);
  if (riffId !== "RIFF") {
    throw new AudioFormatError(
      "INVALID_RIFF_HEADER",
      `Expected "RIFF" magic but received ${JSON.stringify(riffId)}`,
    );
  }

  const riffChunkSize = view.getUint32(4, true);
  if (riffChunkSize < 36) {
    throw new AudioFormatError(
      "INVALID_RIFF_HEADER",
      `Malformed RIFF chunk size: ${riffChunkSize}`,
    );
  }
  const riffEnd = 8 + riffChunkSize;
  if (riffEnd > input.byteLength) {
    throw new AudioFormatError(
      "TRUNCATED_WAV",
      `Truncated RIFF payload: header declares ${riffEnd} bytes, buffer has ${input.byteLength}`,
    );
  }

  const waveId = readFourCc(input, 8);
  if (waveId !== "WAVE") {
    throw new AudioFormatError(
      "INVALID_RIFF_HEADER",
      `Expected "WAVE" format tag but received ${JSON.stringify(waveId)}`,
    );
  }

  let sampleRate = 0;
  let channels = 0;
  let blockAlign = 0;
  let hasFmt = false;
  let pcmS16Le: Uint8Array | null = null;

  let offset = 12;
  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      throw new AudioFormatError(
        "TRUNCATED_WAV",
        `Truncated WAV chunk header at byte offset ${offset}`,
      );
    }

    const chunkId = readFourCc(input, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;

    if (payloadEnd > riffEnd) {
      throw new AudioFormatError(
        "TRUNCATED_WAV",
        `Truncated WAV chunk ${JSON.stringify(chunkId)}: needs ${payloadEnd} bytes, RIFF ends at ${riffEnd}`,
      );
    }

    if (chunkId === "fmt ") {
      if (hasFmt) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          "Duplicate WAV fmt chunk",
        );
      }
      if (pcmS16Le !== null) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          "WAV fmt chunk appeared after data chunk",
        );
      }
      if (chunkSize < 16) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          `WAV fmt chunk too small: ${chunkSize} bytes`,
        );
      }

      const audioFormat = view.getUint16(payloadStart, true);
      const rawChannels = view.getUint16(payloadStart + 2, true);
      const rawSampleRate = view.getUint32(payloadStart + 4, true);
      const byteRate = view.getUint32(payloadStart + 8, true);
      const rawBlockAlign = view.getUint16(payloadStart + 12, true);
      const bitsPerSample = view.getUint16(payloadStart + 14, true);

      const isPcmFormat =
        audioFormat === 1 ||
        (audioFormat === 0xfffe &&
          isExtensiblePcmSubFormat(input, view, payloadStart, chunkSize));
      if (!isPcmFormat) {
        throw new AudioFormatError(
          "UNSUPPORTED_WAV_FORMAT",
          `Unsupported WAV audioFormat: 0x${audioFormat.toString(16)} (only 16-bit PCM is supported)`,
        );
      }
      if (bitsPerSample !== 16) {
        throw new AudioFormatError(
          "UNSUPPORTED_WAV_FORMAT",
          `Unsupported WAV bitsPerSample: ${bitsPerSample} (only 16-bit PCM is supported)`,
        );
      }

      validateChannelCount(rawChannels);
      validateSampleRate(rawSampleRate);

      const expectedBlockAlign = rawChannels * 2;
      if (rawBlockAlign !== expectedBlockAlign) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          `Invalid WAV blockAlign: ${rawBlockAlign} (expected ${expectedBlockAlign})`,
        );
      }
      const expectedByteRate = rawSampleRate * expectedBlockAlign;
      if (byteRate !== expectedByteRate) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          `Invalid WAV byteRate: ${byteRate} (expected ${expectedByteRate})`,
        );
      }

      sampleRate = rawSampleRate;
      channels = rawChannels;
      blockAlign = rawBlockAlign;
      hasFmt = true;
    } else if (chunkId === "data") {
      if (!hasFmt) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          "WAV data chunk appeared before fmt chunk",
        );
      }
      if (pcmS16Le !== null) {
        throw new AudioFormatError(
          "MALFORMED_FMT_CHUNK",
          "Duplicate WAV data chunk",
        );
      }
      if (chunkSize % blockAlign !== 0) {
        throw new AudioFormatError(
          "TRUNCATED_PCM_FRAME",
          `WAV data byte length (${chunkSize}) is not aligned to blockAlign (${blockAlign})`,
        );
      }
      pcmS16Le = input.subarray(payloadStart, payloadEnd);
    }

    const padByte = chunkSize & 1;
    const nextOffset = payloadEnd + padByte;
    if (nextOffset > riffEnd) {
      throw new AudioFormatError(
        "TRUNCATED_WAV",
        `Missing RIFF pad byte after odd-sized chunk ${JSON.stringify(chunkId)}`,
      );
    }
    offset = nextOffset;
  }

  if (!hasFmt || pcmS16Le === null) {
    throw new AudioFormatError(
      "MISSING_WAV_CHUNKS",
      `Missing required WAV chunk(s): fmt=${String(hasFmt)}, data=${String(pcmS16Le !== null)}`,
    );
  }

  const frameCount = pcmS16Le.byteLength / blockAlign;
  return {
    sampleRate,
    channels,
    bitsPerSample: 16,
    frameCount,
    durationSec: frameCount / sampleRate,
    pcmS16Le,
  };
}

/**
 * Parses raw 16-bit PCM (`audio/l16` / `s16le`) using explicit or MIME-derived parameters.
 */
export function parseL16PcmBuffer(
  input: Uint8Array,
  options: L16ParseOptions,
): ParsedPcmAudio {
  const channels = options.channels ?? 1;
  const littleEndian = options.littleEndian ?? true;
  validateSampleRate(options.sampleRate);
  validateChannelCount(channels);

  const blockAlign = channels * 2;
  if (input.byteLength % blockAlign !== 0) {
    throw new AudioFormatError(
      "TRUNCATED_PCM_FRAME",
      `L16 PCM byte length (${input.byteLength}) is not aligned to ${blockAlign}-byte frame`,
    );
  }

  let pcmS16Le: Uint8Array;
  if (littleEndian) {
    pcmS16Le = input;
  } else {
    const swapped = new Uint8Array(input.byteLength);
    for (let i = 0; i < input.byteLength; i += 2) {
      swapped[i] = input[i + 1] ?? 0;
      swapped[i + 1] = input[i] ?? 0;
    }
    pcmS16Le = swapped;
  }

  const frameCount = pcmS16Le.byteLength / blockAlign;
  return {
    sampleRate: options.sampleRate,
    channels,
    bitsPerSample: 16,
    frameCount,
    durationSec: frameCount / options.sampleRate,
    pcmS16Le,
  };
}

export interface ParsedAudioMime {
  readonly baseType: string;
  readonly params: Readonly<Record<string, string>>;
}

export function parseAudioMimeType(mimeType: string): ParsedAudioMime {
  const parts = mimeType.split(";");
  const baseType = (parts[0] ?? "").trim().toLowerCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i += 1) {
    const segment = (parts[i] ?? "").trim();
    if (!segment) continue;
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim().toLowerCase();
    let val = segment.slice(eqIndex + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    if (key) {
      params[key] = val;
    }
  }
  return { baseType, params };
}

function parsePositiveIntParam(
  raw: string | undefined,
  paramName: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new AudioFormatError(
      "INVALID_AUDIO_PARAMS",
      `Invalid MIME parameter ${paramName}=${JSON.stringify(raw)}`,
    );
  }
  return Number(raw);
}

/**
 * Unpacks either `audio/wav` (RIFF/WAVE) or `audio/l16` (`s16le` raw PCM with MIME parameters).
 */
export function decodeAudioPayload(
  bytes: Uint8Array,
  mimeType: string,
  fallbackL16?: Partial<L16ParseOptions>,
): ParsedPcmAudio {
  const { baseType, params } = parseAudioMimeType(mimeType);

  if (
    baseType === "audio/wav" ||
    baseType === "audio/x-wav" ||
    baseType === "audio/wave" ||
    baseType === "audio/vnd.wave"
  ) {
    return parseWavBuffer(bytes);
  }

  if (baseType === "audio/l16" || baseType === "audio/pcm") {
    if (
      params.codec !== undefined &&
      params.codec.trim().toLowerCase() !== "pcm"
    ) {
      throw new AudioFormatError(
        "UNSUPPORTED_WAV_FORMAT",
        `Unsupported codec parameter for ${baseType}: ${JSON.stringify(params.codec)} (only "pcm" is supported)`,
      );
    }
    const mimeRate = parsePositiveIntParam(
      params.rate ?? params.samplerate,
      "rate",
    );
    const mimeChannels = parsePositiveIntParam(params.channels, "channels");
    const sampleRate = mimeRate ?? fallbackL16?.sampleRate;
    if (sampleRate === undefined) {
      throw new AudioFormatError(
        "INVALID_AUDIO_PARAMS",
        `Missing sample rate for ${JSON.stringify(mimeType)}`,
      );
    }
    const channels = mimeChannels ?? fallbackL16?.channels ?? 1;
    const endianParam = params.endianness?.toLowerCase();
    const littleEndian =
      endianParam === "big-endian" || endianParam === "be"
        ? false
        : (fallbackL16?.littleEndian ?? true);

    return parseL16PcmBuffer(bytes, {
      sampleRate,
      channels,
      littleEndian,
    });
  }

  throw new AudioFormatError(
    "UNSUPPORTED_MIME_TYPE",
    `Unsupported audio MIME type: ${JSON.stringify(mimeType)}`,
  );
}

/**
 * Converts interleaved 16-bit signed little-endian PCM to normalized mono Float32 samples in [-1, 1].
 */
export function pcmS16LeToMonoFloat32(audio: ParsedPcmAudio): Float32Array {
  const { frameCount, channels, pcmS16Le } = audio;
  const out = new Float32Array(frameCount);
  const view = new DataView(
    pcmS16Le.buffer,
    pcmS16Le.byteOffset,
    pcmS16Le.byteLength,
  );

  if (channels === 1) {
    for (let i = 0; i < frameCount; i += 1) {
      out[i] = view.getInt16(i * 2, true) / 32768;
    }
    return out;
  }

  const invChannels = 1 / channels;
  let byteOffset = 0;
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += view.getInt16(byteOffset, true) / 32768;
      byteOffset += 2;
    }
    out[i] = sum * invChannels;
  }
  return out;
}

/**
 * De-interleaves 16-bit signed little-endian PCM into one Float32Array per channel.
 */
export function pcmS16LeToChannelFloat32(
  audio: ParsedPcmAudio,
): readonly Float32Array[] {
  const { frameCount, channels, pcmS16Le } = audio;
  const result: Float32Array[] = [];
  for (let ch = 0; ch < channels; ch += 1) {
    result.push(new Float32Array(frameCount));
  }
  const view = new DataView(
    pcmS16Le.buffer,
    pcmS16Le.byteOffset,
    pcmS16Le.byteLength,
  );

  let byteOffset = 0;
  for (let i = 0; i < frameCount; i += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      result[ch]![i] = view.getInt16(byteOffset, true) / 32768;
      byteOffset += 2;
    }
  }
  return result;
}

export function float32SampleToInt16(sample: number): number {
  if (!Number.isFinite(sample)) {
    return 0;
  }
  if (sample <= -1) {
    return -32768;
  }
  if (sample >= 1) {
    return 32767;
  }
  const scaled = Math.round(sample * 32768);
  if (scaled < -32768) return -32768;
  if (scaled > 32767) return 32767;
  return scaled;
}

export function createWavHeaderBuffer(params: {
  readonly sampleRate: number;
  readonly channels: number;
  readonly dataByteLength: number;
}): Buffer {
  const { sampleRate, channels, dataByteLength } = params;
  validateSampleRate(sampleRate);
  validateChannelCount(channels);
  if (
    !Number.isInteger(dataByteLength) ||
    dataByteLength < 0 ||
    dataByteLength > 0xffff_ffff - 36
  ) {
    throw new AudioFormatError(
      "WAV_SIZE_OVERFLOW",
      `Invalid WAV dataByteLength: ${String(dataByteLength)}`,
    );
  }

  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataByteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // WAVE_FORMAT_PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // 16-bit PCM
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataByteLength, 40);
  return header;
}

/**
 * Encodes an in-memory multi-channel Float32 waveform into a standard 16-bit PCM WAV Buffer.
 * Intended for unit-test fixtures and single-segment buffers; use `StereoWavFileWriter` for episodes.
 */
export function encodeFloat32WavBuffer(
  channelsData: readonly Float32Array[],
  sampleRate: number,
): Buffer {
  const channels = channelsData.length;
  validateChannelCount(channels);
  validateSampleRate(sampleRate);
  const frameCount = channelsData[0]?.length ?? 0;
  for (let ch = 1; ch < channels; ch += 1) {
    if ((channelsData[ch]?.length ?? 0) !== frameCount) {
      throw new AudioFormatError(
        "INVALID_AUDIO_PARAMS",
        "All WAV channels must have identical frame lengths",
      );
    }
  }

  const dataByteLength = frameCount * channels * 2;
  const header = createWavHeaderBuffer({
    sampleRate,
    channels,
    dataByteLength,
  });
  const out = Buffer.allocUnsafe(WAV_HEADER_BYTES + dataByteLength);
  header.copy(out, 0);

  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < frameCount; i += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      out.writeInt16LE(float32SampleToInt16(channelsData[ch]![i] ?? 0), offset);
      offset += 2;
    }
  }
  return out;
}

async function writeBufferFully(
  handle: FileHandle,
  buffer: Uint8Array,
  length: number,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < length) {
    const res = await handle.write(
      buffer,
      written,
      length - written,
      position + written,
    );
    if (res.bytesWritten <= 0) {
      throw new Error("Unexpected zero-byte write while streaming WAV data");
    }
    written += res.bytesWritten;
  }
}

/**
 * Streaming stereo 16-bit PCM WAV file writer:
 * 1. Writes a 44-byte placeholder RIFF/WAVE header on open;
 * 2. Appends s16le stereo frames in bounded 64 KiB scratch chunks (avoiding full-episode Float32 heap residency);
 * 3. Patches exact RIFF and data byte lengths at offset 0 on `finalize()`.
 */
export class StereoWavFileWriter {
  readonly filePath: string;
  readonly sampleRate: number;

  private handle: FileHandle | null;
  private readonly scratchBuffer: Buffer;
  private readonly silenceBuffer: Buffer;
  private dataBytesWritten = 0;
  private closed = false;
  private finalized = false;

  private constructor(
    filePath: string,
    sampleRate: number,
    handle: FileHandle,
  ) {
    this.filePath = filePath;
    this.sampleRate = sampleRate;
    this.handle = handle;
    this.scratchBuffer = Buffer.allocUnsafe(STREAM_CHUNK_FRAMES * 4);
    this.silenceBuffer = Buffer.alloc(STREAM_CHUNK_FRAMES * 4, 0);
  }

  static async open(
    filePath: string,
    sampleRate: number,
  ): Promise<StereoWavFileWriter> {
    validateSampleRate(sampleRate);
    await mkdir(path.dirname(filePath), { recursive: true });
    const handle = await open(filePath, "w");
    try {
      const placeholder = createWavHeaderBuffer({
        sampleRate,
        channels: 2,
        dataByteLength: 0,
      });
      await writeBufferFully(handle, placeholder, WAV_HEADER_BYTES, 0);
      return new StereoWavFileWriter(filePath, sampleRate, handle);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(filePath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  get totalFrames(): number {
    return this.dataBytesWritten / 4;
  }

  get totalDataBytes(): number {
    return this.dataBytesWritten;
  }

  private ensureOpen(): FileHandle {
    if (this.closed || this.handle === null) {
      throw new AudioFormatError(
        "WAV_WRITER_CLOSED",
        "StereoWavFileWriter is already closed",
      );
    }
    return this.handle;
  }

  private reserveDataBytes(additionalBytes: number): number {
    if (this.dataBytesWritten + additionalBytes > MAX_WAV_DATA_BYTES) {
      throw new AudioFormatError(
        "WAV_SIZE_OVERFLOW",
        `WAV payload exceeds 4 GiB RIFF limit (${this.dataBytesWritten + additionalBytes} bytes)`,
      );
    }
    const writePosition = WAV_HEADER_BYTES + this.dataBytesWritten;
    this.dataBytesWritten += additionalBytes;
    return writePosition;
  }

  async appendInterleavedS16Le(pcmBytes: Uint8Array): Promise<void> {
    const handle = this.ensureOpen();
    if (pcmBytes.byteLength === 0) {
      return;
    }
    if (pcmBytes.byteLength % 4 !== 0) {
      throw new AudioFormatError(
        "TRUNCATED_PCM_FRAME",
        `Stereo s16le chunk length (${pcmBytes.byteLength}) must be a multiple of 4 bytes`,
      );
    }
    const position = this.reserveDataBytes(pcmBytes.byteLength);
    await writeBufferFully(handle, pcmBytes, pcmBytes.byteLength, position);
  }

  async appendStereoFloat32(
    left: Float32Array,
    right: Float32Array,
  ): Promise<void> {
    const handle = this.ensureOpen();
    if (left.length !== right.length) {
      throw new AudioFormatError(
        "INVALID_AUDIO_PARAMS",
        `Left (${left.length}) and right (${right.length}) channels must have matching frame counts`,
      );
    }
    const frameCount = left.length;
    if (frameCount === 0) {
      return;
    }

    const totalBytes = frameCount * 4;
    let position = this.reserveDataBytes(totalBytes);
    let frameOffset = 0;

    while (frameOffset < frameCount) {
      const batchFrames = Math.min(
        STREAM_CHUNK_FRAMES,
        frameCount - frameOffset,
      );
      let byteOffset = 0;
      for (let i = 0; i < batchFrames; i += 1) {
        const idx = frameOffset + i;
        this.scratchBuffer.writeInt16LE(
          float32SampleToInt16(left[idx] ?? 0),
          byteOffset,
        );
        this.scratchBuffer.writeInt16LE(
          float32SampleToInt16(right[idx] ?? 0),
          byteOffset + 2,
        );
        byteOffset += 4;
      }
      await writeBufferFully(handle, this.scratchBuffer, byteOffset, position);
      position += byteOffset;
      frameOffset += batchFrames;
    }
  }

  async appendSilenceFrames(frameCount: number): Promise<void> {
    const handle = this.ensureOpen();
    if (!Number.isInteger(frameCount) || frameCount < 0) {
      throw new AudioFormatError(
        "INVALID_AUDIO_PARAMS",
        `Invalid silence frameCount: ${String(frameCount)}`,
      );
    }
    if (frameCount === 0) {
      return;
    }

    const totalBytes = frameCount * 4;
    let position = this.reserveDataBytes(totalBytes);
    let remainingFrames = frameCount;

    while (remainingFrames > 0) {
      const batchFrames = Math.min(STREAM_CHUNK_FRAMES, remainingFrames);
      const batchBytes = batchFrames * 4;
      await writeBufferFully(handle, this.silenceBuffer, batchBytes, position);
      position += batchBytes;
      remainingFrames -= batchFrames;
    }
  }

  async appendSilenceMs(durationMs: number): Promise<number> {
    this.ensureOpen();
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new AudioFormatError(
        "INVALID_AUDIO_PARAMS",
        `Invalid silence durationMs: ${String(durationMs)}`,
      );
    }
    const frames = Math.round((durationMs / 1000) * this.sampleRate);
    await this.appendSilenceFrames(frames);
    return frames;
  }

  async finalize(): Promise<StereoWavFinalizeResult> {
    const handle = this.ensureOpen();
    this.closed = true;
    this.handle = null;
    try {
      const finalHeader = createWavHeaderBuffer({
        sampleRate: this.sampleRate,
        channels: 2,
        dataByteLength: this.dataBytesWritten,
      });
      await writeBufferFully(handle, finalHeader, WAV_HEADER_BYTES, 0);
      await handle.close();
      this.finalized = true;
      const totalFrames = this.dataBytesWritten / 4;
      return {
        filePath: this.filePath,
        sampleRate: this.sampleRate,
        channels: 2,
        bitsPerSample: 16,
        totalFrames,
        totalDataBytes: this.dataBytesWritten,
        durationSec: totalFrames / this.sampleRate,
      };
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(this.filePath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async abort(): Promise<void> {
    const handle = this.handle;
    this.closed = true;
    this.handle = null;
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    if (!this.finalized) {
      await rm(this.filePath, { force: true }).catch(() => undefined);
    }
  }
}
