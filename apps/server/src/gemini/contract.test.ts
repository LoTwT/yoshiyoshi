import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DURATION_TIERS, PRESET_MAP, VOICE_IDS } from "@yoshiyoshi/shared";
import {
  ALLOWED_INLINE_TAGS,
  GEMINI_FLASH_MODEL,
  GEMINI_TTS_MODEL,
  GEMINI_V1BETA_BASE_URL,
  GeminiContractError,
  PROTOBUF_INT32_MAX,
  PROTOBUF_INT32_MIN,
  TTS_AUDIO_FORMAT,
  TTS_RATE_CONFIG,
  buildCanonicalWavBuffer,
  buildGeminiAuthHeaders,
  buildScriptPlanRequestBody,
  buildTtsRequestBody,
  classifyGeminiError,
  extractScriptPlanText,
  extractTtsAudioParts,
  isAllowedInlineTag,
  parseRetryAfterMs,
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

test("buildTtsRequestBody enforces single-speaker prebuiltVoiceConfig without speaker", () => {
  for (const voiceName of VOICE_IDS) {
    const body = buildTtsRequestBody({
      text: "おやすみなさい。<short pause> いい夢を。",
      voiceName,
      style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
      temperature: 0.2,
      seed: 42,
    });

    assert.equal(body.contents.length, 1);
    assert.equal(body.contents[0].role, "user");
    assert.equal(body.contents[0].parts.length, 1);

    const part = body.contents[0].parts[0];
    assert.equal(part.text, "おやすみなさい。<short pause> いい夢を。");
    assert.deepEqual(part.speechMetadata, {
      style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
    });
    assert.equal("speaker" in (part.speechMetadata ?? {}), false);

    assert.deepEqual(body.generationConfig, {
      responseModalities: ["AUDIO"],
      temperature: 0.2,
      seed: 42,
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      },
    });
  }

  const noStyleBody = buildTtsRequestBody({
    text: "静かな夜ですね。",
    voiceName: "Achernar",
    style: "   ",
  });
  assert.equal("speechMetadata" in noStyleBody.contents[0].parts[0], false);
  assert.equal("temperature" in noStyleBody.generationConfig, false);
  assert.equal("seed" in noStyleBody.generationConfig, false);

  assert.throws(
    () => buildTtsRequestBody({ text: "   ", voiceName: "Achernar" }),
    RangeError,
  );
  assert.throws(
    () =>
      buildTtsRequestBody({
        text: "テスト",
        voiceName: "UnknownVoice" as never,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildTtsRequestBody({
        text: "テスト",
        voiceName: "Achernar",
        temperature: 2.5,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildTtsRequestBody({
        text: "テスト",
        voiceName: "Achernar",
        seed: 1.5,
      }),
    RangeError,
  );

  // Protobuf int32 bounds [-2_147_483_648, 2_147_483_647]
  assert.equal(
    buildTtsRequestBody({
      text: "テスト",
      voiceName: "Achernar",
      seed: PROTOBUF_INT32_MIN,
    }).generationConfig.seed,
    PROTOBUF_INT32_MIN,
  );
  assert.equal(
    buildTtsRequestBody({
      text: "テスト",
      voiceName: "Achernar",
      seed: PROTOBUF_INT32_MAX,
    }).generationConfig.seed,
    PROTOBUF_INT32_MAX,
  );
  assert.throws(
    () =>
      buildTtsRequestBody({
        text: "テスト",
        voiceName: "Achernar",
        seed: PROTOBUF_INT32_MAX + 1,
      }),
    RangeError,
  );
  assert.throws(
    () =>
      buildTtsRequestBody({
        text: "テスト",
        voiceName: "Achernar",
        seed: PROTOBUF_INT32_MIN - 1,
      }),
    RangeError,
  );
});

test("extractTtsAudioParts rejects sampleRate < 1 and finishReason MAX_TOKENS", () => {
  const zeroRateWav = buildCanonicalWavBuffer(Buffer.alloc(8), 24_000);
  zeroRateWav.writeUInt32LE(0, 24); // Corrupt sampleRate to 0

  assert.throws(
    () =>
      extractTtsAudioParts({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/wav",
                    data: zeroRateWav.toString("base64"),
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      }),
    (err: unknown) =>
      err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
  );

  assert.throws(
    () =>
      extractTtsAudioParts({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/L16;codec=pcm;rate=0",
                    data: Buffer.alloc(4).toString("base64"),
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      }),
    (err: unknown) =>
      err instanceof GeminiContractError && err.code === "INVALID_RESPONSE",
  );

  const validWav = buildCanonicalWavBuffer(Buffer.alloc(8), 24_000);
  assert.throws(
    () =>
      extractTtsAudioParts({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/wav",
                    data: validWav.toString("base64"),
                  },
                },
              ],
            },
            finishReason: "MAX_TOKENS",
          },
        ],
      }),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "INVALID_RESPONSE" &&
      err.finishReason === "MAX_TOKENS",
  );
});

