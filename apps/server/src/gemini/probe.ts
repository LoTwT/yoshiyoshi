import { PRESET_MAP, VOICES, type VoiceId } from "@yoshiyoshi/shared";
import {
  GEMINI_FLASH_MODEL,
  GEMINI_TTS_MODEL,
  GEMINI_V1BETA_BASE_URL,
  buildCanonicalWavBuffer,
  buildGeminiAuthHeaders,
  buildScriptPlanRequestBody,
  buildTtsRequestBody,
  redactPotentialApiKeys,
} from "./contract.ts";

interface RawPartShape {
  readonly index: number;
  readonly keys: readonly string[];
  readonly hasText: boolean;
  readonly textLength: number | null;
  readonly textPreview: string | null;
  readonly thought: boolean | null;
  readonly mimeType: string | null;
  readonly byteLength: number | null;
  readonly first16BytesHex: string | null;
  readonly startsWithRiff: boolean | null;
}

interface RiffChunkSummary {
  readonly id: string;
  readonly offset: number;
  readonly size: number;
}

interface WavHeaderMeta {
  readonly container: "wav" | "raw_pcm";
  readonly audioFormat: number;
  readonly numChannels: number;
  readonly sampleRate: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly declaredDataBytes: number;
  readonly extractedPcmBytes: number;
  readonly trailingNonPcmBytes: number;
  readonly riffChunks: readonly RiffChunkSummary[];
}

interface PcmAcousticStats {
  readonly durationSec: number;
  readonly sampleCount: number;
  readonly rmsDbFs: number;
  readonly peakDbFs: number;
  readonly clippedSamples: number;
  readonly silenceFrameRatio: number;
  readonly maxInternalSilenceMs: number;
  readonly zeroCrossingRateHz: number;
}

function pickRateHeaders(headers: Headers): Record<string, string> {
  const picked: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "retry-after" ||
      lower === "content-type" ||
      lower.includes("ratelimit") ||
      lower.includes("quota")
    ) {
      picked[lower] = value;
    }
  });
  return picked;
}

function parseMimeRate(mimeType: string): number {
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match?.[1]) {
    return 24000;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24000;
}

function inspectWavOrRawPcm(buf: Buffer, mimeType: string): WavHeaderMeta {
  if (
    buf.byteLength >= 44 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    let offset = 12;
    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate = 24000;
    let bitsPerSample = 16;
    let dataOffset = 44;
    let declaredDataBytes = buf.byteLength - 44;
    const riffChunks: RiffChunkSummary[] = [];

    while (offset + 8 <= buf.byteLength) {
      const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buf.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;
      riffChunks.push({ id: chunkId, offset, size: chunkSize });
      if (chunkId === "fmt " && payloadStart + 16 <= buf.byteLength) {
        audioFormat = buf.readUInt16LE(payloadStart);
        numChannels = buf.readUInt16LE(payloadStart + 2);
        sampleRate = buf.readUInt32LE(payloadStart + 4);
        bitsPerSample = buf.readUInt16LE(payloadStart + 14);
      } else if (chunkId === "data") {
        dataOffset = payloadStart;
        declaredDataBytes = chunkSize;
      }
      if (chunkSize === 0xffffffff || payloadStart + chunkSize > buf.byteLength) {
        break;
      }
      offset = payloadStart + chunkSize + (chunkSize % 2);
    }

    const availableFromData = Math.max(0, buf.byteLength - dataOffset);
    const extractedPcmBytes =
      declaredDataBytes === 0xffffffff
        ? availableFromData
        : Math.min(declaredDataBytes, availableFromData);
    const trailingNonPcmBytes = Math.max(
      0,
      availableFromData - extractedPcmBytes,
    );
    return {
      container: "wav",
      audioFormat,
      numChannels,
      sampleRate,
      bitsPerSample,
      dataOffset,
      declaredDataBytes,
      extractedPcmBytes,
      trailingNonPcmBytes,
      riffChunks,
    };
  }

  return {
    container: "raw_pcm",
    audioFormat: 1,
    numChannels: 1,
    sampleRate: parseMimeRate(mimeType),
    bitsPerSample: 16,
    dataOffset: 0,
    declaredDataBytes: buf.byteLength,
    extractedPcmBytes: buf.byteLength,
    trailingNonPcmBytes: 0,
    riffChunks: [],
  };
}

