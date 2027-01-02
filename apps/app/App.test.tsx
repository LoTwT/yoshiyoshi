import {
  AMBIENTS,
  BYOK_API_KEY_HEADER,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  MAX_CUSTOM_HINT_CHARS,
  PLAYBACK_MODES,
  PRESETS,
  SLEEP_TIMER_OPTIONS,
  TRIGGERS,
  TRIGGER_INTENSITIES,
  VOICES,
  type AuthMeResponse,
  type CustomVoiceSummary,
  type EpisodeDetail,
  type EpisodeSummary,
  type HealthResponse,
  type ListCustomVoicesResponse,
  type PresetsResponse,
} from "@yoshiyoshi/shared";
import { expect, open, test, type StubRequest, type StubResponse } from "nsh/test";
import {
  MAX_PREFERENCES_BYTES,
  PREFERENCES_STORAGE_KEY,
  utf8ByteLength,
} from "./src/preferences";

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
  triggers: TRIGGERS,
  triggerIntensities: TRIGGER_INTENSITIES,
  gainSteps: GAIN_STEPS,
  durationTiers: DURATION_TIERS,
  playbackModes: PLAYBACK_MODES,
  sleepTimerOptions: SLEEP_TIMER_OPTIONS,
};

const DEV_ME_STUB: AuthMeResponse = {
  authenticated: true,
  authMode: "dev",
  role: "dev",
  ownerId: "dev:local",
  label: "ローカル開発",
  quota: {
    dayBucket: "2026-12-29",
    timezone: "Asia/Tokyo",
    dailyLimitMinutes: 10,
    usedMinutes: 3,
    remainingMinutes: 7,
  },
};

function makeEpisode(overrides: Partial<EpisodeDetail> = {}): EpisodeDetail {
  const id = overrides.id ?? "ep_rain_01";
  const visibility = overrides.visibility ?? "private";
  const defaultAudioUrl =
    visibility === "public_curated"
      ? `/api/audio/${id}`
      : `/api/audio/${id}?exp=1900000000&sig=test_sig_${id}`;
  return {
    id,
    visibility,
    title: "雨夜のやさしい頭なでなで",
    presetId: "rainy_night_talk",
    voice: "Despina",
    durationTargetMin: 3,
    durationActualSec: 185,
    status: "ready",
    progressDone: 4,
    progressTotal: 4,
    errorCode: null,
    audioUrl: defaultAudioUrl,
    isFavorite: false,
    createdAt: "2026-12-29T14:00:00.000Z",
    expiresAt:
      visibility === "public_curated" ? null : "2027-01-05T14:00:00.000Z",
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
    "GET http://127.0.0.1:8787/api/me": { status: 200, body: DEV_ME_STUB },
    "GET http://127.0.0.1:8787/api/voices": {
      status: 200,
      body: {
        voices: [],
        limits: { perUserMax: 5, used: 0, remaining: 5 },
      } satisfies ListCustomVoicesResponse,
    },
    ...extra,
  };
}

test("Library renders empty state CTA, recovers from offline error, lists episodes, disables delete on curated/in-progress cards, and deletes own private episode", async () => {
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
    makeEpisode({
      id: "ep_generating_03",
      visibility: "private",
      title: "生成中のエピソード",
      status: "synthesizing",
      progressDone: 1,
      progressTotal: 4,
      durationActualSec: null,
      audioUrl: null,
    }),
  ];

  const app = await open("./App.tsx", {
    width: 420,
    height: 1200,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": () => {
        if (offline) {
          return { error: "connection refused" };
        }
        return { status: 200, body: { episodes: currentEpisodes } };
      },
      "DELETE http://127.0.0.1:8787/api/episodes/ep_rain_01": () => {
        const idx = currentEpisodes.findIndex(
          (item) => item.id === "ep_rain_01",
        );
        if (idx >= 0) currentEpisodes.splice(idx, 1);
        return { status: 200, body: { ok: true, id: "ep_rain_01" } };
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

  // Delete button is enabled ONLY for terminal private episodes; disabled for public_curated and non-terminal
  expect(app.enabled("id:episode-delete-ep_rain_01")).toBe(true);
  expect(app.enabled("id:episode-delete-ep_curated_02")).toBe(false);
  expect(app.enabled("id:episode-delete-ep_generating_03")).toBe(false);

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

test("Library filters Curated / Mine / Favorites and toggles star favorites via PATCH (authenticated) and Storage fallback (guest visitor)", async () => {
  // 1) Authenticated mode: star toggle dispatches PATCH /api/episodes/:id and updates Favorites filter
  const episodesState: EpisodeSummary[] = [
    makeEpisode({
      id: "curated_comfort",
      visibility: "public_curated",
      title: "【厳選】頭なでなで",
      isFavorite: false,
    }),
    makeEpisode({
      id: "private_mine",
      visibility: "private",
      title: "マイ雨夜ささやき",
      isFavorite: false,
    }),
  ];
  const patchCalls: Array<{ id: string; body: unknown }> = [];

  const authApp = await open("./App.tsx", {
    width: 430,
    height: 1100,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": () => ({
        status: 200,
        body: { episodes: episodesState },
      }),
      "PATCH http://127.0.0.1:8787/api/episodes/curated_comfort": (req) => {
        const parsed = req.body
          ? (JSON.parse(req.body) as { isFavorite?: boolean })
          : {};
        patchCalls.push({ id: "curated_comfort", body: parsed });
        episodesState[0] = {
          ...episodesState[0]!,
          isFavorite: Boolean(parsed.isFavorite),
        };
        return { status: 200, body: episodesState[0] };
      },
    }),
  });

  await authApp.waitFor("id:episode-card-curated_comfort");

  // Filter: Curated only
  await authApp.press("id:library-filter-curated");
  expect(authApp.shows("id:episode-card-curated_comfort")).toBe(true);
  expect(authApp.shows("id:episode-card-private_mine")).toBe(false);

  // Filter: Mine only
  await authApp.press("id:library-filter-mine");
  expect(authApp.shows("id:episode-card-curated_comfort")).toBe(false);
  expect(authApp.shows("id:episode-card-private_mine")).toBe(true);

  // Filter: Favorites (initially empty)
  await authApp.press("id:library-filter-favorites");
  expect(authApp.shows("id:library-filter-empty-card")).toBe(true);

  // Return to All, star `curated_comfort`, and verify Favorites filter shows it
  await authApp.press("id:library-reset-filter-btn");
  await authApp.press("id:episode-fav-curated_comfort");
  await authApp.waitUntil(() => patchCalls.length === 1);
  expect(patchCalls[0]).toEqual({
    id: "curated_comfort",
    body: { isFavorite: true },
  });

  await authApp.press("id:library-filter-favorites");
  expect(authApp.shows("id:episode-card-curated_comfort")).toBe(true);
  expect(authApp.shows("id:episode-card-private_mine")).toBe(false);

  // 2) Unconfigured-token visitor in strict invite mode: curated star falls back to lightweight Storage (< 4 KiB)
  const guestApp = await open("./App.tsx", {
    width: 390,
    height: 900,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": {
        status: 200,
        body: {
          authenticated: false,
          authMode: "invite",
          role: "visitor",
          ownerId: null,
          label: null,
          quota: null,
        } satisfies AuthMeResponse,
      },
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: {
          episodes: [
            makeEpisode({
              id: "curated_guest_01",
              visibility: "public_curated",
              title: "【厳選】ゲスト呼吸ガイド",
              isFavorite: false,
            }),
          ],
        },
      },
    }),
  });

  await guestApp.waitFor("id:episode-fav-curated_guest_01");
  await guestApp.press("id:episode-fav-curated_guest_01");
  await guestApp.waitUntil(() => {
    const raw = guestApp.storage()[PREFERENCES_STORAGE_KEY];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { guestFavoriteIds?: string[] };
    return Boolean(parsed.guestFavoriteIds?.includes("curated_guest_01"));
  });
  expect(
    guestApp.storage()[PREFERENCES_STORAGE_KEY]!.length,
  ).toBeLessThan(4096);

  await guestApp.press("id:library-filter-favorites");
  expect(guestApp.shows("id:episode-card-curated_guest_01")).toBe(true);
});