test("buildGeminiAuthHeaders uses x-goog-api-key and rejects blank keys", () => {
  assert.equal(
    GEMINI_V1BETA_BASE_URL,
    "https://generativelanguage.googleapis.com/v1beta",
  );
  assert.equal(GEMINI_TTS_MODEL, "gemini-3.8-flash-tts");
  assert.equal(GEMINI_FLASH_MODEL, "gemini-3.8-flash");

  const headers = buildGeminiAuthHeaders("  test-placeholder-token  ");
  assert.deepEqual(headers, {
    "content-type": "application/json",
    "x-goog-api-key": "test-placeholder-token",
  });

  assert.throws(
    () => buildGeminiAuthHeaders("   "),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "UNAUTHORIZED" &&
      err.retryable === false &&
      err.refundQuota === true,
  );
});

test("ALLOWED_INLINE_TAGS and TTS_RATE_CONFIG match v1beta empirical findings", () => {
  assert.deepEqual(ALLOWED_INLINE_TAGS, ["<short pause>", "<breath>", "<sigh>"]);
  assert.equal(isAllowedInlineTag("<short pause>"), true);
  assert.equal(isAllowedInlineTag("<breath>"), true);
  assert.equal(isAllowedInlineTag("<sigh>"), true);
  assert.equal(isAllowedInlineTag("<whisper>"), false);
  assert.equal(isAllowedInlineTag("</whisper>"), false);

  assert.equal(TTS_AUDIO_FORMAT.mimeType, "audio/wav");
  assert.equal(TTS_AUDIO_FORMAT.sampleRate, 24_000);
  assert.equal(TTS_AUDIO_FORMAT.numChannels, 1);
  assert.equal(TTS_AUDIO_FORMAT.bitsPerSample, 16);

  assert.ok(TTS_RATE_CONFIG.refillRpm > 0 && TTS_RATE_CONFIG.refillRpm <= 30);
  assert.equal(
    TTS_RATE_CONFIG.refillIntervalMs,
    Math.round(60_000 / TTS_RATE_CONFIG.refillRpm),
  );
  assert.ok(TTS_RATE_CONFIG.perSegmentTimeoutMs >= 20_000);

  let prevTimeout = 0;
  for (const tier of DURATION_TIERS) {
    const budget = TTS_RATE_CONFIG.episodeTimeoutMsByTier[tier];
    const [minEta, maxEta] = TTS_RATE_CONFIG.estimatedWaitSecByTier[tier];
    assert.ok(budget > prevTimeout);
    assert.ok(minEta > 0 && maxEta > minEta);
    assert.ok(budget > maxEta * 1_000);
    prevTimeout = budget;
  }
});

