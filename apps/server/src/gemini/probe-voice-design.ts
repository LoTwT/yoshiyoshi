import { PRESET_MAP } from "@yoshiyoshi/shared";
import {
  GEMINI_TTS_MODEL,
  GEMINI_V1BETA_BASE_URL,
  buildGeminiAuthHeaders,
  extractTtsAudioParts,
  redactPotentialApiKeys,
} from "./contract.ts";
import {
  buildCreateDesignedVoiceRequestBody,
  buildCustomVoiceTtsRequestBody,
  getVoiceEndpointUrl,
  getVoicesCollectionUrl,
  isDesignedVoiceId,
  parseCreatedVoiceResponse,
  parseDeleteVoiceResponse,
  parseListVoicesResponse,
  type DesignedVoiceId,
} from "./voice-design.ts";

interface RiffChunkSummary {
  readonly id: string;
  readonly offset: number;
  readonly size: number;
}

interface AudioInspection {
  readonly byteLength: number;
  readonly first16BytesHex: string;
  readonly container: "wav" | "other";
  readonly audioFormat: number | null;
  readonly numChannels: number | null;
  readonly sampleRate: number | null;
  readonly bitsPerSample: number | null;
  readonly dataOffset: number | null;
  readonly declaredDataBytes: number | null;
  readonly extractedPcmBytes: number | null;
  readonly trailingNonPcmBytes: number | null;
  readonly riffChunks: readonly RiffChunkSummary[];
  readonly durationSec: number | null;
  readonly rmsDbFs: number | null;
  readonly peakDbFs: number | null;
  readonly clippedSamples: number | null;
  readonly zeroCrossingRateHz: number | null;
}

function pickInterestingHeaders(headers: Headers): Record<string, string> {
  const picked: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "content-type" ||
      lower === "retry-after" ||
      lower.includes("ratelimit") ||
      lower.includes("quota")
    ) {
      picked[lower] = value;
    }
  });
  return picked;
}

