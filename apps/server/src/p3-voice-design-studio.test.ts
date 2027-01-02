import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  CreateCustomVoiceResponse,
  EpisodeDetail,
  EpisodeSummary,
  ListCustomVoicesResponse,
} from "@yoshiyoshi/shared";
import { createServerRuntime, resolveServerConfig } from "./app.ts";
import { runSubprocess } from "./audio/ffmpeg-master.ts";
import { transcodeVoiceSampleWavToMp3 } from "./audio/voice-sample.ts";
import {
  GeminiContractError,
  GeminiTtsClient,
  GeminiVoiceDesignClient,
  ProactiveTokenBucket,
  buildCanonicalWavBuffer,
  type ParsedDesignedVoice,
  type VoiceDesignClientLike,
} from "./gemini/index.ts";
import {
  LocalAudioStore,
  R2AudioStore,
  audioKeyForVoiceSample,
  resolveR2ConfigFromEnv,
} from "./storage/audio-store.ts";
import { EpisodeRepository } from "./storage/episode-repository.ts";
import { VoiceRepository } from "./storage/voice-repository.ts";

const TEST_SIGNING_SECRET = "p3-voice-design-studio-signing-secret-32-chars!";
const TEST_MP3_BYTES = Buffer.from(
  "ID3\x03\x00\x00\x00\x00\x00\x0fTIT2\x00\x00\x00\x05\x00\x00\x00test" +
    "a".repeat(2048),
  "binary",
);

function createToneWavBuffer(
  durationSec: number,
  options?: { readonly trailingC2paBytes?: number; readonly sampleRate?: number },
): Buffer {
  const sampleRate = options?.sampleRate ?? 24_000;
  const frameCount = Math.max(1, Math.round(durationSec * sampleRate));
  const pcm = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 7000,
    );
    pcm.writeInt16LE(sample, i * 2);
  }
  const canonical = buildCanonicalWavBuffer(pcm, sampleRate, 1, 16);
  const trailingLen = options?.trailingC2paBytes ?? 0;
  if (trailingLen <= 0) {
    return canonical;
  }

  // Append a valid RIFF C2PA metadata chunk (payload = trailingLen - 8) just like Gemini v1beta.
  const c2paPayloadLen = Math.max(8, trailingLen - 8);
  const c2paChunk = Buffer.alloc(8 + c2paPayloadLen);
  c2paChunk.write("C2PA", 0, "ascii");
  c2paChunk.writeUInt32LE(c2paPayloadLen, 4);
  c2paChunk.fill(0x5a, 8);

  const combined = Buffer.concat([canonical, c2paChunk]);
  combined.writeUInt32LE(combined.byteLength - 8, 4);
  return combined;
}

function makeFakeParsedDesignedVoice(
  voiceId: `voice_${string}`,
  displayName = "やさしい年上ボイス",
  prompt = "耳元でささやく温かい日本語ボイス",
): ParsedDesignedVoice {
  const wavBuffer = createToneWavBuffer(1.2);
  return {
    voiceId,
    model: "models/gemini-3.8-flash-tts",
    type: "prompted",
    displayName,
    prompt,
    expireTime: "2028-01-02T00:00:00.000Z",
    usage: null,
    sampleAudio: {
      pcmBuffer: wavBuffer.subarray(44),
      wavBuffer,
      mimeType: "audio/wav",
      sampleRate: 24_000,
      numChannels: 1,
      bitsPerSample: 16,
      sampleCount: (wavBuffer.byteLength - 44) / 2,
      durationSec: 1.2,
      strippedTrailingMetadataBytes: 7716,
    },
  };
}