function analyzePcm16Mono(pcm: Buffer, sampleRate: number): PcmAcousticStats {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount === 0) {
    return {
      durationSec: 0,
      sampleCount: 0,
      rmsDbFs: -120,
      peakDbFs: -120,
      clippedSamples: 0,
      silenceFrameRatio: 1,
      maxInternalSilenceMs: 0,
      zeroCrossingRateHz: 0,
    };
  }

  let sumSq = 0;
  let peak = 0;
  let clippedSamples = 0;
  let zeroCrossings = 0;
  let prevSign = 0;

  for (let i = 0; i < sampleCount; i += 1) {
    const raw = pcm.readInt16LE(i * 2);
    const absRaw = Math.abs(raw);
    if (absRaw >= 32767) {
      clippedSamples += 1;
    }
    const norm = raw / 32768;
    sumSq += norm * norm;
    const absNorm = Math.abs(norm);
    if (absNorm > peak) {
      peak = absNorm;
    }
    const sign = raw > 64 ? 1 : raw < -64 ? -1 : 0;
    if (sign !== 0) {
      if (prevSign !== 0 && sign !== prevSign) {
        zeroCrossings += 1;
      }
      prevSign = sign;
    }
  }

  const frameSamples = Math.max(1, Math.floor(sampleRate * 0.02));
  const totalFrames = Math.max(1, Math.floor(sampleCount / frameSamples));
  const frameSilent: boolean[] = [];
  let silentFrames = 0;

  for (let f = 0; f < totalFrames; f += 1) {
    let fSum = 0;
    const start = f * frameSamples;
    for (let j = 0; j < frameSamples; j += 1) {
      const norm = pcm.readInt16LE((start + j) * 2) / 32768;
      fSum += norm * norm;
    }
    const fRms = Math.sqrt(fSum / frameSamples);
    const fDb = fRms > 1e-9 ? 20 * Math.log10(fRms) : -120;
    const isSilent = fDb < -48;
    frameSilent.push(isSilent);
    if (isSilent) {
      silentFrames += 1;
    }
  }

  let firstActive = 0;
  while (firstActive < frameSilent.length && frameSilent[firstActive]) {
    firstActive += 1;
  }
  let lastActive = frameSilent.length - 1;
  while (lastActive >= firstActive && frameSilent[lastActive]) {
    lastActive -= 1;
  }

  let maxRun = 0;
  let currentRun = 0;
  for (let f = firstActive; f <= lastActive; f += 1) {
    if (frameSilent[f]) {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }

  const rms = Math.sqrt(sumSq / sampleCount);
  const durationSec = sampleCount / sampleRate;
  return {
    durationSec: Number(durationSec.toFixed(3)),
    sampleCount,
    rmsDbFs: Number((rms > 1e-9 ? 20 * Math.log10(rms) : -120).toFixed(2)),
    peakDbFs: Number((peak > 1e-9 ? 20 * Math.log10(peak) : -120).toFixed(2)),
    clippedSamples,
    silenceFrameRatio: Number((silentFrames / totalFrames).toFixed(3)),
    maxInternalSilenceMs: maxRun * 20,
    zeroCrossingRateHz: Number((zeroCrossings / durationSec).toFixed(1)),
  };
}

function countEffectiveJapaneseChars(text: string): number {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, "")
    .length;
}