test("Settings configures invite Bearer token (<4 KiB Storage), displays /api/me daily quota, handles 401 validation failure, and clears token", async () => {
  const VALID_INVITE = "yoshi_valid_friend_invite_code_12345";
  const SECOND_INVITE = "yoshi_second_friend_invite_code_67890";

  const app = await open("./App.tsx", {
    width: 430,
    height: 1000,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        if (!auth) {
          return {
            status: 200,
            body: {
              authenticated: false,
              authMode: "invite",
              role: "visitor",
              ownerId: null,
              label: null,
              quota: null,
            } satisfies AuthMeResponse,
          };
        }
        if (auth === `Bearer ${VALID_INVITE}`) {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_friend_01",
              label: "テスト友人",
              quota: {
                dayBucket: "2026-12-29",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 15,
                usedMinutes: 4,
                remainingMinutes: 11,
              },
            } satisfies AuthMeResponse,
          };
        }
        if (auth === `Bearer ${SECOND_INVITE}`) {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_friend_02",
              label: "友人B",
              quota: {
                dayBucket: "2026-12-29",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 0,
                remainingMinutes: 10,
              },
            } satisfies AuthMeResponse,
          };
        }
        return {
          status: 401,
          body: {
            error: {
              code: "UNAUTHORIZED",
              message: "Invalid or revoked Authorization Bearer token",
            },
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        const list: EpisodeSummary[] = [
          makeEpisode({
            id: "curated_01",
            visibility: "public_curated",
            title: "厳選エピソード",
          }),
        ];
        if (auth === `Bearer ${VALID_INVITE}`) {
          list.unshift(
            makeEpisode({
              id: "friend_priv_01",
              visibility: "private",
              title: "友人のプライベート音声",
            }),
          );
        } else if (auth === `Bearer ${SECOND_INVITE}`) {
          list.unshift(
            makeEpisode({
              id: "friend_priv_02",
              visibility: "private",
              title: "友人Bの専用ささやき",
            }),
          );
        }
        return { status: 200, body: { episodes: list } };
      },
    }),
  });

  await app.press("id:nav-tab-settings");
  expect(app.shows("id:view-settings")).toBe(true);
  expect(app.texts()).toContain("ゲスト・未認証 (厳選のみ視聴可)");

  // Enter invalid invite code -> shows 401 error
  await app.type("id:settings-invite-input", "wrong_invite_code");
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-error");
  expect(
    app.texts().some((t) => t.includes("UNAUTHORIZED")),
  ).toBe(true);

  // Clear and enter valid invite code -> validates /api/me, persists <4 KiB Storage, shows quota (残り 11 分, 4 / 15 分)
  await app.clear("id:settings-invite-input");
  await app.type("id:settings-invite-input", VALID_INVITE);
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-feedback");

  expect(app.texts()).toContain("残り 11 分");
  expect(app.texts()).toContain("本日使用: 4 分 / 上限 15 分");
  expect(
    app.texts().some((t) => t.includes("テスト友人")),
  ).toBe(true);

  const rawSaved = app.storage()[PREFERENCES_STORAGE_KEY]!;
  expect(rawSaved.length).toBeLessThan(4096);
  expect((JSON.parse(rawSaved) as { devToken: string }).devToken).toBe(
    VALID_INVITE,
  );

  // Switch back to Library -> friend's private episode is now loaded; open it in Player so mini-player-dock mounts
  await app.press("id:nav-tab-library");
  expect(app.shows("id:episode-card-friend_priv_01")).toBe(true);
  await app.press("id:episode-open-friend_priv_01");
  expect(app.shows("id:view-player")).toBe(true);
  expect(app.texts()).toContain("友人のプライベート音声");

  // Navigate to Settings -> persistent mini-player-dock displays the loaded private episode
  await app.press("id:nav-tab-settings");
  expect(app.shows("id:mini-player-dock")).toBe(true);

  // Switch to SECOND_INVITE -> previous user's private episode (`friend_priv_01`) is immediately unloaded from Player & mini-player-dock!
  await app.clear("id:settings-invite-input");
  await app.type("id:settings-invite-input", SECOND_INVITE);
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-feedback");
  expect(app.shows("id:mini-player-dock")).toBe(false);
  expect(app.texts()).not.toContain("友人のプライベート音声");

  // Load friend B's own private episode (`friend_priv_02`), return to Settings, and test one-click Clear
  await app.press("id:nav-tab-library");
  await app.press("id:episode-open-friend_priv_02");
  expect(app.texts()).toContain("友人Bの専用ささやき");
  await app.press("id:nav-tab-settings");
  expect(app.shows("id:mini-player-dock")).toBe(true);

  // One-click Clear in Settings removes token, returns to visitor state, and unloads `friend_priv_02` from Player & mini-player-dock!
  await app.press("id:settings-clear-token-btn");
  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    return Boolean(
      raw && (JSON.parse(raw) as { devToken: string }).devToken === "",
    );
  });
  expect(app.texts()).toContain("招待コードをクリアしました。");
  expect(app.shows("id:mini-player-dock")).toBe(false);
  expect(app.texts()).not.toContain("友人Bの専用ささやき");

  await app.press("id:nav-tab-player");
  expect(app.shows("id:player-empty-card")).toBe(true);
  expect(app.texts()).not.toContain("友人Bの専用ささやき");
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
      audioUrl: "/api/audio/ep_gen_99?exp=1900000000&sig=gen99_sig",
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
        capturedPostBody = req.body
          ? (JSON.parse(req.body) as Record<string, unknown>)
          : null;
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
  expect(app.texts()).toContain(
    `${sampleHint.length} / ${MAX_CUSTOM_HINT_CHARS}`,
  );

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
  expect(app.texts().some((line) => line.includes("SAFETY_BLOCKED"))).toBe(
    true,
  );

  await app.press("id:retry-create-btn");
  await app.clock!.runFor(1250);
  await app.waitFor("id:open-ready-episode-btn");
});

test("Player drives dual-track audio, auto-renews expired 403 audioUrl with seek restoration, switches to signed single-track /mix, and exports signed MP3 via openUrl", async () => {
  let getDetailCalls = 0;
  let mixSignCalls = 0;

  const readyEpisode = makeEpisode({
    id: "ep_player_01",
    visibility: "private",
    title: "雨音のささやきテスト",
    presetId: "rainy_night_talk",
    voice: "Despina",
    durationActualSec: 180,
    audioUrl: "/api/audio/ep_player_01?exp=1800000000&sig=initial_sig",
  });

  const app = await open("./App.tsx", {
    width: 760,
    height: 1750,
    clock: {},
    host: {
      handlers: {
        "yoshi.audio.capabilities": {
          gainBridge: true,
          volumeReadOnly: false,
          mediaSession: true,
        },
        "yoshi.audio.mediaSession": null,
      },
    },
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [readyEpisode] },
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_player_01": () => {
        getDetailCalls += 1;
        return {
          status: 200,
          body: makeEpisode({
            ...readyEpisode,
            audioUrl: `/api/audio/ep_player_01?exp=1999999999&sig=renewed_sig_${getDetailCalls}`,
          }),
        };
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_player_01/mix-url*": (
        req,
      ) => {
        mixSignCalls += 1;
        const parsed = new URL(req.url);
        const ambient = parsed.searchParams.get("ambient") ?? "rain";
        const gainStep = parsed.searchParams.get("gainStep") ?? "40";
        const download = parsed.searchParams.get("download") ?? "0";
        return {
          status: 200,
          body: {
            url: `/api/episodes/ep_player_01/mix?ambient=${ambient}&gainStep=${gainStep}&download=${download}&exp=1999999999&sig=signed_mix_${mixSignCalls}`,
            expiresAt: "2033-05-18T03:33:19.000Z",
          },
        };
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
  expect(openedSources).toContain(
    "http://127.0.0.1:8787/api/audio/ep_player_01?exp=1800000000&sig=initial_sig",
  );
  expect(openedSources).toContain("http://127.0.0.1:8787/api/ambient/rain");

  // Seek +15s, +15s, -15s -> position at 00:15
  await app.press("id:player-seek-forward-15");
  expect(app.texts()).toContain("00:15");
  await app.press("id:player-seek-forward-15");
  expect(app.texts()).toContain("00:30");
  await app.press("id:player-seek-back-15");
  expect(app.texts()).toContain("00:15");

  // Simulate mid-playback HTTP 403 expired signature error -> automatically calls GET /api/episodes/ep_player_01 once,
  // opens the newly signed audioUrl, and seeks back to 15s!
  await app.host.send("yoshi.audio.action", {
    action: "stream_error",
    code: "403",
    message: "HTTP 403 INVALID_MEDIA_SIGNATURE",
  });
  await app.waitUntil(() => getDetailCalls === 1);
  await app.waitFor("id:player-status-notice");

  const renewedVoiceOpen = app
    .audio()
    .find(
      (c) =>
        c.command === "open" &&
        c.src.includes("sig=renewed_sig_1"),
    );
  expect(renewedVoiceOpen?.src).toBe(
    "http://127.0.0.1:8787/api/audio/ep_player_01?exp=1999999999&sig=renewed_sig_1",
  );
  const renewedSeek = app
    .audio()
    .find(
      (c) =>
        c.command === "seek" &&
        c.src.includes("sig=renewed_sig_1"),
    );
  expect(renewedSeek?.position).toBe(15);

  // End non-looping voice track: ambient loop must continue until sleep timer expires
  await app.endAudio();
  expect(app.texts().some((line) => line.includes("声の再生完了"))).toBe(true);

  // Select 15-min sleep timer and run into final 10-second fade-out window, then completion
  await app.press("id:sleep-timer-15");
  await app.clock!.fastForward(15 * 60_000 - 5_000);
  expect(app.texts().some((line) => line.startsWith("フェード中"))).toBe(true);
  await app.clock!.fastForward(5_500);
  expect(
    app.texts().some((line) => line.includes("スリープタイマー終了により")),
  ).toBe(true);

  // Switch to single-track /mix mode, start playback, change discrete gainStep -> fetches signed /mix-url!
  await app.press("id:player-engine-mode-toggle");
  await app.press("id:player-play-toggle");
  await app.press("id:player-gain-step-80");
  await app.waitUntil(() =>
    app
      .audio()
      .some(
        (c) =>
          c.command === "open" &&
          c.src.includes("gainStep=80&download=0") &&
          c.src.includes("sig=signed_mix_"),
      ),
  );

  // Export complete MP3 via top-level `openUrl()` using server-issued signed `download=1` URL
  await app.press("id:player-export-mp3-btn");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toMatch(
    /^http:\/\/127\.0\.0\.1:8787\/api\/episodes\/ep_player_01\/mix\?ambient=rain&gainStep=80&download=1&exp=1999999999&sig=signed_mix_\d+$/,
  );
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

  // Rapid consecutive preference updates synchronously merge onto prefs Signal and persist all fields without stale-snapshot overwrite
  await Promise.all([
    app.press("id:voice-option-Enceladus"),
    app.press("id:duration-option-10"),
    app.press("id:create-ambient-fireplace"),
    app.press("id:create-gain-80"),
  ]);

  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as {
      defaultPreset?: string;
      defaultVoice?: string;
      defaultDurationTier?: number;
      defaultAmbient?: string;
      defaultGainStep?: number;
    };
    return (
      parsed.defaultPreset === "sleep_breathing" &&
      parsed.defaultVoice === "Enceladus" &&
      parsed.defaultDurationTier === 10 &&
      parsed.defaultAmbient === "fireplace" &&
      parsed.defaultGainStep === 80
    );
  });
});

