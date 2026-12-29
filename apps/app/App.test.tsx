import {
  AMBIENTS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  MAX_CUSTOM_HINT_CHARS,
  PLAYBACK_MODES,
  PRESETS,
  SLEEP_TIMER_OPTIONS,
  VOICES,
  type EpisodeDetail,
  type EpisodeSummary,
  type HealthResponse,
  type PresetsResponse,
} from "@yoshiyoshi/shared";
import { expect, open, test, type StubRequest, type StubResponse } from "nsh/test";
import { PREFERENCES_STORAGE_KEY } from "./src/preferences";

const HEALTH_STUB: HealthResponse = {
  ok: true,
  service: "yoshiyoshi-server",
  version: "0.1.0",
  timestamp: "2026-12-29T14:00:00.000Z",
  capabilities: {
    ffmpeg: {
      available: true,
      version: "9.1",
    },
    geminiApiKeyConfigured: true,
  },
};

const PRESETS_STUB: PresetsResponse = {
  locale: DEFAULT_LOCALE,
  presets: PRESETS,
  voices: VOICES,
  ambients: AMBIENTS,
  gainSteps: GAIN_STEPS,
  durationTiers: DURATION_TIERS,
  playbackModes: PLAYBACK_MODES,
  sleepTimerOptions: SLEEP_TIMER_OPTIONS,
};

function makeEpisode(overrides: Partial<EpisodeDetail> = {}): EpisodeDetail {
  return {
    id: "ep_rain_01",
    visibility: "private",
    title: "雨夜のやさしい頭なでなで",
    presetId: "rainy_night_talk",
    voice: "Despina",
    durationTargetMin: 3,
    durationActualSec: 185,
    status: "ready",
    progressDone: 4,
    progressTotal: 4,
    errorCode: null,
    audioUrl: "/api/audio/ep_rain_01",
    createdAt: "2026-12-29T14:00:00.000Z",
    expiresAt: "2027-01-05T14:00:00.000Z",
    segments: null,
    ...overrides,
  };
}

function baseNetwork(
  extra: Record<
    string,
    StubResponse | ((req: StubRequest) => StubResponse | Promise<StubResponse>)
  > = {},
) {
  return {
    "GET http://127.0.0.1:8787/api/health": { status: 200, body: HEALTH_STUB },
    "GET http://127.0.0.1:8787/api/presets": { status: 200, body: PRESETS_STUB },
    ...extra,
  };
}

test("Library renders empty state CTA, recovers from offline error, lists episodes, and deletes an episode", async () => {
  let offline = true;
  const currentEpisodes: EpisodeSummary[] = [
    makeEpisode(),
    makeEpisode({
      id: "ep_curated_02",
      visibility: "public_curated",
      title: "厳選・ゆったり呼吸ガイド",
      presetId: "sleep_breathing",
      voice: "Aoede",
      durationActualSec: 300,
    }),
  ];

  const app = await open("./App.tsx", {
    width: 420,
    height: 1100,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": () => {
        if (offline) {
          return { error: "connection refused" };
        }
        return { status: 200, body: { episodes: currentEpisodes } };
      },
      "DELETE http://127.0.0.1:8787/api/episodes/ep_rain_01": () => {
        const idx = currentEpisodes.findIndex((item) => item.id === "ep_rain_01");
        if (idx >= 0) currentEpisodes.splice(idx, 1);
        return { status: 204 };
      },
    }),
  });

  await app.waitFor("id:library-error-card");
  expect(app.texts()).toContain("サーバーに接続できません（オフライン）");

  offline = false;
  await app.press("id:library-retry-btn");
  await app.waitFor("id:episode-card-ep_rain_01");

  expect(app.texts()).toContain("雨夜のやさしい頭なでなで");
  expect(app.texts()).toContain("厳選・ゆったり呼吸ガイド");
  expect(app.texts()).toContain("厳選");
  expect(app.texts()).toContain("再生時間: 03:05");

  await app.press("id:episode-delete-ep_rain_01");
  await app.waitUntil(() => !app.shows("id:episode-card-ep_rain_01"));
  expect(app.shows("id:episode-card-ep_curated_02")).toBe(true);

  // Verify empty state one-click jump into Create view on a fresh empty library
  const emptyApp = await open("./App.tsx", {
    width: 390,
    height: 844,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
    }),
  });
  await emptyApp.waitFor("id:library-empty-card");
  await emptyApp.press("id:library-empty-create-btn");
  expect(emptyApp.shows("id:view-create")).toBe(true);
});

