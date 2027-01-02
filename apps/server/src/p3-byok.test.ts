import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  BYOK_API_KEY_HEADER,
  DEFAULT_MAX_PRIVATE_EPISODES_PER_USER,
  PRESET_MAP,
  isAuthMeResponse,
  type AuthMeResponse,
  type EpisodeDetail,
  type EpisodeSummary,
  type RegenerateSegmentResponse,
} from "@yoshiyoshi/shared";
import { createServerRuntime, resolveServerConfig } from "./app.ts";
import { inspectSegmentAudio } from "./audio/binaural-dsp.ts";
import type { MasterWavToMp3Request } from "./audio/ffmpeg-master.ts";
import { parseWavBuffer } from "./audio/wav.ts";
import {
  GeminiTtsClient,
  ProactiveTokenBucket,
  ScriptPlanner,
  buildCanonicalWavBuffer,
  redactPotentialApiKeys,
  type PlannedEpisodeScript,
  type SynthesizeSegmentResult,
} from "./gemini/index.ts";
import type {
  AudioMasterLike,
  ScriptPlannerLike,
  TtsClientLike,
} from "./pipeline/episode-runner.ts";

const TEST_SIGNING_SECRET = "p3-byok-authenticated-mode-secret-32chars!!";

function createToneWavBuffer(
  durationSec = 1.6,
  freqHz = 220,
  sampleRate = 24_000,
): Buffer {
  const frameCount = Math.max(1, Math.round(durationSec * sampleRate));
  const pcm = Buffer.alloc(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 7000,
    );
    pcm.writeInt16LE(sample, i * 2);
  }
  return buildCanonicalWavBuffer(pcm, sampleRate, 1, 16);
}

function makeFakeSynthesizedSegment(
  wavBuffer: Buffer = createToneWavBuffer(),
  seed = 12345,
): SynthesizeSegmentResult {
  const parsed = parseWavBuffer(wavBuffer);
  const pcmBuffer = Buffer.from(
    parsed.pcmS16Le.buffer,
    parsed.pcmS16Le.byteOffset,
    parsed.pcmS16Le.byteLength,
  );
  return {
    extracted: {
      pcmBuffer,
      wavBuffer,
      mimeType: "audio/wav",
      container: "wav",
      sampleRate: parsed.sampleRate,
      numChannels: parsed.channels,
      bitsPerSample: parsed.bitsPerSample,
      sampleCount: parsed.frameCount,
      durationSec: parsed.durationSec,
      audioPartCount: 1,
      ignoredTextPartCount: 0,
      strippedTrailingMetadataBytes: 0,
      finishReason: "STOP",
      modelVersion: "gemini-3.8-flash-tts",
      responseId: "resp_byok_mock",
    },
    parsedAudio: parsed,
    inspection: inspectSegmentAudio(parsed),
    seed,
    qaAttempts: 1,
  };
}

function createFakeMaster(): AudioMasterLike {
  let callIdx = 0;
  return {
    async masterWavToMp3(req: MasterWavToMp3Request) {
      callIdx += 1;
      const inputWav = await readFile(req.inputWavPath);
      const parsed = parseWavBuffer(inputWav);
      await mkdir(path.dirname(req.outputMp3Path), { recursive: true });
      const marker = Buffer.from(
        `ID3_BYOK_MOCK_MP3_${callIdx}_FRAMES_${parsed.frameCount}_` +
          "m".repeat(512),
        "utf8",
      );
      await writeFile(req.outputMp3Path, marker);
      return {
        outputMp3Path: req.outputMp3Path,
        sizeBytes: marker.byteLength,
        pass1: {
          measuredI: -20,
          measuredTp: -4,
          measuredLra: 5,
          measuredThresh: -30,
          offset: 0,
          normalizationType: "linear",
        },
        pass2: {
          inputI: -20,
          inputTp: -4,
          outputI: -18,
          outputTp: -2,
          outputLra: 5,
          normalizationType: "linear",
        },
      };
    },
  };
}

function createFastPlan(title = "BYOK ささやき"): PlannedEpisodeScript {
  return {
    title,
    presetId: "yoshiyoshi_comfort",
    lockedStyle: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
    segments: [
      {
        index: 0,
        text: "きょうもおつかれさまでした。<breath>",
        pauseAfterMs: 600,
        panStart: -0.25,
        panEnd: 0,
      },
      {
        index: 1,
        text: "ゆっくりやすんでくださいね。",
        pauseAfterMs: 800,
        panStart: 0,
        panEnd: 0.25,
      },
    ],
    totalEffectiveJaChars: 30,
    totalPauseMs: 1400,
    estimatedDurationSec: 9.2,
    trimmedExcessSegments: 0,
  };
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeGeminiFlashJsonResponse(planObj: {
  readonly title: string;
  readonly segments: readonly { readonly text: string; readonly pauseAfterMs: number }[];
}): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [{ text: JSON.stringify(planObj) }],
          },
        },
      ],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function makeGeminiTtsWavResponse(wavBuffer: Buffer): Response {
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
                  data: wavBuffer.toString("base64"),
                },
              },
            ],
          },
        },
      ],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function assertDatabaseHasNoSecret(dbPath: string, secrets: readonly string[]): void {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ readonly name: string }>;
    for (const table of tables) {
      const rows = db.prepare(`SELECT * FROM "${table.name}"`).all();
      const serialized = JSON.stringify(rows);
      for (const secret of secrets) {
        assert.equal(
          serialized.includes(secret),
          false,
          `Found leaked secret in SQLite table ${table.name}`,
        );
      }
    }
  } finally {
    db.close();
  }
}