test("Create selects triggerIntensity, persists <4 KiB Storage preference, submits triggerIntensity, and Library/Player display trigger badges", async () => {
  const submittedBodies: Array<Record<string, unknown>> = [];

  const episodesList: EpisodeSummary[] = [
    makeEpisode({
      id: "ep_trig_subtle",
      title: "ほのかトリガーの夜",
      triggerIntensity: "subtle",
    }),
    makeEpisode({
      id: "ep_trig_off",
      title: "声だけの静かな夜",
      triggerIntensity: "off",
    }),
  ];

  const app = await open("./App.tsx", {
    width: 760,
    height: 2000,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: episodesList },
      },
      "POST http://127.0.0.1:8787/api/episodes": (req) => {
        if (req.body) {
          submittedBodies.push(JSON.parse(req.body) as Record<string, unknown>);
        }
        return {
          status: 202,
          body: makeEpisode({
            id: "ep_trig_created",
            title: "ふつうトリガー生成中",
            triggerIntensity: "medium",
            status: "ready",
            durationActualSec: 90,
          }),
        };
      },
    }),
  });

  // 1) Library renders minimalist trigger badge only for episodes with triggers enabled
  await app.waitFor("id:episode-card-ep_trig_subtle");
  expect(app.shows("id:episode-trigger-badge-ep_trig_subtle")).toBe(true);
  expect(app.texts()).toContain("トリガー: ほのか");
  expect(app.shows("id:episode-trigger-badge-ep_trig_off")).toBe(false);

  // 2) Player shows integrated binaural trigger badge for trigger-enabled episode
  await app.press("id:episode-open-ep_trig_subtle");
  expect(app.shows("id:view-player")).toBe(true);
  expect(app.shows("id:player-trigger-badge")).toBe(true);
  expect(
    app.texts().some((line) => line.includes("トリガー: ほのか")),
  ).toBe(true);

  // 3) Workshop Create shows 4 trigger intros, selects "medium", persists <4 KiB Storage, and submits triggerIntensity
  await app.press("id:nav-tab-create");
  expect(app.shows("id:create-triggers-card")).toBe(true);
  expect(app.texts()).toContain("やさしいタッピング");
  expect(app.texts()).toContain("ページめくり");
  expect(app.texts()).toContain("ブラシのなで音");
  expect(app.texts()).toContain("ふわふわ耳かき");

  await app.press("id:trigger-intensity-medium");
  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { defaultTriggerIntensity?: string };
    return parsed.defaultTriggerIntensity === "medium";
  });
  expect(
    app.storage()[PREFERENCES_STORAGE_KEY]!.length,
  ).toBeLessThan(4096);

  await app.press("id:create-submit-btn");
  await app.waitUntil(() => submittedBodies.length === 1);
  expect(submittedBodies[0]?.triggerIntensity).toBe("medium");
});

test("Voice Design Studio creates, previews, selects in Workshop, deletes with confirmation, and falls back defaultVoice to Aoede within <4 KiB Storage", async () => {
  const voicesState: CustomVoiceSummary[] = [
    {
      id: "voice_existing01",
      displayName: "やさしい年上ボイス",
      prompt: "耳元でそっとささやく温かい声",
      language: "ja-JP",
      sampleUrl:
        "/api/voices/voice_existing01/sample?exp=1999999999&sig=sig_existing",
      sampleDurationSec: 12,
      createdAt: "2027-01-02T00:00:00.000Z",
    },
  ];
  const createdEpisodePayloads: Array<Record<string, unknown>> = [];

  const app = await open("./App.tsx", {
    width: 760,
    height: 1900,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "GET http://127.0.0.1:8787/api/voices": () => ({
        status: 200,
        body: {
          voices: [...voicesState],
          limits: {
            perUserMax: 5,
            used: voicesState.length,
            remaining: 5 - voicesState.length,
          },
        } satisfies ListCustomVoicesResponse,
      }),
      "POST http://127.0.0.1:8787/api/voices": (req) => {
        const parsed = JSON.parse(req.body ?? "{}") as {
          displayName: string;
          prompt: string;
        };
        const created: CustomVoiceSummary = {
          id: "voice_created02",
          displayName: parsed.displayName,
          prompt: parsed.prompt,
          language: "ja-JP",
          sampleUrl:
            "/api/voices/voice_created02/sample?exp=1999999999&sig=sig_created02",
          sampleDurationSec: 15,
          createdAt: "2027-01-02T01:00:00.000Z",
        };
        voicesState.unshift(created);
        return {
          status: 201,
          body: {
            voice: created,
            limits: {
              perUserMax: 5,
              used: voicesState.length,
              remaining: 5 - voicesState.length,
            },
          },
        };
      },
      "DELETE http://127.0.0.1:8787/api/voices/voice_created02": () => {
        const idx = voicesState.findIndex((v) => v.id === "voice_created02");
        if (idx >= 0) voicesState.splice(idx, 1);
        return { status: 200, body: { ok: true, id: "voice_created02" } };
      },
      "POST http://127.0.0.1:8787/api/episodes": (req) => {
        if (req.body) {
          createdEpisodePayloads.push(
            JSON.parse(req.body) as Record<string, unknown>,
          );
        }
        return {
          status: 202,
          body: makeEpisode({
            id: "ep_custom_voice_01",
            voice: "voice_created02",
            voiceDisplayName: "落ち着いた低音ボイス",
            status: "ready",
            durationActualSec: 65,
          }),
        };
      },
    }),
  });

  // Open Voice Design Studio tab
  await app.press("id:nav-tab-voices");
  await app.waitFor("id:custom-voice-card-voice_existing01");
  expect(app.texts()).toContain("1 / 5");

  // One-tap inspiration chip populates name + prompt, then create custom voice
  await app.press("id:voice-chip-1");
  await app.press("id:voice-create-submit-btn");
  await app.waitFor("id:custom-voice-card-voice_created02");
  expect(app.texts()).toContain("2 / 5");

  // Preview sample audio and stop cleanly
  await app.press("id:voice-preview-btn-voice_created02");
  expect(
    app
      .audio()
      .some(
        (c) =>
          c.command === "open" &&
          c.src ===
            "http://127.0.0.1:8787/api/voices/voice_created02/sample?exp=1999999999&sig=sig_created02",
      ),
  ).toBe(true);
  await app.press("id:voice-preview-btn-voice_created02");

  // Use custom voice in Workshop Create -> persists in <4 KiB Storage and submits custom voice ID
  await app.press("id:voice-use-btn-voice_created02");
  expect(app.shows("id:view-create")).toBe(true);
  expect(app.shows("id:voice-option-voice_created02")).toBe(true);

  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    if (!raw) return false;
    return (
      (JSON.parse(raw) as { defaultVoice?: string }).defaultVoice ===
      "voice_created02"
    );
  });
  expect(app.storage()[PREFERENCES_STORAGE_KEY]!.length).toBeLessThan(4096);

  await app.press("id:create-submit-btn");
  await app.waitUntil(() => createdEpisodePayloads.length === 1);
  expect(createdEpisodePayloads[0]?.voice).toBe("voice_created02");

  // Return to Voices tab, two-step delete `voice_created02`, and verify defaultVoice falls back to "Aoede"
  await app.press("id:nav-tab-voices");
  await app.press("id:voice-delete-btn-voice_created02");
  await app.waitFor("id:voice-delete-confirm-voice_created02");
  await app.press("id:voice-delete-confirm-voice_created02");
  await app.waitUntil(() => !app.shows("id:custom-voice-card-voice_created02"));

  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    if (!raw) return false;
    return (
      (JSON.parse(raw) as { defaultVoice?: string }).defaultVoice === "Aoede"
    );
  });
  expect(app.storage()[PREFERENCES_STORAGE_KEY]!.length).toBeLessThan(4096);
});

test("Switching or clearing invite code clears private custom voices, stops voice preview, and falls back defaultVoice to Aoede", async () => {
  const ALICE_TOKEN = "yoshi_alice_voice_isolation_token_111";
  const BOB_TOKEN = "yoshi_bob_voice_isolation_token_222";

  const app = await open("./App.tsx", {
    width: 480,
    height: 1200,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "GET http://127.0.0.1:8787/api/me": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        if (auth === `Bearer ${ALICE_TOKEN}`) {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_alice",
              label: "Alice",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 0,
                remainingMinutes: 10,
              },
            } satisfies AuthMeResponse,
          };
        }
        if (auth === `Bearer ${BOB_TOKEN}`) {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_bob",
              label: "Bob",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 0,
                remainingMinutes: 10,
              },
            } satisfies AuthMeResponse,
          };
        }
        return {
          status: 200,
          body: {
            authenticated: false,
            authMode: "invite",
            role: "visitor",
            ownerId: null,
            label: null,
            quota: null,
          } satisfies AuthMeResponse,
        };
      },
      "GET http://127.0.0.1:8787/api/voices": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        if (auth === `Bearer ${ALICE_TOKEN}`) {
          return {
            status: 200,
            body: {
              voices: [
                {
                  id: "voice_alice001",
                  displayName: "アリスの専用ボイス",
                  prompt: "アリスだけの優しい声",
                  language: "ja-JP",
                  sampleUrl:
                    "/api/voices/voice_alice001/sample?exp=1999999999&sig=alice_sig",
                  sampleDurationSec: 10,
                  createdAt: "2027-01-02T00:00:00.000Z",
                },
              ],
              limits: { perUserMax: 5, used: 1, remaining: 4 },
            } satisfies ListCustomVoicesResponse,
          };
        }
        if (auth === `Bearer ${BOB_TOKEN}`) {
          return {
            status: 200,
            body: {
              voices: [],
              limits: { perUserMax: 5, used: 0, remaining: 5 },
            } satisfies ListCustomVoicesResponse,
          };
        }
        return {
          status: 401,
          body: { error: { code: "UNAUTHORIZED", message: "Auth required" } },
        };
      },
    }),
  });

  // 1) Sign in as Alice -> loads Alice's custom voice, previews it, and selects it
  await app.press("id:nav-tab-settings");
  await app.type("id:settings-invite-input", ALICE_TOKEN);
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-feedback");

  await app.press("id:nav-tab-voices");
  await app.waitFor("id:custom-voice-card-voice_alice001");
  await app.press("id:voice-preview-btn-voice_alice001");
  expect(app.texts()).toContain("■ 停止");

  // Select Alice's custom voice in Workshop
  await app.press("id:voice-use-btn-voice_alice001");
  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    return Boolean(
      raw &&
        (JSON.parse(raw) as { defaultVoice?: string }).defaultVoice ===
          "voice_alice001",
    );
  });

  // Start preview again, then switch to Settings and switch to Bob's invite code
  await app.press("id:nav-tab-voices");
  await app.press("id:voice-preview-btn-voice_alice001");
  await app.press("id:nav-tab-settings");
  await app.clear("id:settings-invite-input");
  await app.type("id:settings-invite-input", BOB_TOKEN);
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-feedback");

  // Preview audio must have been disposed/paused, Alice's voice gone, defaultVoice fallen back to Aoede
  expect(
    app
      .audio()
      .some(
        (c) =>
          (c.command === "pause" || c.command === "dispose") &&
          c.src.includes("voice_alice001"),
      ),
  ).toBe(true);

  await app.waitUntil(() => {
    const raw = app.storage()[PREFERENCES_STORAGE_KEY];
    return Boolean(
      raw &&
        (JSON.parse(raw) as { defaultVoice?: string }).defaultVoice === "Aoede",
    );
  });

  await app.press("id:nav-tab-voices");
  expect(app.shows("id:custom-voice-card-voice_alice001")).toBe(false);
  expect(app.shows("id:custom-voices-empty")).toBe(true);
});

