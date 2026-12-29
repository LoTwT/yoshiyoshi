import assert from "node:assert/strict";
import test from "node:test";
import {
  AMBIENTS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESETS,
  SLEEP_TIMER_OPTIONS,
  VOICES,
  isHealthResponse,
  isPresetsResponse,
} from "@yoshiyoshi/shared";
import { createApp, resolveServerConfig } from "./app.ts";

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

test("resolveServerConfig defaults to 127.0.0.1:8787 and ignores generic HOST/PORT", () => {
  const defaultCfg = resolveServerConfig({});
  assert.equal(defaultCfg.host, "127.0.0.1");
  assert.equal(defaultCfg.port, 8787);

  const ignoredGenericCfg = resolveServerConfig({
    HOST: "0.0.0.0",
    PORT: "9999",
  });
  assert.equal(ignoredGenericCfg.host, "127.0.0.1");
  assert.equal(ignoredGenericCfg.port, 8787);

  const explicitCfg = resolveServerConfig({
    YOSHI_HOST: "127.0.0.1",
    YOSHI_PORT: "18787",
  });
  assert.equal(explicitCfg.host, "127.0.0.1");
  assert.equal(explicitCfg.port, 18787);
});