test("1) Default YOSHI_ALLOW_BYOK=false rejects X-Gemini-Api-Key (403 BYOK_DISABLED), isolates CORS headers, and invalid env vars fail-closed", async () => {
  // Invalid env vars fail-closed at startup
  assert.throws(
    () => resolveServerConfig({ YOSHI_ALLOW_BYOK: "yes" }),
    /Invalid YOSHI_ALLOW_BYOK/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_ALLOW_BYOK: "2" }),
    /Invalid YOSHI_ALLOW_BYOK/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_MAX_PRIVATE_EPISODES_PER_USER: "0" }),
    /Invalid YOSHI_MAX_PRIVATE_EPISODES_PER_USER/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_MAX_PRIVATE_EPISODES_PER_USER: "501" }),
    /Invalid YOSHI_MAX_PRIVATE_EPISODES_PER_USER/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_MAX_PRIVATE_EPISODES_PER_USER: "20.5" }),
    /Invalid YOSHI_MAX_PRIVATE_EPISODES_PER_USER/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_BYOK_CONCURRENCY: "0" }),
    /Invalid YOSHI_BYOK_CONCURRENCY/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_BYOK_CONCURRENCY: "9" }),
    /Invalid YOSHI_BYOK_CONCURRENCY/,
  );
  assert.throws(
    () => resolveServerConfig({ YOSHI_BYOK_CONCURRENCY: "abc" }),
    /Invalid YOSHI_BYOK_CONCURRENCY/,
  );

  // Valid env defaults & bounds
  const defaults = resolveServerConfig({});
  assert.equal(defaults.allowByok, false);
  assert.equal(
    defaults.maxPrivateEpisodesPerUser,
    DEFAULT_MAX_PRIVATE_EPISODES_PER_USER,
  );
  assert.equal(defaults.byokConcurrency, 2);

  const customCfg = resolveServerConfig({
    YOSHI_ALLOW_BYOK: "1",
    YOSHI_MAX_PRIVATE_EPISODES_PER_USER: "35",
    YOSHI_BYOK_CONCURRENCY: "4",
  });
  assert.equal(customCfg.allowByok, true);
  assert.equal(customCfg.maxPrivateEpisodesPerUser, 35);
  assert.equal(customCfg.byokConcurrency, 4);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-disabled-"));
  let plannerCalled = false;
  const runtimeDisabled = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      GEMINI_API_KEY: "hosted-dummy-key-never-called-here",
    },
    scriptPlanner: {
      plan: async () => {
        plannerCalled = true;
        return createFastPlan();
      },
    },
    ttsClient: {
      synthesizeSegment: async () => makeFakeSynthesizedSegment(),
    },
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
  });

  try {
    const invite = runtimeDisabled.repository.createInviteToken({
      label: "友人Disabled",
      dailyMinutesLimit: 10,
    });

    // GET /api/me advertises byokEnabled: false
    const meRes = await runtimeDisabled.app.request("/api/me", {
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    assert.equal(meRes.status, 200);
    const meBody = (await meRes.json()) as AuthMeResponse;
    assert.equal(isAuthMeResponse(meBody), true);
    assert.equal(meBody.byokEnabled, false);
    assert.equal(meBody.privateEpisodeCount, 0);
    assert.equal(
      meBody.maxPrivateEpisodesPerUser,
      DEFAULT_MAX_PRIVATE_EPISODES_PER_USER,
    );

    // CORS preflight when YOSHI_ALLOW_BYOK=false MUST NOT allow X-Gemini-Api-Key
    const preflightDisabled = await runtimeDisabled.app.request("/api/episodes", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": BYOK_API_KEY_HEADER,
      },
    });
    const allowHeadersDisabled =
      preflightDisabled.headers.get("access-control-allow-headers") ?? "";
    const exposeHeadersDisabled =
      preflightDisabled.headers.get("access-control-expose-headers") ?? "";
    assert.equal(
      allowHeadersDisabled.toLowerCase().includes("x-gemini-api-key"),
      false,
    );
    assert.equal(
      exposeHeadersDisabled.toLowerCase().includes("x-gemini-api-key"),
      false,
    );

    // POST /api/episodes with X-Gemini-Api-Key returns 403 BYOK_DISABLED (never falls back to hosted billing)
    const createRes = await runtimeDisabled.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyDisabledTestKey1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createRes.status, 403);
    const errBody = (await createRes.json()) as { error: { code: string; message: string } };
    assert.equal(errBody.error.code, "BYOK_DISABLED");
    assert.equal(plannerCalled, false);
    assert.equal(runtimeDisabled.repository.listEpisodes().length, 0);

    // CORS preflight when YOSHI_ALLOW_BYOK=true allows X-Gemini-Api-Key ONLY in Allow-Headers, NEVER Expose-Headers
    const runtimeEnabled = createServerRuntime({
      dataDir: path.join(tmpDir, "enabled"),
      env: {
        YOSHI_HOST: "127.0.0.1",
        YOSHI_AUTH_MODE: "invite",
        YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
        YOSHI_ALLOW_BYOK: "true",
      },
      ttlCleanupIntervalMs: null,
    });
    try {
      const preflightEnabled = await runtimeEnabled.app.request("/api/episodes", {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:3000",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": BYOK_API_KEY_HEADER,
        },
      });
      const allowHeadersEnabled =
        preflightEnabled.headers.get("access-control-allow-headers") ?? "";
      const exposeHeadersEnabled =
        preflightEnabled.headers.get("access-control-expose-headers") ?? "";
      assert.equal(
        allowHeadersEnabled.toLowerCase().includes("x-gemini-api-key"),
        true,
      );
      assert.equal(
        exposeHeadersEnabled.toLowerCase().includes("x-gemini-api-key"),
        false,
      );
    } finally {
      await runtimeEnabled.close();
    }
  } finally {
    await runtimeDisabled.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2) YOSHI_ALLOW_BYOK=true forbids anonymous BYOK (401 BYOK_AUTH_REQUIRED) and rejects malformed keys (400 INVALID_BYOK_KEY) with zero key echo", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-auth-"));
  const runtime = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const invite = runtime.repository.createInviteToken({
      label: "友人Auth",
      dailyMinutesLimit: 10,
    });

    // Unauthenticated visitor carrying valid BYOK key -> 401 BYOK_AUTH_REQUIRED
    const anonRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyAnonShouldFail1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(anonRes.status, 401);
    const anonBody = (await anonRes.json()) as { error: { code: string; message: string } };
    assert.equal(anonBody.error.code, "BYOK_AUTH_REQUIRED");
    assert.equal(anonBody.error.message.includes("AIzaSyAnonShouldFail"), false);

    // Invalid Bearer carrying BYOK key -> 401 BYOK_AUTH_REQUIRED
    const badBearerRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: "Bearer yoshi_invalid_token_xyz",
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyBadBearerFail1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(badBearerRes.status, 401);
    const badBearerBody = (await badBearerRes.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(badBearerBody.error.code, "BYOK_AUTH_REQUIRED");

    // Loopback dev mode with YOSHI_DEV_TOKEN set also requires Bearer for BYOK
    const devTokenRuntime = createServerRuntime({
      dataDir: path.join(tmpDir, "devtoken"),
      env: {
        YOSHI_HOST: "127.0.0.1",
        YOSHI_AUTH_MODE: "dev",
        YOSHI_DEV_TOKEN: "local-dev-secret-token",
        YOSHI_ALLOW_BYOK: "true",
      },
      ttlCleanupIntervalMs: null,
    });
    try {
      const noDevTokenRes = await devTokenRuntime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: "AIzaSyDevTokenRequired12345678",
        },
        body: JSON.stringify({
          presetId: "yoshiyoshi_comfort",
          voice: "Achernar",
          durationTargetMin: 1,
        }),
      });
      assert.equal(noDevTokenRes.status, 401);
      const noDevTokenBody = (await noDevTokenRes.json()) as {
        error: { code: string };
      };
      assert.equal(noDevTokenBody.error.code, "BYOK_AUTH_REQUIRED");
    } finally {
      await devTokenRuntime.close();
    }

    // Authenticated caller with malformed keys -> 400 INVALID_BYOK_KEY with ZERO raw key echo
    const malformedKeys = [
      "short_key_123",
      "AIzaSyHas Space In Middle 12345",
      "AIzaSyOverMaxLength_" + "x".repeat(250),
      "AIzaSyBadCtrl\x07Char1234567890",
    ];
    for (const badKey of malformedKeys) {
      const res = await runtime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${invite.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: badKey,
        },
        body: JSON.stringify({
          presetId: "yoshiyoshi_comfort",
          voice: "Achernar",
          durationTargetMin: 1,
        }),
      });
      assert.equal(res.status, 400);
      const text = await res.text();
      const parsed = JSON.parse(text) as { error: { code: string; message: string } };
      assert.equal(parsed.error.code, "INVALID_BYOK_KEY");
      assert.equal(text.includes(badKey.trim()), false);
    }
  } finally {
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3) Authenticated BYOK POST /api/episodes bypasses hosted quota & ProactiveTokenBucket, passes key in memory, leaves zero SQLite residue, and redacts upstream errors", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-flow-"));
  const dbPath = path.join(tmpDir, "yoshiyoshi.sqlite");
  const byokSecretAiza = "AIzaSyByokRealFlowSecretKey9876543210";
  const byokSecretCustom = "byok-custom-non-aiza-secret-key-987654321";

  const seenAuthHeaders: Array<{ readonly url: string; readonly key: string | null }> = [];
  const wavBuf = createToneWavBuffer(2.0, 240);
  let failUpstreamWithSecret = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const sentKey = headers.get("x-goog-api-key");
    seenAuthHeaders.push({ url, key: sentKey });

    if (failUpstreamWithSecret) {
      return new Response(
        JSON.stringify({
          error: {
            code: 401,
            status: "UNAUTHENTICATED",
            message: `API key ${sentKey} and ${byokSecretAiza} rejected by upstream`,
          },
        }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    }

    if (url.includes("gemini-3.8-flash-tts")) {
      return makeGeminiTtsWavResponse(wavBuf);
    }
    return makeGeminiFlashJsonResponse({
      title: "BYOK おやすみの夜",
      segments: [
        { text: "きょうもおつかれさまでした。", pauseAfterMs: 500 },
        { text: "そのままゆっくりねむってね。", pauseAfterMs: 700 },
      ],
    });
  };

  // Hosted ProactiveTokenBucket with finite tokens: BYOK MUST NOT consume any tokens!
  const hostedBucket = new ProactiveTokenBucket({
    burstCapacity: 4,
    refillIntervalMs: 60_000,
    maxConcurrentRequests: 1,
    nowFn: () => 1_700_000_000_000,
  });

  const scriptPlanner = new ScriptPlanner({
    apiKey: "", // Hosted key intentionally empty!
    fetchFn: mockFetch,
    maxRetries: 0,
  });
  const ttsClient = new GeminiTtsClient({
    apiKey: "", // Hosted key intentionally empty!
    fetchFn: mockFetch,
    rateLimiter: hostedBucket,
    maxRetries: 0,
    maxQaRetries: 0,
  });

  const runtime = createServerRuntime({
    dataDir: tmpDir,
    dbPath,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
      YOSHI_DAILY_GLOBAL_MINUTES: "1", // Hosted global fuse is tiny (1 min)
      // GEMINI_API_KEY intentionally unset!
    },
    scriptPlanner,
    ttsClient,
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
  });

  try {
    const invite = runtime.repository.createInviteToken({
      label: "友人BYOK",
      dailyMinutesLimit: 1, // Hosted user quota is 1 min; we request 10 min via BYOK!
    });

    const tokensBefore = hostedBucket.availableTokens;
    assert.equal(tokensBefore, 4);

    // 10-min BYOK episode succeeds despite 1-min user quota, 1-min global fuse, and unset hosted GEMINI_API_KEY
    const createRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokSecretAiza,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 10,
      }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(created.id);

    const detailRes = await runtime.app.request(`/api/episodes/${created.id}`, {
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as EpisodeDetail;
    assert.equal(detail.status, "ready");
    assert.equal(detail.title, "BYOK おやすみの夜");

    // Verify exact BYOK key was passed to both Flash planner & TTS client
    assert.equal(seenAuthHeaders.length, 3); // 1 planner + 2 TTS segments
    for (const call of seenAuthHeaders) {
      assert.equal(call.key, byokSecretAiza);
    }

    // Hosted ProactiveTokenBucket was NEVER consumed!
    assert.equal(hostedBucket.availableTokens, 4);

    // Hosted usage_ledger has ZERO entries for this BYOK episode & user quota untouched
    assert.equal(
      runtime.repository.getUsageLedgerByEpisodeId(created.id),
      null,
    );
    const meRes = await runtime.app.request("/api/me", {
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    const meBody = (await meRes.json()) as AuthMeResponse;
    assert.equal(meBody.quota?.usedMinutes, 0);
    assert.equal(meBody.quota?.remainingMinutes, 1);
    assert.equal(meBody.privateEpisodeCount, 1);

    // Transient key map is completely empty after completion
    assert.equal(runtime.runner.byokKeyCount, 0);

    // Trigger upstream error containing custom non-AIza secret & AIza secret -> verify redaction
    failUpstreamWithSecret = true;
    await assert.rejects(
      () =>
        scriptPlanner.plan({
          presetId: "yoshiyoshi_comfort",
          durationTargetMin: 1,
          apiKey: byokSecretCustom,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(byokSecretCustom), false);
        assert.equal(err.message.includes(byokSecretAiza), false);
        assert.equal(err.message.includes("[REDACTED_API_KEY]"), true);
        return true;
      },
    );

    const failCreateRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokSecretCustom,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    assert.equal(failCreateRes.status, 202);
    const failCreated = (await failCreateRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(failCreated.id);

    const failedDetailRes = await runtime.app.request(
      `/api/episodes/${failCreated.id}`,
      { headers: { Authorization: `Bearer ${invite.plaintextCode}` } },
    );
    const failedDetailText = await failedDetailRes.text();
    assert.equal(failedDetailText.includes(byokSecretCustom), false);
    assert.equal(failedDetailText.includes(byokSecretAiza), false);
    const failedDetail = JSON.parse(failedDetailText) as EpisodeDetail;
    assert.equal(failedDetail.status, "failed");
    assert.equal(failedDetail.errorCode, "GEMINI_UNAUTHORIZED");
    assert.equal(runtime.runner.byokKeyCount, 0);

    // Full SQLite scan: ZERO secret literals anywhere in any table!
    assertDatabaseHasNoSecret(dbPath, [byokSecretAiza, byokSecretCustom]);
  } finally {
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("4) Isolated concurrency semaphores: saturating BYOK pool never blocks hosted tasks and saturating hosted pool never blocks BYOK tasks (plus per-user BYOK cap)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-pool-"));

  const byokGate1 = createDeferred<void>();
  const byokGate2 = createDeferred<void>();
  const hostedGate1 = createDeferred<void>();
  const hostedGate2 = createDeferred<void>();

  let byokStarted = 0;
  let hostedStarted = 0;

  const byokBothStarted = createDeferred<void>();
  const hostedBothStarted = createDeferred<void>();

  let phase: "saturate_byok" | "saturate_hosted" = "saturate_byok";

  const planner: ScriptPlannerLike = {
    async plan(input) {
      const isByok = Boolean(input.apiKey);
      if (phase === "saturate_byok") {
        if (isByok) {
          byokStarted += 1;
          const idx = byokStarted;
          if (byokStarted === 2) {
            byokBothStarted.resolve();
          }
          await (idx === 1 ? byokGate1.promise : byokGate2.promise);
        }
      } else {
        if (!isByok) {
          hostedStarted += 1;
          const idx = hostedStarted;
          if (hostedStarted === 2) {
            hostedBothStarted.resolve();
          }
          await (idx === 1 ? hostedGate1.promise : hostedGate2.promise);
        }
      }
      return createFastPlan(isByok ? "BYOK 完了" : "ホスト完了");
    },
  };

  const ttsClient: TtsClientLike = {
    synthesizeSegment: async () => makeFakeSynthesizedSegment(),
  };

  const runtime = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
      YOSHI_BYOK_CONCURRENCY: "2",
      YOSHI_DAILY_GLOBAL_MINUTES: "60",
    },
    maxPipelineConcurrency: 2,
    scriptPlanner: planner,
    ttsClient,
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
  });

  try {
    const userA = runtime.repository.createInviteToken({ label: "UserA" });
    const userB = runtime.repository.createInviteToken({ label: "UserB" });
    const userC = runtime.repository.createInviteToken({ label: "UserC" });
    const userD = runtime.repository.createInviteToken({ label: "UserD" });

    // === Phase A: Saturate BYOK pool (2/2) -> Hosted job completes immediately ===
    const byok1Res = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userA.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyPoolTestKeyUserA1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(byok1Res.status, 202);
    const byok1 = (await byok1Res.json()) as EpisodeSummary;

    // Single user cannot occupy two BYOK slots concurrently
    const userASecondByok = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userA.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyPoolTestKeyUserA1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(userASecondByok.status, 429);
    const userASecondBody = (await userASecondByok.json()) as {
      error: { code: string };
    };
    assert.equal(userASecondBody.error.code, "BYOK_USER_CONCURRENCY_LIMIT");

    const byok2Res = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userB.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyPoolTestKeyUserB1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    assert.equal(byok2Res.status, 202);
    const byok2 = (await byok2Res.json()) as EpisodeSummary;

    await byokBothStarted.promise;
    assert.equal(runtime.runner.byokActiveCount, 2);
    assert.equal(runtime.runner.hostedActiveCount, 0);

    // 3rd BYOK user sees BYOK pool full (429 BYOK_CONCURRENCY_LIMIT)
    const byok3Res = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userD.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyPoolTestKeyUserD1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(byok3Res.status, 429);
    const byok3Body = (await byok3Res.json()) as { error: { code: string } };
    assert.equal(byok3Body.error.code, "BYOK_CONCURRENCY_LIMIT");

    // Hosted task submitted by UserC MUST run and reach `ready` while BYOK pool is 100% full!
    const hostedWhileByokFullRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userC.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(hostedWhileByokFullRes.status, 202);
    const hostedWhileByokFull =
      (await hostedWhileByokFullRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(hostedWhileByokFull.id);
    assert.equal(
      runtime.repository.getEpisodeRecord(hostedWhileByokFull.id)?.status,
      "ready",
    );
    // BYOK jobs are still blocked on gates
    assert.equal(runtime.runner.byokActiveCount, 2);

    // Release BYOK gates and wait for them to finish cleanly
    byokGate1.resolve();
    byokGate2.resolve();
    await Promise.all([
      runtime.runner.waitForEpisode(byok1.id),
      runtime.runner.waitForEpisode(byok2.id),
    ]);
    assert.equal(runtime.runner.byokActiveCount, 0);
    assert.equal(runtime.runner.byokKeyCount, 0);

    // === Phase B: Saturate Hosted pool (2/2) -> BYOK job completes immediately ===
    phase = "saturate_hosted";

    const hosted1Res = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userA.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(hosted1Res.status, 202);
    const hosted1 = (await hosted1Res.json()) as EpisodeSummary;

    const hosted2Res = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userB.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    assert.equal(hosted2Res.status, 202);
    const hosted2 = (await hosted2Res.json()) as EpisodeSummary;

    await hostedBothStarted.promise;
    assert.equal(runtime.runner.hostedActiveCount, 2);
    assert.equal(runtime.runner.byokActiveCount, 0);

    // BYOK task submitted by UserC MUST run and reach `ready` while Hosted pool is 100% full!
    const byokWhileHostedFullRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userC.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyPoolTestKeyUserC1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Enceladus",
        durationTargetMin: 1,
      }),
    });
    assert.equal(byokWhileHostedFullRes.status, 202);
    const byokWhileHostedFull =
      (await byokWhileHostedFullRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(byokWhileHostedFull.id);
    assert.equal(
      runtime.repository.getEpisodeRecord(byokWhileHostedFull.id)?.status,
      "ready",
    );
    assert.equal(runtime.runner.hostedActiveCount, 2);

    hostedGate1.resolve();
    hostedGate2.resolve();
    await Promise.all([
      runtime.runner.waitForEpisode(hosted1.id),
      runtime.runner.waitForEpisode(hosted2.id),
    ]);
    assert.equal(runtime.runner.hostedActiveCount, 0);
  } finally {
    byokGate1.resolve();
    byokGate2.resolve();
    hostedGate1.resolve();
    hostedGate2.resolve();
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("5) Per-user private episode retention cap enforces 409 PRIVATE_EPISODE_LIMIT_EXCEEDED across hosted & BYOK and frees slot upon delete", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-priv-cap-"));
  const runtime = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
      YOSHI_MAX_PRIVATE_EPISODES_PER_USER: "2",
    },
    scriptPlanner: { plan: async () => createFastPlan() },
    ttsClient: { synthesizeSegment: async () => makeFakeSynthesizedSegment() },
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
  });

  try {
    const invite = runtime.repository.createInviteToken({
      label: "友人Cap",
      dailyMinutesLimit: 20,
    });
    const otherUser = runtime.repository.createInviteToken({
      label: "友人Other",
      dailyMinutesLimit: 20,
    });

    // Seed a public_curated episode — must NOT count toward user's private cap
    runtime.repository.upsertCuratedEpisode({
      id: "curated_cap_check",
      title: "厳選テスト",
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
      durationActualSec: 30,
      segments: [],
      audioKey: "curated_cap_check.mp3",
    });

    // Create 1st private episode (hosted)
    const r1 = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(r1.status, 202);
    const ep1 = (await r1.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(ep1.id);

    // Create 2nd private episode (BYOK) -> now at 2/2 cap
    const r2 = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyCapCheckByokKey1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    assert.equal(r2.status, 202);
    const ep2 = (await r2.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(ep2.id);

    // GET /api/me reports privateEpisodeCount: 2, maxPrivateEpisodesPerUser: 2
    const meFullRes = await runtime.app.request("/api/me", {
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    const meFull = (await meFullRes.json()) as AuthMeResponse;
    assert.equal(meFull.privateEpisodeCount, 2);
    assert.equal(meFull.maxPrivateEpisodesPerUser, 2);

    // 3rd hosted creation -> 409 PRIVATE_EPISODE_LIMIT_EXCEEDED
    const r3Hosted = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(r3Hosted.status, 409);
    const r3HostedBody = (await r3Hosted.json()) as { error: { code: string } };
    assert.equal(r3HostedBody.error.code, "PRIVATE_EPISODE_LIMIT_EXCEEDED");

    // 3rd BYOK creation -> 409 PRIVATE_EPISODE_LIMIT_EXCEEDED
    const r3Byok = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyCapCheckByokKey1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(r3Byok.status, 409);
    const r3ByokBody = (await r3Byok.json()) as { error: { code: string } };
    assert.equal(r3ByokBody.error.code, "PRIVATE_EPISODE_LIMIT_EXCEEDED");

    // Other user's limit is completely independent (0/2)
    const otherRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${otherUser.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(otherRes.status, 202);
    const otherEp = (await otherRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(otherEp.id);

    // Delete 1 private episode -> immediately frees slot
    const delRes = await runtime.app.request(`/api/episodes/${ep1.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    assert.equal(delRes.status, 200);

    const meAfterDelRes = await runtime.app.request("/api/me", {
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    const meAfterDel = (await meAfterDelRes.json()) as AuthMeResponse;
    assert.equal(meAfterDel.privateEpisodeCount, 1);

    // Creating a new episode now succeeds again!
    const r4 = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: "AIzaSyCapCheckByokKey1234567890",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Enceladus",
        durationTargetMin: 1,
      }),
    });
    assert.equal(r4.status, 202);
    const ep4 = (await r4.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(ep4.id);
    assert.equal(
      runtime.repository.getEpisodeRecord(ep4.id)?.status,
      "ready",
    );
  } finally {
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("6) Cross-project custom voice boundary: BYOK rejects POST /api/voices (400 BYOK_NOT_SUPPORTED_FOR_VOICE_DESIGN) and custom voice episodes/regenerate (400 BYOK_PREBUILT_VOICES_ONLY)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-voices-"));
  let voiceClientCalled = false;
  const runtime = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
    },
    scriptPlanner: { plan: async () => createFastPlan() },
    ttsClient: { synthesizeSegment: async () => makeFakeSynthesizedSegment() },
    ffmpegMaster: createFakeMaster(),
    voiceDesignClient: {
      createVoice: async () => {
        voiceClientCalled = true;
        throw new Error("should not be called");
      },
      deleteVoice: async () => ({ deleted: true, alreadyGone: false }),
    },
    ttlCleanupIntervalMs: null,
  });

  try {
    const invite = runtime.repository.createInviteToken({
      label: "友人Voices",
      dailyMinutesLimit: 10,
    });
    const byokKey = "AIzaSyCustomVoiceBoundaryKey123456";

    // Seed a custom voice owned by invite user (hosted project resource)
    const customVoiceId = "voice_customproj01" as const;
    const slot = runtime.voiceRepository.reserveCreationSlot(invite.token.id);
    assert.equal(slot.ok, true);
    if (slot.ok) {
      slot.slot.commit({
        id: customVoiceId,
        displayName: "テスト声",
        prompt: "やさしい日本語のささやき声",
        language: "ja-JP",
        sampleAudioKey: `voices/${customVoiceId}/sample.mp3`,
        sampleDurationSec: 5,
        createdAt: new Date().toISOString(),
        expiresAt: null,
      });
      slot.slot.release();
    }

    // 1. POST /api/voices with BYOK key -> 400 BYOK_NOT_SUPPORTED_FOR_VOICE_DESIGN
    const createVoiceRes = await runtime.app.request("/api/voices", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokKey,
      },
      body: JSON.stringify({
        displayName: "BYOK不可ボイス",
        prompt: "静かなささやき声",
      }),
    });
    assert.equal(createVoiceRes.status, 400);
    const voiceErr = (await createVoiceRes.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(voiceErr.error.code, "BYOK_NOT_SUPPORTED_FOR_VOICE_DESIGN");
    assert.equal(voiceErr.error.message.includes(byokKey), false);
    assert.equal(voiceClientCalled, false);

    // 2. POST /api/episodes with BYOK key + custom voice -> 400 BYOK_PREBUILT_VOICES_ONLY
    const createEpRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokKey,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: customVoiceId,
        durationTargetMin: 1,
      }),
    });
    assert.equal(createEpRes.status, 400);
    const epErr = (await createEpRes.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(epErr.error.code, "BYOK_PREBUILT_VOICES_ONLY");
    assert.equal(epErr.error.message.includes(byokKey), false);

    // 3. Create custom-voice episode via hosted mode, then attempt BYOK segment regeneration -> 400 BYOK_PREBUILT_VOICES_ONLY
    const hostedCustomEpRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: customVoiceId,
        durationTargetMin: 1,
      }),
    });
    assert.equal(hostedCustomEpRes.status, 202);
    const hostedCustomEp = (await hostedCustomEpRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(hostedCustomEp.id);

    const regenCustomRes = await runtime.app.request(
      `/api/episodes/${hostedCustomEp.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${invite.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokKey,
        },
        body: JSON.stringify({ text: "こんばんは、ゆっくり休んでね。" }),
      },
    );
    assert.equal(regenCustomRes.status, 400);
    const regenErr = (await regenCustomRes.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(regenErr.error.code, "BYOK_PREBUILT_VOICES_ONLY");
    assert.equal(regenErr.error.message.includes(byokKey), false);
  } finally {
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("7) Authenticated BYOK single-segment regeneration skips 1-min usage_ledger deduction, uses isolated BYOK semaphore slot, passes key in memory, and redacts errors", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-regen-"));
  const dbPath = path.join(tmpDir, "yoshiyoshi.sqlite");
  const byokRegenKey = "AIzaSyByokRegenSecretKey1234567890";
  const byokRegenErrorKey = "byok-regen-fail-secret-key-0987654321";

  const regenKeysSeen: Array<string | null> = [];
  const regenStartedGate = createDeferred<void>();
  const regenReleaseGate = createDeferred<void>();
  let holdNextRegen = false;
  let failNextTtsWithSecret = false;
  const wavBuf = createToneWavBuffer(3.0, 260);

  const hostedBucket = new ProactiveTokenBucket({
    burstCapacity: 4,
    refillIntervalMs: 60_000,
    maxConcurrentRequests: 1,
    nowFn: () => 1_700_000_000_000,
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const sentKey = headers.get("x-goog-api-key");

    if (url.includes("gemini-3.8-flash-tts")) {
      regenKeysSeen.push(sentKey);
      if (holdNextRegen) {
        holdNextRegen = false;
        regenStartedGate.resolve();
        await regenReleaseGate.promise;
      }
      if (failNextTtsWithSecret) {
        failNextTtsWithSecret = false;
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              status: "PERMISSION_DENIED",
              message: `Key ${sentKey} denied by upstream`,
            },
          }),
          {
            status: 403,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return makeGeminiTtsWavResponse(wavBuf);
    }

    return makeGeminiFlashJsonResponse({
      title: "再生成テスト劇集",
      segments: [
        { text: "はじめのささやきです。", pauseAfterMs: 600 },
        { text: "つぎのささやきです。", pauseAfterMs: 800 },
      ],
    });
  };

  const scriptPlanner = new ScriptPlanner({
    apiKey: "hosted-planner-key-1234567890",
    fetchFn: mockFetch,
    maxRetries: 0,
  });
  const ttsClient = new GeminiTtsClient({
    apiKey: "hosted-tts-key-1234567890",
    fetchFn: mockFetch,
    rateLimiter: hostedBucket,
    maxRetries: 0,
    maxQaRetries: 0,
  });

  const runtime = createServerRuntime({
    dataDir: tmpDir,
    dbPath,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
      YOSHI_BYOK_CONCURRENCY: "1",
      YOSHI_DAILY_GLOBAL_MINUTES: "1",
    },
    scriptPlanner,
    ttsClient,
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
  });

  try {
    // User has 1 min daily limit; creating 1 hosted episode exhausts 100% of hosted quota (0 remaining)!
    const invite = runtime.repository.createInviteToken({
      label: "友人Regen",
      dailyMinutesLimit: 1,
    });

    const createRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(created.id);

    // Hosted quota is now 1/1 used (0 remaining) and hostedBucket consumed 2 tokens (4 -> 2)
    const meBeforeRegen = (await (
      await runtime.app.request("/api/me", {
        headers: { Authorization: `Bearer ${invite.plaintextCode}` },
      })
    ).json()) as AuthMeResponse;
    assert.equal(meBeforeRegen.quota?.remainingMinutes, 0);
    const tokensBeforeByokRegen = hostedBucket.availableTokens;
    assert.equal(tokensBeforeByokRegen, 2);

    // Hosted regeneration fails with 429 DAILY_QUOTA_EXCEEDED
    const hostedRegenFail = await runtime.app.request(
      `/api/episodes/${created.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${invite.plaintextCode}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "ホスト枠では失敗するはず。" }),
      },
    );
    assert.equal(hostedRegenFail.status, 429);

    // BYOK regeneration succeeds despite 0 hosted quota, acquires isolated BYOK semaphore slot, and skips ProactiveTokenBucket
    holdNextRegen = true;
    const regenPromise = runtime.app.request(
      `/api/episodes/${created.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${invite.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokRegenKey,
        },
        body: JSON.stringify({
          text: "BYOKで再生成した新しい台詞です。",
          pan: -0.35,
          pauseAfterMs: 1200,
        }),
      },
    );

    await regenStartedGate.promise;
    // Verify isolated BYOK semaphore slot is actively held while hosted pool remains free!
    assert.equal(runtime.runner.byokActiveCount, 1);
    assert.equal(runtime.runner.hostedActiveCount, 0);

    // Concurrent regenerate on same episode still hits single-episode edit lock (409 EPISODE_REGENERATING)
    const concurrentRegen = await runtime.app.request(
      `/api/episodes/${created.id}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${invite.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokRegenKey,
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(concurrentRegen.status, 409);
    const concurrentBody = (await concurrentRegen.json()) as {
      error: { code: string };
    };
    assert.equal(concurrentBody.error.code, "EPISODE_REGENERATING");

    regenReleaseGate.resolve();
    const regenRes = await regenPromise;
    assert.equal(regenRes.status, 200);
    const regenBody = (await regenRes.json()) as RegenerateSegmentResponse;
    assert.equal(regenBody.regeneratedIndex, 0);
    assert.equal(
      regenBody.episode.segments?.[0]?.text,
      "BYOKで再生成した新しい台詞です。",
    );

    // BYOK semaphore slot released immediately after completion
    assert.equal(runtime.runner.byokActiveCount, 0);
    // Hosted ProactiveTokenBucket untouched (still 2)
    assert.equal(hostedBucket.availableTokens, tokensBeforeByokRegen);
    // Exact BYOK key passed to TTS
    assert.equal(regenKeysSeen[regenKeysSeen.length - 1], byokRegenKey);
    // No regeneration usage_ledger entry written (only original 1 hosted row)
    assert.equal(
      runtime.repository.listUsageLedgerForEpisode(created.id).length,
      1,
    );

    // Upstream error during BYOK regeneration strictly redacts secret and releases BYOK slot
    failNextTtsWithSecret = true;
    const regenFailRes = await runtime.app.request(
      `/api/episodes/${created.id}/segments/1/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${invite.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokRegenErrorKey,
        },
        body: JSON.stringify({ text: "エラー時の脱敏テストです。" }),
      },
    );
    assert.equal(regenFailRes.status, 502);
    const regenFailText = await regenFailRes.text();
    assert.equal(regenFailText.includes(byokRegenErrorKey), false);
    assert.equal(regenFailText.includes("[REDACTED_API_KEY]"), true);
    assert.equal(runtime.runner.byokActiveCount, 0);

    // Zero secret literals anywhere in SQLite database
    assertDatabaseHasNoSecret(dbPath, [byokRegenKey, byokRegenErrorKey]);
  } finally {
    regenReleaseGate.resolve();
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("R1) Explicit empty or whitespace-only X-Gemini-Api-Key header never falls back to hosted billing across /api/episodes, /regenerate, and /api/voices", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-r1-"));
  let plannerCalled = false;
  let ttsCalled = false;
  let voiceCalled = false;

  const makeRuntime = (allowByok: boolean, subDir: string) =>
    createServerRuntime({
      dataDir: path.join(tmpDir, subDir),
      env: {
        YOSHI_HOST: "127.0.0.1",
        YOSHI_AUTH_MODE: "invite",
        YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
        YOSHI_ALLOW_BYOK: allowByok ? "true" : "false",
        GEMINI_API_KEY: "hosted-key-must-never-be-billed-on-blank-byok",
      },
      scriptPlanner: {
        plan: async () => {
          plannerCalled = true;
          return createFastPlan();
        },
      },
      ttsClient: {
        synthesizeSegment: async () => {
          ttsCalled = true;
          return makeFakeSynthesizedSegment();
        },
      },
      voiceDesignClient: {
        createVoice: async () => {
          voiceCalled = true;
          throw new Error("should not be called");
        },
        deleteVoice: async () => ({ deleted: true, alreadyGone: false }),
      },
      ffmpegMaster: createFakeMaster(),
      ttlCleanupIntervalMs: null,
    });

  const rtDisabled = makeRuntime(false, "disabled");
  const rtEnabled = makeRuntime(true, "enabled");

  try {
    const invDisabled = rtDisabled.repository.createInviteToken({
      label: "R1Disabled",
    });
    const invEnabled = rtEnabled.repository.createInviteToken({
      label: "R1Enabled",
    });

    // Seed one ready episode in each runtime (with cached segment WAV) for regenerate checks
    const seedReadyEpisode = async (
      rt: ReturnType<typeof makeRuntime>,
      ownerId: string,
      epId: string,
    ) => {
      const rec = rt.repository.createEpisode({
        id: epId,
        ownerId,
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      });
      rt.repository.markSynthesizing({
        id: rec.id,
        title: "R1 Ready",
        segments: [
          {
            index: 0,
            text: "こんばんは。",
            pauseAfterMs: 600,
            panStart: 0,
            panEnd: 0,
          },
        ],
      });
      await rt.segmentStore.writeSegmentWav(rec.id, 0, createToneWavBuffer());
      const audioKey = rt.audioStore.audioKeyForEpisode(rec.id);
      await rt.audioStore.ensureReady();
      await writeFile(rt.audioStore.resolveFilePath(audioKey), Buffer.from("ID3_DUMMY"));
      rt.repository.markReady({ id: rec.id, audioKey, durationActualSec: 2.0 });
    };

    await seedReadyEpisode(rtDisabled, invDisabled.token.id, "ep_r1_dis");
    await seedReadyEpisode(rtEnabled, invEnabled.token.id, "ep_r1_en");

    const blankValues = ["", "   ", "\t  "];

    for (const blankHeader of blankValues) {
      // A) allowByok=false -> 403 BYOK_DISABLED on all 3 routes
      for (const reqSpec of [
        {
          path: "/api/episodes",
          body: { presetId: "yoshiyoshi_comfort", voice: "Achernar", durationTargetMin: 1 },
        },
        {
          path: "/api/episodes/ep_r1_dis/segments/0/regenerate",
          body: { text: "おやすみなさい。" },
        },
        {
          path: "/api/voices",
          body: { displayName: "テスト声", prompt: "やさしいささやき" },
        },
      ]) {
        const res = await rtDisabled.app.request(reqSpec.path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${invDisabled.plaintextCode}`,
            "content-type": "application/json",
            [BYOK_API_KEY_HEADER]: blankHeader,
          },
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(res.status, 403);
        const json = (await res.json()) as { error: { code: string } };
        assert.equal(json.error.code, "BYOK_DISABLED");
      }

      // B) allowByok=true + unauthenticated -> 401 BYOK_AUTH_REQUIRED on all 3 routes
      for (const reqSpec of [
        {
          path: "/api/episodes",
          body: { presetId: "yoshiyoshi_comfort", voice: "Achernar", durationTargetMin: 1 },
        },
        {
          path: "/api/episodes/ep_r1_en/segments/0/regenerate",
          body: { text: "おやすみなさい。" },
        },
        {
          path: "/api/voices",
          body: { displayName: "テスト声", prompt: "やさしいささやき" },
        },
      ]) {
        const res = await rtEnabled.app.request(reqSpec.path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BYOK_API_KEY_HEADER]: blankHeader,
          },
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(res.status, 401);
        const json = (await res.json()) as { error: { code: string } };
        assert.equal(json.error.code, "BYOK_AUTH_REQUIRED");
      }

      // C) allowByok=true + authenticated -> 400 INVALID_BYOK_KEY on all 3 routes (never falls back to hosted)
      for (const reqSpec of [
        {
          path: "/api/episodes",
          body: { presetId: "yoshiyoshi_comfort", voice: "Achernar", durationTargetMin: 1 },
        },
        {
          path: "/api/episodes/ep_r1_en/segments/0/regenerate",
          body: { text: "おやすみなさい。" },
        },
        {
          path: "/api/voices",
          body: { displayName: "テスト声", prompt: "やさしいささやき" },
        },
      ]) {
        const res = await rtEnabled.app.request(reqSpec.path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${invEnabled.plaintextCode}`,
            "content-type": "application/json",
            [BYOK_API_KEY_HEADER]: blankHeader,
          },
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(res.status, 400);
        const json = (await res.json()) as { error: { code: string } };
        assert.equal(json.error.code, "INVALID_BYOK_KEY");
      }
    }

    assert.equal(plannerCalled, false);
    assert.equal(ttsCalled, false);
    assert.equal(voiceCalled, false);
  } finally {
    await rtDisabled.close();
    await rtEnabled.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("R2) Unified BYOK per-user & global concurrency limits enforce 429 across regenerate+regenerate, create+regenerate, and release idempotently on completion/abort/DELETE", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-r2-"));

  const planHoldGate = createDeferred<void>();
  const planStartedGate = createDeferred<void>();
  let holdNextPlan = false;

  const ttsGates = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const ttsStarted = new Map<string, ReturnType<typeof createDeferred<void>>>();

  const runtime = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
      YOSHI_BYOK_CONCURRENCY: "2",
      YOSHI_DAILY_GLOBAL_MINUTES: "60",
    },
    scriptPlanner: {
      plan: async (input) => {
        if (holdNextPlan && input.apiKey) {
          holdNextPlan = false;
          planStartedGate.resolve();
          await planHoldGate.promise;
        }
        return createFastPlan();
      },
    },
    ttsClient: {
      synthesizeSegment: async (input) => {
        const started = ttsStarted.get(input.episodeId);
        const gate = ttsGates.get(input.episodeId);
        if (started && gate) {
          ttsStarted.delete(input.episodeId);
          ttsGates.delete(input.episodeId);
          started.resolve();
          await new Promise<void>((resolve, reject) => {
            if (input.signal?.aborted) {
              reject(input.signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            const onAbort = () =>
              reject(input.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            input.signal?.addEventListener("abort", onAbort, { once: true });
            void gate.promise.then(() => {
              input.signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
        }
        return makeFakeSynthesizedSegment(createToneWavBuffer(2.0, 220));
      },
    },
    ffmpegMaster: createFakeMaster(),
    ttlCleanupIntervalMs: null,
  });

  try {
    const userA = runtime.repository.createInviteToken({ label: "R2UserA" });
    const userB = runtime.repository.createInviteToken({ label: "R2UserB" });
    const userC = runtime.repository.createInviteToken({ label: "R2UserC" });
    const byokA = "AIzaSyR2UserAKey00000000000000001";
    const byokB = "AIzaSyR2UserBKey00000000000000002";
    const byokC = "AIzaSyR2UserCKey00000000000000003";

    const createReady = async (token: string, voice: "Achernar" | "Despina" | "Aoede") => {
      const res = await runtime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          presetId: "yoshiyoshi_comfort",
          voice,
          durationTargetMin: 1,
        }),
      });
      assert.equal(res.status, 202);
      const ep = (await res.json()) as EpisodeSummary;
      await runtime.runner.waitForEpisode(ep.id);
      return ep.id;
    };

    const epA1 = await createReady(userA.plaintextCode, "Achernar");
    const epA2 = await createReady(userA.plaintextCode, "Despina");
    const epB1 = await createReady(userB.plaintextCode, "Aoede");
    const epC1 = await createReady(userC.plaintextCode, "Achernar");

    // 1) User A starts BYOK regen on epA1 (held in TTS)
    const gateA1 = createDeferred<void>();
    const startedA1 = createDeferred<void>();
    ttsGates.set(epA1, gateA1);
    ttsStarted.set(epA1, startedA1);

    const regenA1Promise = runtime.app.request(
      `/api/episodes/${epA1}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userA.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokA,
        },
        body: JSON.stringify({ text: "A1 再生成中です。" }),
      },
    );
    await startedA1.promise;

    // 1a) Same user concurrent BYOK regen on epA2 -> 429 BYOK_USER_CONCURRENCY_LIMIT
    const regenA2Res = await runtime.app.request(
      `/api/episodes/${epA2}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userA.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokA,
        },
        body: JSON.stringify({ text: "A2 は拒否されるはず。" }),
      },
    );
    assert.equal(regenA2Res.status, 429);
    assert.equal(
      ((await regenA2Res.json()) as { error: { code: string } }).error.code,
      "BYOK_USER_CONCURRENCY_LIMIT",
    );

    // 1b) Same user concurrent BYOK POST /api/episodes -> 429 BYOK_USER_CONCURRENCY_LIMIT
    const createAWhileRegen = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userA.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokA,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createAWhileRegen.status, 429);
    assert.equal(
      ((await createAWhileRegen.json()) as { error: { code: string } }).error.code,
      "BYOK_USER_CONCURRENCY_LIMIT",
    );

    // 2) User B starts BYOK regen on epB1 -> now global BYOK pool (2/2) is FULL
    const gateB1 = createDeferred<void>();
    const startedB1 = createDeferred<void>();
    ttsGates.set(epB1, gateB1);
    ttsStarted.set(epB1, startedB1);

    const regenB1Promise = runtime.app.request(
      `/api/episodes/${epB1}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userB.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokB,
        },
        body: JSON.stringify({ text: "B1 再生成中です。" }),
      },
    );
    await startedB1.promise;
    assert.equal(runtime.runner.byokActiveCount, 2);

    // 2a) User C BYOK regen -> fast-fails 429 BYOK_CONCURRENCY_LIMIT (never blocks!)
    const regenCWhileFull = await runtime.app.request(
      `/api/episodes/${epC1}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userC.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokC,
        },
        body: JSON.stringify({ text: "C1 は満杯で拒否されるはず。" }),
      },
    );
    assert.equal(regenCWhileFull.status, 429);
    assert.equal(
      ((await regenCWhileFull.json()) as { error: { code: string } }).error.code,
      "BYOK_CONCURRENCY_LIMIT",
    );

    // 2b) User C BYOK POST /api/episodes -> fast-fails 429 BYOK_CONCURRENCY_LIMIT
    const createCWhileFull = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userC.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokC,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Aoede",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createCWhileFull.status, 429);
    assert.equal(
      ((await createCWhileFull.json()) as { error: { code: string } }).error.code,
      "BYOK_CONCURRENCY_LIMIT",
    );

    // 2c) Abort epB1 via DELETE and finish epA1 -> both slots released cleanly
    const delB1Res = await runtime.app.request(`/api/episodes/${epB1}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${userB.plaintextCode}` },
    });
    assert.equal(delB1Res.status, 200);
    const regenB1Res = await regenB1Promise;
    assert.equal(regenB1Res.status, 404);

    gateA1.resolve();
    const regenA1Res = await regenA1Promise;
    assert.equal(regenA1Res.status, 200);
    assert.equal(runtime.runner.byokActiveCount, 0);

    // 3) Reverse direction: User A starts BYOK create (held in planner) -> User A BYOK regen returns 429 BYOK_USER_CONCURRENCY_LIMIT
    holdNextPlan = true;
    const createAByokRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userA.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: byokA,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createAByokRes.status, 202);
    const createdAByok = (await createAByokRes.json()) as EpisodeSummary;
    await planStartedGate.promise;

    const regenAWhileCreating = await runtime.app.request(
      `/api/episodes/${epA1}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userA.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokA,
        },
        body: JSON.stringify({ text: "作成中は拒否されるはず。" }),
      },
    );
    assert.equal(regenAWhileCreating.status, 429);
    assert.equal(
      ((await regenAWhileCreating.json()) as { error: { code: string } }).error
        .code,
      "BYOK_USER_CONCURRENCY_LIMIT",
    );

    planHoldGate.resolve();
    await runtime.runner.waitForEpisode(createdAByok.id);
    assert.equal(runtime.runner.byokActiveCount, 0);

    // After release, User C BYOK regen succeeds cleanly (proving zero leaked slots)
    const regenCAfterRelease = await runtime.app.request(
      `/api/episodes/${epC1}/segments/0/regenerate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userC.plaintextCode}`,
          "content-type": "application/json",
          [BYOK_API_KEY_HEADER]: byokC,
        },
        body: JSON.stringify({ text: "解放後は正常に再生成できます。" }),
      },
    );
    assert.equal(regenCAfterRelease.status, 200);
    assert.equal(runtime.runner.byokActiveCount, 0);
  } finally {
    planHoldGate.resolve();
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("R3 & F3) redactPotentialApiKeys scrubs punctuation-suffixed AIza keys before regex, ScriptPlanner trims padded apiKeyOverride, and EpisodeRunner drops byokKeys immediately on execution start", async () => {
  const puncturedKey = "AIzaSy01234567890123456789.secretTail99";
  const paddedPuncturedKey = `  ${puncturedKey}  `;

  // Direct unit assertion on redactPotentialApiKeys
  const directRedacted = redactPotentialApiKeys(
    `Upstream rejected key ${puncturedKey} and also AIzaSyAnotherKey12345678901234`,
    puncturedKey,
  );
  assert.equal(directRedacted.includes(".secretTail99"), false);
  assert.equal(directRedacted.includes("secretTail99"), false);
  assert.equal(directRedacted.includes("AIzaSy"), false);
  assert.equal(
    directRedacted,
    "Upstream rejected key [REDACTED_API_KEY] and also [REDACTED_API_KEY]",
  );

  // Padded explicitSecret also redacts trimmed literal completely
  const paddedRedacted = redactPotentialApiKeys(
    `Denied ${puncturedKey}`,
    paddedPuncturedKey,
  );
  assert.equal(paddedRedacted, "Denied [REDACTED_API_KEY]");

  // ScriptPlanner trims apiKeyOverride before setting header AND redacting upstream errors
  let observedHeaderKey: string | null = null;
  const planner = new ScriptPlanner({
    apiKey: "",
    maxRetries: 0,
    fetchFn: async (_url, init) => {
      observedHeaderKey = new Headers(init?.headers).get("x-goog-api-key");
      return new Response(
        JSON.stringify({
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            message: `Invalid key ${puncturedKey}`,
          },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    },
  });

  await assert.rejects(
    () =>
      planner.plan({
        presetId: "yoshiyoshi_comfort",
        durationTargetMin: 1,
        apiKey: paddedPuncturedKey,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(".secretTail99"), false);
      assert.equal(err.message.includes("secretTail99"), false);
      assert.equal(err.message.includes(puncturedKey), false);
      assert.equal(err.message.includes("[REDACTED_API_KEY]"), true);
      return true;
    },
  );
  assert.equal(observedHeaderKey, puncturedKey);

  // F3: EpisodeRunner deletes byokKeys entry immediately upon popping for execution (before Stage 1 & Stage 3)
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-byok-f3-"));
  let keyCountDuringPlan = -1;
  let keyCountDuringMaster = -1;
  let runtimeRef: ReturnType<typeof createServerRuntime> | null = null;
  const fakeMaster = createFakeMaster();
  const runtime = createServerRuntime({
    dataDir: tmpDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_ALLOW_BYOK: "true",
    },
    scriptPlanner: {
      plan: async () => {
        keyCountDuringPlan = runtimeRef!.runner.byokKeyCount;
        return createFastPlan();
      },
    },
    ttsClient: {
      synthesizeSegment: async () => makeFakeSynthesizedSegment(),
    },
    ffmpegMaster: {
      masterWavToMp3: async (req) => {
        keyCountDuringMaster = runtimeRef!.runner.byokKeyCount;
        return fakeMaster.masterWavToMp3(req);
      },
    },
    ttlCleanupIntervalMs: null,
  });
  runtimeRef = runtime;

  try {
    const invite = runtime.repository.createInviteToken({ label: "F3User" });
    const res = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${invite.plaintextCode}`,
        "content-type": "application/json",
        [BYOK_API_KEY_HEADER]: puncturedKey,
      },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      }),
    });
    assert.equal(res.status, 202);
    const created = (await res.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(created.id);

    assert.equal(keyCountDuringPlan, 0);
    assert.equal(keyCountDuringMaster, 0);
    assert.equal(runtime.runner.byokKeyCount, 0);
  } finally {
    await runtime.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