async function callGeminiJson(
  apiKey: string,
  path: string,
  init: { readonly method: "GET" | "POST"; readonly body?: unknown },
): Promise<{
  readonly status: number;
  readonly latencyMs: number;
  readonly headers: Record<string, string>;
  readonly data: unknown;
}> {
  const started = performance.now();
  const authHeaders = buildGeminiAuthHeaders(apiKey);
  const headers: Record<string, string> =
    init.body !== undefined
      ? authHeaders
      : { "x-goog-api-key": authHeaders["x-goog-api-key"]! };
  const bodyStr =
    init.body !== undefined ? JSON.stringify(init.body) : undefined;
  const response = await fetch(`${GEMINI_V1BETA_BASE_URL}${path}`, {
    method: init.method,
    headers,
    body: bodyStr,
  });
  const latencyMs = Math.round(performance.now() - started);
  const rawText = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = {
      rawText: redactPotentialApiKeys(rawText.slice(0, 500), apiKey),
    };
  }
  return {
    status: response.status,
    latencyMs,
    headers: pickRateHeaders(response.headers),
    data: parsed,
  };
}

async function probeTtsCall(
  apiKey: string,
  label: string,
  payload: unknown,
): Promise<{
  readonly label: string;
  readonly status: number;
  readonly latencyMs: number;
  readonly headers: Record<string, string>;
  readonly modelVersion: string | null;
  readonly finishReason: string | null;
  readonly envelopeKeys?: unknown;
  readonly usageMetadata: unknown;
  readonly partShapes: readonly RawPartShape[];
  readonly wavMeta: WavHeaderMeta | null;
  readonly stats: PcmAcousticStats | null;
  readonly wavBuffer: Buffer | null;
  readonly errorBody?: unknown;
}> {
  const res = await callGeminiJson(
    apiKey,
    `/models/${GEMINI_TTS_MODEL}:generateContent`,
    { method: "POST", body: payload },
  );

  if (res.status !== 200 || typeof res.data !== "object" || res.data === null) {
    return {
      label,
      status: res.status,
      latencyMs: res.latencyMs,
      headers: res.headers,
      modelVersion: null,
      finishReason: null,
      usageMetadata: null,
      partShapes: [],
      wavMeta: null,
      stats: null,
      wavBuffer: null,
      errorBody: JSON.parse(
        redactPotentialApiKeys(JSON.stringify(res.data), apiKey),
      ),
    };
  }

  const record = res.data as Record<string, unknown>;
  const candidates = Array.isArray(record.candidates) ? record.candidates : [];
  const firstCandidate =
    candidates[0] && typeof candidates[0] === "object"
      ? (candidates[0] as Record<string, unknown>)
      : null;
  const content =
    firstCandidate?.content && typeof firstCandidate.content === "object"
      ? (firstCandidate.content as Record<string, unknown>)
      : null;
  const parts = Array.isArray(content?.parts) ? content.parts : [];

  const partShapes: RawPartShape[] = [];
  const pcmChunks: Buffer[] = [];
  let firstAudioMeta: WavHeaderMeta | null = null;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as Record<string, unknown>;
    const keys = Object.keys(part);
    const hasText = typeof part.text === "string";
    const textVal = typeof part.text === "string" ? part.text : null;
    const thought = typeof part.thought === "boolean" ? part.thought : null;
    const inlineData =
      part.inlineData && typeof part.inlineData === "object"
        ? (part.inlineData as Record<string, unknown>)
        : null;
    const mimeType =
      typeof inlineData?.mimeType === "string" ? inlineData.mimeType : null;
    const b64 = typeof inlineData?.data === "string" ? inlineData.data : null;
    const buf = b64 !== null ? Buffer.from(b64, "base64") : null;

    if (buf && mimeType && mimeType.toLowerCase().startsWith("audio/")) {
      const meta = inspectWavOrRawPcm(buf, mimeType);
      if (!firstAudioMeta) {
        firstAudioMeta = meta;
      }
      pcmChunks.push(
        buf.subarray(meta.dataOffset, meta.dataOffset + meta.extractedPcmBytes),
      );
    }

    partShapes.push({
      index: i,
      keys,
      hasText,
      textLength: textVal !== null ? textVal.length : null,
      textPreview:
        textVal !== null
          ? redactPotentialApiKeys(textVal.slice(0, 60), apiKey)
          : null,
      thought,
      mimeType,
      byteLength: buf ? buf.byteLength : null,
      first16BytesHex: buf ? buf.subarray(0, 16).toString("hex") : null,
      startsWithRiff:
        buf && buf.byteLength >= 4
          ? buf.subarray(0, 4).toString("ascii") === "RIFF"
          : null,
    });
  }

  const combinedPcm = pcmChunks.length > 0 ? Buffer.concat(pcmChunks) : null;
  const stats =
    combinedPcm && firstAudioMeta
      ? analyzePcm16Mono(combinedPcm, firstAudioMeta.sampleRate)
      : null;
  const wavBuffer =
    combinedPcm && firstAudioMeta
      ? buildCanonicalWavBuffer(
          combinedPcm,
          firstAudioMeta.sampleRate,
          firstAudioMeta.numChannels,
          firstAudioMeta.bitsPerSample,
        )
      : null;

  const envelopeKeys = {
    topLevelKeys: Object.keys(record),
    candidateKeys: firstCandidate ? Object.keys(firstCandidate) : [],
    contentRole: typeof content?.role === "string" ? content.role : null,
    responseIdPresent: typeof record.responseId === "string",
  };

  return {
    label,
    status: res.status,
    latencyMs: res.latencyMs,
    headers: res.headers,
    modelVersion:
      typeof record.modelVersion === "string" ? record.modelVersion : null,
    finishReason:
      typeof firstCandidate?.finishReason === "string"
        ? firstCandidate.finishReason
        : null,
    envelopeKeys,
    usageMetadata: record.usageMetadata ?? null,
    partShapes,
    wavMeta: firstAudioMeta,
    stats,
    wavBuffer,
  };
}