test("R1: in-flight createCustomVoice and listCustomVoices responses after invite switch never contaminate new session or lock creation", async () => {
  const ALICE_TOKEN = "yoshi_alice_r1_epoch_token_11111";
  const BOB_TOKEN = "yoshi_bob_r1_epoch_token_22222";

  let resolveAliceCreate: ((res: StubResponse) => void) | null = null;
  let resolveAliceList: ((res: StubResponse) => void) | null = null;
  let aliceListCount = 0;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1800,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "GET http://127.0.0.1:8787/api/me": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        if (auth === `Bearer ${ALICE_TOKEN}`) {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_alice",
              label: "Alice",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 0,
                remainingMinutes: 10,
              },
            } satisfies AuthMeResponse,
          };
        }
        if (auth === `Bearer ${BOB_TOKEN}`) {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_bob",
              label: "Bob",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 0,
                remainingMinutes: 10,
              },
            } satisfies AuthMeResponse,
          };
        }
        return {
          status: 200,
          body: {
            authenticated: false,
            authMode: "invite",
            role: "visitor",
            ownerId: null,
            label: null,
            quota: null,
          } satisfies AuthMeResponse,
        };
      },
      "GET http://127.0.0.1:8787/api/voices": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        if (auth === `Bearer ${ALICE_TOKEN}`) {
          aliceListCount += 1;
          if (aliceListCount === 1) {
            return {
              status: 200,
              body: {
                voices: [],
                limits: { perUserMax: 5, used: 0, remaining: 5 },
              } satisfies ListCustomVoicesResponse,
            };
          }
          // Subsequent refresh stays in-flight until we explicitly resolve after switching to Bob
          return new Promise<StubResponse>((resolve) => {
            resolveAliceList = resolve;
          });
        }
        if (auth === `Bearer ${BOB_TOKEN}`) {
          return {
            status: 200,
            body: {
              voices: [],
              limits: { perUserMax: 5, used: 0, remaining: 5 },
            } satisfies ListCustomVoicesResponse,
          };
        }
        return {
          status: 401,
          body: { error: { code: "UNAUTHORIZED", message: "Auth required" } },
        };
      },
      "POST http://127.0.0.1:8787/api/voices": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization;
        if (auth === `Bearer ${ALICE_TOKEN}`) {
          return new Promise<StubResponse>((resolve) => {
            resolveAliceCreate = resolve;
          });
        }
        return {
          status: 201,
          body: {
            voice: {
              id: "voice_bob_fresh01",
              displayName: "ボブの新しい声",
              prompt: "穏やかなささやき",
              language: "ja-JP",
              sampleUrl:
                "/api/voices/voice_bob_fresh01/sample?exp=1999999999&sig=bob_fresh",
              sampleDurationSec: 10,
              createdAt: "2027-01-02T03:00:00.000Z",
            },
            limits: { perUserMax: 5, used: 1, remaining: 4 },
          },
        };
      },
    }),
  });

  // 1) Authenticate as Alice and start BOTH an in-flight listCustomVoices and an in-flight createCustomVoice
  await app.press("id:nav-tab-settings");
  await app.type("id:settings-invite-input", ALICE_TOKEN);
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-feedback");

  await app.press("id:nav-tab-voices");
  await app.waitUntil(() => resolveAliceList !== null);

  await app.press("id:voice-chip-0");
  await app.press("id:voice-create-submit-btn");
  await app.waitFor("id:voice-creating-notice");
  await app.waitUntil(() => resolveAliceCreate !== null);

  // 2) Switch to Bob while Alice's requests are still pending
  await app.press("id:nav-tab-settings");
  await app.clear("id:settings-invite-input");
  await app.type("id:settings-invite-input", BOB_TOKEN);
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-auth-feedback");

  // 3) Now resolve Alice's stale in-flight list and create responses
  resolveAliceList!({
    status: 200,
    body: {
      voices: [
        {
          id: "voice_alice_stale_list",
          displayName: "アリス遅延リスト声",
          prompt: "漏れてはいけない声",
          language: "ja-JP",
          sampleUrl:
            "/api/voices/voice_alice_stale_list/sample?exp=1999999999&sig=stale1",
          sampleDurationSec: 9,
          createdAt: "2027-01-02T01:00:00.000Z",
        },
      ],
      limits: { perUserMax: 5, used: 1, remaining: 4 },
    } satisfies ListCustomVoicesResponse,
  });
  resolveAliceCreate!({
    status: 201,
    body: {
      voice: {
        id: "voice_alice_stale_create",
        displayName: "アリス遅延作成声",
        prompt: "漏れてはいけない作成声",
        language: "ja-JP",
        sampleUrl:
          "/api/voices/voice_alice_stale_create/sample?exp=1999999999&sig=stale2",
        sampleDurationSec: 11,
        createdAt: "2027-01-02T02:00:00.000Z",
      },
      limits: { perUserMax: 5, used: 2, remaining: 3 },
    },
  });

  // 4) Switch to Bob's Voices tab -> Alice's stale voices never appear & create button is NOT deadlocked
  await app.press("id:nav-tab-voices");
  await app.waitFor("id:custom-voices-empty");
  expect(app.shows("id:custom-voice-card-voice_alice_stale_list")).toBe(false);
  expect(app.shows("id:custom-voice-card-voice_alice_stale_create")).toBe(
    false,
  );
  expect(app.shows("id:voice-creating-notice")).toBe(false);

  // Bob can immediately create a voice without being locked by Alice's stale request
  await app.press("id:voice-chip-1");
  expect(app.enabled("id:voice-create-submit-btn")).toBe(true);
  await app.press("id:voice-create-submit-btn");
  await app.waitFor("id:custom-voice-card-voice_bob_fresh01");
  expect(app.shows("id:custom-voice-card-voice_alice_stale_create")).toBe(
    false,
  );
});

test("R2: voice preview and main PlaybackAdapter enforce bidirectional mutual exclusion across MediaSession play and mini-player navigation", async () => {
  const readyEpisode = makeEpisode({
    id: "ep_mutex_01",
    visibility: "public_curated",
    title: "双方向排他テスト音声",
    presetId: "sleep_breathing",
    voice: "Aoede",
    durationActualSec: 120,
    audioUrl: "/api/audio/ep_mutex_01",
  });

  const app = await open("./App.tsx", {
    width: 760,
    height: 1700,
    host: {
      handlers: {
        "yoshi.audio.capabilities": {
          gainBridge: true,
          volumeReadOnly: false,
          mediaSession: true,
        },
        "yoshi.audio.mediaSession": null,
      },
    },
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [readyEpisode] },
      },
      "GET http://127.0.0.1:8787/api/voices": {
        status: 200,
        body: {
          voices: [
            {
              id: "voice_mutex01",
              displayName: "試聴テストボイス",
              prompt: "やわらかな耳元ささやき",
              language: "ja-JP",
              sampleUrl:
                "/api/voices/voice_mutex01/sample?exp=1999999999&sig=mutex_sig",
              sampleDurationSec: 10,
              createdAt: "2027-01-02T00:00:00.000Z",
            },
          ],
          limits: { perUserMax: 5, used: 1, remaining: 4 },
        } satisfies ListCustomVoicesResponse,
      },
    }),
  });

  // 1) Open episode and start main playback
  await app.waitFor("id:episode-open-ep_mutex_01");
  await app.press("id:episode-open-ep_mutex_01");
  await app.press("id:player-play-toggle");
  expect(
    app
      .audio()
      .some(
        (c) =>
          c.command === "open" &&
          c.src === "http://127.0.0.1:8787/api/audio/ep_mutex_01",
      ),
  ).toBe(true);

  // 2) Navigate to Voices tab and start voice preview -> main episode is paused automatically
  await app.press("id:nav-tab-voices");
  await app.waitFor("id:voice-preview-btn-voice_mutex01");
  const pausesBeforePreview = app
    .audio()
    .filter(
      (c) => c.command === "pause" && c.src.includes("/api/audio/ep_mutex_01"),
    ).length;

  await app.press("id:voice-preview-btn-voice_mutex01");
  expect(app.texts()).toContain("■ 停止");
  const pausesAfterPreview = app
    .audio()
    .filter(
      (c) => c.command === "pause" && c.src.includes("/api/audio/ep_mutex_01"),
    ).length;
  expect(pausesAfterPreview).toBeGreaterThan(pausesBeforePreview);

  // 3) External MediaSession `play` action resumes main player -> immediately stops & closes voice preview!
  const previewClosesBeforeMediaPlay = app
    .audio()
    .filter(
      (c) =>
        (c.command === "close" || c.command === "pause") &&
        c.src.includes("voice_mutex01"),
    ).length;

  await app.host.send("yoshi.audio.action", { action: "play" });
  await app.waitUntil(() => !app.texts().includes("■ 停止"));
  const previewClosesAfterMediaPlay = app
    .audio()
    .filter(
      (c) =>
        (c.command === "close" || c.command === "pause") &&
        c.src.includes("voice_mutex01"),
    ).length;
  expect(previewClosesAfterMediaPlay).toBeGreaterThan(
    previewClosesBeforeMediaPlay,
  );

  // 4) Start preview again, then jump to Player via mini-player-dock title & open button -> stops preview cleanly!
  await app.press("id:voice-preview-btn-voice_mutex01");
  expect(app.texts()).toContain("■ 停止");
  const closesBeforeMiniDock = app
    .audio()
    .filter(
      (c) =>
        (c.command === "close" || c.command === "pause") &&
        c.src.includes("voice_mutex01"),
    ).length;

  await app.press("id:mini-player-open-title");
  expect(app.shows("id:view-player")).toBe(true);
  const closesAfterMiniDock = app
    .audio()
    .filter(
      (c) =>
        (c.command === "close" || c.command === "pause") &&
        c.src.includes("voice_mutex01"),
    ).length;
  expect(closesAfterMiniDock).toBeGreaterThan(closesBeforeMiniDock);

  // Also test mini-player-open-btn path
  await app.press("id:nav-tab-voices");
  await app.press("id:voice-preview-btn-voice_mutex01");
  expect(app.texts()).toContain("■ 停止");
  await app.press("id:mini-player-open-btn");
  expect(app.shows("id:view-player")).toBe(true);
  await app.press("id:nav-tab-voices");
  expect(app.texts()).not.toContain("■ 停止");
});