function inspectAudioBytes(buf: Buffer): AudioInspection {
  const first16BytesHex = buf.subarray(0, 16).toString("hex");
  const isWav =
    buf.byteLength >= 44 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE";

  if (!isWav) {
    return {
      byteLength: buf.byteLength,
      first16BytesHex,
      container: "other",
      audioFormat: null,
      numChannels: null,
      sampleRate: null,
      bitsPerSample: null,
      dataOffset: null,
      declaredDataBytes: null,
      extractedPcmBytes: null,
      trailingNonPcmBytes: null,
      riffChunks: [],
      durationSec: null,
      rmsDbFs: null,
      peakDbFs: null,
      clippedSamples: null,
      zeroCrossingRateHz: null,
    };
  }

  let offset = 12;
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 24_000;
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
  const trailingNonPcmBytes = Math.max(0, availableFromData - extractedPcmBytes);

  let durationSec: number | null = null;
  let rmsDbFs: number | null = null;
  let peakDbFs: number | null = null;
  let clippedSamples: number | null = null;
  let zeroCrossingRateHz: number | null = null;

  if (audioFormat === 1 && bitsPerSample === 16 && numChannels >= 1 && sampleRate > 0) {
    const pcm = buf.subarray(dataOffset, dataOffset + extractedPcmBytes);
    const frameBytes = numChannels * 2;
    const frameCount = Math.floor(pcm.byteLength / frameBytes);
    if (frameCount > 0) {
      let sumSq = 0;
      let peak = 0;
      let clipped = 0;
      let zeroCrossings = 0;
      let prevSign = 0;

      for (let i = 0; i < frameCount; i += 1) {
        const raw = pcm.readInt16LE(i * frameBytes);
        if (Math.abs(raw) >= 32_767) {
          clipped += 1;
        }
        const norm = raw / 32_768;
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

      const dur = frameCount / sampleRate;
      const rms = Math.sqrt(sumSq / frameCount);
      durationSec = Number(dur.toFixed(3));
      rmsDbFs = Number((rms > 1e-9 ? 20 * Math.log10(rms) : -120).toFixed(2));
      peakDbFs = Number((peak > 1e-9 ? 20 * Math.log10(peak) : -120).toFixed(2));
      clippedSamples = clipped;
      zeroCrossingRateHz = Number((zeroCrossings / dur).toFixed(1));
    }
  }

  return {
    byteLength: buf.byteLength,
    first16BytesHex,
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
    durationSec,
    rmsDbFs,
    peakDbFs,
    clippedSamples,
    zeroCrossingRateHz,
  };
}

function summarizeJson(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return "[MAX_DEPTH]";
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.length > 256) {
      if (/^[A-Za-z0-9+/=\s_-]+$/.test(value)) {
        const buf = Buffer.from(value, "base64");
        return {
          __summarizedBase64String: true,
          base64Length: value.length,
          audioInspection: inspectAudioBytes(buf),
        };
      }
      return `${value.slice(0, 120)}... [truncated len=${value.length}]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => summarizeJson(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = summarizeJson(v, depth + 1);
  }
  return out;
}

async function rawRequest(
  apiKey: string,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
): Promise<{
  readonly status: number;
  readonly latencyMs: number;
  readonly headers: Record<string, string>;
  readonly rawText: string;
  readonly json: unknown;
}> {
  const headers: Record<string, string> =
    method === "POST"
      ? buildGeminiAuthHeaders(apiKey)
      : { "x-goog-api-key": apiKey };
  const started = performance.now();
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const latencyMs = Math.round(performance.now() - started);
  const rawText = await res.text();
  let json: unknown = null;
  try {
    json = rawText.length > 0 ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }
  return {
    status: res.status,
    latencyMs,
    headers: pickInterestingHeaders(res.headers),
    rawText,
    json,
  };
}

function extractRawCreatedVoiceId(json: unknown): DesignedVoiceId | null {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return null;
  }
  const rec = json as Record<string, unknown>;
  const candidates = [rec.id, rec.voice_id, rec.voiceId, rec.name];
  for (const cand of candidates) {
    if (typeof cand !== "string") {
      continue;
    }
    const trimmed = cand.trim();
    const normalized = trimmed.startsWith("voices/")
      ? trimmed.slice("voices/".length)
      : trimmed;
    if (isDesignedVoiceId(normalized)) {
      return normalized;
    }
  }
  return null;
}

async function main(): Promise<void> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY must be set in the environment");
  }

  const suiteArg = process.argv.find((a) => a.startsWith("--suite="));
  const mode = suiteArg ? suiteArg.slice("--suite=".length) : "full";

  const report: Record<string, unknown> = {
    probedAt: new Date().toISOString(),
    nodeVersion: process.version,
    baseUrl: GEMINI_V1BETA_BASE_URL,
    ttsModel: GEMINI_TTS_MODEL,
    mode,
  };

  const listBeforeRes = await rawRequest(
    apiKey,
    "GET",
    getVoicesCollectionUrl({ pageSize: 5 }),
  );
  report.listBefore = {
    status: listBeforeRes.status,
    latencyMs: listBeforeRes.latencyMs,
    headers: listBeforeRes.headers,
    parsed:
      listBeforeRes.status === 200
        ? parseListVoicesResponse(listBeforeRes.json, {
            httpStatus: listBeforeRes.status,
          })
        : null,
    errorBody: listBeforeRes.status >= 400 ? summarizeJson(listBeforeRes.json ?? listBeforeRes.rawText) : null,
  };

  if (listBeforeRes.status === 403 || listBeforeRes.status === 404 || mode === "readonly") {
    process.stdout.write(
      `${redactPotentialApiKeys(JSON.stringify(report, null, 2), apiKey)}\n`,
    );
    return;
  }

  const createdVoiceIds: DesignedVoiceId[] = [];
  const ttsEndpoint = `${GEMINI_V1BETA_BASE_URL}/models/${GEMINI_TTS_MODEL}:generateContent`;

  try {
    const createPayload = buildCreateDesignedVoiceRequestBody({
      displayName: "yoshiyoshi-probe-jp",
      prompt:
        "A gentle, warm, soft-spoken young adult Japanese female voice with a breathy, calm bedtime soothing tone, slow unhurried cadence, and intimate close-mic warmth.",
      store: true,
    });

    const createRes = await rawRequest(
      apiKey,
      "POST",
      getVoicesCollectionUrl(),
      createPayload,
    );

    if (createRes.status < 200 || createRes.status >= 300) {
      report.createVoice = {
        status: createRes.status,
        latencyMs: createRes.latencyMs,
        headers: createRes.headers,
        body: summarizeJson(createRes.json ?? createRes.rawText),
      };
      process.stdout.write(
        `${redactPotentialApiKeys(JSON.stringify(report, null, 2), apiKey)}\n`,
      );
      return;
    }

    // Register any created voice_... ID immediately after 2xx before strict response
    // parsing so cleanup in `finally` still deletes the remote voice if parsing fails.
    const rawCreatedVoiceId = extractRawCreatedVoiceId(createRes.json);
    if (rawCreatedVoiceId && !createdVoiceIds.includes(rawCreatedVoiceId)) {
      createdVoiceIds.push(rawCreatedVoiceId);
    }

    const parsedCreated = parseCreatedVoiceResponse(createRes.json, {
      httpStatus: createRes.status,
    });
    if (!createdVoiceIds.includes(parsedCreated.voiceId)) {
      createdVoiceIds.push(parsedCreated.voiceId);
    }

    report.createVoice = {
      status: createRes.status,
      latencyMs: createRes.latencyMs,
      headers: createRes.headers,
      voiceId: parsedCreated.voiceId,
      model: parsedCreated.model,
      displayName: parsedCreated.displayName,
      expireTime: parsedCreated.expireTime,
      usage: parsedCreated.usage,
      sampleAudio: {
        mimeType: parsedCreated.sampleAudio.mimeType,
        sampleRate: parsedCreated.sampleAudio.sampleRate,
        numChannels: parsedCreated.sampleAudio.numChannels,
        bitsPerSample: parsedCreated.sampleAudio.bitsPerSample,
        durationSec: parsedCreated.sampleAudio.durationSec,
        strippedTrailingMetadataBytes:
          parsedCreated.sampleAudio.strippedTrailingMetadataBytes,
      },
    };

    const listAfterRes = await rawRequest(
      apiKey,
      "GET",
      getVoicesCollectionUrl({ pageSize: 5 }),
    );
    const parsedListAfter =
      listAfterRes.status === 200
        ? parseListVoicesResponse(listAfterRes.json, {
            httpStatus: listAfterRes.status,
          })
        : null;
    report.listAfterCreate = {
      status: listAfterRes.status,
      latencyMs: listAfterRes.latencyMs,
      containsCreatedVoice:
        parsedListAfter?.promptedVoices.some(
          (v) => v.voiceId === parsedCreated.voiceId,
        ) ?? false,
      promptedCountInPage: parsedListAfter?.promptedVoices.length ?? 0,
      hasNextPageToken: parsedListAfter?.nextPageToken !== null,
    };

    const detailRes = await rawRequest(
      apiKey,
      "GET",
      getVoiceEndpointUrl(parsedCreated.voiceId),
    );
    const parsedDetail =
      detailRes.status === 200
        ? parseCreatedVoiceResponse(detailRes.json, {
            httpStatus: detailRes.status,
          })
        : null;
    report.getVoiceDetail = {
      status: detailRes.status,
      latencyMs: detailRes.latencyMs,
      voiceId: parsedDetail?.voiceId ?? null,
      hasSampleAudio: parsedDetail !== null,
      sampleDurationSec: parsedDetail?.sampleAudio.durationSec ?? null,
      strippedTrailingMetadataBytes:
        parsedDetail?.sampleAudio.strippedTrailingMetadataBytes ?? null,
    };

    const ttsBody = buildCustomVoiceTtsRequestBody({
      text: "よしよし、今日も一日よく頑張りましたね。ゆっくりおやすみなさい。",
      voiceId: parsedCreated.voiceId,
      style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
      temperature: 0.2,
      seed: 42,
    });
    const ttsRes = await rawRequest(apiKey, "POST", ttsEndpoint, ttsBody);
    const extractedTts =
      ttsRes.status === 200
        ? extractTtsAudioParts(ttsRes.json, { httpStatus: ttsRes.status })
        : null;
    report.ttsWithCustomVoice = {
      status: ttsRes.status,
      latencyMs: ttsRes.latencyMs,
      headers: ttsRes.headers,
      extracted: extractedTts
        ? {
            mimeType: extractedTts.mimeType,
            sampleRate: extractedTts.sampleRate,
            numChannels: extractedTts.numChannels,
            bitsPerSample: extractedTts.bitsPerSample,
            durationSec: extractedTts.durationSec,
            strippedTrailingMetadataBytes:
              extractedTts.strippedTrailingMetadataBytes,
            finishReason: extractedTts.finishReason,
          }
        : null,
      errorBody:
        ttsRes.status >= 400
          ? summarizeJson(ttsRes.json ?? ttsRes.rawText)
          : null,
    };
  } finally {
    const cleanupResults: unknown[] = [];
    for (const voiceId of createdVoiceIds) {
      try {
        const delRes = await rawRequest(
          apiKey,
          "DELETE",
          getVoiceEndpointUrl(voiceId),
        );
        if (delRes.status >= 200 && delRes.status < 300) {
          parseDeleteVoiceResponse(delRes.json, { httpStatus: delRes.status });
        }
        const verifyRes = await rawRequest(
          apiKey,
          "GET",
          getVoiceEndpointUrl(voiceId),
        );
        cleanupResults.push({
          voiceId,
          deleteStatus: delRes.status,
          deleteLatencyMs: delRes.latencyMs,
          postDeleteGetStatus: verifyRes.status,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `${redactPotentialApiKeys(`warning: failed to clean up temporary voice ${voiceId}: ${message}`, apiKey)}\n`,
        );
        cleanupResults.push({
          voiceId,
          cleanupError: redactPotentialApiKeys(message, apiKey),
        });
      }
    }
    report.cleanup = cleanupResults;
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
