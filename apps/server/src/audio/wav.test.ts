import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AudioFormatError,
  StereoWavFileWriter,
  createWavHeaderBuffer,
  decodeAudioPayload,
  encodeFloat32WavBuffer,
  float32SampleToInt16,
  parseWavBuffer,
  pcmS16LeToChannelFloat32,
  pcmS16LeToMonoFloat32,
} from "./wav.ts";

test("parseWavBuffer decodes 16-bit PCM WAV with extra chunks and rejects malformed or truncated headers", () => {
  const sampleRate = 24_000;
  const frames = 120;
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    mono[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }
  const cleanWav = encodeFloat32WavBuffer([mono], sampleRate);

  // Inject an odd-sized JUNK chunk (5 bytes + 1 RIFF pad byte) between fmt and data
  const junkPayload = Buffer.from("hello", "ascii");
  const junkChunk = Buffer.alloc(8 + 5 + 1);
  junkChunk.write("JUNK", 0, "ascii");
  junkChunk.writeUInt32LE(5, 4);
  junkPayload.copy(junkChunk, 8);

  const wavWithJunk = Buffer.concat([
    cleanWav.subarray(0, 36),
    junkChunk,
    cleanWav.subarray(36),
  ]);
  wavWithJunk.writeUInt32LE(wavWithJunk.byteLength - 8, 4);

  const parsed = decodeAudioPayload(wavWithJunk, "audio/wav; rate=24000");
  assert.equal(parsed.sampleRate, 24_000);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.bitsPerSample, 16);
  assert.equal(parsed.frameCount, frames);

  const decodedMono = pcmS16LeToMonoFloat32(parsed);
  for (let i = 0; i < frames; i += 1) {
    assert.ok(Math.abs((decodedMono[i] ?? 0) - (mono[i] ?? 0)) < 1 / 32767 + 1e-5);
  }

  // 1. Buffer shorter than 44-byte RIFF header
  assert.throws(
    () => parseWavBuffer(cleanWav.subarray(0, 28)),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "TRUNCATED_WAV",
  );

  // 2. Non-RIFF magic
  const badMagic = Buffer.from(cleanWav);
  badMagic.write("RIFX", 0, "ascii");
  assert.throws(
    () => parseWavBuffer(badMagic),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "INVALID_RIFF_HEADER",
  );

  // 3. Truncated RIFF container (declared riffChunkSize exceeds buffer length)
  const truncatedContainer = cleanWav.subarray(0, cleanWav.byteLength - 10);
  assert.throws(
    () => parseWavBuffer(truncatedContainer),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "TRUNCATED_WAV",
  );

  // 4. Truncated data chunk inside RIFF
  const truncatedData = Buffer.from(cleanWav);
  truncatedData.writeUInt32LE(frames * 2 + 16, 40);
  assert.throws(
    () => parseWavBuffer(truncatedData),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "TRUNCATED_WAV",
  );

  // 5. Corrupt blockAlign / byteRate in fmt chunk
  const badFmt = Buffer.from(cleanWav);
  badFmt.writeUInt16LE(4, 32); // wrong blockAlign for 1ch 16-bit
  assert.throws(
    () => parseWavBuffer(badFmt),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "MALFORMED_FMT_CHUNK",
  );

  // 6. Unsupported 24-bit PCM
  const unsupported24Bit = Buffer.from(cleanWav);
  unsupported24Bit.writeUInt16LE(24, 34);
  assert.throws(
    () => parseWavBuffer(unsupported24Bit),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "UNSUPPORTED_WAV_FORMAT",
  );

  // 7. Data chunk misaligned with stereo frame size
  const misalignedStereoHeader = createWavHeaderBuffer({
    sampleRate: 24_000,
    channels: 2,
    dataByteLength: 6,
  });
  const misalignedStereo = Buffer.concat([
    misalignedStereoHeader,
    Buffer.alloc(6),
  ]);
  assert.throws(
    () => parseWavBuffer(misalignedStereo),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "TRUNCATED_PCM_FRAME",
  );
});

