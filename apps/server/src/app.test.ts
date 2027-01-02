import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AMBIENTS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_MAP,
  SLEEP_TIMER_OPTIONS,
  TRIGGERS,
  TRIGGER_INTENSITIES,
  VOICES,
  isHealthResponse,
  isPresetsResponse,
  type EpisodeDetail,
  type EpisodeSummary,
  type ListEpisodesResponse,
} from "@yoshiyoshi/shared";
import { inspectSegmentAudio } from "./audio/binaural-dsp.ts";
import { AudioMixer } from "./audio/mixer.ts";
import { encodeFloat32WavBuffer } from "./audio/wav.ts";
import {
  AUDIO_CORS_EXPOSE_HEADERS,
  createApp,
  createServerRuntime,
  formatListenHostForUrl,
  isLoopbackHost,
  resolveServerConfig,
  verifyBearerTokenTimingSafe,
} from "./app.ts";
import { createCachedFfmpegProbe } from "./ffmpeg.ts";
import { createGracefulShutdown } from "./index.ts";
import type { SynthesizeSegmentResult } from "./gemini/index.ts";

function buildMockSegmentSynthesis(
  sampleRate = 24_000,
  durationSec = 1.2,
): SynthesizeSegmentResult {
  const frameCount = Math.round(sampleRate * durationSec);
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    // Smooth warm tone envelope suitable for fast real binaural DSP + 2-pass ffmpeg mastering
    const env = Math.sin((Math.PI * Math.min(i, frameCount - 1)) / frameCount);
    samples[i] =
      (Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.14 +
        Math.sin((2 * Math.PI * 330 * i) / sampleRate) * 0.06) *
      env;
  }
  const wavBuffer = encodeFloat32WavBuffer([samples], sampleRate);
  const pcmBuffer = wavBuffer.subarray(44);
  const parsedAudio = {
    sampleRate,
    channels: 1,
    bitsPerSample: 16 as const,
    frameCount,
    durationSec,
    pcmS16Le: pcmBuffer,
  };
  const inspection = inspectSegmentAudio(parsedAudio);

  return {
    extracted: {
      pcmBuffer,
      wavBuffer,
      mimeType: "audio/wav",
      container: "wav",
      sampleRate,
      numChannels: 1,
      bitsPerSample: 16,
      sampleCount: frameCount,
      durationSec,
      audioPartCount: 1,
      ignoredTextPartCount: 0,
      strippedTrailingMetadataBytes: 0,
      finishReason: "STOP",
      modelVersion: "gemini-3.8-flash-tts",
      responseId: "resp_mock",
    },
    parsedAudio,
    inspection,
    seed: 42,
    qaAttempts: 1,
  };
}

test("GET /api/health detects local ffmpeg and reads only standard GEMINI_API_KEY", async () => {
  const appWithFurifuriOnly = createApp({
    env: { FURIFURI_GEMINI_API_KEY: "should-not-be-read-directly" },
  });
  const res1 = await appWithFurifuriOnly.request("/api/health");
  assert.equal(res1.status, 200);
  const body1: unknown = await res1.json();
  assert.equal(isHealthResponse(body1), true);
  if (isHealthResponse(body1)) {
    assert.equal(body1.ok, true);
    assert.equal(body1.capabilities.ffmpeg.available, true);
    assert.ok(
      typeof body1.capabilities.ffmpeg.version === "string" &&
        body1.capabilities.ffmpeg.version.length > 0,
    );
    assert.equal(body1.capabilities.geminiApiKeyConfigured, false);
  }

  const appWithStandardKey = createApp({
    env: { GEMINI_API_KEY: "configured-test-placeholder" },
    ffmpegProbe: async () => ({ available: false, version: null }),
  });
  const res2 = await appWithStandardKey.request("/api/health");
  assert.equal(res2.status, 200);
  const body2: unknown = await res2.json();
  assert.equal(isHealthResponse(body2), true);
  if (isHealthResponse(body2)) {
    assert.equal(body2.ok, false);
    assert.equal(body2.capabilities.ffmpeg.available, false);
    assert.equal(body2.capabilities.geminiApiKeyConfigured, true);
  }
});

test("GET /api/presets returns complete shared catalog contract", async () => {
  const app = createApp({ env: {} });
  const res = await app.request("/api/presets");
  assert.equal(res.status, 200);
  const body: unknown = await res.json();
  assert.equal(isPresetsResponse(body), true);
  assert.deepEqual(body, {
    locale: DEFAULT_LOCALE,
    presets: PRESETS,
    voices: VOICES,
    ambients: AMBIENTS,
    triggers: TRIGGERS,
    triggerIntensities: TRIGGER_INTENSITIES,
    gainSteps: GAIN_STEPS,
    durationTiers: DURATION_TIERS,
    playbackModes: PLAYBACK_MODES,
    sleepTimerOptions: SLEEP_TIMER_OPTIONS,
  });
});

