import assert from "node:assert/strict";
import test from "node:test";
import { PRESET_MAP } from "@yoshiyoshi/shared";
import { encodeFloat32WavBuffer } from "../audio/wav.ts";
import {
  GeminiContractError,
  GeminiTtsClient,
  GeminiTtsQaError,
  PROTOBUF_INT32_MAX,
  ProactiveTokenBucket,
  deriveEpisodeTtsSeed,
} from "./index.ts";

function buildSineWavWithFakeC2pa(params: {
  readonly durationSec: number;
  readonly amplitude: number;
  readonly sampleRate?: number;
  readonly appendC2paBytes?: number;
}): Buffer {
  const sampleRate = params.sampleRate ?? 24_000;
  const frames = Math.round(params.durationSec * sampleRate);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    samples[i] =
      Math.sin((2 * Math.PI * 220 * i) / sampleRate) * params.amplitude;
  }
  const cleanWav = encodeFloat32WavBuffer([samples], sampleRate);
  const c2paPayloadBytes = params.appendC2paBytes ?? 7_708;
  if (c2paPayloadBytes <= 0) {
    return cleanWav;
  }

  const c2paChunk = Buffer.alloc(8 + c2paPayloadBytes, 0x7f);
  c2paChunk.write("C2PA", 0, "ascii");
  c2paChunk.writeUInt32LE(c2paPayloadBytes, 4);

  const combined = Buffer.concat([cleanWav, c2paChunk]);
  combined.writeUInt32LE(combined.byteLength - 8, 4);
  return combined;
}

function wrapTtsCandidateResponse(
  wavBuf: Buffer,
  finishReason = "STOP",
): string {
  return JSON.stringify({
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              inlineData: {
                mimeType: "audio/wav",
                data: wavBuf.toString("base64"),
              },
            },
          ],
        },
        finishReason,
        index: 0,
      },
    ],
    modelVersion: "gemini-3.8-flash-tts",
  });
}

test("deriveEpisodeTtsSeed produces deterministic positive int32 FNV-1a seeds", () => {
  const seedA1 = deriveEpisodeTtsSeed("ep_abc123", "Achernar");
  const seedA2 = deriveEpisodeTtsSeed("ep_abc123", "Achernar");
  const seedOtherVoice = deriveEpisodeTtsSeed("ep_abc123", "Despina");
  const seedRetry1 = deriveEpisodeTtsSeed("ep_abc123", "Achernar", 1);

  assert.equal(seedA1, seedA2);
  assert.notEqual(seedA1, seedOtherVoice);
  assert.notEqual(seedA1, seedRetry1);
  for (const s of [seedA1, seedOtherVoice, seedRetry1]) {
    assert.equal(Number.isInteger(s), true);
    assert.ok(s >= 1 && s <= PROTOBUF_INT32_MAX);
  }
});

test("ProactiveTokenBucket enforces burst=4, 20 RPM refill pacing, and max concurrency=2", async () => {
  let fakeNow = 1_000;
  const waitedDurations: number[] = [];

  const bucket = new ProactiveTokenBucket({
    burstCapacity: 4,
    refillIntervalMs: 3_000,
    maxConcurrentRequests: 2,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      waitedDurations.push(ms);
      fakeNow += ms;
    },
  });

  // First 4 tokens consume burst with zero sleep when released sequentially
  for (let i = 0; i < 4; i += 1) {
    const release = await bucket.acquireSlot();
    release();
  }
  assert.deepEqual(waitedDurations, []);

  // 5th request must wait 3000ms for 1 refilled token (20 RPM)
  const release5 = await bucket.acquireSlot();
  release5();
  assert.deepEqual(waitedDurations, [3_000]);
});