test("Create submits request with options & Bearer token, polls stages until ready, and opens Player", async () => {
  const pollSnapshots: EpisodeDetail[] = [
    makeEpisode({
      id: "ep_gen_99",
      title: "おやすみカウントの夜",
      presetId: "goodnight_counting",
      voice: "Enceladus",
      durationTargetMin: 5,
      durationActualSec: null,
      status: "planning",
      progressDone: 0,
      progressTotal: 5,
    }),
    makeEpisode({
      id: "ep_gen_99",
      title: "おやすみカウントの夜",
      presetId: "goodnight_counting",
      voice: "Enceladus",
      durationTargetMin: 5,
      durationActualSec: null,
      status: "synthesizing",
      progressDone: 2,
      progressTotal: 5,
    }),
    makeEpisode({
      id: "ep_gen_99",
      title: "おやすみカウントの夜",
      presetId: "goodnight_counting",
      voice: "Enceladus",
      durationTargetMin: 5,
      durationActualSec: null,
      status: "mastering",
      progressDone: 5,
      progressTotal: 5,
    }),
    makeEpisode({
      id: "ep_gen_99",
      title: "おやすみカウントの夜",
      presetId: "goodnight_counting",
      voice: "Enceladus",
      durationTargetMin: 5,
      durationActualSec: 298,
      status: "ready",
      progressDone: 5,
      progressTotal: 5,
      audioUrl: "/api/audio/ep_gen_99",
    }),
  ];

  let pollIdx = 0;
  let capturedAuthHeader: string | undefined;
  let capturedPostBody: Record<string, unknown> | null = null;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1800,
    clock: {},
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "POST http://127.0.0.1:8787/api/episodes": (req) => {
        capturedAuthHeader =
          req.headers.authorization ?? req.headers.Authorization;
        capturedPostBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : null;
        return {
          status: 202,
          body: {
            episode: makeEpisode({
              id: "ep_gen_99",
              title: "おやすみカウントの夜",
              presetId: "goodnight_counting",
              voice: "Enceladus",
              durationTargetMin: 5,
              durationActualSec: null,
              status: "queued",
              progressDone: 0,
              progressTotal: 5,
            }),
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_gen_99": () => {
        const next =
          pollSnapshots[Math.min(pollIdx, pollSnapshots.length - 1)]!;
        pollIdx += 1;
        return { status: 200, body: next };
      },
    }),
  });

  await app.press("id:nav-tab-create");
  expect(app.shows("id:view-create")).toBe(true);
  expect(app.texts()).toContain("約15–30秒");
  expect(app.texts()).toContain("約4–6分");

  await app.press("id:preset-option-goodnight_counting");
  await app.press("id:duration-option-5");
  await app.press("id:mode-option-speaker");
  await app.press("id:create-ambient-rain");
  await app.press("id:create-gain-60");

  const sampleHint = "暖炉のそばでゆっくり数えてほしい";
  await app.type("id:custom-hint-input", sampleHint);
  expect(app.texts()).toContain(`${sampleHint.length} / ${MAX_CUSTOM_HINT_CHARS}`);

  await app.press("id:toggle-dev-token-btn");
  await app.type("id:dev-token-input", "secret-lan-token");

  await app.press("id:create-submit-btn");
  await app.waitFor("id:generation-progress-card");
  expect(app.texts()).toContain("待機中 (queued)");
  expect(capturedAuthHeader).toBe("Bearer secret-lan-token");
  expect(capturedPostBody).toEqual({
    presetId: "goodnight_counting",
    voice: "Enceladus",
    durationTargetMin: 5,
    playbackMode: "speaker",
    ambient: "rain",
    gainStep: 60,
    customHint: "暖炉のそばでゆっくり数えてほしい",
  });

  // Advance clock across polling intervals: planning -> synthesizing (2/5) -> mastering -> ready
  await app.clock!.runFor(1250);
  expect(app.texts()).toContain("台本作成中 (scripting)");

  await app.clock!.runFor(1250);
  expect(app.texts()).toContain("音声合成中 (2/5)");

  await app.clock!.runFor(1250);
  expect(app.texts()).toContain("立体音響・整音中 (mastering)");

  await app.clock!.runFor(1250);
  await app.waitFor("id:open-ready-episode-btn");
  expect(app.texts()).toContain("再生可能 (ready)");

  await app.press("id:open-ready-episode-btn");
  expect(app.shows("id:view-player")).toBe(true);
  expect(app.texts()).toContain("おやすみカウントの夜");
  expect(app.texts()).toContain("04:58");
});