test("R3: voice preview auto-renews expired 403 sampleUrl once and renders persistent error in voices-error-banner (not voices-notice-banner)", async () => {
  let listVoicesCalls = 0;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1700,
    host: {
      handlers: {
        "yoshi.audio.capabilities": {
          gainBridge: true,
          volumeReadOnly: false,
          mediaSession: true,
        },
        "yoshi.audio.mediaSession": null,
      },
    },
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "GET http://127.0.0.1:8787/api/voices": () => {
        listVoicesCalls += 1;
        // First 2 calls (startup + opening Voices tab) serve expiring sig_v1; renewal call serves sig_v2
        const sig = listVoicesCalls <= 2 ? "sig_expired_v1" : "sig_renewed_v2";
        return {
          status: 200,
          body: {
            voices: [
              {
                id: "voice_renew01",
                displayName: "自動更新ボイス",
                prompt: "優しいささやき",
                language: "ja-JP",
                sampleUrl: `/api/voices/voice_renew01/sample?exp=1999999999&sig=${sig}`,
                sampleDurationSec: 12,
                createdAt: "2027-01-02T00:00:00.000Z",
              },
            ],
            limits: { perUserMax: 5, used: 1, remaining: 4 },
          } satisfies ListCustomVoicesResponse,
        };
      },
    }),
  });

  await app.press("id:nav-tab-voices");
  await app.waitFor("id:voice-preview-btn-voice_renew01");
  await app.waitUntil(() => listVoicesCalls >= 2);

  // 1) Start preview -> opens expired sig_v1
  await app.press("id:voice-preview-btn-voice_renew01");
  expect(
    app
      .audio()
      .some(
        (c) =>
          c.command === "open" && c.src.includes("sig=sig_expired_v1"),
      ),
  ).toBe(true);

  // 2) Trigger HTTP 403 stream_error -> automatically refreshes /api/voices once & replays sig_renewed_v2!
  const callsBeforeRenew = listVoicesCalls;
  await app.host.send("yoshi.audio.action", {
    action: "stream_error",
    code: "403",
    message: "HTTP 403 INVALID_MEDIA_SIGNATURE",
  });

  await app.waitUntil(() =>
    app
      .audio()
      .some(
        (c) => c.command === "open" && c.src.includes("sig=sig_renewed_v2"),
      ),
  );
  expect(listVoicesCalls).toBe(callsBeforeRenew + 1);
  expect(app.texts()).toContain("■ 停止");
  expect(app.shows("id:voices-error-banner")).toBe(false);

  // 3) Trigger a SECOND stream_error on the retried preview -> no retry loop, stops cleanly, renders voices-error-banner (NOT voices-notice-banner)!
  const callsAfterFirstRenew = listVoicesCalls;
  await app.host.send("yoshi.audio.action", {
    action: "stream_error",
    code: "network",
    message: "Persistent stream failure",
  });

  await app.waitFor("id:voices-error-banner");
  expect(listVoicesCalls).toBe(callsAfterFirstRenew);
  expect(app.shows("id:voices-notice-banner")).toBe(false);
  expect(app.texts()).not.toContain("■ 停止");
  expect(
    app.texts().some((line) => line.includes("Persistent stream failure")),
  ).toBe(true);
});

test("PR7: Create view presents all 6 presets (including rainy_cafe_roleplay and sleep_clinic_roleplay) and submits selected roleplay preset", async () => {
  const createdPayloads: Array<Record<string, unknown>> = [];

  const app = await open("./App.tsx", {
    width: 760,
    height: 1700,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "POST http://127.0.0.1:8787/api/episodes": (req) => {
        const parsed = JSON.parse(String(req.body ?? "{}")) as Record<
          string,
          unknown
        >;
        createdPayloads.push(parsed);
        return {
          status: 202,
          body: makeEpisode({
            id: "ep_roleplay_01",
            title: "眠りのカウンセリング",
            presetId: String(parsed.presetId ?? "sleep_clinic_roleplay") as EpisodeSummary["presetId"],
            voice: String(parsed.voice ?? "Despina") as EpisodeSummary["voice"],
            durationTargetMin: Number(parsed.durationTargetMin ?? 3) as EpisodeSummary["durationTargetMin"],
            status: "ready",
            progressDone: 3,
            progressTotal: 3,
          }),
        };
      },
    }),
  });

  await app.press("id:nav-tab-create");
  await app.waitFor("id:preset-option-rainy_cafe_roleplay");
  expect(app.shows("id:preset-option-yoshiyoshi_comfort")).toBe(true);
  expect(app.shows("id:preset-option-sleep_breathing")).toBe(true);
  expect(app.shows("id:preset-option-rainy_night_talk")).toBe(true);
  expect(app.shows("id:preset-option-goodnight_counting")).toBe(true);
  expect(app.shows("id:preset-option-rainy_cafe_roleplay")).toBe(true);
  expect(app.shows("id:preset-option-sleep_clinic_roleplay")).toBe(true);
  expect(app.texts()).toContain("雨の夜カフェ");
  expect(app.texts()).toContain("眠りのカウンセリング");

  // Select rainy_cafe_roleplay -> defaults to Aoede + rain
  await app.press("id:preset-option-rainy_cafe_roleplay");
  await app.press("id:preset-option-sleep_clinic_roleplay");
  await app.press("id:create-submit-btn");

  await app.waitUntil(() => createdPayloads.length === 1);
  expect(createdPayloads[0]?.presetId).toBe("sleep_clinic_roleplay");
  expect(createdPayloads[0]?.voice).toBe("Despina");
  expect(createdPayloads[0]?.ambient).toBe("night_breeze");
});