test("ProactiveTokenBucket enforces max concurrency=2 and supports immediate AbortSignal cancellation with zero token loss", async () => {
  // 1. Semaphore queue cancellation while both concurrency slots are occupied
  const semBucket = new ProactiveTokenBucket({
    burstCapacity: 4,
    refillIntervalMs: 3_000,
    maxConcurrentRequests: 2,
    nowFn: () => 1_000,
  });

  const rel1 = await semBucket.acquireSlot();
  const rel2 = await semBucket.acquireSlot();
  assert.equal(semBucket.activeCount, 2);
  assert.equal(semBucket.availableTokens, 2);

  const abortQueued3 = new AbortController();
  const p3 = semBucket.acquireSlot(abortQueued3.signal);
  let p4Acquired = false;
  const p4 = semBucket.acquireSlot().then((rel) => {
    p4Acquired = true;
    return rel;
  });
  assert.equal(semBucket.pendingCount, 2);

  // Aborting queued p3 must reject immediately, preserve activeCount=2, deduct 0 tokens, and leave p4 next in line
  abortQueued3.abort();
  await assert.rejects(() => p3, /aborted/i);
  assert.equal(semBucket.activeCount, 2);
  assert.equal(semBucket.pendingCount, 1);
  assert.equal(semBucket.availableTokens, 2);
  assert.equal(p4Acquired, false);

  // Releasing slot 1 must immediately wake p4 and consume exactly 1 token
  rel1();
  const rel4 = await p4;
  assert.equal(p4Acquired, true);
  assert.equal(semBucket.activeCount, 2);
  assert.equal(semBucket.pendingCount, 0);
  assert.equal(semBucket.availableTokens, 1);
  rel2();
  rel4();
  assert.equal(semBucket.activeCount, 0);

  // 2. Reservation-chain cancellation while waiting behind an in-flight refill sleep
  let fakeNow = 10_000;
  const pendingSleeps: Array<{
    readonly ms: number;
    readonly resolve: () => void;
  }> = [];

  const chainBucket = new ProactiveTokenBucket({
    burstCapacity: 1,
    refillIntervalMs: 3_000,
    maxConcurrentRequests: 2,
    nowFn: () => fakeNow,
    sleepFn: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const entry = {
          ms,
          resolve: () => {
            signal?.removeEventListener("abort", onAbort);
            fakeNow += ms;
            resolve();
          },
        };
        const onAbort = (): void => {
          const idx = pendingSleeps.indexOf(entry);
          if (idx !== -1) pendingSleeps.splice(idx, 1);
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pendingSleeps.push(entry);
      }),
  });

  // Drain initial 1-token burst
  const burstRel = await chainBucket.acquireSlot();
  burstRel();
  assert.equal(chainBucket.availableTokens, 0);

  // Caller A holds slot 1 and enters refill sleep (3000ms)
  const callerAPromise = chainBucket.acquireSlot();
  await new Promise((r) => setImmediate(r));
  assert.equal(pendingSleeps.length, 1);

  // Caller B holds slot 2 and blocks on reservationChain behind Caller A
  const abortCallerB = new AbortController();
  const callerBPromise = chainBucket.acquireSlot(abortCallerB.signal);
  await new Promise((r) => setImmediate(r));
  assert.equal(chainBucket.activeCount, 2);

  // Caller C queues on semaphore (slot 3 > maxConcurrentRequests=2)
  const callerCPromise = chainBucket.acquireSlot();
  assert.equal(chainBucket.pendingCount, 1);

  // Abort Caller B BEFORE Caller A's 3000ms sleep finishes:
  // Caller B must reject immediately and release slot 2 to Caller C!
  abortCallerB.abort();
  await assert.rejects(() => callerBPromise, /aborted/i);
  await new Promise((r) => setImmediate(r));
  assert.equal(chainBucket.pendingCount, 0);
  assert.equal(chainBucket.activeCount, 2);

  // Complete Caller A's sleep -> Caller A wakes; aborted Caller B consumes 0 tokens and hands baton straight to Caller C
  pendingSleeps.shift()!.resolve();
  const relA = await callerAPromise;
  await new Promise((r) => setImmediate(r));

  // Caller C must now be in its own single 3000ms refill sleep (proving Caller B leaked 0 tokens)
  assert.equal(pendingSleeps.length, 1);
  assert.equal(pendingSleeps[0]?.ms, 3_000);
  pendingSleeps.shift()!.resolve();
  const relC = await callerCPromise;

  relA();
  relC();
  assert.equal(chainBucket.activeCount, 0);
});

test("GeminiTtsClient synthesizes audio, strips C2PA, and obeys 429 Retry-After backoff", async () => {
  const text =
    "よしよし、今日も一日よく頑張りましたね。ゆっくり肩の力を抜いて、おやすみなさい。"; // 40 chars -> ~10.4s @ 3.85 chars/s
  const validWav = buildSineWavWithFakeC2pa({
    durationSec: 10.4,
    amplitude: 0.12,
  });

  let callCount = 0;
  const backoffSleeps: number[] = [];
  let lastRequestBody: Record<string, unknown> | null = null;

  const client = new GeminiTtsClient({
    apiKey: "test-tts-key",
    sleepFn: async (ms) => {
      backoffSleeps.push(ms);
    },
    fetchFn: async (_url, init) => {
      callCount += 1;
      lastRequestBody = JSON.parse(String(init?.body)) as Record<
        string,
        unknown
      >;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              message: "Quota exceeded",
            },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "7",
            },
          },
        );
      }
      return new Response(wrapTtsCandidateResponse(validWav), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const result = await client.synthesizeSegment({
    episodeId: "ep_rate_test",
    segmentIndex: 0,
    text,
    voice: "Achernar",
    style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
  });

  assert.equal(callCount, 2);
  assert.deepEqual(backoffSleeps, [7_000]);
  assert.equal(result.qaAttempts, 1);
  assert.equal(result.extracted.strippedTrailingMetadataBytes, 7_716);
  assert.equal(result.inspection.ok, true);
  assert.equal(result.inspection.clippedSamples, 0);

  assert.ok(lastRequestBody !== null);
  const genCfg = (
    lastRequestBody as unknown as {
      generationConfig: { temperature: number; seed: number };
    }
  ).generationConfig;
  assert.equal(genCfg.temperature, 0.2);
  assert.equal(genCfg.seed, deriveEpisodeTtsSeed("ep_rate_test", "Achernar"));
});