test("Create displays failure errorCode when episode polling ends in failed and supports retry", async () => {
  let attempt = 0;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1650,
    clock: {},
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "POST http://127.0.0.1:8787/api/episodes": () => {
        attempt += 1;
        // Second attempt returns direct EpisodeSummary (without `{ episode }` wrapper) to verify both response shapes
        const summary = makeEpisode({
          id: `ep_try_${attempt}`,
          status: "queued",
          durationActualSec: null,
        });
        return {
          status: 202,
          body: attempt === 1 ? { episode: summary } : summary,
        };
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_try_1": {
        status: 200,
        body: makeEpisode({
          id: "ep_try_1",
          status: "failed",
          errorCode: "SAFETY_BLOCKED",
          durationActualSec: null,
        }),
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_try_2": {
        status: 200,
        body: makeEpisode({
          id: "ep_try_2",
          status: "ready",
          durationActualSec: 62,
        }),
      },
    }),
  });

  await app.press("id:nav-tab-create");
  await app.press("id:create-submit-btn");
  await app.clock!.runFor(1250);

  await app.waitFor("id:retry-create-btn");
  expect(
    app.texts().some((line) => line.includes("SAFETY_BLOCKED")),
  ).toBe(true);

  await app.press("id:retry-create-btn");
  await app.clock!.runFor(1250);
  await app.waitFor("id:open-ready-episode-btn");
});

test("Player drives dual-track audio, seeks ±15s, continues ambient after voice ends, switches to single-track /mix, and exports MP3 via openUrl", async () => {
  const readyEpisode = makeEpisode({
    id: "ep_player_01",
    title: "雨音のささやきテスト",
    presetId: "rainy_night_talk",
    voice: "Despina",
    durationActualSec: 180,
    audioUrl: "/api/audio/ep_player_01",
  });

  const app = await open("./App.tsx", {
    width: 760,
    height: 1750,
    clock: {},
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [readyEpisode] },
      },
    }),
  });

  await app.waitFor("id:episode-open-ep_player_01");
  await app.press("id:episode-open-ep_player_01");
  expect(app.shows("id:view-player")).toBe(true);

  // Start dual-track playback in a single user press
  await app.press("id:player-play-toggle");
  const initialCalls = app.audio();
  const openedSources = initialCalls
    .filter((c) => c.command === "open")
    .map((c) => c.src);
  expect(openedSources).toContain("http://127.0.0.1:8787/api/audio/ep_player_01");
  expect(openedSources).toContain("http://127.0.0.1:8787/api/ambient/rain");

  // Seek +15s and -15s
  await app.press("id:player-seek-forward-15");
  expect(app.texts()).toContain("00:15");
  await app.press("id:player-seek-forward-15");
  expect(app.texts()).toContain("00:30");
  await app.press("id:player-seek-back-15");
  expect(app.texts()).toContain("00:15");

  // End non-looping voice track: ambient loop must continue until sleep timer expires
  await app.endAudio();
  expect(
    app.texts().some((line) => line.includes("声の再生完了")),
  ).toBe(true);

  // Select 15-min sleep timer and run into final 10-second fade-out window, then completion
  await app.press("id:sleep-timer-15");
  await app.clock!.fastForward(15 * 60_000 - 5_000);
  expect(
    app.texts().some((line) => line.startsWith("フェード中")),
  ).toBe(true);
  await app.clock!.fastForward(5_500);
  expect(
    app.texts().some((line) => line.includes("スリープタイマー終了により")),
  ).toBe(true);

  // Switch to single-track /mix mode, start playback, change discrete gainStep -> reloads /mix URL
  await app.press("id:player-engine-mode-toggle");
  await app.press("id:player-play-toggle");
  await app.press("id:player-gain-step-80");

  const mixOpens = app
    .audio()
    .filter((c) => c.command === "open" && c.src.includes("/mix?"));
  expect(
    mixOpens.some((c) =>
      c.src.includes(
        "/api/episodes/ep_player_01/mix?ambient=rain&gainStep=80&download=0",
      ),
    ),
  ).toBe(true);

  // Export complete MP3 via top-level `openUrl()` (`download=1`)
  await app.press("id:player-export-mp3-btn");
  expect(app.openedUrls()).toEqual([
    "http://127.0.0.1:8787/api/episodes/ep_player_01/mix?ambient=rain&gainStep=80&download=1",
  ]);
});

test("Storage recovers safely from corrupt JSON and persists lightweight preferences on mobile portrait", async () => {
  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    storage: {
      [PREFERENCES_STORAGE_KEY]: "{broken-json::not-valid",
    },
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
    }),
  });

  // App boots cleanly on 390x844 mobile portrait despite corrupt storage JSON
  await app.waitFor("id:library-empty-card");
  await app.press("id:nav-tab-create");
  await app.press("id:preset-option-sleep_breathing");

  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { defaultPreset?: string };
    return parsed.defaultPreset === "sleep_breathing";
  });

  const savedRaw = app.storage()[PREFERENCES_STORAGE_KEY]!;
  expect(savedRaw.length).toBeLessThan(4096);
});