test("resolveServerConfig normalizes [::1], recognizes IPv4/IPv6 loopback variants, and fails closed in invite mode or on non-loopback hosts without >=32-char YOSHI_SIGNING_SECRET", () => {
  const defaultCfg = resolveServerConfig({});
  assert.equal(defaultCfg.host, "127.0.0.1");
  assert.equal(defaultCfg.port, 8787);
  assert.equal(defaultCfg.isLoopback, true);
  assert.equal(defaultCfg.authMode, "dev");
  assert.equal(defaultCfg.devToken, null);
  assert.equal(defaultCfg.signingSecret, null);
  assert.equal(defaultCfg.quotaTimezone, "Asia/Tokyo");
  assert.equal(defaultCfg.dailyGlobalMinutes, 60);

  const ignoredGenericCfg = resolveServerConfig({
    HOST: "0.0.0.0",
    PORT: "9999",
  });
  assert.equal(ignoredGenericCfg.host, "127.0.0.1");
  assert.equal(ignoredGenericCfg.port, 8787);

  for (const loopbackCandidate of [
    "localhost",
    "127.0.0.1",
    "127.0.0.2",
    "127.255.255.254",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "[0:0:0:0:0:0:0:1]",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "[::ffff:7f00:1]",
  ]) {
    assert.equal(
      isLoopbackHost(loopbackCandidate),
      true,
      `Expected loopback=true for ${loopbackCandidate}`,
    );
  }

  // Bracketed IPv6 must normalize to unbracketed address for @hono/node-server serve()
  const bracketedIpv6Cfg = resolveServerConfig({ YOSHI_HOST: "[::1]" });
  assert.equal(bracketedIpv6Cfg.host, "::1");
  assert.equal(bracketedIpv6Cfg.isLoopback, true);
  assert.equal(formatListenHostForUrl("::1"), "[::1]");
  assert.equal(formatListenHostForUrl("127.0.0.1"), "127.0.0.1");

  const validSigningSecret = "s".repeat(32);

  for (const nonLoopback of [
    "0.0.0.0",
    "::",
    "[::]",
    "::ffff:0.0.0.0",
    "[::ffff:0.0.0.0]",
    "192.168.1.15",
  ]) {
    assert.equal(
      isLoopbackHost(nonLoopback),
      false,
      `Expected loopback=false for ${nonLoopback}`,
    );
    assert.throws(
      () => resolveServerConfig({ YOSHI_HOST: nonLoopback }),
      /YOSHI_SIGNING_SECRET/,
    );
    assert.throws(
      () =>
        resolveServerConfig({
          YOSHI_HOST: nonLoopback,
          YOSHI_AUTH_MODE: "dev",
          YOSHI_SIGNING_SECRET: validSigningSecret,
        }),
      /strict invite mode/,
    );
  }

  assert.throws(
    () =>
      createApp({
        env: {
          YOSHI_AUTH_MODE: "invite",
          YOSHI_SIGNING_SECRET: "too-short-secret",
        },
      }),
    /YOSHI_SIGNING_SECRET/,
  );

  // Reject example placeholder `replace-with-*` secrets (case-insensitive) in strict invite / non-loopback mode
  for (const placeholderSecret of [
    "replace-with-at-least-32-random-characters-from-openssl-rand",
    "REPLACE-WITH-SOME-COPIED-EXAMPLE-SIGNING-SECRET-VALUE-1234",
  ]) {
    assert.throws(
      () =>
        resolveServerConfig({
          YOSHI_AUTH_MODE: "invite",
          YOSHI_SIGNING_SECRET: placeholderSecret,
        }),
      /replace-with-/i,
    );
    assert.throws(
      () =>
        resolveServerConfig({
          YOSHI_HOST: "0.0.0.0",
          YOSHI_SIGNING_SECRET: placeholderSecret,
        }),
      /replace-with-/i,
    );
  }

  const lanInviteCfg = resolveServerConfig({
    YOSHI_HOST: "0.0.0.0",
    YOSHI_PORT: "18787",
    YOSHI_SIGNING_SECRET: validSigningSecret,
    YOSHI_DAILY_GLOBAL_MINUTES: "120",
  });
  assert.equal(lanInviteCfg.host, "0.0.0.0");
  assert.equal(lanInviteCfg.port, 18787);
  assert.equal(lanInviteCfg.isLoopback, false);
  assert.equal(lanInviteCfg.authMode, "invite");
  assert.equal(lanInviteCfg.signingSecret, validSigningSecret);
  assert.equal(lanInviteCfg.dailyGlobalMinutes, 120);
});