async function auditAudioWithFlash(
  apiKey: string,
  wavBuffer: Buffer,
  expectedTagInfo: string,
): Promise<unknown> {
  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: "audio/wav",
              data: wavBuffer.toString("base64"),
            },
          },
          {
            text: [
              "Listen carefully to this Japanese TTS audio sample.",
              `Context tested: ${expectedTagInfo}.`,
              "1. Transcribe verbatim every spoken word you hear in Japanese (and if any English tag word such as 'whisper', 'sigh', 'breath', 'short pause', or katakana equivalent like 'ウィスパー', 'サイ', 'ブレス', 'ショートポーズ' is spoken aloud, include it verbatim in transcript and set spokenTagLeak=true).",
              "2. Judge whether the delivery is whispered/soft ASMR (isWhisper).",
              "3. List any audible non-verbal vocal events heard (e.g. 'breath', 'sigh', 'pause').",
            ].join("\n"),
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseJsonSchema: {
        type: "object",
        properties: {
          transcript: { type: "string" },
          spokenTagLeak: { type: "boolean" },
          leakedWords: {
            type: "array",
            items: { type: "string" },
          },
          isWhisper: { type: "boolean" },
          detectedNonVerbalEvents: {
            type: "array",
            items: { type: "string" },
          },
          deliveryNotes: { type: "string" },
        },
        required: [
          "transcript",
          "spokenTagLeak",
          "leakedWords",
          "isWhisper",
          "detectedNonVerbalEvents",
          "deliveryNotes",
        ],
      },
      thinkingConfig: {
        thinkingLevel: "LOW",
      },
    },
  };

  const res = await callGeminiJson(
    apiKey,
    `/models/${GEMINI_FLASH_MODEL}:generateContent`,
    { method: "POST", body: payload },
  );
  if (res.status !== 200 || typeof res.data !== "object" || res.data === null) {
    return {
      auditStatus: res.status,
      error: JSON.parse(
        redactPotentialApiKeys(JSON.stringify(res.data), apiKey),
      ),
    };
  }
  const record = res.data as Record<string, unknown>;
  const candidates = Array.isArray(record.candidates) ? record.candidates : [];
  const first = candidates[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const textPart = parts.find(
    (p): p is Record<string, unknown> =>
      typeof p === "object" &&
      p !== null &&
      typeof (p as Record<string, unknown>).text === "string" &&
      (p as Record<string, unknown>).thought !== true,
  );
  const rawJson = typeof textPart?.text === "string" ? textPart.text : "";
  try {
    return JSON.parse(rawJson);
  } catch {
    return { rawJson };
  }
}