test("PR7: Player script viewer supports read-only mode, inline segment editing, player audio reload with updated version, quota refresh, and < 4 KiB Storage budget", async () => {
  const curatedEp = makeEpisode({
    id: "curated_readonly_01",
    visibility: "public_curated",
    title: "厳選・雨の夜カフェ",
    presetId: "rainy_cafe_roleplay",
    voice: "Aoede",
    status: "ready",
    audioUrl: "/api/audio/curated_readonly_01",
  });
  const editableEp = makeEpisode({
    id: "ep_editable_01",
    visibility: "private",
    title: "マイ・雨の夜カフェ",
    presetId: "rainy_cafe_roleplay",
    voice: "Aoede",
    status: "ready",
    durationActualSec: 40,
    audioUrl: "/api/audio/ep_editable_01?exp=1999999999&sig=sig_v1&v=1000",
  });

  const regenRequests: Array<Record<string, unknown>> = [];
  let meQuotaCalls = 0;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1900,
    host: {
      handlers: {
        "yoshi.audio.capabilities": {
          gainBridge: true,
          volumeReadOnly: false,
          mediaSession: true,
        },
        "yoshi.audio.mediaSession": null,
      },
    },
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": () => {
        meQuotaCalls += 1;
        const used = regenRequests.length > 0 ? 4 : 3;
        return {
          status: 200,
          body: {
            authenticated: true,
            authMode: "invite",
            role: "invite",
            ownerId: "inv_alice",
            label: "Alice",
            quota: {
              dayBucket: "2027-01-02",
              timezone: "Asia/Tokyo",
              dailyLimitMinutes: 10,
              usedMinutes: used,
              remainingMinutes: 10 - used,
            },
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [curatedEp, editableEp] },
      },
      "GET http://127.0.0.1:8787/api/episodes/curated_readonly_01": {
        status: 200,
        body: {
          ...curatedEp,
          canRegenerateSegments: false,
          segments: [
            {
              index: 0,
              text: "雨の音が静かに響いていますね。",
              pauseAfterMs: 1200,
              panStart: -0.35,
              panEnd: -0.35,
            },
          ],
        },
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_editable_01": {
        status: 200,
        body: {
          ...editableEp,
          canRegenerateSegments: true,
          segments: [
            {
              index: 0,
              text: "いらっしゃいませ。今夜もゆっくりどうぞ。",
              pauseAfterMs: 1000,
              panStart: -0.35,
              panEnd: -0.35,
            },
            {
              index: 1,
              text: "温かい飲み物を置いておきますね。",
              pauseAfterMs: 1500,
              panStart: 0.35,
              panEnd: 0.35,
            },
          ],
        },
      },
      "POST http://127.0.0.1:8787/api/episodes/ep_editable_01/segments/1/regenerate":
        (req) => {
          const body = JSON.parse(String(req.body ?? "{}")) as Record<
            string,
            unknown
          >;
          regenRequests.push(body);
          return {
            status: 200,
            body: {
              regeneratedIndex: 1,
              audioVersion: "2000",
              episode: {
                ...editableEp,
                durationActualSec: 44,
                audioUrl:
                  "/api/audio/ep_editable_01?exp=1999999999&sig=sig_v2&v=2000",
                canRegenerateSegments: true,
                segments: [
                  {
                    index: 0,
                    text: "いらっしゃいませ。今夜もゆっくりどうぞ。",
                    pauseAfterMs: 1000,
                    panStart: -0.35,
                    panEnd: -0.35,
                  },
                  {
                    index: 1,
                    text: String(body.text ?? "温かい飲み物を置いておきますね。"),
                    pauseAfterMs: Number(body.pauseAfterMs ?? 1500),
                    panStart: Number(body.pan ?? 0.35),
                    panEnd: Number(body.pan ?? 0.35),
                  },
                ],
              },
            },
          };
        },
    }),
  });

  // 1) Open curated episode -> read-only script viewer, no edit button
  await app.waitFor("id:episode-open-curated_readonly_01");
  await app.press("id:episode-open-curated_readonly_01");
  await app.waitFor("id:player-script-toggle");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:player-script-readonly-badge");
  expect(app.shows("id:segment-row-0")).toBe(true);
  expect(app.texts()).toContain("雨の音が静かに響いていますね。");
  expect(app.shows("id:segment-edit-btn-0")).toBe(false);

  // 2) Switch to editable private episode -> open script panel -> edit segment 1
  await app.press("id:nav-tab-library");
  await app.waitFor("id:episode-open-ep_editable_01");
  await app.press("id:episode-open-ep_editable_01");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:segment-edit-btn-1");
  expect(app.shows("id:player-script-readonly-badge")).toBe(false);

  await app.press("id:segment-edit-btn-1");
  await app.waitFor("id:segment-editor-1");

  // Disallowed <whisper> tag and punctuation-only text (F2) show inline validation error and block submit
  await app.clear("id:segment-edit-text-1");
  await app.type("id:segment-edit-text-1", "<whisper>だめ</whisper>");
  await app.waitFor("id:segment-edit-validation-error");

  await app.clear("id:segment-edit-text-1");
  await app.type("id:segment-edit-text-1", "<breath> …");
  await app.waitFor("id:segment-edit-validation-error");

  // Valid edit: text + pan (-0.75) + pause (2500ms) -> submit
  await app.clear("id:segment-edit-text-1");
  await app.type(
    "id:segment-edit-text-1",
    "カモミールティーをどうぞ。<short pause> ゆっくり休んでね。",
  );
  await app.press("id:segment-edit-pan-1--0.75");
  await app.press("id:segment-edit-pause-1-2500");

  const meCallsBeforeSubmit = meQuotaCalls;
  await app.press("id:segment-regenerate-submit-1");
  await app.waitFor("id:segment-regen-notice");

  expect(regenRequests.length).toBe(1);
  expect(regenRequests[0]).toEqual({
    text: "カモミールティーをどうぞ。<short pause> ゆっくり休んでね。",
    pan: -0.75,
    pauseAfterMs: 2500,
  });
  expect(app.texts()).toContain(
    "カモミールティーをどうぞ。<short pause> ゆっくり休んでね。",
  );

  // Quota refreshed after regeneration
  await app.waitUntil(() => meQuotaCalls > meCallsBeforeSubmit);

  // Pressing play now opens the new versioned MP3 URL (v=2000)!
  await app.press("id:player-play-toggle");
  expect(
    app
      .audio()
      .some(
        (c) =>
          c.command === "open" &&
          c.src.includes("sig=sig_v2&v=2000"),
      ),
  ).toBe(true);

  // Storage payload remains well below 4 KiB (scripts are never persisted in Storage)
  const rawPrefs = app.storage()[PREFERENCES_STORAGE_KEY] ?? "{}";
  expect(utf8ByteLength(rawPrefs)).toBeLessThan(MAX_PREFERENCES_BYTES);
  expect(rawPrefs.includes("カモミールティー")).toBe(false);
});

test("PR7: Switching episode or invite code while segment regeneration is in flight prevents stale response crosstalk", async () => {
  const epA = makeEpisode({
    id: "ep_race_a",
    visibility: "private",
    title: "エピソードA",
    presetId: "rainy_cafe_roleplay",
    voice: "Aoede",
    status: "ready",
    audioUrl: "/api/audio/ep_race_a?exp=1999999999&sig=sig_a1&v=100",
  });
  const epB = makeEpisode({
    id: "ep_race_b",
    visibility: "private",
    title: "エピソードB",
    presetId: "sleep_clinic_roleplay",
    voice: "Despina",
    status: "ready",
    audioUrl: "/api/audio/ep_race_b?exp=1999999999&sig=sig_b1&v=100",
  });

  let resolveRegenA: ((res: { status: number; body: unknown }) => void) | null =
    null;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1800,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [epA, epB] },
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_race_a": {
        status: 200,
        body: {
          ...epA,
          canRegenerateSegments: true,
          segments: [
            {
              index: 0,
              text: "元のA台詞です。",
              pauseAfterMs: 1000,
              panStart: 0,
              panEnd: 0,
            },
          ],
        },
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_race_b": {
        status: 200,
        body: {
          ...epB,
          canRegenerateSegments: true,
          segments: [
            {
              index: 0,
              text: "元のB台詞です。",
              pauseAfterMs: 1500,
              panStart: 0,
              panEnd: 0,
            },
          ],
        },
      },
      "POST http://127.0.0.1:8787/api/episodes/ep_race_a/segments/0/regenerate":
        () =>
          new Promise((resolve) => {
            resolveRegenA = resolve;
          }),
    }),
  });

  // Start regeneration on Episode A (empty `{}` re-roll)
  await app.waitFor("id:episode-open-ep_race_a");
  await app.press("id:episode-open-ep_race_a");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:segment-edit-btn-0");
  await app.press("id:segment-edit-btn-0");
  await app.press("id:segment-regenerate-submit-0");
  await app.waitUntil(() => resolveRegenA !== null);

  // Switch to Episode B before A's regeneration finishes!
  await app.press("id:nav-tab-library");
  await app.waitFor("id:episode-open-ep_race_b");
  await app.press("id:episode-open-ep_race_b");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:segment-row-0");
  expect(app.texts()).toContain("エピソードB");
  expect(app.texts()).toContain("元のB台詞です。");

  // Resolve stale A response now -> MUST NOT overwrite Player (still showing Episode B)!
  resolveRegenA!({
    status: 200,
    body: {
      regeneratedIndex: 0,
      audioVersion: "999",
      episode: {
        ...epA,
        audioUrl: "/api/audio/ep_race_a?exp=1999999999&sig=sig_a2&v=999",
        canRegenerateSegments: true,
        segments: [
          {
            index: 0,
            text: "古いAの再生成結果（混入禁止）",
            pauseAfterMs: 1000,
            panStart: 0,
            panEnd: 0,
          },
        ],
      },
    },
  });

  await Promise.resolve();
  await Promise.resolve();
  expect(app.texts()).toContain("エピソードB");
  expect(app.texts()).toContain("元のB台詞です。");
  expect(app.texts()).not.toContain("古いAの再生成結果（混入禁止）");
  expect(app.shows("id:segment-regen-notice")).toBe(false);
});

test("PR7: Clearing/switching invite token while segment regeneration is in flight prevents stale response writeback, and empty {} re-roll sends empty JSON body", async () => {
  const epPrivate = makeEpisode({
    id: "ep_token_race_01",
    visibility: "private",
    title: "トークン切替テスト",
    presetId: "rainy_cafe_roleplay",
    voice: "Aoede",
    status: "ready",
    audioUrl: "/api/audio/ep_token_race_01?exp=1999999999&sig=sig_t1&v=100",
  });

  const capturedBodies: unknown[] = [];
  let resolveRegen: ((res: { status: number; body: unknown }) => void) | null =
    null;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1800,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization ?? "";
        if (auth === "Bearer yoshi_alice_token") {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_alice",
              label: "Alice",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 2,
                remainingMinutes: 8,
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            authenticated: false,
            authMode: "invite",
            role: "visitor",
            ownerId: null,
            label: null,
            quota: null,
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization ?? "";
        return {
          status: 200,
          body: {
            episodes:
              auth === "Bearer yoshi_alice_token" ? [epPrivate] : [],
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_token_race_01": {
        status: 200,
        body: {
          ...epPrivate,
          canRegenerateSegments: true,
          segments: [
            {
              index: 0,
              text: "そのまま再抽選する台詞です。",
              pauseAfterMs: 1500,
              panStart: 0,
              panEnd: 0,
            },
          ],
        },
      },
      "POST http://127.0.0.1:8787/api/episodes/ep_token_race_01/segments/0/regenerate":
        (req) => {
          capturedBodies.push(JSON.parse(String(req.body ?? "{}")));
          return new Promise((resolve) => {
            resolveRegen = resolve;
          });
        },
    }),
  });

  // Authenticate with Alice's invite token
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-invite-input");
  await app.type("id:settings-invite-input", "yoshi_alice_token");
  await app.press("id:settings-validate-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("認証を確認しました")),
  );

  // Open Alice's private episode, open segment editor, and submit WITHOUT changing text/pan/pause (empty `{}` re-roll)
  await app.press("id:nav-tab-library");
  await app.waitFor("id:episode-open-ep_token_race_01");
  await app.press("id:episode-open-ep_token_race_01");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:segment-edit-btn-0");
  await app.press("id:segment-edit-btn-0");
  await app.press("id:segment-regenerate-submit-0");
  await app.waitUntil(() => resolveRegen !== null);
  expect(capturedBodies).toEqual([{}]);

  // Clear invite token while regeneration is in flight -> private episode evicted from Player!
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-clear-token-btn");
  await app.press("id:settings-clear-token-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("招待コードをクリアしました")),
  );

  // Resolve stale regeneration response -> MUST NOT leak back into Player or Library!
  resolveRegen!({
    status: 200,
    body: {
      regeneratedIndex: 0,
      audioVersion: "888",
      episode: {
        ...epPrivate,
        audioUrl: "/api/audio/ep_token_race_01?exp=1999999999&sig=sig_t2&v=888",
        canRegenerateSegments: true,
        segments: [
          {
            index: 0,
            text: "退避後の古い応答（混入禁止）",
            pauseAfterMs: 1500,
            panStart: 0,
            panEnd: 0,
          },
        ],
      },
    },
  });

  await Promise.resolve();
  await Promise.resolve();
  await app.press("id:nav-tab-player");
  expect(app.shows("id:player-empty-card")).toBe(true);
  expect(app.texts()).not.toContain("退避後の古い応答（混入禁止）");
});