test("extractTtsAudioParts parses single-speaker WAV fixture and strips trailing C2PA chunk", () => {
  const fixture = loadJsonFixture("tts-single-speaker-wav.json");
  const result = extractTtsAudioParts(fixture, { httpStatus: 200 });

  assert.equal(result.mimeType, "audio/wav");
  assert.equal(result.container, "wav");
  assert.equal(result.sampleRate, 24_000);
  assert.equal(result.numChannels, 1);
  assert.equal(result.bitsPerSample, 16);
  assert.equal(result.audioPartCount, 1);
  assert.equal(result.ignoredTextPartCount, 0);
  // 16-byte synthetic C2PA chunk with +/-32767 sentinels must be stripped cleanly.
  assert.equal(result.strippedTrailingMetadataBytes, 16);
  assert.equal(result.sampleCount, 4);
  assert.deepEqual(readInt16Samples(result.pcmBuffer), [1000, -1000, 2000, -2000]);
  assert.equal(result.wavBuffer.byteLength, 44 + 8);
  assert.equal(result.wavBuffer.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(result.wavBuffer.readUInt32LE(40), 8);
  assert.equal(result.finishReason, "STOP");
  assert.equal(result.modelVersion, "gemini-3.8-flash-tts");
  assert.equal(result.responseId, "resp_sanitized_achernar_single_01");
});

test("extractTtsAudioParts concatenates multi-part audio/wav and ignores empty/thought text frames", () => {
  const fixture = loadJsonFixture("tts-multipart-with-empty-text.json");
  const result = extractTtsAudioParts(fixture, { httpStatus: 200 });

  assert.equal(result.audioPartCount, 2);
  assert.equal(result.ignoredTextPartCount, 2);
  assert.equal(result.strippedTrailingMetadataBytes, 32);
  assert.equal(result.sampleCount, 8);
  assert.deepEqual(
    readInt16Samples(result.pcmBuffer),
    [1000, -1000, 2000, -2000, 500, -500, 1500, -1500],
  );
  assert.equal(result.wavBuffer.byteLength, 44 + 16);
  assert.equal(result.wavBuffer.readUInt32LE(40), 16);
});

test("extractTtsAudioParts supports raw audio/L16 PCM fallback", () => {
  const rawPcm = Buffer.alloc(6);
  rawPcm.writeInt16LE(120, 0);
  rawPcm.writeInt16LE(-240, 2);
  rawPcm.writeInt16LE(360, 4);

  const result = extractTtsAudioParts({
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              inlineData: {
                mimeType: "audio/L16;codec=pcm;rate=24000",
                data: rawPcm.toString("base64"),
              },
            },
          ],
        },
        finishReason: "STOP",
      },
    ],
  });

  assert.equal(result.container, "raw_pcm");
  assert.equal(result.sampleRate, 24_000);
  assert.equal(result.sampleCount, 3);
  assert.deepEqual(readInt16Samples(result.pcmBuffer), [120, -240, 360]);
  assert.equal(result.wavBuffer.byteLength, 44 + 6);
});