test("CORS allows configured/dev origins, Range/If-Range/Authorization headers, and exposes audio headers", async () => {
  const app = createApp({
    env: {
      YOSHI_CORS_ORIGINS: "http://localhost:5173,https://app.yoshi.test",
    },
  });

  const preflight = await app.request("/api/audio/ep_test", {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:5173",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "Range, If-Range, Authorization",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("access-control-allow-origin"),
    "http://localhost:5173",
  );
  const allowHeaders =
    preflight.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
  assert.equal(allowHeaders.includes("range"), true);
  assert.equal(allowHeaders.includes("if-range"), true);
  assert.equal(allowHeaders.includes("authorization"), true);

  const blockedOriginRes = await app.request("/api/presets", {
    headers: { Origin: "https://untrusted.example.com" },
  });
  assert.equal(
    blockedOriginRes.headers.get("access-control-allow-origin"),
    null,
  );

  const allowedGet = await app.request("/api/presets", {
    headers: { Origin: "https://app.yoshi.test" },
  });
  assert.equal(
    allowedGet.headers.get("access-control-allow-origin"),
    "https://app.yoshi.test",
  );
  const exposed =
    allowedGet.headers.get("access-control-expose-headers") ?? "";
  for (const h of AUDIO_CORS_EXPOSE_HEADERS) {
    assert.equal(
      exposed.toLowerCase().includes(h.toLowerCase()),
      true,
      `Missing exposed header ${h} in ${exposed}`,
    );
  }
});

test("Loopback dev mode POST/DELETE enforce timing-safe Bearer YOSHI_DEV_TOKEN auth when configured (401 on missing/invalid token)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-auth-test-"));
  const runtime = createServerRuntime({
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_DEV_TOKEN: "correct-horse-battery-staple",
    },
    dataDir: tempDir,
    scriptPlanner: {
      plan: async () => ({
        title: "認証テスト",
        presetId: "yoshiyoshi_comfort",
        lockedStyle: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
        segments: [
          {
            index: 0,
            text: "おやすみなさい。",
            pauseAfterMs: 600,
            panStart: 0,
            panEnd: 0,
          },
        ],
        totalEffectiveJaChars: 8,
        totalPauseMs: 600,
        estimatedDurationSec: 2.7,
        trimmedExcessSegments: 0,
      }),
    },
    ttsClient: {
      synthesizeSegment: async () => buildMockSegmentSynthesis(),
    },
    ffmpegMaster: {
      masterWavToMp3: async (req) => {
        await copyFile(req.inputWavPath, req.outputMp3Path);
        const st = await stat(req.outputMp3Path);
        return {
          outputMp3Path: req.outputMp3Path,
          sizeBytes: st.size,
          pass1: {
            measuredI: -18,
            measuredTp: -3,
            measuredLra: 5,
            measuredThresh: -28,
            offset: 0,
            normalizationType: "linear",
          },
          pass2: null,
        };
      },
    },
  });

  try {
    const payload = JSON.stringify({
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });

    const missingAuth = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    assert.equal(missingAuth.status, 401);

    const wrongAuth = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: payload,
    });
    assert.equal(wrongAuth.status, 401);

    const validAuth = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        Authorization: "Bearer correct-horse-battery-staple",
      },
      body: payload,
    });
    assert.equal(validAuth.status, 202);
    const created = (await validAuth.json()) as EpisodeSummary;
    assert.equal("episode" in (created as unknown as Record<string, unknown>), false);
    await runtime.runner.waitForEpisode(created.id);

    const unauthDelete = await runtime.app.request(
      `/api/episodes/${created.id}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer wrong" },
      },
    );
    assert.equal(unauthDelete.status, 401);

    const authDelete = await runtime.app.request(
      `/api/episodes/${created.id}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer correct-horse-battery-staple" },
      },
    );
    assert.equal(authDelete.status, 200);
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Loopback tokenless write routes block cross-origin simple requests (403 FORBIDDEN_ORIGIN & 415 UNSUPPORTED_MEDIA_TYPE)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-csrf-guard-"));
  const runtime = createServerRuntime({
    env: {},
    dataDir: tempDir,
    scriptPlanner: {
      plan: async () => ({
        title: "CSRF防御テスト",
        presetId: "yoshiyoshi_comfort",
        lockedStyle: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
        segments: [
          {
            index: 0,
            text: "おやすみなさい。",
            pauseAfterMs: 600,
            panStart: 0,
            panEnd: 0,
          },
        ],
        totalEffectiveJaChars: 8,
        totalPauseMs: 600,
        estimatedDurationSec: 2.7,
        trimmedExcessSegments: 0,
      }),
    },
    ttsClient: {
      synthesizeSegment: async () => buildMockSegmentSynthesis(),
    },
    ffmpegMaster: {
      masterWavToMp3: async (req) => {
        await copyFile(req.inputWavPath, req.outputMp3Path);
        const st = await stat(req.outputMp3Path);
        return {
          outputMp3Path: req.outputMp3Path,
          sizeBytes: st.size,
          pass1: {
            measuredI: -18,
            measuredTp: -3,
            measuredLra: 5,
            measuredThresh: -28,
            offset: 0,
            normalizationType: "linear",
          },
          pass2: null,
        };
      },
    },
  });

  try {
    const payload = JSON.stringify({
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });

    // Cross-origin POST (e.g. malicious page fetch/form to 127.0.0.1:8787) -> 403 FORBIDDEN_ORIGIN
    for (const badOrigin of ["https://evil.example", "null"]) {
      const res = await runtime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          Origin: badOrigin,
          "content-type": "application/json",
        },
        body: payload,
      });
      assert.equal(res.status, 403);
      const errBody = (await res.json()) as { error: { code: string } };
      assert.equal(errBody.error.code, "FORBIDDEN_ORIGIN");
    }
    assert.equal(runtime.repository.listEpisodes().length, 0);

    // Simple-request Content-Type (text/plain or missing) -> 415 UNSUPPORTED_MEDIA_TYPE
    const textPlainPost = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Origin: "http://localhost:5173",
        "content-type": "text/plain;charset=UTF-8",
      },
      body: payload,
    });
    assert.equal(textPlainPost.status, 415);
    const mediaErr = (await textPlainPost.json()) as { error: { code: string } };
    assert.equal(mediaErr.error.code, "UNSUPPORTED_MEDIA_TYPE");

    const missingTypePost = await runtime.app.request("/api/episodes", {
      method: "POST",
      body: payload,
    });
    assert.equal(missingTypePost.status, 415);

    // Allowed dev origin + application/json; charset=utf-8 -> 202
    const okPost = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        Origin: "http://localhost:5173",
        "content-type": "application/json; charset=utf-8",
      },
      body: payload,
    });
    assert.equal(okPost.status, 202);
    const created = (await okPost.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(created.id);

    // Cross-origin DELETE -> 403 FORBIDDEN_ORIGIN (must leave episode intact)
    const crossDelete = await runtime.app.request(
      `/api/episodes/${created.id}`,
      {
        method: "DELETE",
        headers: { Origin: "https://attacker.test" },
      },
    );
    assert.equal(crossDelete.status, 403);
    assert.notEqual(runtime.repository.getEpisodeRecord(created.id), null);

    // Allowed origin DELETE -> 200
    const validDelete = await runtime.app.request(
      `/api/episodes/${created.id}`,
      {
        method: "DELETE",
        headers: { Origin: "http://localhost:5173" },
      },
    );
    assert.equal(validDelete.status, 200);
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Full Phase 1 HTTP flow: POST -> poll ready -> HEAD/206/416 Range -> /ambient -> /mix (download=1) -> DELETE cascade", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-api-e2e-"));

  try {
    const ambientDir = path.join(tempDir, "ambient");
    await mkdir(ambientDir, { recursive: true });

    let releaseSynthesisGate!: () => void;
    const synthesisGate = new Promise<void>((resolve) => {
      releaseSynthesisGate = resolve;
    });

    const runtime = createServerRuntime({
      env: {},
      dataDir: tempDir,
      ambientDir,
      scriptPlanner: {
        plan: async () => ({
          title: "雨の夜の頭なでなで",
          presetId: "yoshiyoshi_comfort",
          lockedStyle: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
          segments: [
            {
              index: 0,
              text: "きょうもいちにち、おつかれさまでした。<breath>",
              pauseAfterMs: 500,
              panStart: 0,
              panEnd: -0.45,
            },
            {
              index: 1,
              text: "よしよし、ゆっくりめをとじてやすんでね。",
              pauseAfterMs: 600,
              panStart: 0.45,
              panEnd: 0,
            },
          ],
          totalEffectiveJaChars: 42,
          totalPauseMs: 1100,
          estimatedDurationSec: 12.0,
          trimmedExcessSegments: 0,
        }),
      },
      ttsClient: {
        synthesizeSegment: async (input) => {
          if (input.segmentIndex === 0) {
            await synthesisGate;
          }
          return buildMockSegmentSynthesis(24_000, 1.1);
        },
      },
    });

    try {
      // 1. POST /api/episodes -> 202 queued
      const createRes = await runtime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Origin: "http://127.0.0.1:5173",
        },
        body: JSON.stringify({
          presetId: "yoshiyoshi_comfort",
          voice: "Achernar",
          durationTargetMin: 1,
          playbackMode: "headphones",
          customHint: "テスト",
        }),
      });
      assert.equal(createRes.status, 202);
      assert.equal(
        createRes.headers.get("access-control-allow-origin"),
        "http://127.0.0.1:5173",
      );
      const createdBody = (await createRes.json()) as EpisodeSummary;
      const episodeId = createdBody.id;
      assert.ok(episodeId.startsWith("ep_"));

      // 2. While job is in-progress, DELETE must reject with 409 Conflict
      const inProgressDel = await runtime.app.request(
        `/api/episodes/${episodeId}`,
        { method: "DELETE" },
      );
      assert.equal(inProgressDel.status, 409);

      // Release synthesis gate and poll GET /api/episodes/:id until ready
      releaseSynthesisGate();

      let detail: EpisodeDetail | null = null;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const pollRes = await runtime.app.request(`/api/episodes/${episodeId}`);
        assert.equal(pollRes.status, 200);
        detail = (await pollRes.json()) as EpisodeDetail;
        if (detail.status === "ready" || detail.status === "failed") {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.ok(detail !== null);
      assert.equal(detail.status, "ready", `Unexpected errorCode=${String(detail.errorCode)}`);
      assert.equal(detail.title, "雨の夜の頭なでなで");
      assert.equal(detail.progressDone, 2);
      assert.equal(detail.progressTotal, 2);
      assert.ok(
        detail.audioUrl !== null &&
          detail.audioUrl.startsWith(`/api/audio/${episodeId}?exp=`) &&
          detail.audioUrl.includes("&sig="),
      );
      const signedAudioUrl = detail.audioUrl!;
      assert.ok((detail.durationActualSec ?? 0) > 2.0);
      assert.equal(detail.segments?.length, 2);
      // Cross-ear jump |-0.45 -> +0.45| = 0.90 > 0.6 => binaural pipeline ran cleanly

      // Verify temporary WAV directory was cleaned up in finally
      const tmpItems = await readdir(path.join(tempDir, "tmp")).catch(
        () => [] as string[],
      );
      assert.deepEqual(tmpItems, []);

      // Verify GET /api/episodes lists our episode
      const listRes = await runtime.app.request("/api/episodes");
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as ListEpisodesResponse;
      assert.equal(listBody.episodes.length, 1);
      assert.equal(listBody.episodes[0]?.id, episodeId);

      // Unsigned request to private audio must be rejected with 403
      assert.equal(
        (await runtime.app.request(`/api/audio/${episodeId}`)).status,
        403,
      );

      // 3. HEAD & GET signed /api/audio/:id (200, 206 Range bytes=0-1, 416 invalid Range)
      const headRes = await runtime.app.request(signedAudioUrl, {
        method: "HEAD",
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("accept-ranges"), "bytes");
      assert.equal(headRes.headers.get("content-type"), "audio/mpeg");
      const totalBytes = Number(headRes.headers.get("content-length"));
      assert.ok(Number.isInteger(totalBytes) && totalBytes > 1000);
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      const headRangeRes = await runtime.app.request(
        signedAudioUrl,
        {
          method: "HEAD",
          headers: { Range: "bytes=0-1" },
        },
      );
      assert.equal(headRangeRes.status, 206);
      assert.equal(headRangeRes.headers.get("content-length"), "2");
      assert.equal(
        headRangeRes.headers.get("content-range"),
        `bytes 0-1/${totalBytes}`,
      );

      const getRangeRes = await runtime.app.request(signedAudioUrl, {
        method: "GET",
        headers: { Range: "bytes=0-1" },
      });
      assert.equal(getRangeRes.status, 206);
      assert.equal(getRangeRes.headers.get("accept-ranges"), "bytes");
      assert.equal(getRangeRes.headers.get("content-type"), "audio/mpeg");
      assert.equal(getRangeRes.headers.get("content-length"), "2");
      assert.equal(
        getRangeRes.headers.get("content-range"),
        `bytes 0-1/${totalBytes}`,
      );
      const firstTwoBytes = new Uint8Array(await getRangeRes.arrayBuffer());
      assert.equal(firstTwoBytes.byteLength, 2);

      const fullAudioRes = await runtime.app.request(signedAudioUrl);
      assert.equal(fullAudioRes.status, 200);
      const fullAudioBytes = new Uint8Array(await fullAudioRes.arrayBuffer());
      assert.equal(fullAudioBytes.byteLength, totalBytes);
      assert.deepEqual(firstTwoBytes, fullAudioBytes.subarray(0, 2));

      // Valid suffix range (bytes=-10) and open-ended range (bytes=10-)
      const suffixRangeRes = await runtime.app.request(
        signedAudioUrl,
        { headers: { Range: "bytes=-10" } },
      );
      assert.equal(suffixRangeRes.status, 206);
      assert.equal(suffixRangeRes.headers.get("content-length"), "10");
      assert.equal(
        suffixRangeRes.headers.get("content-range"),
        `bytes ${totalBytes - 10}-${totalBytes - 1}/${totalBytes}`,
      );
      assert.deepEqual(
        new Uint8Array(await suffixRangeRes.arrayBuffer()),
        fullAudioBytes.subarray(totalBytes - 10),
      );

      const openRangeRes = await runtime.app.request(
        signedAudioUrl,
        { headers: { Range: "bytes=10-" } },
      );
      assert.equal(openRangeRes.status, 206);
      assert.equal(
        openRangeRes.headers.get("content-length"),
        String(totalBytes - 10),
      );
      assert.equal(
        openRangeRes.headers.get("content-range"),
        `bytes 10-${totalBytes - 1}/${totalBytes}`,
      );
      assert.deepEqual(
        new Uint8Array(await openRangeRes.arrayBuffer()),
        fullAudioBytes.subarray(10),
      );

      for (const badRange of [
        `bytes=${totalBytes}-${totalBytes + 10}`,
        "bytes=50-10",
        "bytes=-0",
        "items=0-1",
        "bytes=0-1,4-5",
      ]) {
        const invalidRangeRes = await runtime.app.request(
          signedAudioUrl,
          { headers: { Range: badRange } },
        );
        assert.equal(invalidRangeRes.status, 416, `Expected 416 for ${badRange}`);
        assert.equal(
          invalidRangeRes.headers.get("content-range"),
          `bytes */${totalBytes}`,
        );
      }

      // 4. Seed ambient fixture (copy valid mastered MP3 as rain.mp3) and test /api/ambient/:id
      const voiceMp3Path = runtime.audioStore.resolveFilePath(
        `${episodeId}.mp3`,
      );
      const rainMp3Path = path.join(ambientDir, "rain.mp3");
      await copyFile(voiceMp3Path, rainMp3Path);

      const badAmbientRes = await runtime.app.request("/api/ambient/none");
      assert.equal(badAmbientRes.status, 400);

      const ambientRangeRes = await runtime.app.request("/api/ambient/rain", {
        headers: { Range: "bytes=0-3" },
      });
      assert.equal(ambientRangeRes.status, 206);
      assert.equal(ambientRangeRes.headers.get("content-length"), "4");
      assert.equal(
        ambientRangeRes.headers
          .get("cache-control")
          ?.includes("immutable"),
        true,
      );
      assert.equal((await ambientRangeRes.arrayBuffer()).byteLength, 4);

      // 5. /api/episodes/:id/mix whitelist validation, signed URL issuance, LRU cache hit, Range, and download=1 Content-Disposition
      const badMixGain = await runtime.app.request(
        `/api/episodes/${episodeId}/mix?ambient=rain&gainStep=35`,
      );
      assert.equal(badMixGain.status, 400);

      // Unsigned private mix request must be rejected with 403
      assert.equal(
        (
          await runtime.app.request(
            `/api/episodes/${episodeId}/mix?ambient=rain&gainStep=40&download=1`,
          )
        ).status,
        403,
      );

      const signedDownloadUrlRes = await runtime.app.request(
        `/api/episodes/${episodeId}/mix-url?ambient=rain&gainStep=40&download=1`,
      );
      assert.equal(signedDownloadUrlRes.status, 200);
      const { url: signedMixDownloadUrl } =
        (await signedDownloadUrlRes.json()) as { url: string };

      const mixDownloadRes = await runtime.app.request(signedMixDownloadUrl);
      assert.equal(mixDownloadRes.status, 200);
      assert.equal(mixDownloadRes.headers.get("content-type"), "audio/mpeg");
      assert.equal(
        mixDownloadRes.headers.get("content-disposition"),
        `attachment; filename="yoshiyoshi-${episodeId}.mp3"`,
      );
      const mixedBytes = new Uint8Array(await mixDownloadRes.arrayBuffer());
      assert.ok(mixedBytes.byteLength > 1000);
      assert.equal(runtime.mixer.getCacheStats().entryCount, 1);

      const signedStreamUrlRes = await runtime.app.request(
        `/api/episodes/${episodeId}/mix-url?ambient=rain&gainStep=40&download=0`,
      );
      assert.equal(signedStreamUrlRes.status, 200);
      const { url: signedMixStreamUrl } =
        (await signedStreamUrlRes.json()) as { url: string };

      const mixRangeRes = await runtime.app.request(signedMixStreamUrl, {
        headers: { Range: "bytes=0-1" },
      });
      assert.equal(mixRangeRes.status, 206);
      assert.equal(mixRangeRes.headers.get("content-disposition"), null);
      assert.equal(
        mixRangeRes.headers.get("content-range"),
        `bytes 0-1/${mixedBytes.byteLength}`,
      );
      assert.deepEqual(
        new Uint8Array(await mixRangeRes.arrayBuffer()),
        mixedBytes.subarray(0, 2),
      );

      // 6. DELETE /api/episodes/:id cascades DB row + primary voice MP3 + mixer LRU cache
      const delRes = await runtime.app.request(`/api/episodes/${episodeId}`, {
        method: "DELETE",
      });
      assert.equal(delRes.status, 200);

      assert.equal(
        (await runtime.app.request(`/api/episodes/${episodeId}`)).status,
        404,
      );
      assert.equal(
        (await runtime.app.request(`/api/audio/${episodeId}`)).status,
        404,
      );
      assert.equal(await runtime.audioStore.stat(`${episodeId}.mp3`), null);
      assert.equal(runtime.mixer.getCacheStats().entryCount, 0);
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Concurrent DELETE during in-flight /mix render aborts and leaves zero resurrected files in mix-cache", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-mix-del-race-"));

  try {
    const ambientDir = path.join(tempDir, "ambient");
    const mixCacheDir = path.join(tempDir, "mix-cache");
    const episodesDir = path.join(tempDir, "episodes");
    await mkdir(ambientDir, { recursive: true });
    await mkdir(episodesDir, { recursive: true });
    await writeFile(path.join(ambientDir, "rain.mp3"), Buffer.alloc(2048, 0x55));

    let notifyRenderStarted!: () => void;
    const renderStarted = new Promise<void>((resolve) => {
      notifyRenderStarted = resolve;
    });
    let releaseRenderFinish!: () => void;
    const allowRenderFinish = new Promise<void>((resolve) => {
      releaseRenderFinish = resolve;
    });

    const controlledMixer = new AudioMixer({
      cacheDir: mixCacheDir,
      ambientDir,
      renderMix: async (job) => {
        notifyRenderStarted();
        // Wait until DELETE triggers invalidateEpisode (or test releases gate), then write temp file
        // to simulate ffmpeg finishing its last chunk right as abort fires.
        await Promise.race([
          allowRenderFinish,
          new Promise<void>((resolve) => {
            if (job.signal?.aborted) {
              resolve();
              return;
            }
            job.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        ]);
        await writeFile(job.outputTempMp3Path, Buffer.alloc(4096, 0x7a));
      },
    });

    const runtime = createServerRuntime({
      env: {},
      dataDir: tempDir,
      ambientDir,
      mixer: controlledMixer,
    });

    try {
      const created = runtime.repository.createEpisode({
        id: "ep_race_delete_01",
        ownerId: "dev:local",
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
      });
      const voiceFile = runtime.audioStore.resolveFilePath(
        `${created.id}.mp3`,
      );
      await writeFile(voiceFile, Buffer.alloc(4096, 0x42));
      runtime.repository.markReady({
        id: created.id,
        audioKey: `${created.id}.mp3`,
        durationActualSec: 12.5,
      });

      const mixUrlRes = await runtime.app.request(
        `/api/episodes/${created.id}/mix-url?ambient=rain&gainStep=40&download=0`,
      );
      assert.equal(mixUrlRes.status, 200);
      const { url: signedMixUrl } = (await mixUrlRes.json()) as { url: string };

      // Start GET /mix and wait until renderMix is actively running in flight
      const inFlightMixReq = runtime.app.request(signedMixUrl);
      await renderStarted;

      // Issue concurrent DELETE /api/episodes/:id while /mix render is still in flight
      const deleteReq = runtime.app.request(`/api/episodes/${created.id}`, {
        method: "DELETE",
      });
      releaseRenderFinish();

      const [mixRes, delRes] = await Promise.all([inFlightMixReq, deleteReq]);
      assert.equal(delRes.status, 200);
      assert.equal(mixRes.status !== 200, true);

      // Verify zero resurrected or temporary files remain in mix-cache and index is empty
      const remainingCacheFiles = await readdir(mixCacheDir).catch(
        () => [] as string[],
      );
      assert.deepEqual(remainingCacheFiles, []);
      assert.equal(controlledMixer.getCacheStats().entryCount, 0);
      assert.equal(controlledMixer.getCacheStats().totalBytes, 0);
      assert.equal(runtime.repository.getEpisodeRecord(created.id), null);
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Cleanup regressions: .env.example empty secret, /api/health 30s single-flight cache, POST /mix-url 415 check, dataDir DB precedence, probe.ts import guard, and graceful shutdown", async () => {
  // 1) `.env.example` leaves `YOSHI_SIGNING_SECRET=` empty and documents `openssl rand -base64 32`
  const envExamplePath = new URL("../../../.env.example", import.meta.url);
  const envExampleText = await readFile(envExamplePath, "utf8");
  assert.match(envExampleText, /^YOSHI_SIGNING_SECRET=$/m);
  assert.match(envExampleText, /openssl rand -base64 32/);

  // 2) `verifyBearerTokenTimingSafe` defensive early return when `expectedToken` is empty
  assert.equal(verifyBearerTokenTimingSafe("Bearer some-token", ""), false);
  assert.equal(verifyBearerTokenTimingSafe("Bearer ", ""), false);

  // 3) `createCachedFfmpegProbe` & `/api/health` 30s TTL cache + concurrent single-flight coalescing
  let fakeClockMs = 1_000_000;
  let underlyingProbeCalls = 0;
  const cachedProbe = createCachedFfmpegProbe({
    ttlMs: 30_000,
    now: () => fakeClockMs,
    probe: async () => {
      underlyingProbeCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { available: true, version: `9.1-run-${underlyingProbeCalls}` };
    },
  });

  const healthApp = createApp({
    env: {},
    now: () => fakeClockMs,
    ffmpegProbe: cachedProbe,
  });

  const burstResponses = await Promise.all(
    Array.from({ length: 6 }, () => healthApp.request("/api/health")),
  );
  assert.equal(underlyingProbeCalls, 1);
  for (const res of burstResponses) {
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      capabilities: { ffmpeg: { version: string } };
    };
    assert.equal(body.capabilities.ffmpeg.version, "9.1-run-1");
  }

  // Within 30s TTL -> zero additional probe calls
  fakeClockMs += 29_999;
  const cachedRes = await healthApp.request("/api/health");
  assert.equal(cachedRes.status, 200);
  assert.equal(underlyingProbeCalls, 1);

  // Past 30s TTL -> triggers fresh probe once
  fakeClockMs += 2;
  const refreshedRes = await healthApp.request("/api/health");
  const refreshedBody = (await refreshedRes.json()) as {
    capabilities: { ffmpeg: { version: string } };
  };
  assert.equal(underlyingProbeCalls, 2);
  assert.equal(refreshedBody.capabilities.ffmpeg.version, "9.1-run-2");

  // 4) `options.dataDir` (without `options.dbPath`) takes precedence over host `env.YOSHI_DB_PATH`,
  //    and `POST /api/episodes/:id/mix-url` enforces `Content-Type: application/json` (415)
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-cleanup-app-"));
  const explicitDataDir = path.join(tempDir, "isolated-data");
  const unwantedEnvDbPath = path.join(tempDir, "host-override", "wrong.sqlite");

  const runtime = createServerRuntime({
    env: {
      YOSHI_DB_PATH: unwantedEnvDbPath,
    },
    dataDir: explicitDataDir,
    ttlCleanupIntervalMs: null,
  });

  try {
    assert.equal(
      runtime.repository.dbPath,
      path.join(explicitDataDir, "yoshiyoshi.sqlite"),
    );
    await assert.rejects(
      () => stat(unwantedEnvDbPath),
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );

    const ep = runtime.repository.createEpisode({
      id: "ep_mixurl_ct_01",
      ownerId: "dev:local",
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    runtime.repository.markReady({
      id: ep.id,
      audioKey: `${ep.id}.mp3`,
      durationActualSec: 30,
    });

    // POST /mix-url with query params + non-JSON Content-Type -> 415 UNSUPPORTED_MEDIA_TYPE
    const badCtWithQuery = await runtime.app.request(
      `/api/episodes/${ep.id}/mix-url?ambient=rain&gainStep=40`,
      {
        method: "POST",
        headers: { "content-type": "text/plain" },
      },
    );
    assert.equal(badCtWithQuery.status, 415);
    assert.equal(
      ((await badCtWithQuery.json()) as { error: { code: string } }).error.code,
      "UNSUPPORTED_MEDIA_TYPE",
    );

    // POST /mix-url with query params + non-empty body without application/json -> 415
    const rawReqWithoutCt = new Request(
      `http://localhost/api/episodes/${ep.id}/mix-url?ambient=rain&gainStep=40`,
      {
        method: "POST",
        body: new Uint8Array([0x7b, 0x7d]), // `{}` without Content-Type header
      },
    );
    rawReqWithoutCt.headers.delete("content-type");
    const nonEmptyNoCtRes = await runtime.app.request(rawReqWithoutCt);
    assert.equal(nonEmptyNoCtRes.status, 415);

    // POST /mix-url with query params, NO Content-Type, and empty body -> 200 OK
    const emptyQueryPost = await runtime.app.request(
      `/api/episodes/${ep.id}/mix-url?ambient=rain&gainStep=40`,
      { method: "POST" },
    );
    assert.equal(emptyQueryPost.status, 200);

    // POST /mix-url with `Content-Type: application/json` and JSON body -> 200 OK
    const jsonBodyPost = await runtime.app.request(
      `/api/episodes/${ep.id}/mix-url`,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ ambient: "rain", gainStep: 40, download: 1 }),
      },
    );
    assert.equal(jsonBodyPost.status, 200);
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }

  // 5) Importing `./gemini/probe.ts` under `if (import.meta.main)` guard does NOT execute `main()`
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    await import("./gemini/probe.ts");
  } finally {
    if (prevKey !== undefined) {
      process.env.GEMINI_API_KEY = prevKey;
    }
  }
  const tsconfigBuild = JSON.parse(
    await readFile(
      new URL("../tsconfig.build.json", import.meta.url),
      "utf8",
    ),
  ) as { exclude?: string[] };
  assert.equal(tsconfigBuild.exclude?.includes("src/gemini/probe.ts"), true);

  // 6) `createGracefulShutdown` runs `runtime.close()` in parallel with `server.close()`,
  //    forces `server.closeAllConnections()` on hung audio streams after timeout, and exits once
  const events: string[] = [];
  let pendingCloseCallback: (() => void) | null = null;
  let exitCodes: number[] = [];

  const shutdown = createGracefulShutdown({
    forceCloseTimeoutMs: 35,
    runtime: {
      close: async () => {
        events.push("runtime.close:start");
        await new Promise((r) => setTimeout(r, 10));
        events.push("runtime.close:done");
      },
    },
    server: {
      close: (cb) => {
        events.push("server.close:start");
        // Simulate an open audio Range stream preventing server.close() from completing on its own
        pendingCloseCallback = cb ?? null;
      },
      closeAllConnections: () => {
        events.push("server.closeAllConnections");
        pendingCloseCallback?.();
      },
    },
    onExit: (code) => {
      exitCodes.push(code);
    },
  });

  // Trigger twice concurrently (SIGINT + SIGTERM) to verify idempotency
  await Promise.all([shutdown(), shutdown()]);

  assert.equal(events.includes("runtime.close:start"), true);
  assert.equal(events.includes("server.close:start"), true);
  // runtime.close() MUST complete before the 35ms force-close timeout fires!
  assert.ok(
    events.indexOf("runtime.close:done") <
      events.indexOf("server.closeAllConnections"),
    `Expected parallel runtime.close() before force-close timeout, got order: ${events.join(" -> ")}`,
  );
  assert.deepEqual(exitCodes, [0]);
});