test("PR7 F1: Editing settings-invite-input without clicking validate keeps draft isolated from in-flight regeneration /api/me refresh", async () => {
  const epAlice = makeEpisode({
    id: "ep_f1_draft_01",
    visibility: "private",
    title: "F1 下書き隔離テスト",
    presetId: "rainy_cafe_roleplay",
    voice: "Aoede",
    status: "ready",
    audioUrl: "/api/audio/ep_f1_draft_01?exp=1999999999&sig=sig_f1_1&v=100",
  });

  const meAuthHeaders: string[] = [];
  let resolveRegen: ((res: { status: number; body: unknown }) => void) | null =
    null;

  const app = await open("./App.tsx", {
    width: 760,
    height: 1800,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization ?? "";
        meAuthHeaders.push(auth);
        if (auth === "Bearer yoshi_alice_f1") {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_alice",
              label: "Alice",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 3,
                remainingMinutes: 7,
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            authenticated: false,
            authMode: "invite",
            role: "visitor",
            ownerId: null,
            label: null,
            quota: null,
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes": (req) => {
        const auth = req.headers.authorization ?? req.headers.Authorization ?? "";
        return {
          status: 200,
          body: {
            episodes: auth === "Bearer yoshi_alice_f1" ? [epAlice] : [],
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_f1_draft_01": {
        status: 200,
        body: {
          ...epAlice,
          canRegenerateSegments: true,
          segments: [
            {
              index: 0,
              text: "元の台詞です。",
              pauseAfterMs: 1000,
              panStart: 0,
              panEnd: 0,
            },
          ],
        },
      },
      "POST http://127.0.0.1:8787/api/episodes/ep_f1_draft_01/segments/0/regenerate":
        () =>
          new Promise((resolve) => {
            resolveRegen = resolve;
          }),
    }),
  });

  // Authenticate as Alice
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-invite-input");
  await app.type("id:settings-invite-input", "yoshi_alice_f1");
  await app.press("id:settings-validate-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("認証を確認しました")),
  );

  // Start segment regeneration on Alice's episode
  await app.press("id:nav-tab-library");
  await app.waitFor("id:episode-open-ep_f1_draft_01");
  await app.press("id:episode-open-ep_f1_draft_01");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:segment-edit-btn-0");
  await app.press("id:segment-edit-btn-0");
  await app.press("id:segment-regenerate-submit-0");
  await app.waitUntil(() => resolveRegen !== null);

  // Navigate to Settings and type a DIFFERENT draft token WITHOUT pressing validate!
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-invite-input");
  await app.clear("id:settings-invite-input");
  await app.type("id:settings-invite-input", "yoshi_bob_unsaved_draft");

  // Complete Alice's regeneration while Bob's draft sits unsaved in Settings input
  const meCallsBeforeResolve = meAuthHeaders.length;
  resolveRegen!({
    status: 200,
    body: {
      regeneratedIndex: 0,
      audioVersion: "555",
      episode: {
        ...epAlice,
        audioUrl: "/api/audio/ep_f1_draft_01?exp=1999999999&sig=sig_f1_2&v=555",
        canRegenerateSegments: true,
        segments: [
          {
            index: 0,
            text: "再生成後の台詞です。",
            pauseAfterMs: 1000,
            panStart: 0,
            panEnd: 0,
          },
        ],
      },
    },
  });

  await app.waitUntil(() => meAuthHeaders.length > meCallsBeforeResolve);
  // The /api/me refresh MUST use Alice's committed token, NEVER Bob's unsaved draft!
  expect(meAuthHeaders[meAuthHeaders.length - 1]).toBe("Bearer yoshi_alice_f1");
  expect(
    meAuthHeaders.some((h) => h.includes("yoshi_bob_unsaved_draft")),
  ).toBe(false);
});

