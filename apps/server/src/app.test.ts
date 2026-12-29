import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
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
  VOICES,
  isHealthResponse,
  isPresetsResponse,
  type EpisodeDetail,
  type EpisodeSummary,
  type ListEpisodesResponse,
} from "@yoshiyoshi/shared";
import { inspectSegmentAudio } from "./audio/binaural-dsp.ts";
import { encodeFloat32WavBuffer } from "./audio/wav.ts";
import {
  AUDIO_CORS_EXPOSE_HEADERS,
  createApp,
  createServerRuntime,
  resolveServerConfig,
} from "./app.ts";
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
    gainSteps: GAIN_STEPS,
    durationTiers: DURATION_TIERS,
    playbackModes: PLAYBACK_MODES,
    sleepTimerOptions: SLEEP_TIMER_OPTIONS,
  });
});

test("resolveServerConfig defaults to 127.0.0.1:8787 and fails closed on non-loopback host without YOSHI_DEV_TOKEN", () => {
  const defaultCfg = resolveServerConfig({});
  assert.equal(defaultCfg.host, "127.0.0.1");
  assert.equal(defaultCfg.port, 8787);
  assert.equal(defaultCfg.isLoopback, true);
  assert.equal(defaultCfg.devToken, null);

  const ignoredGenericCfg = resolveServerConfig({
    HOST: "0.0.0.0",
    PORT: "9999",
  });
  assert.equal(ignoredGenericCfg.host, "127.0.0.1");
  assert.equal(ignoredGenericCfg.port, 8787);

  assert.throws(
    () => resolveServerConfig({ YOSHI_HOST: "0.0.0.0" }),
    /YOSHI_DEV_TOKEN/,
  );
  assert.throws(
    () =>
      createApp({
        env: { YOSHI_HOST: "192.168.1.15", YOSHI_DEV_TOKEN: "   " },
      }),
    /YOSHI_DEV_TOKEN/,
  );

  const lanWithToken = resolveServerConfig({
    YOSHI_HOST: "0.0.0.0",
    YOSHI_PORT: "18787",
    YOSHI_DEV_TOKEN: "lan-dev-secret-token",
  });
  assert.equal(lanWithToken.host, "0.0.0.0");
  assert.equal(lanWithToken.port, 18787);
  assert.equal(lanWithToken.isLoopback, false);
  assert.equal(lanWithToken.devToken, "lan-dev-secret-token");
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

test("POST/DELETE enforce timing-safe Bearer YOSHI_DEV_TOKEN auth (401 on missing/invalid token)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-auth-test-"));
  const runtime = createServerRuntime({
    env: {
      YOSHI_HOST: "0.0.0.0",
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
        "content-type": "application/json",
        Authorization: "Bearer correct-horse-battery-staple",
      },
      body: payload,
    });
    assert.equal(validAuth.status, 202);
    const created = (await validAuth.json()) as { episode: EpisodeSummary };
    await runtime.runner.waitForEpisode(created.episode.id);

    const unauthDelete = await runtime.app.request(
      `/api/episodes/${created.episode.id}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer wrong" },
      },
    );
    assert.equal(unauthDelete.status, 401);

    const authDelete = await runtime.app.request(
      `/api/episodes/${created.episode.id}`,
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
      const createdBody = (await createRes.json()) as {
        episode: EpisodeSummary;
      };
      const episodeId = createdBody.episode.id;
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
      assert.equal(detail.audioUrl, `/api/audio/${episodeId}`);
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

      // 3. HEAD & GET /api/audio/:id (200, 206 Range bytes=0-1, 416 invalid Range)
      const headRes = await runtime.app.request(`/api/audio/${episodeId}`, {
        method: "HEAD",
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("accept-ranges"), "bytes");
      assert.equal(headRes.headers.get("content-type"), "audio/mpeg");
      const totalBytes = Number(headRes.headers.get("content-length"));
      assert.ok(Number.isInteger(totalBytes) && totalBytes > 1000);
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      const headRangeRes = await runtime.app.request(
        `/api/audio/${episodeId}`,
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

      const getRangeRes = await runtime.app.request(`/api/audio/${episodeId}`, {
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

      const fullAudioRes = await runtime.app.request(`/api/audio/${episodeId}`);
      assert.equal(fullAudioRes.status, 200);
      const fullAudioBytes = new Uint8Array(await fullAudioRes.arrayBuffer());
      assert.equal(fullAudioBytes.byteLength, totalBytes);
      assert.deepEqual(firstTwoBytes, fullAudioBytes.subarray(0, 2));

      for (const badRange of [
        `bytes=${totalBytes}-${totalBytes + 10}`,
        "bytes=50-10",
        "bytes=-0",
        "items=0-1",
        "bytes=0-1,4-5",
      ]) {
        const invalidRangeRes = await runtime.app.request(
          `/api/audio/${episodeId}`,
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

      // 5. /api/episodes/:id/mix whitelist validation, LRU cache hit, Range, and download=1 Content-Disposition
      const badMixGain = await runtime.app.request(
        `/api/episodes/${episodeId}/mix?ambient=rain&gainStep=35`,
      );
      assert.equal(badMixGain.status, 400);

      const mixDownloadRes = await runtime.app.request(
        `/api/episodes/${episodeId}/mix?ambient=rain&gainStep=40&download=1`,
      );
      assert.equal(mixDownloadRes.status, 200);
      assert.equal(mixDownloadRes.headers.get("content-type"), "audio/mpeg");
      assert.equal(
        mixDownloadRes.headers.get("content-disposition"),
        `attachment; filename="yoshiyoshi-${episodeId}.mp3"`,
      );
      const mixedBytes = new Uint8Array(await mixDownloadRes.arrayBuffer());
      assert.ok(mixedBytes.byteLength > 1000);
      assert.equal(runtime.mixer.getCacheStats().entryCount, 1);

      const mixRangeRes = await runtime.app.request(
        `/api/episodes/${episodeId}/mix?ambient=rain&gainStep=40`,
        { headers: { Range: "bytes=0-1" } },
      );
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
