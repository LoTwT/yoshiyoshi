import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PRESET_MAP } from "@yoshiyoshi/shared";
import { parseWavBuffer } from "../audio/wav.ts";
import {
  GEMINI_TTS_MODEL,
  GEMINI_V1BETA_BASE_URL,
  GeminiContractError,
  PROTOBUF_INT32_MAX,
  PROTOBUF_INT32_MIN,
  VOICE_DESIGN_LIMITS,
  VOICE_DESIGN_MODEL,
  VOICE_DESIGN_TYPE,
  buildCanonicalWavBuffer,
  buildCreateDesignedVoiceRequestBody,
  buildCustomVoiceTtsConfig,
  buildCustomVoiceTtsRequestBody,
  classifyVoiceDesignError,
  decodeVoiceSampleAudio,
  extractTtsAudioParts,
  getVoiceEndpointUrl,
  getVoicesCollectionUrl,
  isDesignedVoiceId,
  isValidVoicePathId,
  normalizeVoiceId,
  parseCreatedVoiceResponse,
  parseDeleteVoiceResponse,
  parseListVoicesResponse,
} from "./index.ts";

function loadJsonFixture(filename: string): unknown {
  const url = new URL(`./__fixtures__/${filename}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as unknown;
}

function readInt16Samples(pcm: Buffer): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
    out.push(pcm.readInt16LE(i));
  }
  return out;
}

test("buildCreateDesignedVoiceRequestBody emits verified v1beta snake_case schema and enforces bounds", () => {
  const body = buildCreateDesignedVoiceRequestBody({
    displayName: "  yoshiyoshi-probe-jp  ",
    prompt: "  温柔轻柔的日语女声，贴耳气声哄睡。  ",
  });

  assert.deepEqual(body, {
    store: true,
    voice: {
      model: VOICE_DESIGN_MODEL,
      type: VOICE_DESIGN_TYPE,
      display_name: "yoshiyoshi-probe-jp",
      prompted: {
        input: "温柔轻柔的日语女声，贴耳气声哄睡。",
      },
    },
  });

  const nonStored = buildCreateDesignedVoiceRequestBody({
    displayName: "preview-only",
    prompt: "Soft Japanese whisper\nwith slow pace.",
    store: false,
  });
  assert.equal(nonStored.store, false);
  assert.equal(
    nonStored.voice.prompted.input,
    "Soft Japanese whisper\nwith slow pace.",
  );

  // Boundary lengths
  assert.equal(
    buildCreateDesignedVoiceRequestBody({
      displayName: "a".repeat(VOICE_DESIGN_LIMITS.maxDisplayNameChars),
      prompt: "b".repeat(VOICE_DESIGN_LIMITS.maxPromptChars),
    }).voice.display_name.length,
    VOICE_DESIGN_LIMITS.maxDisplayNameChars,
  );

  // Empty / whitespace / overlong / control-char rejections
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "   ",
        prompt: "Soft whisper",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "a".repeat(VOICE_DESIGN_LIMITS.maxDisplayNameChars + 1),
        prompt: "Soft whisper",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "bad\nname",
        prompt: "Soft whisper",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "ok-name",
        prompt: "   ",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "ok-name",
        prompt: "x".repeat(VOICE_DESIGN_LIMITS.maxPromptChars + 1),
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "ok-name",
        prompt: "bad\u0000prompt",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCreateDesignedVoiceRequestBody({
        displayName: "ok-name",
        prompt: "Soft whisper",
        model: "gemini-2.5-flash" as never,
      }),
    RangeError,
  );
});

test("voice ID validation and endpoint URL builders block path traversal", () => {
  assert.equal(isDesignedVoiceId("voice_zwjl3eg2nahv"), true);
  assert.equal(isDesignedVoiceId("voice_sanitized01"), true);
  assert.equal(isDesignedVoiceId("achernar"), false);
  assert.equal(isDesignedVoiceId("voice_ab"), false);
  assert.equal(isDesignedVoiceId("voice_abc/def"), false);
  assert.equal(isDesignedVoiceId("voice_abc..def"), false);

  // Subset invariant: max 128 chars total ("voice_" + 122 chars) satisfies both validators
  const maxDesignedId = `voice_${"a".repeat(122)}`;
  const overMaxDesignedId = `voice_${"a".repeat(123)}`;
  assert.equal(maxDesignedId.length, 128);
  assert.equal(isDesignedVoiceId(maxDesignedId), true);
  assert.equal(isValidVoicePathId(maxDesignedId), true);
  assert.equal(
    getVoiceEndpointUrl(maxDesignedId),
    `${GEMINI_V1BETA_BASE_URL}/voices/${maxDesignedId}`,
  );
  assert.equal(isDesignedVoiceId(overMaxDesignedId), false);
  assert.equal(isValidVoicePathId(overMaxDesignedId), false);

  assert.equal(isValidVoicePathId("voice_zwjl3eg2nahv"), true);
  assert.equal(isValidVoicePathId("achernar"), true);
  assert.equal(isValidVoicePathId("am-et-assistant-1"), true);

  assert.equal(
    normalizeVoiceId("voices/voice_zwjl3eg2nahv"),
    "voice_zwjl3eg2nahv",
  );
  assert.equal(
    getVoiceEndpointUrl("voice_zwjl3eg2nahv"),
    `${GEMINI_V1BETA_BASE_URL}/voices/voice_zwjl3eg2nahv`,
  );
  assert.equal(
    getVoiceEndpointUrl("voice_zwjl3eg2nahv", "https://example.test/v1beta/"),
    "https://example.test/v1beta/voices/voice_zwjl3eg2nahv",
  );

  const traversalInputs = [
    "",
    "   ",
    "..",
    "../models",
    "voice_abc/../secret",
    "voice_abc/sub",
    "voice_abc\\sub",
    "voice_abc%2fdef",
    "voice_abc?key=1",
    "voice_abc#frag",
    "voices/voice_zwjl3eg2nahv",
    "-leading-dash",
    "voice_with space",
  ];
  for (const badId of traversalInputs) {
    assert.equal(isValidVoicePathId(badId), false, `should reject ${badId}`);
    assert.throws(
      () => getVoiceEndpointUrl(badId),
      RangeError,
      `getVoiceEndpointUrl should throw for ${badId}`,
    );
  }

  assert.equal(getVoicesCollectionUrl(), `${GEMINI_V1BETA_BASE_URL}/voices`);
  assert.equal(
    getVoicesCollectionUrl({ pageSize: 20, pageToken: "tok_123" }),
    `${GEMINI_V1BETA_BASE_URL}/voices?page_size=20&page_token=tok_123`,
  );
  assert.throws(() => getVoicesCollectionUrl({ pageSize: 0 }), RangeError);
  assert.throws(() => getVoicesCollectionUrl({ pageSize: 101 }), RangeError);
  assert.throws(
    () => getVoicesCollectionUrl({ pageToken: "   " }),
    RangeError,
  );
});

test("buildCustomVoiceTtsConfig and buildCustomVoiceTtsRequestBody target custom voice_... IDs", () => {
  const speechConfig = buildCustomVoiceTtsConfig("voice_sanitized01");
  assert.deepEqual(speechConfig, {
    voiceConfig: {
      voice: "voice_sanitized01",
    },
  });

  const body = buildCustomVoiceTtsRequestBody({
    text: "よしよし、ゆっくりおやすみなさい。",
    voiceId: "voice_sanitized01",
    style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
    temperature: 0.2,
    seed: 42,
  });

  assert.equal(body.contents.length, 1);
  assert.equal(body.contents[0].role, "user");
  assert.equal(body.contents[0].parts.length, 1);
  assert.equal(
    body.contents[0].parts[0].text,
    "よしよし、ゆっくりおやすみなさい。",
  );
  assert.deepEqual(body.contents[0].parts[0].speechMetadata, {
    style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
  });
  assert.equal("speaker" in (body.contents[0].parts[0].speechMetadata ?? {}), false);
  assert.deepEqual(body.generationConfig, {
    responseModalities: ["AUDIO"],
    temperature: 0.2,
    seed: 42,
    speechConfig: {
      voiceConfig: {
        voice: "voice_sanitized01",
      },
    },
  });

  const minimal = buildCustomVoiceTtsRequestBody({
    text: "おやすみ。",
    voiceId: "voice_sanitized01",
    style: "   ",
  });
  assert.equal("speechMetadata" in minimal.contents[0].parts[0], false);
  assert.equal("temperature" in minimal.generationConfig, false);
  assert.equal("seed" in minimal.generationConfig, false);

  assert.throws(() => buildCustomVoiceTtsConfig("Achernar"), RangeError);
  assert.throws(
    () =>
      buildCustomVoiceTtsRequestBody({
        text: "   ",
        voiceId: "voice_sanitized01",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCustomVoiceTtsRequestBody({
        text: "テスト",
        voiceId: "voice_sanitized01",
        temperature: 2.1,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildCustomVoiceTtsRequestBody({
        text: "テスト",
        voiceId: "voice_sanitized01",
        seed: PROTOBUF_INT32_MAX + 1,
      }),
    RangeError,
  );
  assert.equal(
    buildCustomVoiceTtsRequestBody({
      text: "テスト",
      voiceId: "voice_sanitized01",
      seed: PROTOBUF_INT32_MIN,
    }).generationConfig.seed,
    PROTOBUF_INT32_MIN,
  );
});

test("parseCreatedVoiceResponse parses create & detail fixtures and strips trailing C2PA bytes", () => {
  const createFixture = loadJsonFixture("voice-design-create-success.json");
  const parsed = parseCreatedVoiceResponse(createFixture, { httpStatus: 200 });

  assert.equal(parsed.voiceId, "voice_sanitized01");
  assert.equal(parsed.model, `models/${GEMINI_TTS_MODEL}`);
  assert.equal(parsed.type, "prompted");
  assert.equal(parsed.displayName, "yoshiyoshi-probe-jp");
  assert.match(parsed.prompt, /Japanese female voice/);
  assert.equal(parsed.expireTime, "2028-01-02T06:35:27.854144557Z");
  assert.deepEqual(parsed.usage, {
    totalTokens: 1759,
    totalInputTokens: 387,
    totalOutputTokens: 1372,
    totalThoughtTokens: 196,
    totalCachedTokens: 0,
    inputTokensByModality: [{ modality: "text", tokens: 237 }],
    outputTokensByModality: [{ modality: "audio", tokens: 1372 }],
  });

  // Verify C2PA trailing chunk (16 bytes: 8-byte header + 8-byte clipping sentinel payload) was stripped!
  assert.equal(parsed.sampleAudio.mimeType, "audio/wav");
  assert.equal(parsed.sampleAudio.sampleRate, 24_000);
  assert.equal(parsed.sampleAudio.numChannels, 1);
  assert.equal(parsed.sampleAudio.bitsPerSample, 16);
  assert.equal(parsed.sampleAudio.sampleCount, 4);
  assert.equal(parsed.sampleAudio.strippedTrailingMetadataBytes, 16);
  assert.deepEqual(readInt16Samples(parsed.sampleAudio.pcmBuffer), [
    1000, -1000, 2000, -2000,
  ]);
  assert.equal(
    parsed.sampleAudio.wavBuffer.byteLength,
    44 + parsed.sampleAudio.pcmBuffer.byteLength,
  );
  assert.equal(
    parsed.sampleAudio.wavBuffer.subarray(0, 4).toString("ascii"),
    "RIFF",
  );
  assert.equal(
    parsed.sampleAudio.wavBuffer.subarray(36, 40).toString("ascii"),
    "data",
  );
  assert.equal(parsed.sampleAudio.wavBuffer.readUInt32LE(40), 8);

  // Round-trip compatibility with apps/server/src/audio/wav.ts parseWavBuffer()
  const roundTripped = parseWavBuffer(parsed.sampleAudio.wavBuffer);
  assert.equal(roundTripped.sampleRate, 24_000);
  assert.equal(roundTripped.channels, 1);
  assert.equal(roundTripped.bitsPerSample, 16);
  assert.equal(roundTripped.frameCount, 4);
  assert.deepEqual(
    readInt16Samples(Buffer.from(roundTripped.pcmS16Le)),
    [1000, -1000, 2000, -2000],
  );

  // GET /v1beta/voices/{id} omits usage but retains sample_audio
  const detailFixture = loadJsonFixture("voice-design-get-detail.json");
  const parsedDetail = parseCreatedVoiceResponse(detailFixture, {
    httpStatus: 200,
  });
  assert.equal(parsedDetail.voiceId, "voice_sanitized01");
  assert.equal(parsedDetail.usage, null);
  assert.equal(parsedDetail.sampleAudio.strippedTrailingMetadataBytes, 16);
  assert.deepEqual(readInt16Samples(parsedDetail.sampleAudio.pcmBuffer), [
    1000, -1000, 2000, -2000,
  ]);
});

test("decodeVoiceSampleAudio rejects malformed or non-WAV sample_audio payloads", () => {
  assert.throws(
    () => decodeVoiceSampleAudio(null),
    (err: unknown) =>
      err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
  );
  assert.throws(
    () =>
      decodeVoiceSampleAudio({
        mime_type: "audio/mpeg",
        data: Buffer.from("fake").toString("base64"),
      }),
    (err: unknown) =>
      err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
  );
  assert.throws(
    () =>
      decodeVoiceSampleAudio({
        mime_type: "audio/wav",
        data: Buffer.from("not-a-riff-header").toString("base64"),
      }),
    (err: unknown) =>
      err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
  );

  const emptyDataWav = buildCanonicalWavBuffer(Buffer.alloc(0), 24_000);
  assert.throws(
    () =>
      decodeVoiceSampleAudio({
        mime_type: "audio/wav",
        data: emptyDataWav.toString("base64"),
      }),
    (err: unknown) =>
      err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
  );
});

function buildRawRiffWav(chunks: readonly { readonly id: string; readonly payload: Buffer; readonly declaredSize?: number; readonly omitPad?: boolean }[], riffSizeOverride?: number): Buffer {
  const parts: Buffer[] = [];
  for (const chunk of chunks) {
    const header = Buffer.alloc(8);
    header.write(chunk.id, 0, 4, "ascii");
    header.writeUInt32LE(chunk.declaredSize ?? chunk.payload.byteLength, 4);
    parts.push(header, chunk.payload);
    if ((chunk.payload.byteLength & 1) === 1 && !chunk.omitPad) {
      parts.push(Buffer.alloc(1));
    }
  }
  const body = Buffer.concat(parts);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write("RIFF", 0, "ascii");
  riffHeader.writeUInt32LE(riffSizeOverride ?? 4 + body.byteLength, 4);
  riffHeader.write("WAVE", 8, "ascii");
  return Buffer.concat([riffHeader, body]);
}

function buildFmtPayload(options: {
  readonly audioFormat?: number;
  readonly channels?: number;
  readonly sampleRate?: number;
  readonly byteRate?: number;
  readonly blockAlign?: number;
  readonly bitsPerSample?: number;
  readonly extraBytes?: number;
} = {}): Buffer {
  const channels = options.channels ?? 1;
  const sampleRate = options.sampleRate ?? 24_000;
  const blockAlign = options.blockAlign ?? channels * 2;
  const byteRate = options.byteRate ?? sampleRate * blockAlign;
  const buf = Buffer.alloc(16 + (options.extraBytes ?? 0));
  buf.writeUInt16LE(options.audioFormat ?? 1, 0);
  buf.writeUInt16LE(channels, 2);
  buf.writeUInt32LE(sampleRate, 4);
  buf.writeUInt32LE(byteRate >>> 0, 8);
  buf.writeUInt16LE(blockAlign & 0xffff, 12);
  buf.writeUInt16LE(options.bitsPerSample ?? 16, 14);
  return buf;
}

test("decodeVoiceSampleAudio enforces strict RIFF/WAV integrity and bounds aligned with parseWavBuffer", () => {
  const assertInvalidWav = (wav: Buffer, label: string): void => {
    assert.throws(
      () =>
        decodeVoiceSampleAudio({
          mime_type: "audio/wav",
          data: wav.toString("base64"),
        }),
      (err: unknown) =>
        err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
      `expected INVALID_RESPONSE for ${label}`,
    );
  };

  const validFmt = buildFmtPayload();
  const validPcm = Buffer.from([0xe8, 0x03, 0x18, 0xfc, 0xd0, 0x07, 0x30, 0xf8]);

  // 1. Truncated outer RIFF size & riffChunkSize < 36
  const validWav = buildCanonicalWavBuffer(validPcm, 24_000);
  assertInvalidWav(validWav.subarray(0, validWav.byteLength - 2), "truncated RIFF buffer");
  assertInvalidWav(
    buildRawRiffWav([{ id: "fmt ", payload: validFmt }, { id: "data", payload: validPcm }], 20),
    "riffChunkSize < 36",
  );

  // 2. Truncated data chunk (declares 2,634,240 bytes while buffer has only ~100 bytes)
  const truncatedDataSameRiff = buildRawRiffWav(
    [
      { id: "fmt ", payload: validFmt },
      { id: "data", payload: Buffer.alloc(56), declaredSize: 2_634_240 },
    ],
    92,
  );
  assertInvalidWav(truncatedDataSameRiff, "truncated data chunk inside riffEnd");

  // 3. Truncated fmt chunk (< 16 bytes, or > 16 declared bytes truncated past riffEnd)
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: Buffer.alloc(12) },
      { id: "data", payload: validPcm },
    ]),
    "fmt chunk < 16 bytes",
  );
  assertInvalidWav(
    buildRawRiffWav(
      [
        { id: "fmt ", payload: validFmt, declaredSize: 40 },
        { id: "data", payload: validPcm },
      ],
      4 + 24 + 16,
    ),
    "fmt chunk declares >16 bytes truncated past riffEnd",
  );

  // 4. Truncated trailing chunk header inside riffEnd
  const strayTrailer = Buffer.concat([validWav, Buffer.from("C2PA")]);
  strayTrailer.writeUInt32LE(strayTrailer.byteLength - 8, 4);
  assertInvalidWav(strayTrailer, "truncated chunk header at riffEnd");

  // 5. Missing vs valid RIFF pad byte after odd-sized trailing chunk
  const missingPadOddChunk = buildRawRiffWav([
    { id: "fmt ", payload: validFmt },
    { id: "data", payload: validPcm },
    { id: "C2PA", payload: Buffer.from("hello"), omitPad: true },
  ]);
  assertInvalidWav(missingPadOddChunk, "missing RIFF pad byte after odd-sized chunk");

  const validPaddedOddChunk = buildRawRiffWav([
    { id: "fmt ", payload: validFmt },
    { id: "data", payload: validPcm },
    { id: "C2PA", payload: Buffer.from("hello") },
  ]);
  const decodedOdd = decodeVoiceSampleAudio({
    mime_type: "audio/wav",
    data: validPaddedOddChunk.toString("base64"),
  });
  assert.equal(decodedOdd.strippedTrailingMetadataBytes, 14); // 8 header + 5 payload + 1 pad
  assert.deepEqual(Buffer.from(parseWavBuffer(decodedOdd.wavBuffer).pcmS16Le), validPcm);

  // 6. Duplicate fmt / duplicate data / out-of-order data before fmt
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: validFmt },
      { id: "fmt ", payload: validFmt },
      { id: "data", payload: validPcm },
    ]),
    "duplicate fmt chunk",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: validFmt },
      { id: "data", payload: validPcm },
      { id: "data", payload: validPcm },
    ]),
    "duplicate data chunk",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "data", payload: validPcm },
      { id: "fmt ", payload: validFmt },
    ]),
    "data chunk before fmt chunk",
  );

  // 7. Half-frame PCM data (not aligned to blockAlign)
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: validFmt },
      { id: "data", payload: Buffer.alloc(3) },
    ]),
    "mono half-frame data chunk (3 bytes)",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ channels: 2 }) },
      { id: "data", payload: Buffer.alloc(6) },
    ]),
    "stereo half-frame data chunk (6 bytes)",
  );

  // 8. Out-of-bounds / uint32-overflow sampleRate & numChannels, plus blockAlign/byteRate mismatch
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ sampleRate: 500 }) },
      { id: "data", payload: validPcm },
    ]),
    "sampleRate below 1000",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ sampleRate: 500_000 }) },
      { id: "data", payload: validPcm },
    ]),
    "sampleRate above 384000",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ channels: 0 }) },
      { id: "data", payload: validPcm },
    ]),
    "numChannels = 0",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ channels: 16 }) },
      { id: "data", payload: Buffer.alloc(32) },
    ]),
    "numChannels above 8",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ channels: 40_000, sampleRate: 100_000 }) },
      { id: "data", payload: validPcm },
    ]),
    "overflowing channels*sampleRate (must not throw raw ERR_OUT_OF_RANGE)",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ blockAlign: 4 }) },
      { id: "data", payload: validPcm },
    ]),
    "mismatched blockAlign",
  );
  assertInvalidWav(
    buildRawRiffWav([
      { id: "fmt ", payload: buildFmtPayload({ byteRate: 12_345 }) },
      { id: "data", payload: validPcm },
    ]),
    "mismatched byteRate",
  );
});

test("parseListVoicesResponse separates prompted custom voices and prebuilt catalog with pagination", () => {
  const listFixture = loadJsonFixture("voice-design-list-mixed.json");
  const parsed = parseListVoicesResponse(listFixture, { httpStatus: 200 });

  assert.equal(parsed.voices.length, 3);
  assert.equal(parsed.promptedVoices.length, 1);
  assert.equal(parsed.nextPageToken, "sanitized_next_page_token_01");

  const custom = parsed.promptedVoices[0]!;
  assert.equal(custom.voiceId, "voice_sanitized01");
  assert.equal(custom.type, "prompted");
  assert.equal(custom.displayName, "yoshiyoshi-probe-jp");
  assert.equal(custom.model, "models/gemini-3.8-flash-tts");
  assert.equal(custom.expireTime, "2028-01-02T06:35:27.854144557Z");
  assert.match(custom.prompt ?? "", /Japanese female voice/);

  const prebuilt = parsed.voices[1]!;
  assert.equal(prebuilt.type, "prebuilt");
  if (prebuilt.type === "prebuilt") {
    assert.equal(prebuilt.voiceId, "achernar");
    assert.equal(prebuilt.displayName, "Achernar");
    assert.equal(prebuilt.languageCode, "en-US");
    assert.equal(prebuilt.gender, "female");
  }

  // Empty response (no voices field in protobuf JSON)
  const empty = parseListVoicesResponse({}, { httpStatus: 200 });
  assert.deepEqual(empty, {
    voices: [],
    promptedVoices: [],
    nextPageToken: null,
  });

  // Unknown future voice type degrades cleanly to type="other"
  const futureList = parseListVoicesResponse(
    {
      voices: [
        {
          id: "cloned_future_01",
          type: "cloned",
          display_name: "Future Cloned",
        },
      ],
    },
    { httpStatus: 200 },
  );
  assert.equal(futureList.promptedVoices.length, 0);
  assert.deepEqual(futureList.voices[0], {
    voiceId: "cloned_future_01",
    type: "other",
    rawType: "cloned",
    displayName: "Future Cloned",
  });
});

test("probe-voice-design.ts is guarded by import.meta.main and safe to import without GEMINI_API_KEY", async () => {
  await assert.doesNotReject(async () => {
    await import("./probe-voice-design.ts");
  });
});

test("extractTtsAudioParts cleanly unpacks custom-voice TTS fixture and strips trailing C2PA", () => {
  const ttsFixture = loadJsonFixture("voice-design-tts-custom-wav.json");
  const extracted = extractTtsAudioParts(ttsFixture, { httpStatus: 200 });

  assert.equal(extracted.mimeType, "audio/wav");
  assert.equal(extracted.sampleRate, 24_000);
  assert.equal(extracted.numChannels, 1);
  assert.equal(extracted.bitsPerSample, 16);
  assert.equal(extracted.strippedTrailingMetadataBytes, 16);
  assert.equal(extracted.finishReason, "STOP");
  assert.deepEqual(readInt16Samples(extracted.pcmBuffer), [
    1000, -1000, 2000, -2000,
  ]);
});

test("parseDeleteVoiceResponse and classifyVoiceDesignError classify observed 400/404 errors and redact keys", () => {
  assert.deepEqual(parseDeleteVoiceResponse({}, { httpStatus: 200 }), {
    deleted: true,
  });
  assert.deepEqual(parseDeleteVoiceResponse("", { httpStatus: 204 }), {
    deleted: true,
  });

  const notFoundFixture = loadJsonFixture("voice-design-error-not-found.json");
  assert.throws(
    () => parseDeleteVoiceResponse(notFoundFixture, { httpStatus: 404 }),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "NOT_FOUND" &&
      err.httpStatus === 404 &&
      err.retryable === false &&
      err.refundQuota === true,
  );

  const emptyPromptFixture = loadJsonFixture(
    "voice-design-error-empty-prompt.json",
  );
  assert.throws(
    () => parseCreatedVoiceResponse(emptyPromptFixture, { httpStatus: 400 }),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "BAD_REQUEST" &&
      err.httpStatus === 400 &&
      err.retryable === false &&
      err.refundQuota === true &&
      err.message.includes("cannot be empty"),
  );

  const leaked = classifyVoiceDesignError({
    httpStatus: 401,
    responseBody: {
      error: {
        code: 401,
        status: "UNAUTHENTICATED",
        message: "API key invalid: AIzaSyFakeKeyValue1234567890abcdef",
      },
    },
  });
  assert.equal(leaked.code, "UNAUTHORIZED");
  assert.equal(leaked.message.includes("AIzaSyFakeKeyValue"), false);
  assert.equal(leaked.message.includes("[REDACTED_API_KEY]"), true);
});