test("createGracefulShutdown skips force-close timer registration when server.close completes synchronously", async () => {
  const scheduledTimeouts: number[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  let closeAllCalled = false;
  const exitCodes: number[] = [];

  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    scheduledTimeouts.push(ms ?? 0);
    return originalSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;

  try {
    const shutdown = createGracefulShutdown({
      forceCloseTimeoutMs: 4321,
      runtime: {
        close: () => Promise.resolve(),
      },
      server: {
        close: (cb) => {
          cb?.();
        },
        closeAllConnections: () => {
          closeAllCalled = true;
        },
      },
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    await shutdown();
    assert.equal(closeAllCalled, false);
    assert.equal(
      scheduledTimeouts.includes(4321),
      false,
      `Expected no 4321ms force-close timer when server.close() settles synchronously, got timeouts=${JSON.stringify(scheduledTimeouts)}`,
    );
    assert.deepEqual(exitCodes, [0]);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("GET /api/presets exposes triggers catalog and POST /api/episodes wires triggerIntensity through EpisodeRunner", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-api-triggers-"));
  let capturedPlanTriggerIntensity: string | undefined;

  const runtime = createServerRuntime({
    dataDir: tempDir,
    env: {
      YOSHI_HOST: "127.0.0.1",
      YOSHI_AUTH_MODE: "dev",
    },
    scriptPlanner: {
      async plan(input) {
        capturedPlanTriggerIntensity = input.triggerIntensity;
        return {
          title: "トリガー連携テスト",
          presetId: input.presetId,
          lockedStyle: "whisper",
          triggerIntensity: input.triggerIntensity ?? "off",
          segments: [
            {
              index: 0,
              text: "ゆっくりおやすみなさい。",
              pauseAfterMs: 600,
              panStart: -0.3,
              panEnd: 0.3,
              ...(input.triggerIntensity && input.triggerIntensity !== "off"
                ? {
                    triggers: [
                      {
                        triggerId: "soft_tapping" as const,
                        offsetMs: 200,
                        panStart: -0.7,
                        panEnd: -0.4,
                        gainDb: -14,
                      },
                    ],
                  }
                : {}),
            },
          ],
          totalEffectiveJaChars: 12,
          totalPauseMs: 600,
          estimatedDurationSec: 4,
          trimmedExcessSegments: 0,
        };
      },
    },
    ttsClient: {
      synthesizeSegment: async () => buildMockSegmentSynthesis(),
    },
    ffmpegMaster: {
      async masterWavToMp3(req) {
        const raw = await readFile(req.inputWavPath);
        await writeFile(req.outputMp3Path, raw);
        return {
          outputMp3Path: req.outputMp3Path,
          sizeBytes: raw.byteLength,
          pass1: {
            measuredI: -18,
            measuredTp: -2,
            measuredLra: 7,
            measuredThresh: -28,
            offset: 0,
            normalizationType: "linear",
          },
          pass2: null,
        };
      },
    },
  });

  try {
    // 1) GET /api/presets includes 4 triggers and 3 triggerIntensities
    const presetsRes = await runtime.app.request("/api/presets");
    assert.equal(presetsRes.status, 200);
    const presetsJson = (await presetsRes.json()) as {
      triggers?: Array<{ id: string }>;
      triggerIntensities?: string[];
    };
    assert.equal(presetsJson.triggers?.length, 4);
    assert.deepEqual(presetsJson.triggerIntensities, [
      "off",
      "subtle",
      "medium",
    ]);

    // 2) Invalid triggerIntensity rejected with 400
    const badRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
        triggerIntensity: "ultra",
      }),
    });
    assert.equal(badRes.status, 400);

    // 3) Valid triggerIntensity ("subtle") flows into ScriptPlanner and EpisodeDetail (even if trigger WAV is missing -> graceful skip)
    const createRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
        triggerIntensity: "subtle",
      }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as {
      id: string;
      triggerIntensity?: string;
    };
    assert.equal(created.triggerIntensity, "subtle");

    await runtime.runner.waitForEpisode(created.id);
    assert.equal(capturedPlanTriggerIntensity, "subtle");

    const detailRes = await runtime.app.request(`/api/episodes/${created.id}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as {
      status: string;
      triggerIntensity?: string;
      segments?: Array<{ triggers?: Array<{ triggerId: string }> }>;
    };
    assert.equal(detail.status, "ready");
    assert.equal(detail.triggerIntensity, "subtle");
    assert.equal(detail.segments?.[0]?.triggers?.[0]?.triggerId, "soft_tapping");
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