test("decodeAudioPayload parses audio/l16 s16le raw PCM with MIME parameters", () => {
  const sampleRate = 24_000;
  const frameCount = 64;
  const rawStereo = Buffer.alloc(frameCount * 4);
  for (let i = 0; i < frameCount; i += 1) {
    rawStereo.writeInt16LE(float32SampleToInt16(0.25), i * 4);
    rawStereo.writeInt16LE(float32SampleToInt16(-0.5), i * 4 + 2);
  }

  const parsed = decodeAudioPayload(
    rawStereo,
    "audio/L16; codec=pcm; rate=24000; channels=2",
  );
  assert.equal(parsed.sampleRate, sampleRate);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.frameCount, frameCount);

  const [left, right] = pcmS16LeToChannelFloat32(parsed);
  assert.ok(left && right);
  assert.ok(Math.abs((left[0] ?? 0) - 0.25) < 1e-4);
  assert.ok(Math.abs((right[0] ?? 0) - -0.5) < 1e-4);

  assert.throws(
    () => decodeAudioPayload(rawStereo, "audio/L16; codec=pcm"),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "INVALID_AUDIO_PARAMS",
  );
  assert.equal(
    decodeAudioPayload(rawStereo, "audio/pcm; codec=PCM; rate=24000; channels=2")
      .sampleRate,
    24_000,
  );
  for (const badMime of [
    "audio/L16; codec=ulaw; rate=24000",
    "audio/pcm; codec=alaw; rate=24000",
    "audio/l16; codec=opus; rate=24000",
  ]) {
    assert.throws(
      () => decodeAudioPayload(rawStereo, badMime),
      (err: unknown) =>
        err instanceof AudioFormatError && err.code === "UNSUPPORTED_WAV_FORMAT",
      `Expected UNSUPPORTED_WAV_FORMAT for ${badMime}`,
    );
  }
  assert.throws(
    () =>
      decodeAudioPayload(
        rawStereo.subarray(0, rawStereo.byteLength - 1),
        "audio/l16;rate=24000;channels=2",
      ),
    (err: unknown) =>
      err instanceof AudioFormatError && err.code === "TRUNCATED_PCM_FRAME",
  );
});

test("StereoWavFileWriter streams multi-chunk stereo frames and backfills exact RIFF lengths", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshiyoshi-wav-test-"));
  const wavPath = path.join(tmpDir, "streamed.wav");

  try {
    const sampleRate = 24_000;
    // Exceed the 16_384-frame internal scratch buffer to exercise multi-batch streaming
    const seg1Frames = 20_000;
    const silenceMs = 150;
    const silenceFrames = Math.round((silenceMs / 1000) * sampleRate);
    const seg2Frames = 5_100;

    const seg1L = new Float32Array(seg1Frames);
    const seg1R = new Float32Array(seg1Frames);
    for (let i = 0; i < seg1Frames; i += 1) {
      seg1L[i] = 0.7 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
      seg1R[i] = -0.35 * Math.cos((2 * Math.PI * 330 * i) / sampleRate);
    }

    const seg2L = new Float32Array(seg2Frames);
    const seg2R = new Float32Array(seg2Frames);
    for (let i = 0; i < seg2Frames; i += 1) {
      seg2L[i] = -0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
      seg2R[i] = 0.6 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    }

    const writer = await StereoWavFileWriter.open(wavPath, sampleRate);
    await writer.appendStereoFloat32(seg1L, seg1R);
    const writtenSilenceFrames = await writer.appendSilenceMs(silenceMs);
    assert.equal(writtenSilenceFrames, silenceFrames);
    await writer.appendStereoFloat32(seg2L, seg2R);
    const finalized = await writer.finalize();

    const expectedTotalFrames = seg1Frames + silenceFrames + seg2Frames;
    assert.equal(finalized.totalFrames, expectedTotalFrames);
    assert.equal(finalized.totalDataBytes, expectedTotalFrames * 4);

    const fileStat = await stat(wavPath);
    assert.equal(fileStat.size, 44 + expectedTotalFrames * 4);

    const diskBytes = await readFile(wavPath);
    const readback = parseWavBuffer(diskBytes);
    assert.equal(readback.sampleRate, sampleRate);
    assert.equal(readback.channels, 2);
    assert.equal(readback.frameCount, expectedTotalFrames);

    const [outL, outR] = pcmS16LeToChannelFloat32(readback);
    assert.ok(outL && outR);

    for (let i = 0; i < seg1Frames; i += 257) {
      assert.ok(Math.abs((outL[i] ?? 0) - (seg1L[i] ?? 0)) <= 1 / 32767 + 1e-5);
      assert.ok(Math.abs((outR[i] ?? 0) - (seg1R[i] ?? 0)) <= 1 / 32767 + 1e-5);
    }
    for (let i = seg1Frames; i < seg1Frames + silenceFrames; i += 113) {
      assert.equal(outL[i], 0);
      assert.equal(outR[i], 0);
    }
    const seg2Offset = seg1Frames + silenceFrames;
    for (let i = 0; i < seg2Frames; i += 199) {
      assert.ok(
        Math.abs((outL[seg2Offset + i] ?? 0) - (seg2L[i] ?? 0)) <=
          1 / 32767 + 1e-5,
      );
      assert.ok(
        Math.abs((outR[seg2Offset + i] ?? 0) - (seg2R[i] ?? 0)) <=
          1 / 32767 + 1e-5,
      );
    }

    // abort() on an active unfinalized writer closes handle AND deletes partial WAV from disk
    const abortedPath = path.join(tmpDir, "partial-aborted.wav");
    const abortedWriter = await StereoWavFileWriter.open(
      abortedPath,
      sampleRate,
    );
    await abortedWriter.appendSilenceFrames(512);
    assert.equal((await stat(abortedPath)).isFile(), true);
    await abortedWriter.abort();
    await assert.rejects(
      () => stat(abortedPath),
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );

    // Calling abort() after finalize() succeeded must NEVER delete the finalized WAV
    await writer.abort();
    assert.equal((await stat(wavPath)).size, 44 + expectedTotalFrames * 4);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