test("PR9 BYOK: hides card when byokEnabled=false; shows auth-required/disclosures when enabled, never writes key to Storage, clears on token switch/clear, and sends header ONLY on createEpisode & regenerateSegment", async () => {
  const byokSecret = "AIzaSyClientMemoryOnlyByokKey123456";

  // 1) When byokEnabled=false, BYOK card is hidden in Settings
  const disabledApp = await open("./App.tsx", {
    width: 430,
    height: 1200,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "GET http://127.0.0.1:8787/api/me": {
        status: 200,
        body: {
          ...DEV_ME_STUB,
          byokEnabled: false,
          privateEpisodeCount: 2,
          maxPrivateEpisodesPerUser: 20,
        } satisfies AuthMeResponse,
      },
    }),
  });
  await disabledApp.press("id:nav-tab-settings");
  await disabledApp.waitFor("id:settings-private-episode-count");
  expect(disabledApp.shows("id:settings-byok-card")).toBe(false);
  expect(disabledApp.texts()).toContain("保存数: 2 / 20");

  // 2) When byokEnabled=true in invite mode:
  //    - unauthenticated visitor sees auth-required notice
  //    - authenticated user applies BYOK key in memory only, sees disclosures & badges
  //    - Storage NEVER contains the BYOK key
  //    - X-Gemini-Api-Key is ONLY sent on createEpisode & regenerateSegment (NEVER /api/me, /api/voices, /api/episodes GET)
  //    - custom voice warning blocks BYOK create and quick-switch to prebuilt works
  //    - switching / clearing invite token immediately clears in-memory BYOK key
  const customVoice: CustomVoiceSummary = {
    id: "voice_byokui00001",
    displayName: "カスタム音声テスト",
    prompt: "やさしい声",
    language: "ja-JP",
    sampleUrl: "/api/voices/voice_byokui00001/sample?exp=1999999999&sig=s1",
    sampleDurationSec: 6,
    createdAt: "2027-01-02T00:00:00.000Z",
  };
  const readyPrebuiltEp = makeEpisode({
    id: "ep_byok_regen_01",
    visibility: "private",
    title: "BYOK 再生成テスト",
    voice: "Achernar",
    canRegenerateSegments: true,
    segments: [
      {
        index: 0,
        text: "おやすみなさい。",
        pauseAfterMs: 1000,
        panStart: 0,
        panEnd: 0,
      },
    ],
  });

  const nonByokEndpointByokHeaders: Array<string | undefined> = [];
  const createByokHeaders: Array<string | undefined> = [];
  const regenByokHeaders: Array<string | undefined> = [];

  const getHeaderCI = (
    headers: Record<string, string>,
    name: string,
  ): string | undefined => {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) {
        return v;
      }
    }
    return undefined;
  };

  const app = await open("./App.tsx", {
    width: 430,
    height: 1500,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": (req) => {
        nonByokEndpointByokHeaders.push(
          getHeaderCI(req.headers, BYOK_API_KEY_HEADER),
        );
        const auth = getHeaderCI(req.headers, "authorization") ?? "";
        if (auth === "Bearer yoshi_user_one") {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_one",
              label: "友人1",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 3,
                remainingMinutes: 7,
              },
              byokEnabled: true,
              privateEpisodeCount: 4,
              maxPrivateEpisodesPerUser: 20,
            } satisfies AuthMeResponse,
          };
        }
        if (auth === "Bearer yoshi_user_two") {
          return {
            status: 200,
            body: {
              authenticated: true,
              authMode: "invite",
              role: "invite",
              ownerId: "inv_two",
              label: "友人2",
              quota: {
                dayBucket: "2027-01-02",
                timezone: "Asia/Tokyo",
                dailyLimitMinutes: 10,
                usedMinutes: 0,
                remainingMinutes: 10,
              },
              byokEnabled: true,
              privateEpisodeCount: 1,
              maxPrivateEpisodesPerUser: 20,
            } satisfies AuthMeResponse,
          };
        }
        return {
          status: 200,
          body: {
            authenticated: false,
            authMode: "invite",
            role: "visitor",
            ownerId: null,
            label: null,
            quota: null,
            byokEnabled: true,
            privateEpisodeCount: 0,
            maxPrivateEpisodesPerUser: 20,
          } satisfies AuthMeResponse,
        };
      },
      "GET http://127.0.0.1:8787/api/voices": (req) => {
        nonByokEndpointByokHeaders.push(
          getHeaderCI(req.headers, BYOK_API_KEY_HEADER),
        );
        const auth = getHeaderCI(req.headers, "authorization") ?? "";
        if (!auth) {
          return {
            status: 401,
            body: { error: { code: "UNAUTHORIZED", message: "auth required" } },
          };
        }
        return {
          status: 200,
          body: {
            voices: [customVoice],
            limits: { perUserMax: 5, used: 1, remaining: 4 },
          } satisfies ListCustomVoicesResponse,
        };
      },
      "GET http://127.0.0.1:8787/api/episodes": (req) => {
        nonByokEndpointByokHeaders.push(
          getHeaderCI(req.headers, BYOK_API_KEY_HEADER),
        );
        const auth = getHeaderCI(req.headers, "authorization") ?? "";
        return {
          status: 200,
          body: {
            episodes: auth === "Bearer yoshi_user_one" ? [readyPrebuiltEp] : [],
          },
        };
      },
      "GET http://127.0.0.1:8787/api/episodes/ep_byok_regen_01": (req) => {
        nonByokEndpointByokHeaders.push(
          getHeaderCI(req.headers, BYOK_API_KEY_HEADER),
        );
        return { status: 200, body: readyPrebuiltEp };
      },
      "POST http://127.0.0.1:8787/api/episodes": (req) => {
        createByokHeaders.push(getHeaderCI(req.headers, BYOK_API_KEY_HEADER));
        return {
          status: 202,
          body: makeEpisode({
            id: "ep_created_byok_01",
            status: "ready",
            voice: "Achernar",
            title: "BYOK 生成完了",
          }),
        };
      },
      "POST http://127.0.0.1:8787/api/episodes/ep_byok_regen_01/segments/0/regenerate":
        (req) => {
          regenByokHeaders.push(getHeaderCI(req.headers, BYOK_API_KEY_HEADER));
          return {
            status: 200,
            body: {
              regeneratedIndex: 0,
              audioVersion: "888",
              episode: {
                ...readyPrebuiltEp,
                audioUrl:
                  "/api/audio/ep_byok_regen_01?exp=1999999999&sig=sig_byok&v=888",
                segments: [
                  {
                    index: 0,
                    text: "BYOK で再生成されました。",
                    pauseAfterMs: 1000,
                    panStart: 0,
                    panEnd: 0,
                  },
                ],
              },
            },
          };
        },
    }),
  });

  // Unauthenticated visitor in invite mode sees BYOK card with auth-required notice & free-tier disclosure
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-byok-card");
  expect(app.shows("id:settings-byok-auth-required")).toBe(true);
  expect(
    app.texts().some((line) => line.includes("Google AI Studio")),
  ).toBe(true);

  // Authenticate with invite code #1
  await app.type("id:settings-invite-input", "yoshi_user_one");
  await app.press("id:settings-validate-btn");
  await app.waitFor("id:settings-byok-input");
  expect(app.texts()).toContain("保存数: 4 / 20");

  // Apply BYOK key in memory only
  await app.type("id:settings-byok-input", byokSecret);
  await app.press("id:settings-byok-apply-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("設定済み（メモリのみ）")),
  );
  // Plaintext key must NEVER be echoed in rendered text or persisted to Storage!
  expect(app.texts().some((line) => line.includes(byokSecret))).toBe(false);
  expect(JSON.stringify(app.storage()).includes(byokSecret)).toBe(false);

  // Create view shows BYOK badge & private retention count
  await app.press("id:nav-tab-create");
  await app.waitFor("id:create-byok-badge");
  expect(app.texts()).toContain("自分の API キー使用中（サーバー枠消費なし）");
  expect(app.texts()).toContain("保存数: 4 / 20");

  // Selecting custom voice while BYOK is active displays warning and disables submit
  await app.waitFor("id:voice-option-voice_byokui00001");
  await app.press("id:voice-option-voice_byokui00001");
  await app.waitFor("id:create-byok-custom-voice-warning");
  expect(app.enabled("id:create-submit-btn")).toBe(false);

  // Quick-switch back to prebuilt voice re-enables submit and sends X-Gemini-Api-Key
  await app.press("id:create-byok-switch-prebuilt-btn");
  await app.waitUntil(() => !app.shows("id:create-byok-custom-voice-warning"));
  expect(app.enabled("id:create-submit-btn")).toBe(true);

  await app.press("id:create-submit-btn");
  await app.waitUntil(() => createByokHeaders.length === 1);
  expect(createByokHeaders[0]).toBe(byokSecret);

  // Player view shows BYOK badge and sends X-Gemini-Api-Key on regenerateSegment
  await app.press("id:nav-tab-library");
  await app.waitFor("id:episode-open-ep_byok_regen_01");
  await app.press("id:episode-open-ep_byok_regen_01");
  await app.waitFor("id:player-byok-badge");
  await app.press("id:player-script-toggle");
  await app.waitFor("id:segment-edit-btn-0");
  await app.press("id:segment-edit-btn-0");
  await app.press("id:segment-regenerate-submit-0");
  await app.waitUntil(() => regenByokHeaders.length === 1);
  expect(regenByokHeaders[0]).toBe(byokSecret);

  // Switching to a different invite code immediately clears the in-memory BYOK key!
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-invite-input");
  await app.clear("id:settings-invite-input");
  await app.type("id:settings-invite-input", "yoshi_user_two");
  await app.press("id:settings-validate-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("未設定（サーバー管理枠を使用）")),
  );

  // Re-apply BYOK key, then clear invite token -> also clears in-memory BYOK key immediately
  await app.type("id:settings-byok-input", byokSecret);
  await app.press("id:settings-byok-apply-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("設定済み（メモリのみ）")),
  );
  await app.press("id:settings-clear-token-btn");
  await app.waitFor("id:settings-byok-auth-required");

  // Final assertions:
  // 1) Storage NEVER contained the BYOK key across the entire session
  expect(JSON.stringify(app.storage()).includes(byokSecret)).toBe(false);
  // 2) GET endpoints (/api/me, /api/voices, /api/episodes, /api/episodes/:id) NEVER received X-Gemini-Api-Key
  expect(nonByokEndpointByokHeaders.length).toBeGreaterThan(0);
  expect(nonByokEndpointByokHeaders.every((val) => val === undefined)).toBe(
    true,
  );
});

test("PR9 F1 & F2: unauthenticated dev mode requires auth for BYOK card, and clearing BYOK key or switching invite aborts in-flight createEpisode without stale state contamination", async () => {
  const byokSecret = "AIzaSyF1AbortTestByokKey1234567890";

  // F2: authMode="dev" with authenticated=false (e.g. YOSHI_DEV_TOKEN enabled on loopback)
  // MUST show settings-byok-auth-required and hide settings-byok-input!
  const devUnauthApp = await open("./App.tsx", {
    width: 430,
    height: 1200,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "GET http://127.0.0.1:8787/api/me": {
        status: 200,
        body: {
          authenticated: false,
          authMode: "dev",
          role: "visitor",
          ownerId: null,
          label: null,
          quota: null,
          byokEnabled: true,
          privateEpisodeCount: 0,
          maxPrivateEpisodesPerUser: 20,
        } satisfies AuthMeResponse,
      },
    }),
  });
  await devUnauthApp.press("id:nav-tab-settings");
  await devUnauthApp.waitFor("id:settings-byok-card");
  expect(devUnauthApp.shows("id:settings-byok-auth-required")).toBe(true);
  expect(devUnauthApp.shows("id:settings-byok-input")).toBe(false);

  // F1: In-flight BYOK createEpisode is aborted and ignored if user clears BYOK key before response arrives
  let resolveStaleCreate: ((res: StubResponse) => void) | null = null;
  let staleCreatePolled = false;

  const app = await open("./App.tsx", {
    width: 430,
    height: 1400,
    network: baseNetwork({
      "GET http://127.0.0.1:8787/api/me": {
        status: 200,
        body: {
          ...DEV_ME_STUB,
          byokEnabled: true,
          privateEpisodeCount: 0,
          maxPrivateEpisodesPerUser: 20,
        } satisfies AuthMeResponse,
      },
      "GET http://127.0.0.1:8787/api/episodes": {
        status: 200,
        body: { episodes: [] },
      },
      "POST http://127.0.0.1:8787/api/episodes": () =>
        new Promise<StubResponse>((resolve) => {
          resolveStaleCreate = resolve;
        }),
      "GET http://127.0.0.1:8787/api/episodes/ep_stale_byok_f1": () => {
        staleCreatePolled = true;
        return {
          status: 200,
          body: makeEpisode({
            id: "ep_stale_byok_f1",
            title: "汚染してはいけない古い応答",
            status: "ready",
          }),
        };
      },
    }),
  });

  // Apply BYOK key in Settings
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-byok-input");
  await app.type("id:settings-byok-input", byokSecret);
  await app.press("id:settings-byok-apply-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("設定済み（メモリのみ）")),
  );

  // Trigger createEpisode in Workshop -> stays in flight
  await app.press("id:nav-tab-create");
  await app.waitFor("id:create-byok-badge");
  await app.press("id:create-submit-btn");
  await app.waitUntil(() => resolveStaleCreate !== null);
  expect(app.enabled("id:create-submit-btn")).toBe(false);

  // Clear BYOK key while createEpisode is still in flight
  await app.press("id:nav-tab-settings");
  await app.waitFor("id:settings-byok-clear-btn");
  await app.press("id:settings-byok-clear-btn");
  await app.waitUntil(() =>
    app.texts().some((line) => line.includes("未設定（サーバー管理枠を使用）")),
  );

  // Late response from the aborted BYOK create arrives -> MUST NOT contaminate activeGeneration, library, or polling!
  resolveStaleCreate!({
    status: 202,
    body: makeEpisode({
      id: "ep_stale_byok_f1",
      title: "汚染してはいけない古い応答",
      status: "queued",
      audioUrl: null,
      durationActualSec: null,
    }),
  });
  await new Promise((r) => setTimeout(r, 80));

  await app.press("id:nav-tab-create");
  await app.waitFor("id:view-create");
  expect(app.shows("id:generation-progress-card")).toBe(false);
  expect(app.enabled("id:create-submit-btn")).toBe(true);
  expect(app.texts().some((line) => line.includes("汚染してはいけない古い応答"))).toBe(
    false,
  );

  await app.press("id:nav-tab-library");
  await app.waitFor("id:view-library");
  expect(app.shows("id:episode-card-ep_stale_byok_f1")).toBe(false);
  expect(staleCreatePolled).toBe(false);
});