async function main(): Promise<void> {
  // Strictly read standard GEMINI_API_KEY only; never hardcode FURIFURI_* fallback.
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  if (!apiKey) {
    throw new Error("Missing standard GEMINI_API_KEY environment variable.");
  }

  const suiteArg =
    process.argv
      .find((arg) => arg.startsWith("--suite="))
      ?.slice("--suite=".length) ?? "all";
  const suites = new Set(
    suiteArg === "all"
      ? ["models", "voices", "config", "tags", "lengths", "flash", "burst"]
      : suiteArg.split(",").map((s) => s.trim()),
  );

  const report: Record<string, unknown> = {
    probedAt: new Date().toISOString(),
    suites: [...suites],
  };

  if (suites.has("models")) {
    const ttsModelRes = await callGeminiJson(
      apiKey,
      `/models/${GEMINI_TTS_MODEL}`,
      { method: "GET" },
    );
    const flashModelRes = await callGeminiJson(
      apiKey,
      `/models/${GEMINI_FLASH_MODEL}`,
      { method: "GET" },
    );
    report.models = {
      tts: {
        status: ttsModelRes.status,
        latencyMs: ttsModelRes.latencyMs,
        headers: ttsModelRes.headers,
        metadata: JSON.parse(
          redactPotentialApiKeys(JSON.stringify(ttsModelRes.data), apiKey),
        ),
      },
      flash: {
        status: flashModelRes.status,
        latencyMs: flashModelRes.latencyMs,
        headers: flashModelRes.headers,
        metadata: JSON.parse(
          redactPotentialApiKeys(JSON.stringify(flashModelRes.data), apiKey),
        ),
      },
    };
  }

  if (suites.has("voices")) {
    const voicePresets: Readonly<Record<VoiceId, string>> = {
      Achernar: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
      Despina: PRESET_MAP.rainy_night_talk.lockedStyle,
      Aoede: PRESET_MAP.sleep_breathing.lockedStyle,
      Enceladus: PRESET_MAP.goodnight_counting.lockedStyle,
    };
    const sampleText =
      "よしよし、今日も一日よく頑張りましたね。ゆっくり肩の力を抜いて、おやすみなさい。";
    const voiceResults: unknown[] = [];
    for (const voice of VOICES) {
      const result = await probeTtsCall(
        apiKey,
        `voice_${voice.id}`,
        buildTtsRequestBody({
          text: sampleText,
          style: voicePresets[voice.id],
          voiceName: voice.id,
        }),
      );
      const { wavBuffer: _omit, ...serializable } = result;
      voiceResults.push({
        voiceId: voice.id,
        charCount: countEffectiveJapaneseChars(sampleText),
        ...serializable,
      });
    }
    report.voices = voiceResults;
  }

  if (suites.has("config")) {
    const text = "静かな夜ですね。ゆっくり深呼吸して、目を閉じてくださいね。";
    const style = PRESET_MAP.yoshiyoshi_comfort.lockedStyle;
    const tempOnly = await probeTtsCall(
      apiKey,
      "temperature_0.2",
      buildTtsRequestBody({
        text,
        style,
        voiceName: "Achernar",
        temperature: 0.2,
      }),
    );
    const seedOnly = await probeTtsCall(
      apiKey,
      "seed_42",
      buildTtsRequestBody({
        text,
        style,
        voiceName: "Achernar",
        seed: 42,
      }),
    );
    const tempAndSeedA = await probeTtsCall(
      apiKey,
      "temperature_0.2_seed_42_runA",
      buildTtsRequestBody({
        text,
        style,
        voiceName: "Achernar",
        temperature: 0.2,
        seed: 42,
      }),
    );
    const tempAndSeedB = await probeTtsCall(
      apiKey,
      "temperature_0.2_seed_42_runB",
      buildTtsRequestBody({
        text,
        style,
        voiceName: "Achernar",
        temperature: 0.2,
        seed: 42,
      }),
    );
    const identicalBytes =
      tempAndSeedA.wavBuffer !== null &&
      tempAndSeedB.wavBuffer !== null &&
      tempAndSeedA.wavBuffer.equals(tempAndSeedB.wavBuffer);

    report.config = {
      temperatureOnly: { ...tempOnly, wavBuffer: undefined },
      seedOnly: { ...seedOnly, wavBuffer: undefined },
      tempAndSeedRunA: { ...tempAndSeedA, wavBuffer: undefined },
      tempAndSeedRunB: { ...tempAndSeedB, wavBuffer: undefined },
      seedByteIdenticalAcrossRuns: identicalBytes,
    };
  }

  if (suites.has("tags")) {
    const style = PRESET_MAP.yoshiyoshi_comfort.lockedStyle;
    const cases = [
      {
        id: "style_only",
        desc: "speechMetadata.style only (no inline tags)",
        text: "今日も一日、本当にお疲れさまでした。もう頑張らなくていいんですよ。ゆっくり目を閉じてくださいね。",
      },
      {
        id: "whisper_tag_prefix",
        desc: "inline <whisper> prefix + speechMetadata.style",
        text: "<whisper> 今日も一日、本当にお疲れさまでした。もう頑張らなくていいんですよ。ゆっくり目を閉じてくださいね。",
      },
      {
        id: "whisper_tag_wrap",
        desc: "inline <whisper>...</whisper> wrap + speechMetadata.style",
        text: "<whisper>今日も一日、本当にお疲れさまでした。</whisper> もう頑張らなくていいんですよ。ゆっくり目を閉じてくださいね。",
      },
      {
        id: "short_pause_tag",
        desc: "inline <short pause> + speechMetadata.style",
        text: "今日も一日、<short pause> 本当にお疲れさまでした。<short pause> もう頑張らなくていいんですよ。ゆっくり目を閉じてくださいね。",
      },
      {
        id: "breath_tag",
        desc: "inline <breath> + speechMetadata.style",
        text: "<breath> 今日も一日、本当にお疲れさまでした。<breath> もう頑張らなくていいんですよ。ゆっくり目を閉じてくださいね。",
      },
      {
        id: "sigh_tag",
        desc: "inline <sigh> + speechMetadata.style",
        text: "今日も一日、本当にお疲れさまでした。<sigh> もう頑張らなくていいんですよ。ゆっくり目を閉じてくださいね。",
      },
    ] as const;

    const tagResults: unknown[] = [];
    for (const c of cases) {
      const res = await probeTtsCall(
        apiKey,
        c.id,
        buildTtsRequestBody({
          text: c.text,
          style,
          voiceName: "Achernar",
        }),
      );
      const flashAudit =
        res.wavBuffer !== null
          ? await auditAudioWithFlash(apiKey, res.wavBuffer, c.desc)
          : null;
      const { wavBuffer: _omit, ...serializable } = res;
      tagResults.push({
        caseId: c.id,
        description: c.desc,
        inputText: c.text,
        effectiveJaChars: countEffectiveJapaneseChars(c.text),
        ...serializable,
        flashAudit,
      });
    }
    report.tags = tagResults;
  }

  if (suites.has("lengths")) {
    const style = PRESET_MAP.yoshiyoshi_comfort.lockedStyle;
    const lengthCases = [
      {
        tier: "short",
        id: "short_74chars",
        text: "こんばんは。今日もここまで本当によく頑張りましたね。<short pause> よしよし、なでなで。もう何も心配しなくて大丈夫ですよ、ゆっくり休んでね。",
      },
      {
        tier: "short",
        id: "short_86chars",
        text: "枕にそっと頭をあずけて、<breath> 吐く息と一緒に、肩や背中のこわばりをぜんぶ手放していきましょうね。<short pause> 私がそばにいますから、安心してくださいね。",
      },
      {
        tier: "medium_long",
        id: "medium_168chars",
        text: "窓の外もすっかり静かになりましたね。<short pause> 今日うまくいったことも、少しだけ疲れてしまったことも、ぜんぶ夜のやさしい空気の中に溶かしてしまいましょう。<breath> よしよし、いい子ですね。まぶたが少しずつ重くなってきたら、そのまま自然な呼吸に身をゆだねて、あたたかい毛布のぬくもりだけを感じていてくださいね。おやすみなさい。",
      },
      {
        tier: "medium_long",
        id: "medium_206chars",
        text: "さあ、もう一度だけゆっくり息を吸って、<short pause> ふうっと長く吐き出しましょう。<sigh> そうですね、とても上手ですよ。頭の中に浮かんでくる考えごとは、明日の自分にそっと預けてしまいましょうね。<short pause> 今この瞬間は、ただ静かで穏やかな時間だけが流れています。よしよし、なでなで。<breath> あなたの眠りが深くやさしいものでありますように。いい夢を見てくださいね、おやすみなさい。",
      },
    ] as const;

    const lengthResults: unknown[] = [];
    for (const lc of lengthCases) {
      const effectiveChars = countEffectiveJapaneseChars(lc.text);
      const res = await probeTtsCall(
        apiKey,
        lc.id,
        buildTtsRequestBody({
          text: lc.text,
          style,
          voiceName: "Achernar",
        }),
      );
      const { wavBuffer: _omit, ...serializable } = res;
      const dur = res.stats?.durationSec ?? 0;
      lengthResults.push({
        tier: lc.tier,
        caseId: lc.id,
        effectiveJaChars: effectiveChars,
        charsPerSec: dur > 0 ? Number((effectiveChars / dur).toFixed(2)) : null,
        rtfLatencyOverAudio:
          dur > 0 ? Number((res.latencyMs / (dur * 1000)).toFixed(3)) : null,
        ...serializable,
      });
    }
    report.lengths = lengthResults;
  }

  if (suites.has("flash")) {
    const promptText = [
      "あなたは日本語の入眠ASMR台本作家です。",
      "プリセット: よしよし・頭なでなで（一日の疲れをそっと包み込む優しいささやき）。",
      "目標尺: 約1分（6セグメント前後、合計220〜260文字程度）。",
      "制約:",
      "- 各セグメントは発話テキスト(text)と句間ポーズミリ秒(pauseAfterMs: 400〜2500)のみを出力する。",
      "- 括弧書きのト書き（（ささやき）など）や話者名は一切含めない。",
      "- 読み間違いやすい語や擬音語（よしよし、なでなで、そっと等）はひらがなで表記する。",
      "- 許可されたインラインタグは <short pause>、<breath>、<sigh> のみ。",
    ].join("\n");

    const baseApproved = buildScriptPlanRequestBody({
      prompt: promptText,
      pauseMinMs: 400,
      pauseMaxMs: 2500,
      minSegments: 4,
      maxSegments: 8,
      thinkingMode: "LOW",
    });

    const thinkingVariants: ReadonlyArray<{
      readonly id: string;
      readonly body: unknown;
    }> = [
      {
        id: "thinkingBudget_0",
        body: buildScriptPlanRequestBody({
          prompt: promptText,
          pauseMinMs: 400,
          pauseMaxMs: 2500,
          minSegments: 4,
          maxSegments: 8,
          thinkingMode: "ZERO_BUDGET",
        }),
      },
      {
        id: "thinkingLevel_MINIMAL",
        body: {
          ...baseApproved,
          generationConfig: {
            ...baseApproved.generationConfig,
            thinkingConfig: { thinkingLevel: "MINIMAL" },
          },
        },
      },
      {
        id: "thinkingLevel_LOW",
        body: baseApproved,
      },
    ];

    const flashResults: unknown[] = [];
    for (const variant of thinkingVariants) {
      const res = await callGeminiJson(
        apiKey,
        `/models/${GEMINI_FLASH_MODEL}:generateContent`,
        {
          method: "POST",
          body: variant.body,
        },
      );

      let parsedJson: unknown = null;
      let finishReason: string | null = null;
      let usageMetadata: unknown = null;
      let partKeys: unknown[] = [];
      let errorBody: unknown = undefined;

      if (res.status === 200 && typeof res.data === "object" && res.data !== null) {
        const record = res.data as Record<string, unknown>;
        usageMetadata = record.usageMetadata ?? null;
        const candidates = Array.isArray(record.candidates)
          ? record.candidates
          : [];
        const first = candidates[0] as Record<string, unknown> | undefined;
        finishReason =
          typeof first?.finishReason === "string" ? first.finishReason : null;
        const content = first?.content as Record<string, unknown> | undefined;
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        partKeys = parts.map((p) =>
          typeof p === "object" && p !== null
            ? {
                keys: Object.keys(p as Record<string, unknown>),
                thought: (p as Record<string, unknown>).thought ?? null,
              }
            : null,
        );
        const answerPart = parts.find(
          (p): p is Record<string, unknown> =>
            typeof p === "object" &&
            p !== null &&
            typeof (p as Record<string, unknown>).text === "string" &&
            (p as Record<string, unknown>).thought !== true,
        );
        if (typeof answerPart?.text === "string") {
          try {
            parsedJson = JSON.parse(answerPart.text);
          } catch {
            parsedJson = { parseError: true, raw: answerPart.text.slice(0, 200) };
          }
        }
      } else {
        errorBody = JSON.parse(
          redactPotentialApiKeys(JSON.stringify(res.data), apiKey),
        );
      }

      flashResults.push({
        variantId: variant.id,
        status: res.status,
        latencyMs: res.latencyMs,
        headers: res.headers,
        finishReason,
        usageMetadata,
        partKeys,
        parsedOutputSample: parsedJson,
        errorBody,
      });
    }
    report.flash = flashResults;
  }

  if (suites.has("burst")) {
    const burstCount = 12;
    const style = PRESET_MAP.yoshiyoshi_comfort.lockedStyle;
    const burstStarted = performance.now();
    const events: unknown[] = [];

    for (let i = 0; i < burstCount; i += 1) {
      const offsetMs = Math.round(performance.now() - burstStarted);
      const res = await probeTtsCall(
        apiKey,
        `burst_${i + 1}`,
        buildTtsRequestBody({
          text: "おやすみなさい。",
          style,
          voiceName: "Achernar",
        }),
      );
      events.push({
        seq: i + 1,
        startedAtOffsetMs: offsetMs,
        status: res.status,
        latencyMs: res.latencyMs,
        headers: res.headers,
        durationSec: res.stats?.durationSec ?? null,
        errorBody: res.errorBody,
      });
      if (res.status === 429) {
        break;
      }
    }
    const totalElapsedSec = Number(
      ((performance.now() - burstStarted) / 1000).toFixed(2),
    );
    const okCount = events.filter(
      (e) => (e as { status: number }).status === 200,
    ).length;
    report.burst = {
      attempted: events.length,
      succeeded200: okCount,
      totalElapsedSec,
      observedEffectiveRpmFloor:
        totalElapsedSec > 0
          ? Number(((okCount / totalElapsedSec) * 60).toFixed(1))
          : null,
      events,
    };
  }

  process.stdout.write(
    `${redactPotentialApiKeys(JSON.stringify(report, null, 2), apiKey)}\n`,
  );
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
    const message =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    process.stderr.write(`${redactPotentialApiKeys(message, apiKey)}\n`);
    process.exitCode = 1;
  });
}