test("GeminiTtsClient fast-fails on 400 BAD_REQUEST and SAFETY_BLOCKED without retrying", async () => {
  for (const scenario of ["bad_request", "safety"] as const) {
    let calls = 0;
    const client = new GeminiTtsClient({
      apiKey: "test-tts-key",
      sleepFn: async () => undefined,
      fetchFn: async () => {
        calls += 1;
        if (scenario === "bad_request") {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                status: "INVALID_ARGUMENT",
                message: "Invalid payload",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ finishReason: "SAFETY", index: 0 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await assert.rejects(
      () =>
        client.synthesizeSegment({
          episodeId: "ep_fast_fail",
          segmentIndex: 0,
          text: "おやすみなさい。",
          voice: "Achernar",
          style: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
        }),
      (err: unknown) =>
        err instanceof GeminiContractError &&
        err.retryable === false &&
        err.refundQuota === true &&
        err.code ===
          (scenario === "bad_request" ? "BAD_REQUEST" : "SAFETY_BLOCKED"),
    );
    assert.equal(calls, 1);
  }
});

test("GeminiTtsClient retries per-segment QA failures (silent PCM and MAX_TOKENS) up to 2 times", async () => {
  const text =
    "よしよし、今日も一日よく頑張りましたね。ゆっくり肩の力を抜いて、おやすみなさい。";
  const silentWav = buildSineWavWithFakeC2pa({
    durationSec: 10.0,
    amplitude: 0,
    appendC2paBytes: 0,
  });
  const goodWav = buildSineWavWithFakeC2pa({
    durationSec: 10.4,
    amplitude: 0.12,
    appendC2paBytes: 0,
  });

  // Attempt 1: silent audio -> Attempt 2: MAX_TOKENS -> Attempt 3 (2nd QA retry): good audio!
  let attempt = 0;
  const seenSeeds: number[] = [];
  const recoveringClient = new GeminiTtsClient({
    apiKey: "test-tts-key",
    sleepFn: async () => undefined,
    fetchFn: async (_url, init) => {
      attempt += 1;
      const parsed = JSON.parse(String(init?.body)) as {
        generationConfig: { seed: number };
      };
      seenSeeds.push(parsed.generationConfig.seed);

      if (attempt === 1) {
        return new Response(wrapTtsCandidateResponse(silentWav, "STOP"), {
          status: 200,
        });
      }
      if (attempt === 2) {
        return new Response(wrapTtsCandidateResponse(goodWav, "MAX_TOKENS"), {
          status: 200,
        });
      }
      return new Response(wrapTtsCandidateResponse(goodWav, "STOP"), {
        status: 200,
      });
    },
  });

  const recovered = await recoveringClient.synthesizeSegment({
    episodeId: "ep_qa_recover",
    segmentIndex: 1,
    text,
    voice: "Aoede",
    style: PRESET_MAP.sleep_breathing.lockedStyle,
  });
  assert.equal(attempt, 3);
  assert.equal(recovered.qaAttempts, 3);
  assert.equal(new Set(seenSeeds).size, 3);

  // Exhausting all 3 attempts (initial + 2 QA retries) on MAX_TOKENS rejects with GeminiTtsQaError
  let exhaustedCalls = 0;
  const failingClient = new GeminiTtsClient({
    apiKey: "test-tts-key",
    sleepFn: async () => undefined,
    fetchFn: async () => {
      exhaustedCalls += 1;
      return new Response(wrapTtsCandidateResponse(goodWav, "MAX_TOKENS"), {
        status: 200,
      });
    },
  });

  await assert.rejects(
    () =>
      failingClient.synthesizeSegment({
        episodeId: "ep_qa_exhaust",
        segmentIndex: 2,
        text,
        voice: "Aoede",
        style: PRESET_MAP.sleep_breathing.lockedStyle,
      }),
    (err: unknown) =>
      err instanceof GeminiTtsQaError &&
      err.attempts === 3 &&
      err.reasons.includes("MAX_TOKENS"),
  );
  assert.equal(exhaustedCalls, 3);
});