test("GeminiVoiceDesignClient strips 7,716 B C2PA, redacts API keys on error, and treats DELETE 404 as idempotent", async () => {
  const secretApiKey = "AIzaSySecretVoiceDesignKey1234567890abcd";
  const wavWithC2pa = createToneWavBuffer(1.0, { trailingC2paBytes: 7716 });

  let capturedMethod = "";
  let capturedUrl = "";
  let capturedHeaderKey: string | null = null;
  let capturedBody: Record<string, unknown> | null = null;

  const client = new GeminiVoiceDesignClient({
    apiKey: secretApiKey,
    fetchFn: async (url, init) => {
      capturedUrl = String(url);
      capturedMethod = init?.method ?? "GET";
      capturedHeaderKey = new Headers(init?.headers).get("x-goog-api-key");

      if (capturedMethod === "POST") {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({
            id: "voice_zwjl3eg2nahv",
            model: "models/gemini-3.8-flash-tts",
            type: "prompted",
            expire_time: "2028-01-02T06:35:27.854Z",
            display_name: "やさしい声",
            prompted: { input: "温かい耳元のささやき声" },
            sample_audio: {
              mime_type: "audio/wav",
              data: wavWithC2pa.toString("base64"),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (capturedMethod === "DELETE" && capturedUrl.endsWith("/voice_gone1234")) {
        return new Response(
          JSON.stringify({
            error: {
              code: 404,
              status: "NOT_FOUND",
              message: "The voice was not found",
            },
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }

      if (capturedMethod === "DELETE" && capturedUrl.endsWith("/voice_fail5000")) {
        return new Response(
          JSON.stringify({
            error: {
              code: 500,
              status: "INTERNAL",
              message: `Upstream boom while using key ${secretApiKey}`,
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  // 1) createVoice sends exact snake_case schema & strips 7,716 B C2PA metadata
  const created = await client.createVoice({
    displayName: "やさしい声",
    prompt: "温かい耳元のささやき声",
  });
  assert.equal(capturedMethod, "POST");
  assert.equal(
    capturedUrl,
    "https://generativelanguage.googleapis.com/v1beta/voices",
  );
  assert.equal(capturedHeaderKey, secretApiKey);
  assert.deepEqual(capturedBody, {
    store: true,
    voice: {
      model: "gemini-3.8-flash-tts",
      type: "prompted",
      display_name: "やさしい声",
      prompted: { input: "温かい耳元のささやき声" },
    },
  });
  assert.equal(created.voiceId, "voice_zwjl3eg2nahv");
  assert.equal(created.sampleAudio.strippedTrailingMetadataBytes, 7716);
  assert.equal(
    created.sampleAudio.wavBuffer.byteLength,
    44 + created.sampleAudio.pcmBuffer.byteLength,
  );
  assert.equal(created.sampleAudio.wavBuffer.includes(Buffer.from("C2PA")), false);

  // 2) deleteVoice HTTP 200 & HTTP 404 are both idempotent successes
  const deletedOk = await client.deleteVoice("voice_zwjl3eg2nahv");
  assert.deepEqual(deletedOk, { deleted: true, alreadyGone: false });

  const deleted404 = await client.deleteVoice("voice_gone1234");
  assert.deepEqual(deleted404, { deleted: true, alreadyGone: true });

  // 3) deleteVoice non-404 error throws and redacts API key
  await assert.rejects(
    () => client.deleteVoice("voice_fail5000"),
    (err: unknown) => {
      assert.ok(err instanceof GeminiContractError);
      assert.equal(err.code, "SERVER_ERROR");
      assert.equal(err.message.includes(secretApiKey), false);
      return true;
    },
  );
});

test("transcodeVoiceSampleWavToMp3 truncates >20s WAV with fade-out to compact <300 KiB 96k CBR MP3", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-sample-"));
  try {
    const longWav = createToneWavBuffer(24.0);
    const outMp3 = path.join(tempDir, "sample.mp3");
    const result = await transcodeVoiceSampleWavToMp3({
      wavBuffer: longWav,
      sourceDurationSec: 24.0,
      outputMp3Path: outMp3,
    });

    assert.equal(result.outputMp3Path, outMp3);
    assert.ok(result.sizeBytes > 10_000);
    assert.ok(
      result.sizeBytes < 300 * 1024,
      `Expected compact sample MP3 < 300 KiB, got ${result.sizeBytes} bytes`,
    );
    assert.equal(result.durationSec, 20);

    // Verify actual decoded duration via local ffprobe
    const probe = await runSubprocess("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      outMp3,
    ]);
    const actualDuration = Number(probe.stdout.trim());
    assert.ok(
      Number.isFinite(actualDuration) &&
        actualDuration >= 19.0 &&
        actualDuration <= 20.5,
      `Expected truncated duration ~20s, got ${actualDuration}s`,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("VoiceRepository migrates legacy DB idempotently, enforces per-user & global concurrency quotas, and isolates owners", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-repo-"));
  const dbPath = path.join(tempDir, "legacy.sqlite");
  try {
    // Seed a legacy Phase 1/2 SQLite DB without `custom_voices` or `episodes.voice_display_name`
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY,
        owner_id TEXT,
        visibility TEXT NOT NULL DEFAULT 'private',
        title TEXT NOT NULL,
        title_customized INTEGER NOT NULL DEFAULT 0,
        preset_id TEXT NOT NULL,
        voice TEXT NOT NULL,
        playback_mode TEXT NOT NULL DEFAULT 'headphones',
        trigger_intensity TEXT NOT NULL DEFAULT 'off',
        custom_hint TEXT,
        duration_target_min INTEGER NOT NULL,
        duration_actual_sec REAL,
        script_json TEXT,
        audio_key TEXT,
        status TEXT NOT NULL,
        progress_done INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      INSERT INTO episodes (
        id, owner_id, visibility, title, preset_id, voice, duration_target_min, status, created_at
      ) VALUES (
        'ep_legacy_1', 'inv_alice', 'private', '古いエピソード', 'yoshiyoshi_comfort', 'Aoede', 3, 'ready', '2026-12-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    // Open with EpisodeRepository + VoiceRepository -> idempotent upgrade preserving old rows
    const epRepo = new EpisodeRepository(dbPath);
    const voiceRepo = new VoiceRepository(epRepo, {
      maxPerUser: 5,
      maxGlobal: 6,
    });

    assert.equal(epRepo.getEpisodeRecord("ep_legacy_1")?.voice, "Aoede");

    // Reserve 5 concurrent slots for Alice; 6th must fail with VOICE_LIMIT_EXCEEDED
    const aliceSlots = [];
    for (let i = 0; i < 5; i += 1) {
      const res = voiceRepo.reserveCreationSlot("inv_alice");
      assert.equal(res.ok, true);
      if (res.ok) aliceSlots.push(res.slot);
    }
    const alice6th = voiceRepo.reserveCreationSlot("inv_alice");
    assert.equal(alice6th.ok, false);
    if (!alice6th.ok) {
      assert.equal(alice6th.code, "VOICE_LIMIT_EXCEEDED");
    }

    // Bob takes the 6th global slot -> succeeds; Carol tries 7th -> VOICE_GLOBAL_LIMIT_EXCEEDED
    const bob1 = voiceRepo.reserveCreationSlot("inv_bob");
    assert.equal(bob1.ok, true);
    const carol1 = voiceRepo.reserveCreationSlot("inv_carol");
    assert.equal(carol1.ok, false);
    if (!carol1.ok) {
      assert.equal(carol1.code, "VOICE_GLOBAL_LIMIT_EXCEEDED");
    }

    // Releasing Bob's slot frees global capacity immediately
    if (bob1.ok) bob1.slot.release();
    assert.deepEqual(voiceRepo.getInFlightCounts("inv_bob"), {
      ownerInFlight: 0,
      globalInFlight: 5,
    });

    // Commit Alice's 5 slots -> persisted count = 5, inFlight = 0
    for (let i = 0; i < aliceSlots.length; i += 1) {
      const vid = `voice_alice000${i}` as `voice_${string}`;
      aliceSlots[i]!.commit({
        id: vid,
        displayName: `Alice Voice ${i}`,
        prompt: "やさしい声",
        sampleAudioKey: audioKeyForVoiceSample(vid),
        sampleDurationSec: 8.5,
      });
    }
    assert.deepEqual(voiceRepo.getInFlightCounts("inv_alice"), {
      ownerInFlight: 0,
      globalInFlight: 0,
    });
    assert.deepEqual(voiceRepo.getLimitsForOwner("inv_alice"), {
      perUserMax: 5,
      used: 5,
      remaining: 0,
    });

    // Strict owner isolation
    assert.equal(voiceRepo.listByOwner("inv_bob").length, 0);
    assert.equal(voiceRepo.getByIdForOwner("voice_alice0000", "inv_bob"), null);
    assert.equal(
      voiceRepo.deleteByIdForOwner("voice_alice0000", "inv_bob"),
      null,
    );
    assert.equal(voiceRepo.countByOwner("inv_alice"), 5);

    const deleted = voiceRepo.deleteByIdForOwner("voice_alice0000", "inv_alice");
    assert.equal(deleted?.id, "voice_alice0000");
    assert.equal(voiceRepo.countByOwner("inv_alice"), 4);

    epRepo.close();

    // Fail-closed config checks for YOSHI_MAX_VOICES_GLOBAL > 195 and invalid per-user limits
    assert.throws(
      () => resolveServerConfig({ YOSHI_MAX_VOICES_GLOBAL: "196" }),
      /YOSHI_MAX_VOICES_GLOBAL/,
    );
    assert.throws(
      () => resolveServerConfig({ YOSHI_MAX_VOICES_PER_USER: "0" }),
      /YOSHI_MAX_VOICES_PER_USER/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("LocalAudioStore & R2AudioStore support voices/<id>/sample.mp3 and reject path traversal", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-store-"));
  try {
    const sampleSource = path.join(tempDir, "src.mp3");
    await writeFile(sampleSource, TEST_MP3_BYTES);

    // LocalAudioStore
    const localStore = new LocalAudioStore(path.join(tempDir, "episodes"));
    const key = localStore.audioKeyForVoiceSample("voice_local1234");
    assert.equal(key, "voices/voice_local1234/sample.mp3");
    await localStore.putFile(key, sampleSource);
    const localStat = await localStore.stat(key);
    assert.equal(localStat?.sizeBytes, TEST_MP3_BYTES.byteLength);
    assert.equal(await localStore.delete(key), true);
    assert.equal(await localStore.stat(key), null);

    // Traversal rejections
    for (const badKey of [
      "voices/../evil/sample.mp3",
      "voices/not_valid_id/sample.mp3",
      "voices/voice_abc1234/other.mp3",
      "../voice_abc1234.mp3",
    ]) {
      assert.throws(() => localStore.resolveFilePath(badKey), RangeError);
    }

    // R2AudioStore
    const uploadedUrls: string[] = [];
    const deletedUrls: string[] = [];
    const r2Config = resolveR2ConfigFromEnv({
      R2_BUCKET: "yoshi-audio",
      R2_ACCOUNT_ID: "acct_test_1234",
      R2_ACCESS_KEY_ID: "AKIA_TEST_KEY",
      R2_SECRET_ACCESS_KEY: "SECRET_TEST_KEY",
      R2_KEY_PREFIX: "media",
      R2_PUBLIC_BASE_URL: "https://cdn.yoshi.example.com",
    });
    const r2Store = new R2AudioStore({
      config: r2Config,
      fetchImpl: async (url, init) => {
        const method = init?.method ?? "GET";
        if (method === "PUT") {
          uploadedUrls.push(String(url));
          return new Response(null, { status: 200 });
        }
        if (method === "DELETE") {
          deletedUrls.push(String(url));
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    });

    const sampleSource2 = path.join(tempDir, "src2.mp3");
    await writeFile(sampleSource2, TEST_MP3_BYTES);
    const r2Key = r2Store.audioKeyForVoiceSample("voice_r2sample1");
    await r2Store.putFile(r2Key, sampleSource2);
    assert.equal(
      uploadedUrls[0],
      "https://acct_test_1234.r2.cloudflarestorage.com/yoshi-audio/media/voices/voice_r2sample1/sample.mp3",
    );

    // Private voice samples MUST always redirect to short-lived SigV4 presigned URL (never R2_PUBLIC_BASE_URL)
    const redirectUrl = r2Store.resolveRedirectUrl(r2Key, {
      method: "GET",
      visibility: "private",
    });
    assert.ok(
      redirectUrl.startsWith(
        "https://acct_test_1234.r2.cloudflarestorage.com/yoshi-audio/media/voices/voice_r2sample1/sample.mp3?",
      ),
    );
    assert.ok(redirectUrl.includes("X-Amz-Signature="));
    assert.equal(redirectUrl.includes("cdn.yoshi.example.com"), false);

    assert.equal(await r2Store.delete(r2Key), true);
    assert.equal(
      deletedUrls[0],
      "https://acct_test_1234.r2.cloudflarestorage.com/yoshi-audio/media/voices/voice_r2sample1/sample.mp3",
    );

    assert.throws(
      () => r2Store.objectKeyForAudioKey("voices/../escape/sample.mp3"),
      RangeError,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("POST /api/voices compensates by deleting remote Gemini voice when local transcode or persistence fails", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-comp-"));
  const deletedRemoteIds: string[] = [];

  const mockVoiceClient: VoiceDesignClientLike = {
    async createVoice(input) {
      return makeFakeParsedDesignedVoice(
        "voice_comp9999",
        input.displayName,
        input.prompt,
      );
    },
    async deleteVoice(voiceId) {
      deletedRemoteIds.push(voiceId);
      return { deleted: true, alreadyGone: false };
    },
  };

  const runtime = createServerRuntime({
    dataDir: tempDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "dev",
    },
    voiceDesignClient: mockVoiceClient,
    voiceSampleTranscoder: async () => {
      throw new Error("Simulated ffmpeg transcode crash");
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const res = await runtime.app.request("/api/voices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "テスト声",
        prompt: "静かな夜のささやき",
      }),
    });
    assert.equal(res.status, 500);

    // Remote voice was compensated via DELETE, slot released, and no orphan DB row remains
    assert.deepEqual(deletedRemoteIds, ["voice_comp9999"]);
    assert.equal(runtime.voiceRepository.countAll(), 0);
    assert.deepEqual(runtime.voiceRepository.getInFlightCounts("dev:local"), {
      ownerInFlight: 0,
      globalInFlight: 0,
    });
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("F1: POST /api/voices compensates both remote voice and audioStore key when putFile fails mid-upload, and reuses voiceSampleTranscoder when putFile is absent", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-f1-"));
  const deletedRemoteIds: string[] = [];
  const deletedStoreKeys: string[] = [];

  const failingPutStore = {
    kind: "r2" as const,
    audioKeyForEpisode: (id: string) => `${id}.mp3`,
    audioKeyForVoiceSample: (id: string) => audioKeyForVoiceSample(id),
    resolveFilePath: () => {
      throw new Error("not local");
    },
    async ensureReady() {},
    async putFile() {
      throw new Error("Connection reset after remote R2 PUT completed");
    },
    async stat() {
      return null;
    },
    async delete(key: string) {
      deletedStoreKeys.push(key);
      return true;
    },
  };

  const runtime = createServerRuntime({
    dataDir: tempDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "dev",
    },
    audioStore: failingPutStore,
    voiceDesignClient: {
      async createVoice(input) {
        return makeFakeParsedDesignedVoice(
          "voice_putfail01",
          input.displayName,
          input.prompt,
        );
      },
      async deleteVoice(voiceId) {
        deletedRemoteIds.push(voiceId);
        return { deleted: true, alreadyGone: false };
      },
    },
    voiceSampleTranscoder: async (req) => {
      await writeFile(req.outputMp3Path, TEST_MP3_BYTES);
      return {
        outputMp3Path: req.outputMp3Path,
        sizeBytes: TEST_MP3_BYTES.byteLength,
        durationSec: 4.0,
      };
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const res = await runtime.app.request("/api/voices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "アップロード失敗テスト",
        prompt: "静かなささやき",
      }),
    });
    assert.equal(res.status, 500);
    assert.deepEqual(deletedRemoteIds, ["voice_putfail01"]);
    assert.deepEqual(deletedStoreKeys, ["voices/voice_putfail01/sample.mp3"]);
    assert.equal(runtime.voiceRepository.countAll(), 0);
  } finally {
    await runtime.close();
  }

  // Fallback AudioStore without putFile must reuse injected voiceSampleTranscoder directly
  let transcoderCalls = 0;
  const fallbackBaseDir = path.join(tempDir, "fallback-store");
  const fallbackStore = new LocalAudioStore(fallbackBaseDir);
  const storeWithoutPutFile = {
    kind: "local" as const,
    audioKeyForEpisode: (id: string) => fallbackStore.audioKeyForEpisode(id),
    audioKeyForVoiceSample: (id: string) =>
      fallbackStore.audioKeyForVoiceSample(id),
    resolveFilePath: (key: string) => fallbackStore.resolveFilePath(key),
    ensureReady: () => fallbackStore.ensureReady(),
    stat: (key: string) => fallbackStore.stat(key),
    delete: (key: string) => fallbackStore.delete(key),
  };

  const fallbackRuntime = createServerRuntime({
    dataDir: path.join(tempDir, "fallback-data"),
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "dev",
    },
    audioStore: storeWithoutPutFile,
    voiceDesignClient: {
      async createVoice(input) {
        return makeFakeParsedDesignedVoice(
          "voice_noput001",
          input.displayName,
          input.prompt,
        );
      },
      async deleteVoice() {
        return { deleted: true, alreadyGone: false };
      },
    },
    voiceSampleTranscoder: async (req) => {
      transcoderCalls += 1;
      await writeFile(req.outputMp3Path, TEST_MP3_BYTES);
      return {
        outputMp3Path: req.outputMp3Path,
        sizeBytes: TEST_MP3_BYTES.byteLength,
        durationSec: 6.2,
      };
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const res = await fallbackRuntime.app.request("/api/voices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "フォールバック声",
        prompt: "静かな夜の声",
      }),
    });
    assert.equal(res.status, 201);
    assert.equal(transcoderCalls, 1);
    assert.notEqual(
      await fallbackStore.stat("voices/voice_noput001/sample.mp3"),
      null,
    );
  } finally {
    await fallbackRuntime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("HTTP API end-to-end: /api/voices CRUD, concurrent quota protection, Range+signature sample streaming, R2 302, and custom voice TTS + 404 fast-fail", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-e2e-"));
  let voiceSeq = 0;
  let upstreamDeleteMode: "ok" | "404" | "500" = "ok";
  const remoteDeleteLog: string[] = [];
  let createDelayMs = 0;

  const mockVoiceClient: VoiceDesignClientLike = {
    async createVoice(input) {
      if (createDelayMs > 0) {
        await new Promise((r) => setTimeout(r, createDelayMs));
      }
      voiceSeq += 1;
      return makeFakeParsedDesignedVoice(
        `voice_user000${voiceSeq}` as `voice_${string}`,
        input.displayName,
        input.prompt,
      );
    },
    async deleteVoice(voiceId) {
      remoteDeleteLog.push(voiceId);
      if (upstreamDeleteMode === "500") {
        throw new GeminiContractError({
          code: "SERVER_ERROR",
          message: "Upstream Gemini 503 unavailable",
          retryable: true,
          refundQuota: false,
          httpStatus: 503,
        });
      }
      return {
        deleted: true,
        alreadyGone: upstreamDeleteMode === "404",
      };
    },
  };

  // Offline mock Gemini TTS HTTP server via GeminiTtsClient fetchFn
  const ttsRequestBodies: Array<Record<string, unknown>> = [];
  let ttsReturn404ForVoiceId: string | null = null;
  const ttsWav = createToneWavBuffer(1.8);

  const ttsClient = new GeminiTtsClient({
    apiKey: "test-offline-key",
    rateLimiter: new ProactiveTokenBucket({
      burstCapacity: 20,
      refillIntervalMs: 0,
      maxConcurrentRequests: 4,
    }),
    maxRetries: 2,
    maxQaRetries: 0,
    qaOptions: { minCharsPerSec: 0.1, maxCharsPerSec: 100 },
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      ttsRequestBodies.push(body);
      const voiceCfg = (
        (body.generationConfig as Record<string, unknown>)
          ?.speechConfig as Record<string, unknown>
      )?.voiceConfig as Record<string, unknown> | undefined;
      if (
        ttsReturn404ForVoiceId !== null &&
        voiceCfg?.voice === ttsReturn404ForVoiceId
      ) {
        return new Response(
          JSON.stringify({
            error: {
              code: 404,
              status: "NOT_FOUND",
              message: "The voice was not found",
            },
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/wav",
                      data: ttsWav.toString("base64"),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const runtime = createServerRuntime({
    dataDir: tempDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_MAX_VOICES_PER_USER: "2",
      YOSHI_MAX_VOICES_GLOBAL: "10",
    },
    voiceDesignClient: mockVoiceClient,
    voiceSampleTranscoder: async (req) => {
      await writeFile(req.outputMp3Path, TEST_MP3_BYTES);
      return {
        outputMp3Path: req.outputMp3Path,
        sizeBytes: TEST_MP3_BYTES.byteLength,
        durationSec: 4.5,
      };
    },
    scriptPlanner: {
      async plan(input) {
        return {
          title: "マイボイスおやすみ回",
          presetId: input.presetId,
          lockedStyle: "Close-mic gentle Japanese whisper ASMR",
          totalEffectiveJaChars: 16,
          totalPauseMs: 600,
          estimatedDurationSec: 5,
          trimmedExcessSegments: 0,
          segments: [
            {
              index: 0,
              text: "よしよし、ゆっくりおやすみなさい。",
              pauseAfterMs: 600,
              panStart: 0,
              panEnd: 0,
            },
          ],
        };
      },
    },
    ttsClient,
    ffmpegMaster: {
      async masterWavToMp3(req) {
        await writeFile(req.outputMp3Path, TEST_MP3_BYTES);
        return {
          outputMp3Path: req.outputMp3Path,
          sizeBytes: TEST_MP3_BYTES.byteLength,
          pass1: {
            measuredI: -18,
            measuredTp: -2,
            measuredLra: 5,
            measuredThresh: -30,
            offset: 0,
            normalizationType: "linear",
          },
          pass2: null,
        };
      },
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const alice = runtime.repository.createInviteToken({
      label: "Alice",
      dailyMinutesLimit: 10,
    });
    const bob = runtime.repository.createInviteToken({
      label: "Bob",
      dailyMinutesLimit: 10,
    });
    const aliceHeaders = {
      authorization: `Bearer ${alice.plaintextCode}`,
      "content-type": "application/json",
    };
    const bobHeaders = {
      authorization: `Bearer ${bob.plaintextCode}`,
      "content-type": "application/json",
    };

    // 1) Unauthenticated visitor -> 401
    const unauthList = await runtime.app.request("/api/voices");
    assert.equal(unauthList.status, 401);

    // 2) Concurrent POST /api/voices (maxPerUser=2): 3 concurrent calls -> exactly 2 succeed (201), 1 fails (429 VOICE_LIMIT_EXCEEDED)
    createDelayMs = 40;
    const concurrentResponses = await Promise.all([
      runtime.app.request("/api/voices", {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ displayName: "声1", prompt: "やさしい耳元ささやき1" }),
      }),
      runtime.app.request("/api/voices", {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ displayName: "声2", prompt: "やさしい耳元ささやき2" }),
      }),
      runtime.app.request("/api/voices", {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ displayName: "声3", prompt: "やさしい耳元ささやき3" }),
      }),
    ]);
    createDelayMs = 0;

    const statuses = concurrentResponses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 201, 429]);
    const rejectedResp = concurrentResponses.find((r) => r.status === 429)!;
    const rejectedJson = (await rejectedResp.json()) as {
      error: { code: string };
    };
    assert.equal(rejectedJson.error.code, "VOICE_LIMIT_EXCEEDED");

    const createdResp = concurrentResponses.find((r) => r.status === 201)!;
    const createdPayload = (await createdResp.json()) as CreateCustomVoiceResponse;
    assert.equal("ownerId" in createdPayload.voice, false);

    // 3) GET /api/voices returns Alice's 2 voices with signed sampleUrls and limits; Bob sees 0
    const aliceListResp = await runtime.app.request("/api/voices", {
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(aliceListResp.status, 200);
    const aliceList = (await aliceListResp.json()) as ListCustomVoicesResponse;
    assert.equal(aliceList.voices.length, 2);
    assert.deepEqual(aliceList.limits, { perUserMax: 2, used: 2, remaining: 0 });
    const voiceA = aliceList.voices[0]!;
    assert.ok(voiceA.sampleUrl.includes(`/api/voices/${voiceA.id}/sample?exp=`));
    assert.ok(voiceA.sampleUrl.includes("&sig="));

    const bobListResp = await runtime.app.request("/api/voices", {
      headers: { authorization: `Bearer ${bob.plaintextCode}` },
    });
    const bobList = (await bobListResp.json()) as ListCustomVoicesResponse;
    assert.equal(bobList.voices.length, 0);
    assert.deepEqual(bobList.limits, { perUserMax: 2, used: 0, remaining: 2 });

    // 4) GET & HEAD /api/voices/:id/sample: unsigned returns 403, signed supports 200/206/416 + audio CORS headers
    const unsignedSample = await runtime.app.request(
      `/api/voices/${voiceA.id}/sample`,
    );
    assert.equal(unsignedSample.status, 403);

    const headSample = await runtime.app.request(voiceA.sampleUrl, {
      method: "HEAD",
      headers: { origin: "http://127.0.0.1:8787" },
    });
    assert.equal(headSample.status, 200);
    assert.equal(headSample.headers.get("accept-ranges"), "bytes");
    assert.equal(headSample.headers.get("content-type"), "audio/mpeg");
    assert.ok(
      headSample.headers
        .get("access-control-expose-headers")
        ?.includes("Content-Range"),
    );

    const rangeSample = await runtime.app.request(voiceA.sampleUrl, {
      method: "GET",
      headers: { range: "bytes=0-127" },
    });
    assert.equal(rangeSample.status, 206);
    assert.equal(
      rangeSample.headers.get("content-range"),
      `bytes 0-127/${TEST_MP3_BYTES.byteLength}`,
    );
    assert.equal((await rangeSample.arrayBuffer()).byteLength, 128);

    const badRangeSample = await runtime.app.request(voiceA.sampleUrl, {
      method: "GET",
      headers: { range: "bytes=999999-1000000" },
    });
    assert.equal(badRangeSample.status, 416);

    // 5) POST /api/episodes ownership validation for custom voices
    const missingVoiceEp = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "voice_doesnotexist",
        durationTargetMin: 1,
      }),
    });
    assert.equal(missingVoiceEp.status, 404);

    const crossUserEp = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: voiceA.id,
        durationTargetMin: 1,
      }),
    });
    assert.equal(crossUserEp.status, 403);

    // 6) Owner creates episode with custom voice -> TTS sends `{ voice: voiceA.id }`, succeeds & sets voiceDisplayName
    const customEpResp = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: voiceA.id,
        durationTargetMin: 1,
      }),
    });
    assert.equal(customEpResp.status, 202);
    const customEp = (await customEpResp.json()) as EpisodeSummary;
    assert.equal(customEp.voice, voiceA.id);
    assert.equal(customEp.voiceDisplayName, voiceA.displayName);

    await runtime.runner.waitForEpisode(customEp.id);
    const finishedDetailResp = await runtime.app.request(
      `/api/episodes/${customEp.id}`,
      { headers: { authorization: `Bearer ${alice.plaintextCode}` } },
    );
    const finishedDetail = (await finishedDetailResp.json()) as EpisodeDetail;
    assert.equal(finishedDetail.status, "ready");
    assert.equal(finishedDetail.voiceDisplayName, voiceA.displayName);

    // Verify wire TTS payload used `speechConfig.voiceConfig.voice` (NOT prebuiltVoiceConfig)
    assert.equal(ttsRequestBodies.length, 1);
    assert.deepEqual(
      (
        (ttsRequestBodies[0]!.generationConfig as Record<string, unknown>)
          .speechConfig as Record<string, unknown>
      ).voiceConfig,
      { voice: voiceA.id },
    );

    // 7) Prebuilt voice TTS remains 100% unchanged (`prebuiltVoiceConfig.voiceName`)
    const prebuiltEpResp = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(prebuiltEpResp.status, 202);
    const prebuiltEp = (await prebuiltEpResp.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(prebuiltEp.id);
    assert.deepEqual(
      (
        (ttsRequestBodies[1]!.generationConfig as Record<string, unknown>)
          .speechConfig as Record<string, unknown>
      ).voiceConfig,
      { prebuiltVoiceConfig: { voiceName: "Aoede" } },
    );

    // 8) Upstream TTS HTTP 404 on custom voice fails fast (no retries!), sets CUSTOM_VOICE_NOT_FOUND, and refunds quota!
    const before404Count = ttsRequestBodies.length;
    ttsReturn404ForVoiceId = voiceA.id;
    const ep404Resp = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: voiceA.id,
        durationTargetMin: 1,
      }),
    });
    assert.equal(ep404Resp.status, 202);
    const ep404 = (await ep404Resp.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(ep404.id);

    // Exactly 1 TTS call (zero retries on 404!)
    assert.equal(ttsRequestBodies.length, before404Count + 1);
    const failed404Record = runtime.repository.getEpisodeRecord(ep404.id);
    assert.equal(failed404Record?.status, "failed");
    assert.equal(failed404Record?.errorCode, "CUSTOM_VOICE_NOT_FOUND");
    assert.equal(
      runtime.repository.getUsageLedgerByEpisodeId(ep404.id)?.status,
      "refunded",
    );
    ttsReturn404ForVoiceId = null;

    // 9) DELETE /api/voices/:id: cross-user 403, upstream 500 -> 502 (local preserved!), upstream 404 -> 200 (local deleted!)
    const bobDeleteAlice = await runtime.app.request(`/api/voices/${voiceA.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${bob.plaintextCode}` },
    });
    assert.equal(bobDeleteAlice.status, 403);

    upstreamDeleteMode = "500";
    const delete502 = await runtime.app.request(`/api/voices/${voiceA.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(delete502.status, 502);
    assert.notEqual(runtime.voiceRepository.getById(voiceA.id), null);

    upstreamDeleteMode = "404";
    const delete404Ok = await runtime.app.request(`/api/voices/${voiceA.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${alice.plaintextCode}` },
    });
    assert.equal(delete404Ok.status, 200);
    assert.equal(runtime.voiceRepository.getById(voiceA.id), null);
    assert.equal(
      await runtime.audioStore.stat(audioKeyForVoiceSample(voiceA.id)),
      null,
    );
    assert.ok(remoteDeleteLog.includes(voiceA.id));
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("GET/HEAD /api/voices/:id/sample returns 302 SigV4 presigned redirect when R2AudioStore is active", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-voice-r2-http-"));
  const r2Config = resolveR2ConfigFromEnv({
    R2_BUCKET: "yoshi-voices",
    R2_ACCOUNT_ID: "acct_r2_9999",
    R2_ACCESS_KEY_ID: "AKIA_R2_KEY",
    R2_SECRET_ACCESS_KEY: "SECRET_R2_KEY",
    R2_KEY_PREFIX: "prod",
  });
  const r2Store = new R2AudioStore({
    config: r2Config,
    fetchImpl: async () => new Response(null, { status: 200 }),
  });

  const runtime = createServerRuntime({
    dataDir: tempDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "dev",
    },
    audioStore: r2Store,
    voiceDesignClient: {
      async createVoice(input) {
        return makeFakeParsedDesignedVoice(
          "voice_r2http01",
          input.displayName,
          input.prompt,
        );
      },
      async deleteVoice() {
        return { deleted: true, alreadyGone: false };
      },
    },
    voiceSampleTranscoder: async (req) => {
      await writeFile(req.outputMp3Path, TEST_MP3_BYTES);
      return {
        outputMp3Path: req.outputMp3Path,
        sizeBytes: TEST_MP3_BYTES.byteLength,
        durationSec: 5.0,
      };
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const createRes = await runtime.app.request("/api/voices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "R2ボイス",
        prompt: "静かなささやき",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as CreateCustomVoiceResponse;

    const redirectGet = await runtime.app.request(created.voice.sampleUrl, {
      method: "GET",
    });
    assert.equal(redirectGet.status, 302);
    const loc = redirectGet.headers.get("location") ?? "";
    assert.ok(
      loc.startsWith(
        "https://acct_r2_9999.r2.cloudflarestorage.com/yoshi-voices/prod/voices/voice_r2http01/sample.mp3?",
      ),
    );
    assert.ok(loc.includes("X-Amz-Signature="));
    assert.equal(redirectGet.headers.get("cache-control"), "private, no-store");

    const redirectHead = await runtime.app.request(created.voice.sampleUrl, {
      method: "HEAD",
    });
    assert.equal(redirectHead.status, 302);
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