test("error classification separates non-retryable SAFETY/400/401/403 from retryable 429/5xx/timeout", () => {
  const safetyFixture = loadJsonFixture("tts-safety-blocked.json");
  assert.throws(
    () => extractTtsAudioParts(safetyFixture, { httpStatus: 200 }),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "SAFETY_BLOCKED" &&
      err.retryable === false &&
      err.refundQuota === true &&
      err.finishReason === "SAFETY",
  );

  assert.throws(
    () =>
      extractTtsAudioParts(
        { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } },
        { httpStatus: 200 },
      ),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "SAFETY_BLOCKED" &&
      err.retryable === false &&
      err.refundQuota === true,
  );

  for (const [status, expectedCode] of [
    [400, "BAD_REQUEST"],
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
  ] as const) {
    assert.throws(
      () =>
        extractTtsAudioParts(
          { error: { code: status, message: "Client error" } },
          { httpStatus: status },
        ),
      (err: unknown) =>
        err instanceof GeminiContractError &&
        err.code === expectedCode &&
        err.retryable === false &&
        err.refundQuota === true &&
        err.httpStatus === status,
    );
  }

  const rateLimitFixture = loadJsonFixture("error-429-retry-info.json");
  assert.throws(
    () => extractTtsAudioParts(rateLimitFixture, { httpStatus: 429 }),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "RATE_LIMITED" &&
      err.retryable === true &&
      err.refundQuota === false &&
      err.httpStatus === 429 &&
      err.retryAfterMs === 18_000,
  );

  assert.equal(
    parseRetryAfterMs({ "Retry-After": "12" }, rateLimitFixture),
    12_000,
  );

  for (const status of [500, 502, 503]) {
    const classified = classifyGeminiError({
      httpStatus: status,
      headers: { "retry-after": "4" },
      responseBody: { error: { code: status, status: "UNAVAILABLE" } },
    });
    assert.equal(classified.code, "SERVER_ERROR");
    assert.equal(classified.retryable, true);
    assert.equal(classified.refundQuota, false);
    assert.equal(classified.retryAfterMs, 4_000);
  }

  const abortErr = new DOMException("The operation was aborted", "AbortError");
  const timeoutClassified = classifyGeminiError({ cause: abortErr });
  assert.equal(timeoutClassified.code, "TIMEOUT");
  assert.equal(timeoutClassified.retryable, true);
  assert.equal(timeoutClassified.refundQuota, false);

  const syntheticLeak = new Error(
    "Upstream failure for key AIzaSySyntheticUnitTestPlaceholderKey12345",
  );
  const redactedErr = classifyGeminiError({ cause: syntheticLeak });
  assert.equal(redactedErr.message.includes("AIzaSy"), false);
  assert.equal(redactedErr.message.includes("[REDACTED_API_KEY]"), true);
});

test("buildScriptPlanRequestBody and extractScriptPlanText match gemini-3.8-flash v1beta contract", () => {
  const lowBody = buildScriptPlanRequestBody({
    prompt: "入眠ASMR台本を作成してください。",
    systemInstruction: "日本語ASMR台本作家として振る舞ってください。",
    pauseMinMs: PRESET_MAP.sleep_breathing.pauseMinMs,
    pauseMaxMs: PRESET_MAP.sleep_breathing.pauseMaxMs,
    minSegments: 4,
    maxSegments: 10,
  });

  assert.deepEqual(lowBody.generationConfig.thinkingConfig, {
    thinkingLevel: "LOW",
  });
  assert.equal(lowBody.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(lowBody.systemInstruction, {
    parts: [{ text: "日本語ASMR台本作家として振る舞ってください。" }],
  });

  const zeroBody = buildScriptPlanRequestBody({
    prompt: "入眠ASMR台本を作成してください。",
    thinkingMode: "ZERO_BUDGET",
  });
  assert.deepEqual(zeroBody.generationConfig.thinkingConfig, {
    thinkingBudget: 0,
  });

  assert.throws(
    () =>
      buildScriptPlanRequestBody({
        prompt: "入眠ASMR台本を作成してください。",
        thinkingMode: "MINIMAL" as never,
      }),
    RangeError,
  );

  const flashFixture = loadJsonFixture("flash-script-plan-low-thinking.json");
  const jsonText = extractScriptPlanText(flashFixture, { httpStatus: 200 });
  const parsed = JSON.parse(jsonText) as {
    title: string;
    segments: Array<{ text: string; pauseAfterMs: number }>;
  };
  assert.equal(parsed.title, "一日の終わりに寄り添う、優しい頭なでなでASMR");
  assert.equal(parsed.segments.length, 3);
  assert.equal(parsed.segments[0]?.pauseAfterMs, 1400);

  assert.throws(
    () =>
      extractScriptPlanText({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "{\"title\":\"x\"" }] },
            finishReason: "MAX_TOKENS",
          },
        ],
      }),
    (err: unknown) =>
      err instanceof GeminiContractError &&
      err.code === "INVALID_RESPONSE" &&
      err.finishReason === "MAX_TOKENS" &&
      err.retryable === false,
  );
});
