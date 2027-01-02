import {
  AMBIENTS,
  AMBIENT_MAP,
  BYOK_API_KEY_MAX_CHARS,
  CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS,
  CUSTOM_VOICE_PROMPT_MAX_CHARS,
  DURATION_TIERS,
  GAIN_STEPS,
  MAX_CUSTOM_HINT_CHARS,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_MAP,
  REGENERATE_SEGMENT_TEXT_MAX_CHARS,
  SEGMENT_EDIT_PAN_OPTIONS,
  SEGMENT_EDIT_PAUSE_OPTIONS_MS,
  SLEEP_TIMER_OPTIONS,
  TRIGGERS,
  TRIGGER_INTENSITIES,
  VOICES,
  VOICE_MAP,
  isDesignedVoiceId,
  isTerminalEpisodeStatus,
  isVoiceId,
  validateByokApiKey,
  validateCreateCustomVoiceRequest,
  validateCreateEpisodeRequest,
  validateRegenerateSegmentRequest,
  type AmbientId,
  type AmbientMeta,
  type AnyVoiceId,
  type AuthMeResponse,
  type AuthRole,
  type CustomVoiceLimits,
  type CustomVoiceSummary,
  type DurationTier,
  type EpisodeDetail,
  type EpisodeStatus,
  type EpisodeSummary,
  type GainStep,
  type PlaybackMode,
  type PresetId,
  type PresetMeta,
  type RegenerateSegmentRequest,
  type ScriptSegment,
  type SleepTimerMinutes,
  type TriggerIntensity,
  type TriggerMeta,
  type VoiceMeta,
} from "@yoshiyoshi/shared";
import {
  AudioPlayer,
  Scroll,
  Storage,
  Text,
  View,
  batch,
  cleanup,
  computed,
  host,
  mount,
  openUrl,
  platform,
  safeArea,
  setColorScheme,
  signal,
  type JSX,
} from "nsh";
// NSH 0.10.1 declares the native text-field primitive `<Input>` in `"nsh/base"`,
// which compiles directly to the host `"input"` element without external deps.
import { Input } from "nsh/base";
import {
  DEFAULT_API_BASE_URL,
  DURATION_WAIT_HINTS,
  IS_PRODUCTION_BUILD,
  YoshiApiError,
  buildVoiceSampleAudioUrl,
  createApiClient,
  formatEpisodeStageLabel,
  formatSegmentPanLabelJa,
  formatSegmentPauseSecJa,
  formatTriggerIntensityBadgeJa,
  formatTriggerIntensityOptionJa,
  resolveExternalOpenUrl,
  resolveRuntimeApiBaseUrl,
} from "./src/api";
import { SectionCard, StatusBadge, TactileSlider } from "./src/components";
import {
  PlaybackAdapter,
  resolveLockScreenHint,
} from "./src/playback-adapter";
import {
  DEFAULT_USER_PREFERENCES,
  FALLBACK_PRESET_VOICE,
  MAX_DEV_TOKEN_CHARS,
  MAX_PREFERENCES_BYTES,
  createSerialPreferenceWriter,
  loadPreferences,
  sanitizePreferences,
  utf8ByteLength,
  type SavePreferencesResult,
  type UserPreferences,
} from "./src/preferences";
import {
  clampUnit,
  formatClockSec,
  formatRemainingCountdown,
} from "./src/sleep-timer";

export type MainTab = "library" | "create" | "voices" | "player" | "settings";
export type LibraryFilter = "all" | "curated" | "mine" | "favorites";

const EPISODE_POLL_INTERVAL_MS = 1200;

const QUICK_MOOD_HINTS: readonly string[] = [
  "今日一日頑張ったことを優しく褒めてほしい",
  "窓の外の雨音を聴きながら静かに眠りたい",
  "考え事をやめて深呼吸に集中させてほしい",
];

const VOICE_INSPIRATION_CHIPS: readonly {
  readonly label: string;
  readonly displayName: string;
  readonly prompt: string;
}[] = [
  {
    label: "優しい耳元お姉さん",
    displayName: "やさしい年上ボイス",
    prompt:
      "柔らかく包容力のある年上の日本語女性ボイス。耳元でそっと頭を撫でるような温かいささやき声で、ゆっくり穏やかな呼吸と安心感のある語尾。",
  },
  {
    label: "低音安心おやすみ系",
    displayName: "落ち着いた低音ボイス",
    prompt:
      "低く落ち着いた温かみのある日本語のささやき声。夜の静けさに溶け込むような穏やかなテンポで、深く安心させてくれる寝かしつけトーン。",
  },
  {
    label: "透明感・雨夜のささやき",
    displayName: "澄んだ雨夜ボイス",
    prompt:
      "澄んで繊細な日本語のウィスパーボイス。窓の外の雨音に寄り添うような静かで優しい息遣い、穏やかに眠りへ誘う柔らかな話し方。",
  },
];

const PIPELINE_STEPS: readonly {
  readonly status: EpisodeStatus;
  readonly label: string;
}[] = [
  { status: "queued", label: "待機" },
  { status: "planning", label: "台本" },
  { status: "synthesizing", label: "音声合成" },
  { status: "mastering", label: "立体整音" },
  { status: "ready", label: "完了" },
];

export async function openEpisodeExportUrl(url: string): Promise<boolean> {
  const result = await openUrl(resolveExternalOpenUrl(url));
  return result.opened;
}

function pipelineStepRank(status: EpisodeStatus): number {
  switch (status) {
    case "queued":
      return 0;
    case "planning":
      return 1;
    case "synthesizing":
      return 2;
    case "mastering":
      return 3;
    case "ready":
      return 4;
    case "failed":
      return -1;
  }
}

function computeGenerationProgressPercent(episode: EpisodeSummary): number {
  switch (episode.status) {
    case "queued":
      return 8;
    case "planning":
      return 24;
    case "synthesizing": {
      if (episode.progressTotal > 0) {
        const ratio = clampUnit(episode.progressDone / episode.progressTotal);
        return Math.round(30 + ratio * 48);
      }
      return 48;
    }
    case "mastering":
      return 88;
    case "ready":
      return 100;
    case "failed":
      return 0;
  }
}

function formatRoleLabelJa(role: AuthRole): string {
  switch (role) {
    case "admin":
      return "管理者 (admin)";
    case "invite":
      return "招待メンバー (invite)";
    case "dev":
      return "ローカル開発 (dev)";
    case "visitor":
      return "ゲスト・未認証 (厳選のみ視聴可)";
  }
}

function describeApiError(
  err: unknown,
  fallbackJa: string,
  apiBaseUrl: string,
): string {
  if (err instanceof YoshiApiError) {
    if (err.kind === "offline") {
      if (!IS_PRODUCTION_BUILD && apiBaseUrl === DEFAULT_API_BASE_URL) {
        return `ローカルサーバー (${apiBaseUrl}) に接続できません。サーバー起動後に再試行してください。`;
      }
      return apiBaseUrl.length > 0
        ? `サーバー (${apiBaseUrl}) に接続できません。通信環境を確認して再試行してください。`
        : "サーバーに接続できません。通信環境を確認して再試行してください。";
    }
    if (err.code) {
      return `${err.message} (${err.code})`;
    }
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallbackJa;
}

function App(): JSX.Element {
  try {
    setColorScheme("dark");
  } catch {
    // Headless or fixed-appearance hosts keep nsh.json `"appearance": "dark"`.
  }

  const activeTab = signal<MainTab>("library");
  const prefs = signal<UserPreferences>(DEFAULT_USER_PREFERENCES);
  const serverBadge = signal<"checking" | "online" | "degraded" | "offline">(
    "checking",
  );

  // Server presets (hydrated immediately from `@yoshiyoshi/shared`, synced with `/api/presets`).
  const availablePresets = signal<readonly PresetMeta[]>(PRESETS);
  const availableVoices = signal<readonly VoiceMeta[]>(VOICES);
  const availableAmbients = signal<readonly AmbientMeta[]>(AMBIENTS);
  const availableTriggers = signal<readonly TriggerMeta[]>(TRIGGERS);

  // Library state
  const episodes = signal<readonly EpisodeSummary[]>([]);
  const libraryFilter = signal<LibraryFilter>("all");
  const libraryLoading = signal(false);
  const libraryError = signal<string | null>(null);
  const libraryOffline = signal(false);
  const deletingId = signal<string | null>(null);
  const favoritingId = signal<string | null>(null);
  const libraryNotice = signal<string | null>(null);

  // Auth & Quota (/api/me + Settings view) state
  const devToken = signal("");
  const settingsTokenDraft = signal("");
  const showDevTokenInput = signal(false);
  const authMe = signal<AuthMeResponse | null>(null);
  const settingsBusy = signal(false);
  const settingsFeedback = signal<string | null>(null);
  const settingsError = signal<string | null>(null);

  // Pure in-memory BYOK Gemini API key state (NEVER persisted to Storage, preferences, or URL params)
  const byokApiKey = signal("");
  const byokKeyDraft = signal("");
  const byokFeedback = signal<string | null>(null);
  const byokError = signal<string | null>(null);

  // Create (Japanese Bedtime Workshop) state
  const selectedPresetId = signal<PresetId>(
    DEFAULT_USER_PREFERENCES.defaultPreset,
  );
  const selectedVoiceId = signal<AnyVoiceId>(
    DEFAULT_USER_PREFERENCES.defaultVoice,
  );
  const selectedDuration = signal<DurationTier>(
    DEFAULT_USER_PREFERENCES.defaultDurationTier,
  );
  const selectedPlaybackMode = signal<PlaybackMode>(
    DEFAULT_USER_PREFERENCES.playbackMode,
  );
  const selectedAmbientId = signal<AmbientId>(
    DEFAULT_USER_PREFERENCES.defaultAmbient,
  );
  const selectedGainStep = signal<GainStep>(
    DEFAULT_USER_PREFERENCES.defaultGainStep,
  );
  const selectedTriggerIntensity = signal<TriggerIntensity>(
    DEFAULT_USER_PREFERENCES.defaultTriggerIntensity,
  );
  const customHint = signal("");

  const submittingCreate = signal(false);
  const createError = signal<string | null>(null);
  const activeGeneration = signal<EpisodeSummary | EpisodeDetail | null>(null);
  const pollingActive = signal(false);

  // Monotonic create-session epoch & AbortController to prevent stale createEpisode responses
  // from polluting state after BYOK clear, invite switch/clear, or unmount (F1).
  let createSessionEpoch = 0;
  let createAbortController: AbortController | null = null;

  const abortInFlightCreate = () => {
    createSessionEpoch += 1;
    if (createAbortController !== null) {
      try {
        createAbortController.abort();
      } catch {
        // Ignore abort errors on already-settled controllers.
      }
      createAbortController = null;
    }
    submittingCreate.set(false);
  };

  const clearInMemoryByokKey = (
    feedbackMsg: string | null = null,
    options?: { readonly forceAbortCreate?: boolean },
  ) => {
    const hadActiveByokKey = byokApiKey().trim().length > 0;
    if (hadActiveByokKey || options?.forceAbortCreate) {
      abortInFlightCreate();
    }
    batch(() => {
      byokApiKey.set("");
      byokKeyDraft.set("");
      byokError.set(null);
      byokFeedback.set(feedbackMsg);
    });
  };

  // Voice Design Studio state
  const customVoices = signal<readonly CustomVoiceSummary[]>([]);
  const voiceLimits = signal<CustomVoiceLimits | null>(null);
  const voicesLoading = signal(false);
  const voicesError = signal<string | null>(null);
  const voicesNotice = signal<string | null>(null);
  const voiceDisplayNameInput = signal("");
  const voicePromptInput = signal("");
  const creatingVoice = signal(false);
  const createVoiceError = signal<string | null>(null);
  const confirmDeleteVoiceId = signal<string | null>(null);
  const deletingVoiceId = signal<string | null>(null);
  const previewingVoiceId = signal<string | null>(null);

  // Player auxiliary UI state
  const progressTrackWidth = signal(280);
  const exportFeedback = signal<string | null>(null);

  // Player Script Viewer & Single-Segment Editor state
  const activeEpisodeDetail = signal<EpisodeDetail | null>(null);
  const episodeDetailLoading = signal(false);
  const episodeDetailError = signal<string | null>(null);
  const scriptPanelExpanded = signal(false);
  const editingSegmentIndex = signal<number | null>(null);
  const editSegmentText = signal("");
  const editSegmentPan = signal<number>(0);
  const editSegmentPanDirty = signal(false);
  const editSegmentPauseMs = signal<number>(1500);
  const editSegmentPauseDirty = signal(false);
  const regeneratingSegmentIndex = signal<number | null>(null);
  const segmentRegenNotice = signal<string | null>(null);
  const segmentRegenError = signal<string | null>(null);

  const apiBaseUrl = resolveRuntimeApiBaseUrl();
  const formatApiError = (err: unknown, fallbackJa: string): string =>
    describeApiError(err, fallbackJa, apiBaseUrl);

  const api = createApiClient({
    baseUrl: apiBaseUrl,
    getDevToken: () => devToken(),
  });

  const upsertEpisodeInLibrary = (updated: EpisodeSummary) => {
    episodes.update((list) => {
      const idx = list.findIndex((item) => item.id === updated.id);
      if (idx === -1) {
        return [updated, ...list];
      }
      const copy = [...list];
      copy[idx] = updated;
      return copy;
    });
  };

  let pollTimer: number | undefined = undefined;
  let pollGenerationSeq = 0;
  let libraryNeedsAuthRefresh = false;

  // Monotonic player session epoch & abort controllers for detail fetch / segment regeneration.
  let playerSessionEpoch = 0;
  let detailFetchAbortController: AbortController | null = null;
  let segmentRegenAbortController: AbortController | null = null;

  const abortInFlightPlayerRequests = () => {
    for (const ctrl of [
      detailFetchAbortController,
      segmentRegenAbortController,
    ]) {
      if (ctrl !== null) {
        try {
          ctrl.abort();
        } catch {
          // Ignore abort errors on already-settled controllers.
        }
      }
    }
    detailFetchAbortController = null;
    segmentRegenAbortController = null;
  };

  const resetPlayerScriptState = (options?: {
    readonly keepDetail?: boolean;
  }) => {
    playerSessionEpoch += 1;
    abortInFlightPlayerRequests();
    batch(() => {
      episodeDetailLoading.set(false);
      episodeDetailError.set(null);
      editingSegmentIndex.set(null);
      editSegmentText.set("");
      editSegmentPan.set(0);
      editSegmentPanDirty.set(false);
      editSegmentPauseMs.set(1500);
      editSegmentPauseDirty.set(false);
      regeneratingSegmentIndex.set(null);
      segmentRegenNotice.set(null);
      segmentRegenError.set(null);
      if (!options?.keepDetail) {
        activeEpisodeDetail.set(null);
        scriptPanelExpanded.set(false);
      }
    });
  };

  // Monotonic auth-session epoch & abort controllers for custom voice async requests (R1).
  let voicesAuthEpoch = 0;
  let voicesListAbortController: AbortController | null = null;
  let voiceCreateAbortController: AbortController | null = null;
  let voiceDeleteAbortController: AbortController | null = null;

  const abortInFlightVoiceRequests = () => {
    for (const ctrl of [
      voicesListAbortController,
      voiceCreateAbortController,
      voiceDeleteAbortController,
    ]) {
      if (ctrl !== null) {
        try {
          ctrl.abort();
        } catch {
          // Ignore abort errors on already-settled controllers.
        }
      }
    }
    voicesListAbortController = null;
    voiceCreateAbortController = null;
    voiceDeleteAbortController = null;
  };

  // Dedicated voice-sample preview player with strict teardown to prevent dual-audio clashes or listener leaks.
  let previewPlayer: AudioPlayer | null = null;
  let previewUnsubs: Array<() => void> = [];
  let previewPlaySeq = 0;
  let activePreviewFailureHandler: ((message: string) => void) | null = null;

  const disposePreviewPlayerInstance = () => {
    for (let i = 0; i < previewUnsubs.length; i += 1) {
      try {
        previewUnsubs[i]!();
      } catch {
        // Ignore unsubscribe error during teardown.
      }
    }
    previewUnsubs = [];
    if (previewPlayer !== null) {
      try {
        previewPlayer.pause();
      } catch {
        // Ignore pause errors on already stopped player.
      }
      try {
        previewPlayer.dispose();
      } catch {
        // Ignore dispose errors on already disposed player.
      }
      previewPlayer = null;
    }
  };

  const stopVoicePreview = () => {
    previewPlaySeq += 1;
    activePreviewFailureHandler = null;
    disposePreviewPlayerInstance();
    previewingVoiceId.set(null);
  };

  const navigateToTab = (nextTab: MainTab) => {
    if (
      (activeTab() === "voices" && nextTab !== "voices") ||
      nextTab === "player"
    ) {
      stopVoicePreview();
    }
    activeTab.set(nextTab);
  };

  const adapter = new PlaybackAdapter({
    baseUrl: apiBaseUrl,
    initialAmbient: DEFAULT_USER_PREFERENCES.defaultAmbient,
    initialGainStep: DEFAULT_USER_PREFERENCES.defaultGainStep,
    initialSleepTimerMinutes: DEFAULT_USER_PREFERENCES.sleepTimerMinutes,
    renewVoiceEpisode: (episodeId) => api.getEpisode(episodeId),
    resolveSignedMixUrl: async (episodeId, query) => {
      const res = await api.getMixUrl(episodeId, query, {
        devToken: devToken(),
      });
      return res.url;
    },
    onEpisodeRenewed: (renewed) => {
      upsertEpisodeInLibrary(renewed);
      if (
        "segments" in renewed &&
        adapter.episode()?.id === renewed.id
      ) {
        activeEpisodeDetail.set(renewed as EpisodeDetail);
      }
    },
    onWillPlay: () => {
      stopVoicePreview();
    },
  });

  let voicePreviewHostActionCleanup: (() => void) | null = null;
  try {
    if (host.available()) {
      voicePreviewHostActionCleanup = host.on(
        "yoshi.audio.action",
        (payload: unknown) => {
          if (
            activePreviewFailureHandler === null ||
            typeof payload !== "object" ||
            payload === null
          ) {
            return;
          }
          const rec = payload as Record<string, unknown>;
          if (rec.action !== "stream_error") {
            return;
          }
          const msg =
            typeof rec.message === "string" && rec.message.trim().length > 0
              ? rec.message
              : typeof rec.code === "string" && rec.code.trim().length > 0
                ? rec.code
                : "Audio stream error";
          activePreviewFailureHandler(msg);
        },
      );
    }
  } catch {
    // Host bridge unavailable in headless mode without host options.
  }

  const stopPolling = () => {
    pollGenerationSeq += 1;
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    pollingActive.set(false);
  };

  /**
   * Evicts any loaded `PlaybackAdapter` episode or polling `activeGeneration`
   * whose visibility is `"private"` and which is no longer present in the
   * current caller's visible `episodes()` list (or immediately upon token clear).
   */
  const purgeUnlistedPrivateSessionState = (options?: {
    readonly forceClearActiveGeneration?: boolean;
    readonly forceClearAllPrivate?: boolean;
  }) => {
    const forceAll = Boolean(options?.forceClearAllPrivate);
    const forceGen = forceAll || Boolean(options?.forceClearActiveGeneration);
    const visibleIds = new Set(episodes().map((item) => item.id));

    const loadedEp = adapter.episode();
    if (
      loadedEp !== null &&
      loadedEp.visibility === "private" &&
      (forceAll || !visibleIds.has(loadedEp.id))
    ) {
      resetPlayerScriptState();
      adapter.clearEpisode();
      exportFeedback.set(null);
    }

    const currentGen = activeGeneration();
    if (
      currentGen !== null &&
      currentGen.visibility === "private" &&
      (forceGen || !visibleIds.has(currentGen.id))
    ) {
      stopPolling();
      activeGeneration.set(null);
    }
  };

  cleanup(() => {
    clearInMemoryByokKey(null, { forceAbortCreate: true });
    voicesAuthEpoch += 1;
    abortInFlightVoiceRequests();
    resetPlayerScriptState();
    if (voicePreviewHostActionCleanup !== null) {
      try {
        voicePreviewHostActionCleanup();
      } catch {
        // Ignore host listener cleanup errors.
      }
      voicePreviewHostActionCleanup = null;
    }
    stopPolling();
    stopVoicePreview();
    adapter.dispose();
  });

  const enqueuePreferenceWrite = createSerialPreferenceWriter(Storage);

  const persistPreferencePatch = (
    patch: Partial<UserPreferences>,
  ): Promise<SavePreferencesResult> => {
    const current = prefs();
    const nextSnapshot = sanitizePreferences({
      ...current,
      ...patch,
    });
    const serialized = JSON.stringify(nextSnapshot);
    const bytes = utf8ByteLength(serialized);
    if (bytes >= MAX_PREFERENCES_BYTES) {
      return Promise.resolve({
        saved: false,
        bytes,
        preferences: current,
        error: `Preferences payload (${bytes} B) exceeds ${MAX_PREFERENCES_BYTES} B budget`,
      });
    }
    prefs.set(nextSnapshot);
    return enqueuePreferenceWrite({
      preferences: nextSnapshot,
      serialized,
      bytes,
    });
  };

  const isEpisodeFavorited = (ep: EpisodeSummary): boolean => {
    if (ep.isFavorite === true) {
      return true;
    }
    if (
      ep.visibility === "public_curated" &&
      devToken().trim().length === 0 &&
      authMe()?.authenticated !== true
    ) {
      return prefs().guestFavoriteIds.includes(ep.id);
    }
    return Boolean(ep.isFavorite);
  };

  const reconcileSelectedVoiceWithCustomVoices = () => {
    const currentVoice = selectedVoiceId();
    if (
      isDesignedVoiceId(currentVoice) &&
      !customVoices().some((v) => v.id === currentVoice)
    ) {
      selectedVoiceId.set(FALLBACK_PRESET_VOICE);
      void persistPreferencePatch({ defaultVoice: FALLBACK_PRESET_VOICE });
    }
  };

  const clearPrivateCustomVoicesState = () => {
    voicesAuthEpoch += 1;
    abortInFlightVoiceRequests();
    stopVoicePreview();
    batch(() => {
      customVoices.set([]);
      voiceLimits.set(null);
      voicesLoading.set(false);
      creatingVoice.set(false);
      deletingVoiceId.set(null);
      confirmDeleteVoiceId.set(null);
      voicesError.set(null);
      voicesNotice.set(null);
      createVoiceError.set(null);
    });
    reconcileSelectedVoiceWithCustomVoices();
  };

  const refreshCustomVoices = async (tokenOverride?: string) => {
    const myEpoch = voicesAuthEpoch;
    if (voicesListAbortController !== null) {
      try {
        voicesListAbortController.abort();
      } catch {
        // Ignore previous list abort error.
      }
    }
    const controller = new AbortController();
    voicesListAbortController = controller;

    voicesLoading.set(true);
    voicesError.set(null);
    try {
      const res = await api.listCustomVoices({
        devToken: tokenOverride ?? devToken(),
        signal: controller.signal,
      });
      if (myEpoch !== voicesAuthEpoch || voicesListAbortController !== controller) {
        return;
      }
      batch(() => {
        customVoices.set(res.voices);
        voiceLimits.set(res.limits);
        voicesError.set(null);
      });
      reconcileSelectedVoiceWithCustomVoices();
    } catch (err) {
      if (myEpoch !== voicesAuthEpoch || voicesListAbortController !== controller) {
        return;
      }
      if (err instanceof YoshiApiError && err.status === 401) {
        clearPrivateCustomVoicesState();
      } else {
        voicesError.set(
          formatApiError(err, "マイボイス一覧の取得に失敗しました。"),
        );
      }
    } finally {
      if (voicesListAbortController === controller) {
        voicesListAbortController = null;
        if (myEpoch === voicesAuthEpoch) {
          voicesLoading.set(false);
        }
      }
    }
  };

  const refreshAuthMeQuietly = async (tokenOverride?: string) => {
    try {
      const me = await api.getMe({
        devToken: tokenOverride ?? devToken(),
      });
      authMe.set(me);
      if (!me.authenticated) {
        clearInMemoryByokKey(null, { forceAbortCreate: true });
      } else if (me.byokEnabled !== true) {
        clearInMemoryByokKey();
      }
    } catch {
      // Optional background hydration must never block Library / Create / Player.
    }
  };

  const refreshHealthAndPresets = async () => {
    try {
      const health = await api.getHealth();
      serverBadge.set(health.ok ? "online" : "degraded");
    } catch {
      serverBadge.set("offline");
    }

    try {
      const remotePresets = await api.getPresets();
      batch(() => {
        availablePresets.set(remotePresets.presets);
        availableVoices.set(remotePresets.voices);
        availableAmbients.set(remotePresets.ambients);
        if (remotePresets.triggers && remotePresets.triggers.length > 0) {
          availableTriggers.set(remotePresets.triggers);
        }
      });
    } catch {
      // Built-in `@yoshiyoshi/shared` presets remain authoritative fallback.
    }
  };

  const refreshEpisodes = async () => {
    libraryNeedsAuthRefresh = false;
    libraryLoading.set(true);
    libraryError.set(null);
    libraryNotice.set(null);
    try {
      const res = await api.listEpisodes();
      batch(() => {
        episodes.set(res.episodes);
        libraryOffline.set(false);
        libraryError.set(null);
        if (serverBadge() === "offline" || serverBadge() === "checking") {
          serverBadge.set("online");
        }
      });
      purgeUnlistedPrivateSessionState();
    } catch (err) {
      const isOffline = err instanceof YoshiApiError && err.kind === "offline";
      batch(() => {
        libraryOffline.set(isOffline);
        libraryError.set(
          formatApiError(err, "エピソード一覧の取得に失敗しました。"),
        );
        if (isOffline) {
          serverBadge.set("offline");
        }
      });
    } finally {
      libraryLoading.set(false);
    }
  };

  const startPollingEpisode = (episodeId: string) => {
    stopPolling();
    const mySeq = ++pollGenerationSeq;
    pollingActive.set(true);

    const pollOnce = async () => {
      if (mySeq !== pollGenerationSeq) return;
      try {
        const detail = await api.getEpisode(episodeId);
        if (mySeq !== pollGenerationSeq) return;
        activeGeneration.set(detail);
        upsertEpisodeInLibrary(detail);

        if (isTerminalEpisodeStatus(detail.status)) {
          pollingActive.set(false);
          void refreshAuthMeQuietly();
          if (detail.status === "failed") {
            createError.set(
              detail.errorCode
                ? `生成に失敗しました（コード: ${detail.errorCode}）`
                : "音声生成中にエラーが発生しました。時間をおいて再試行してください。",
            );
          }
          return;
        }
      } catch (err) {
        if (mySeq !== pollGenerationSeq) return;
        createError.set(
          formatApiError(err, "進捗確認中に通信エラーが発生しました。"),
        );
        pollingActive.set(false);
        return;
      }

      if (mySeq === pollGenerationSeq) {
        pollTimer = setTimeout(() => {
          void pollOnce();
        }, EPISODE_POLL_INTERVAL_MS);
      }
    };

    pollTimer = setTimeout(() => {
      void pollOnce();
    }, EPISODE_POLL_INTERVAL_MS);
  };

  // Initial startup hydration (`Storage` preferences + `/api/episodes` + `/api/health` + `/api/me`)
  void (async () => {
    const loaded = await loadPreferences();
    batch(() => {
      prefs.set(loaded);
      selectedPresetId.set(loaded.defaultPreset);
      selectedVoiceId.set(loaded.defaultVoice);
      selectedDuration.set(loaded.defaultDurationTier);
      selectedPlaybackMode.set(loaded.playbackMode);
      selectedAmbientId.set(loaded.defaultAmbient);
      selectedGainStep.set(loaded.defaultGainStep);
      selectedTriggerIntensity.set(loaded.defaultTriggerIntensity);
      devToken.set(loaded.devToken);
      settingsTokenDraft.set(loaded.devToken);
      if (loaded.devToken.length > 0) {
        showDevTokenInput.set(true);
      }
    });
    adapter.setVoiceVolume(loaded.voiceVolumePercent / 100);
    adapter.setAmbient(loaded.defaultAmbient);
    adapter.setAmbientGainStep(loaded.defaultGainStep);
    adapter.setSleepTimerMinutes(loaded.sleepTimerMinutes);
    if (loaded.preferSingleTrackMix) {
      adapter.setEngineMode("single_mix", "manual");
    }
    await Promise.allSettled([
      refreshEpisodes(),
      refreshHealthAndPresets(),
      refreshAuthMeQuietly(loaded.devToken),
      refreshCustomVoices(loaded.devToken),
    ]);
  })();

  const currentPresetMeta = computed(
    () =>
      availablePresets().find((item) => item.id === selectedPresetId()) ??
      PRESET_MAP[selectedPresetId()] ??
      PRESETS[0]!,
  );

  const trimmedHintLength = computed(() => customHint().trim().length);
  const isByokActive = computed(() => byokApiKey().trim().length > 0);
  const isByokBlockedByCustomVoice = computed(
    () => isByokActive() && isDesignedVoiceId(selectedVoiceId()),
  );
  const privateRetentionLabel = computed(() => {
    const me = authMe();
    if (
      !me ||
      me.privateEpisodeCount === undefined ||
      me.maxPrivateEpisodesPerUser === undefined
    ) {
      return null;
    }
    return `保存数: ${me.privateEpisodeCount} / ${me.maxPrivateEpisodesPerUser}`;
  });
  const trimmedVoiceNameLength = computed(
    () => voiceDisplayNameInput().trim().length,
  );
  const trimmedVoicePromptLength = computed(
    () => voicePromptInput().trim().length,
  );
  const createVoiceValidation = computed(() =>
    validateCreateCustomVoiceRequest({
      displayName: voiceDisplayNameInput(),
      prompt: voicePromptInput(),
    }),
  );
  const isVoiceQuotaFull = computed(() => {
    const lim = voiceLimits();
    return lim !== null && lim.remaining <= 0;
  });

  const resolveEpisodeVoiceLabel = (ep: EpisodeSummary): string => {
    if (ep.voiceDisplayName) {
      return ep.voiceDisplayName;
    }
    if (isVoiceId(ep.voice)) {
      return VOICE_MAP[ep.voice].labelJa;
    }
    const matched = customVoices().find((v) => v.id === ep.voice);
    return matched ? matched.displayName : ep.voice;
  };

  const resolveEpisodeVoiceShortName = (ep: EpisodeSummary): string => {
    if (ep.voiceDisplayName) {
      return ep.voiceDisplayName;
    }
    if (isVoiceId(ep.voice)) {
      return VOICE_MAP[ep.voice].name;
    }
    const matched = customVoices().find((v) => v.id === ep.voice);
    return matched ? matched.displayName : ep.voice;
  };

  const createRequestValidation = computed(() =>
    validateCreateEpisodeRequest({
      presetId: selectedPresetId(),
      voice: selectedVoiceId(),
      durationTargetMin: selectedDuration(),
      playbackMode: selectedPlaybackMode(),
      ambient: selectedAmbientId(),
      gainStep: selectedGainStep(),
      ...(selectedTriggerIntensity() !== "off"
        ? { triggerIntensity: selectedTriggerIntensity() }
        : {}),
      ...(customHint().trim().length > 0 ? { customHint: customHint() } : {}),
    }),
  );

  const readyEpisodesCount = computed(
    () => episodes().filter((ep) => ep.status === "ready").length,
  );
  const curatedEpisodesCount = computed(
    () => episodes().filter((ep) => ep.visibility === "public_curated").length,
  );
  const mineEpisodesCount = computed(
    () => episodes().filter((ep) => ep.visibility === "private").length,
  );
  const favoriteEpisodesCount = computed(
    () => episodes().filter((ep) => isEpisodeFavorited(ep)).length,
  );

  const filteredEpisodes = computed(() => {
    const list = episodes();
    const filter = libraryFilter();
    if (filter === "curated") {
      return list.filter((ep) => ep.visibility === "public_curated");
    }
    if (filter === "mine") {
      return list.filter((ep) => ep.visibility === "private");
    }
    if (filter === "favorites") {
      return list.filter((ep) => isEpisodeFavorited(ep));
    }
    return list;
  });

  const selectPreset = (preset: PresetMeta) => {
    batch(() => {
      selectedPresetId.set(preset.id);
      selectedVoiceId.set(preset.defaultVoice);
      selectedAmbientId.set(preset.defaultAmbient);
    });
    void persistPreferencePatch({
      defaultPreset: preset.id,
      defaultVoice: preset.defaultVoice,
      defaultAmbient: preset.defaultAmbient,
    });
  };

  const selectVoice = (voiceId: AnyVoiceId) => {
    selectedVoiceId.set(voiceId);
    void persistPreferencePatch({ defaultVoice: voiceId });
  };

  const startVoicePreviewAttempt = (
    voice: CustomVoiceSummary,
    attempt: 0 | 1,
    mySeq: number,
    myEpoch: number,
  ) => {
    if (mySeq !== previewPlaySeq || myEpoch !== voicesAuthEpoch) {
      return;
    }

    disposePreviewPlayerInstance();
    activePreviewFailureHandler = null;

    const sampleUrl = buildVoiceSampleAudioUrl(voice, apiBaseUrl);
    const player = new AudioPlayer(sampleUrl, {
      volume: 1,
      loop: false,
    });
    const unsubs: Array<() => void> = [];
    let errorHandled = false;

    const handlePreviewFailure = (reasonMessage: string) => {
      if (
        mySeq !== previewPlaySeq ||
        myEpoch !== voicesAuthEpoch ||
        errorHandled
      ) {
        return;
      }
      errorHandled = true;
      activePreviewFailureHandler = null;
      disposePreviewPlayerInstance();

      // Single-shot renewal on first playback/signature failure (e.g. expired 403 signed sampleUrl).
      if (attempt === 0) {
        void (async () => {
          try {
            const refreshedList = await api.listCustomVoices({
              devToken: devToken(),
            });
            if (mySeq !== previewPlaySeq || myEpoch !== voicesAuthEpoch) {
              return;
            }
            batch(() => {
              customVoices.set(refreshedList.voices);
              voiceLimits.set(refreshedList.limits);
            });
            const refreshedVoice = refreshedList.voices.find(
              (item) => item.id === voice.id,
            );
            if (!refreshedVoice) {
              stopVoicePreview();
              reconcileSelectedVoiceWithCustomVoices();
              voicesError.set(
                `「${voice.displayName}」の試聴音声が見つかりませんでした。すでに削除された可能性があります。`,
              );
              return;
            }
            startVoicePreviewAttempt(refreshedVoice, 1, mySeq, myEpoch);
          } catch {
            if (mySeq !== previewPlaySeq || myEpoch !== voicesAuthEpoch) {
              return;
            }
            stopVoicePreview();
            voicesError.set(
              `「${voice.displayName}」の試聴再生に失敗しました: ${reasonMessage}`,
            );
          }
        })();
        return;
      }

      stopVoicePreview();
      voicesError.set(
        `「${voice.displayName}」の試聴再生に失敗しました: ${reasonMessage}`,
      );
    };

    try {
      unsubs.push(
        player.on("end", () => {
          if (mySeq === previewPlaySeq) {
            stopVoicePreview();
          }
        }),
      );
      unsubs.push(
        player.on("error", (errInfo) => {
          handlePreviewFailure(errInfo.message);
        }),
      );
    } catch (err) {
      for (let i = 0; i < unsubs.length; i += 1) {
        try {
          unsubs[i]!();
        } catch {
          // Ignore partial listener cleanup error.
        }
      }
      try {
        player.dispose();
      } catch {
        // Ignore dispose error.
      }
      stopVoicePreview();
      voicesError.set(
        `試聴プレーヤーの初期化に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    previewPlayer = player;
    previewUnsubs = unsubs;
    activePreviewFailureHandler = handlePreviewFailure;
    previewingVoiceId.set(voice.id);

    void player.play().catch((err) => {
      handlePreviewFailure(err instanceof Error ? err.message : String(err));
    });
  };

  const handleToggleVoicePreview = (voice: CustomVoiceSummary) => {
    if (previewingVoiceId() === voice.id) {
      stopVoicePreview();
      return;
    }

    stopVoicePreview();
    if (isAudioActive()) {
      adapter.pause();
    }
    voicesNotice.set(null);
    voicesError.set(null);

    const mySeq = previewPlaySeq;
    const myEpoch = voicesAuthEpoch;
    startVoicePreviewAttempt(voice, 0, mySeq, myEpoch);
  };

  const handleCreateCustomVoice = async () => {
    if (creatingVoice()) return;
    if (isVoiceQuotaFull()) {
      createVoiceError.set(
        "マイボイスの上限に達しています。不要な声を削除してから新しく作成してください。",
      );
      return;
    }

    const check = createVoiceValidation();
    if (!check.ok) {
      createVoiceError.set(`入力内容をご確認ください: ${check.error}`);
      return;
    }

    const myEpoch = voicesAuthEpoch;
    const controller = new AbortController();
    voiceCreateAbortController = controller;

    creatingVoice.set(true);
    createVoiceError.set(null);
    voicesNotice.set(null);

    try {
      const created = await api.createCustomVoice(check.value, {
        devToken: devToken(),
        signal: controller.signal,
      });
      if (myEpoch !== voicesAuthEpoch) {
        return;
      }
      batch(() => {
        customVoices.update((list) => [
          created.voice,
          ...list.filter((item) => item.id !== created.voice.id),
        ]);
        voiceLimits.set(created.limits);
        voiceDisplayNameInput.set("");
        voicePromptInput.set("");
        voicesNotice.set(
          `「${created.voice.displayName}」を作成しました！試聴したり、おやすみ工房で選べます。`,
        );
      });
      serverBadge.set("online");
    } catch (err) {
      if (myEpoch !== voicesAuthEpoch) {
        return;
      }
      if (err instanceof YoshiApiError) {
        if (err.code === "VOICE_LIMIT_EXCEEDED") {
          createVoiceError.set(
            "マイボイスの作成上限に達しています。既存の声を削除してからお試しください。",
          );
        } else if (err.code === "VOICE_GLOBAL_LIMIT_EXCEEDED") {
          createVoiceError.set(
            "サーバー全体のカスタムボイス枠が上限に達しています。しばらくしてからお試しください。",
          );
        } else {
          createVoiceError.set(
            formatApiError(err, "カスタムボイスの作成に失敗しました。"),
          );
        }
      } else {
        createVoiceError.set(
          formatApiError(err, "カスタムボイスの作成に失敗しました。"),
        );
      }
    } finally {
      if (voiceCreateAbortController === controller) {
        voiceCreateAbortController = null;
      }
      if (myEpoch === voicesAuthEpoch) {
        creatingVoice.set(false);
      }
    }
  };

  const handleConfirmDeleteCustomVoice = async (voice: CustomVoiceSummary) => {
    if (deletingVoiceId() === voice.id) return;
    const myEpoch = voicesAuthEpoch;
    const controller = new AbortController();
    voiceDeleteAbortController = controller;

    deletingVoiceId.set(voice.id);
    confirmDeleteVoiceId.set(null);
    voicesNotice.set(null);
    voicesError.set(null);

    try {
      await api.deleteCustomVoice(voice.id, {
        devToken: devToken(),
        signal: controller.signal,
      });
      if (myEpoch !== voicesAuthEpoch) {
        return;
      }
      if (previewingVoiceId() === voice.id) {
        stopVoicePreview();
      }
      batch(() => {
        customVoices.update((list) =>
          list.filter((item) => item.id !== voice.id),
        );
        voiceLimits.update((prev) => {
          if (!prev) return null;
          const nextUsed = Math.max(0, prev.used - 1);
          return {
            perUserMax: prev.perUserMax,
            used: nextUsed,
            remaining: Math.max(0, prev.perUserMax - nextUsed),
          };
        });
      });
      reconcileSelectedVoiceWithCustomVoices();
      voicesNotice.set(`「${voice.displayName}」を削除しました。`);
    } catch (err) {
      if (myEpoch !== voicesAuthEpoch) {
        return;
      }
      voicesError.set(
        formatApiError(err, `「${voice.displayName}」の削除に失敗しました。`),
      );
    } finally {
      if (voiceDeleteAbortController === controller) {
        voiceDeleteAbortController = null;
      }
      if (myEpoch === voicesAuthEpoch) {
        deletingVoiceId.set(null);
      }
    }
  };

  const selectDuration = (tier: DurationTier) => {
    selectedDuration.set(tier);
    void persistPreferencePatch({ defaultDurationTier: tier });
  };

  const selectPlaybackMode = (mode: PlaybackMode) => {
    selectedPlaybackMode.set(mode);
    void persistPreferencePatch({ playbackMode: mode });
  };

  const selectCreateAmbient = (ambientId: AmbientId) => {
    selectedAmbientId.set(ambientId);
    void persistPreferencePatch({ defaultAmbient: ambientId });
  };

  const selectCreateGainStep = (step: GainStep) => {
    selectedGainStep.set(step);
    void persistPreferencePatch({ defaultGainStep: step });
  };

  const selectTriggerIntensity = (intensity: TriggerIntensity) => {
    selectedTriggerIntensity.set(intensity);
    void persistPreferencePatch({ defaultTriggerIntensity: intensity });
  };

  const handleSubmitCreate = async () => {
    if (submittingCreate()) return;
    if (isByokBlockedByCustomVoice()) {
      createError.set(
        "BYOK モードではプリセット音声のみ利用できます。プリセット音声に切り替えるか、設定タブで API キーをクリアしてください。",
      );
      return;
    }
    const check = createRequestValidation();
    if (!check.ok) {
      createError.set(`入力内容をご確認ください: ${check.error}`);
      return;
    }

    stopPolling();
    const myEpoch = createSessionEpoch;
    const controller = new AbortController();
    createAbortController = controller;
    submittingCreate.set(true);
    createError.set(null);

    try {
      const activeByok = byokApiKey().trim();
      const committedToken = devToken();
      const created = await api.createEpisode(check.value, {
        devToken: committedToken,
        ...(activeByok.length > 0 ? { byokApiKey: activeByok } : {}),
        signal: controller.signal,
      });
      if (
        myEpoch !== createSessionEpoch ||
        controller.signal.aborted ||
        createAbortController !== controller
      ) {
        return;
      }
      activeGeneration.set(created);
      upsertEpisodeInLibrary(created);
      serverBadge.set("online");
      void refreshAuthMeQuietly(committedToken);

      if (!isTerminalEpisodeStatus(created.status)) {
        startPollingEpisode(created.id);
      } else if (created.status === "failed") {
        createError.set(
          created.errorCode
            ? `生成に失敗しました（コード: ${created.errorCode}）`
            : "音声生成に失敗しました。",
        );
      }
    } catch (err) {
      if (
        myEpoch !== createSessionEpoch ||
        controller.signal.aborted ||
        createAbortController !== controller
      ) {
        return;
      }
      createError.set(
        formatApiError(err, "エピソード作成リクエストに失敗しました。"),
      );
    } finally {
      if (createAbortController === controller) {
        createAbortController = null;
        if (myEpoch === createSessionEpoch) {
          submittingCreate.set(false);
        }
      }
    }
  };

  const openEpisodeInPlayer = (
    episode: EpisodeSummary,
    ambientOverride?: AmbientId,
    gainOverride?: GainStep,
  ) => {
    stopVoicePreview();
    if (episode.status !== "ready") {
      activeGeneration.set(episode);
      createError.set(null);
      navigateToTab("create");
      if (!isTerminalEpisodeStatus(episode.status)) {
        startPollingEpisode(episode.id);
      }
      return;
    }

    const presetDefaultAmbient =
      PRESET_MAP[episode.presetId]?.defaultAmbient ?? prefs().defaultAmbient;
    resetPlayerScriptState();
    if ("segments" in episode && Array.isArray((episode as EpisodeDetail).segments)) {
      activeEpisodeDetail.set(episode as EpisodeDetail);
    }
    exportFeedback.set(null);
    adapter.loadEpisode(episode, {
      ambient: ambientOverride ?? presetDefaultAmbient,
      gainStep: gainOverride ?? prefs().defaultGainStep,
    });
    navigateToTab("player");
  };

  const snapToNearestOption = (
    value: number,
    options: readonly number[],
  ): number => {
    let best = options[0]!;
    let bestDist = Math.abs(value - best);
    for (let i = 1; i < options.length; i += 1) {
      const candidate = options[i]!;
      const dist = Math.abs(value - candidate);
      if (dist < bestDist) {
        best = candidate;
        bestDist = dist;
      }
    }
    return best;
  };

  const loadEpisodeDetailForPlayer = async (episodeId: string) => {
    const myEpoch = playerSessionEpoch;
    if (detailFetchAbortController !== null) {
      try {
        detailFetchAbortController.abort();
      } catch {
        // Ignore previous abort errors.
      }
    }
    const controller = new AbortController();
    detailFetchAbortController = controller;
    episodeDetailLoading.set(true);
    episodeDetailError.set(null);

    try {
      const detail = await api.getEpisode(episodeId, controller.signal);
      if (
        myEpoch !== playerSessionEpoch ||
        controller.signal.aborted ||
        adapter.episode()?.id !== episodeId
      ) {
        return;
      }
      activeEpisodeDetail.set(detail);
      upsertEpisodeInLibrary(detail);
    } catch (err) {
      if (
        myEpoch !== playerSessionEpoch ||
        controller.signal.aborted ||
        adapter.episode()?.id !== episodeId
      ) {
        return;
      }
      episodeDetailError.set(
        formatApiError(err, "台本データの取得に失敗しました。"),
      );
    } finally {
      if (detailFetchAbortController === controller) {
        detailFetchAbortController = null;
      }
      if (myEpoch === playerSessionEpoch) {
        episodeDetailLoading.set(false);
      }
    }
  };

  const handleToggleScriptPanel = () => {
    const ep = adapter.episode();
    if (!ep) return;
    const nextExpanded = !scriptPanelExpanded();
    scriptPanelExpanded.set(nextExpanded);
    if (!nextExpanded) {
      return;
    }
    const detail = activeEpisodeDetail();
    if (
      detail === null ||
      detail.id !== ep.id ||
      detail.segments === null ||
      detail.canRegenerateSegments === undefined
    ) {
      void loadEpisodeDetailForPlayer(ep.id);
    }
  };

  const handleOpenSegmentEditor = (seg: ScriptSegment) => {
    if (regeneratingSegmentIndex() !== null) return;
    if (editingSegmentIndex() === seg.index) {
      editingSegmentIndex.set(null);
      segmentRegenError.set(null);
      return;
    }
    const avgPan = (seg.panStart + seg.panEnd) / 2;
    batch(() => {
      editingSegmentIndex.set(seg.index);
      editSegmentText.set(seg.text);
      editSegmentPan.set(snapToNearestOption(avgPan, SEGMENT_EDIT_PAN_OPTIONS));
      editSegmentPanDirty.set(false);
      editSegmentPauseMs.set(
        snapToNearestOption(seg.pauseAfterMs, SEGMENT_EDIT_PAUSE_OPTIONS_MS),
      );
      editSegmentPauseDirty.set(false);
      segmentRegenError.set(null);
      segmentRegenNotice.set(null);
    });
  };

  const buildRegeneratePayloadForSegment = (
    seg: ScriptSegment,
  ): RegenerateSegmentRequest => {
    const payload: {
      text?: string;
      pan?: number;
      pauseAfterMs?: number;
    } = {};
    const trimmed = editSegmentText().trim();
    if (trimmed !== seg.text) {
      payload.text = editSegmentText();
    }
    if (editSegmentPanDirty()) {
      payload.pan = editSegmentPan();
    }
    if (editSegmentPauseDirty()) {
      payload.pauseAfterMs = editSegmentPauseMs();
    }
    return payload;
  };

  const handleSubmitSegmentRegenerate = async (seg: ScriptSegment) => {
    const ep = adapter.episode();
    const detail = activeEpisodeDetail();
    if (
      !ep ||
      !detail ||
      detail.id !== ep.id ||
      detail.canRegenerateSegments !== true ||
      regeneratingSegmentIndex() !== null
    ) {
      return;
    }
    const activeByok = byokApiKey().trim();
    if (activeByok.length > 0 && isDesignedVoiceId(ep.voice)) {
      segmentRegenError.set(
        "このエピソードはマイボイスを使用しているため、BYOK モードでは再生成できません。設定タブで API キーをクリアしてください。",
      );
      return;
    }

    const requestPayload = buildRegeneratePayloadForSegment(seg);
    const check = validateRegenerateSegmentRequest(requestPayload);
    if (!check.ok) {
      segmentRegenError.set(`入力内容をご確認ください: ${check.error}`);
      return;
    }

    const myEpoch = playerSessionEpoch;
    const myEpisodeId = ep.id;
    const controller = new AbortController();
    segmentRegenAbortController = controller;

    batch(() => {
      regeneratingSegmentIndex.set(seg.index);
      segmentRegenError.set(null);
      segmentRegenNotice.set(null);
    });

    try {
      const res = await api.regenerateSegment(
        myEpisodeId,
        seg.index,
        check.value,
        {
          devToken: devToken(),
          ...(activeByok.length > 0 ? { byokApiKey: activeByok } : {}),
          signal: controller.signal,
        },
      );
      if (
        myEpoch !== playerSessionEpoch ||
        controller.signal.aborted ||
        adapter.episode()?.id !== myEpisodeId
      ) {
        return;
      }

      const currentAmbient = adapter.ambient();
      const currentGainStep = adapter.ambientGainStep();
      batch(() => {
        activeEpisodeDetail.set(res.episode);
        editingSegmentIndex.set(null);
        editSegmentPanDirty.set(false);
        editSegmentPauseDirty.set(false);
        segmentRegenNotice.set(
          `セグメント #${seg.index + 1} を再生成しました。新しい音声で再生できます。`,
        );
      });
      upsertEpisodeInLibrary(res.episode);
      adapter.loadEpisode(res.episode, {
        ambient: currentAmbient,
        gainStep: currentGainStep,
      });
      void refreshAuthMeQuietly();
    } catch (err) {
      if (
        myEpoch !== playerSessionEpoch ||
        controller.signal.aborted ||
        adapter.episode()?.id !== myEpisodeId
      ) {
        return;
      }
      segmentRegenError.set(
        formatApiError(
          err,
          `セグメント #${seg.index + 1} の再生成に失敗しました。`,
        ),
      );
    } finally {
      if (segmentRegenAbortController === controller) {
        segmentRegenAbortController = null;
      }
      if (myEpoch === playerSessionEpoch) {
        regeneratingSegmentIndex.set(null);
      }
    }
  };

  const toggleGuestLocalFavorite = async (
    episode: EpisodeSummary,
    nextFavorite: boolean,
  ) => {
    const currentGuestIds = prefs().guestFavoriteIds;
    const nextGuestIds = nextFavorite
      ? [episode.id, ...currentGuestIds.filter((id) => id !== episode.id)]
      : currentGuestIds.filter((id) => id !== episode.id);
    await persistPreferencePatch({ guestFavoriteIds: nextGuestIds });
    libraryNotice.set(
      nextFavorite
        ? `「${episode.title}」を端末のお気に入りに保存しました。`
        : `「${episode.title}」のお気に入りを解除しました。`,
    );
  };

  const handleToggleFavorite = async (episode: EpisodeSummary) => {
    if (favoritingId() === episode.id) return;
    const nextFavorite = !isEpisodeFavorited(episode);
    const hasBearerToken = devToken().trim().length > 0;
    const isConfirmedVisitor =
      !hasBearerToken && authMe()?.authenticated === false;

    if (episode.visibility === "public_curated" && isConfirmedVisitor) {
      await toggleGuestLocalFavorite(episode, nextFavorite);
      return;
    }

    favoritingId.set(episode.id);
    libraryNotice.set(null);
    try {
      const updated = await api.patchEpisode(
        episode.id,
        { isFavorite: nextFavorite },
        { devToken: devToken() },
      );
      upsertEpisodeInLibrary(updated);
      libraryNotice.set(
        updated.isFavorite
          ? `「${updated.title}」をお気に入りに追加しました。`
          : `「${updated.title}」のお気に入りを解除しました。`,
      );
    } catch (err) {
      if (
        episode.visibility === "public_curated" &&
        !hasBearerToken &&
        err instanceof YoshiApiError &&
        err.status === 401
      ) {
        await toggleGuestLocalFavorite(episode, nextFavorite);
        return;
      }
      libraryNotice.set(
        formatApiError(err, "お気に入り状態の更新に失敗しました。"),
      );
    } finally {
      favoritingId.set(null);
    }
  };

  const handleDeleteEpisode = async (episode: EpisodeSummary) => {
    if (
      episode.visibility !== "private" ||
      !isTerminalEpisodeStatus(episode.status)
    ) {
      return;
    }
    if (deletingId() === episode.id) return;
    deletingId.set(episode.id);
    libraryNotice.set(null);
    try {
      await api.deleteEpisode(episode.id, { devToken: devToken() });
      episodes.update((list) => list.filter((item) => item.id !== episode.id));
      if (
        adapter.episode()?.id === episode.id ||
        activeEpisodeDetail()?.id === episode.id
      ) {
        resetPlayerScriptState();
        adapter.clearEpisode();
      }
      if (activeGeneration()?.id === episode.id) {
        stopPolling();
        activeGeneration.set(null);
      }
      void refreshAuthMeQuietly();
      libraryNotice.set(`「${episode.title}」を削除しました。`);
    } catch (err) {
      libraryNotice.set(
        formatApiError(err, `「${episode.title}」の削除に失敗しました。`),
      );
    } finally {
      deletingId.set(null);
    }
  };

  const handleValidateInviteToken = async () => {
    if (settingsBusy()) return;
    const prevCommittedToken = devToken().trim();
    const trimmed = settingsTokenDraft().trim();
    settingsTokenDraft.set(trimmed);
    settingsBusy.set(true);
    settingsError.set(null);
    settingsFeedback.set(null);

    try {
      if (trimmed !== prevCommittedToken) {
        clearInMemoryByokKey(null, { forceAbortCreate: true });
      }
      clearPrivateCustomVoicesState();
      resetPlayerScriptState();
      devToken.set(trimmed);
      const saved = await persistPreferencePatch({ devToken: trimmed });
      if (!saved.saved) {
        settingsError.set(
          saved.error ?? "設定の保存に失敗しました（4 KiB 上限超過）",
        );
        return;
      }
      const me = await api.getMe({ devToken: trimmed });
      authMe.set(me);
      if (!me.authenticated) {
        clearInMemoryByokKey(null, { forceAbortCreate: true });
      } else if (me.byokEnabled !== true) {
        clearInMemoryByokKey();
      }
      serverBadge.set("online");
      await refreshEpisodes();
      if (me.authenticated) {
        await refreshCustomVoices(trimmed);
      } else {
        clearPrivateCustomVoicesState();
      }
      if (libraryError() !== null || !me.authenticated) {
        episodes.update((list) =>
          list.filter((ep) => ep.visibility !== "private"),
        );
        purgeUnlistedPrivateSessionState({ forceClearAllPrivate: true });
      } else {
        purgeUnlistedPrivateSessionState();
      }

      if (me.authenticated) {
        const labelPart = me.label ? ` (${me.label})` : "";
        const quotaPart = me.quota
          ? ` · 本日残り ${me.quota.remainingMinutes}/${me.quota.dailyLimitMinutes} 分`
          : "";
        settingsFeedback.set(
          `認証を確認しました${labelPart}${quotaPart}`,
        );
      } else {
        settingsFeedback.set(
          "招待コード未設定のためゲストモードです（厳選エピソードの再生が可能）。",
        );
      }
    } catch (err) {
      if (
        err instanceof YoshiApiError &&
        (err.status === 401 || err.status === 403)
      ) {
        clearInMemoryByokKey(null, { forceAbortCreate: true });
        authMe.set(null);
        episodes.update((list) =>
          list.filter((ep) => ep.visibility !== "private"),
        );
        purgeUnlistedPrivateSessionState({ forceClearAllPrivate: true });
      }
      settingsError.set(
        formatApiError(
          err,
          "招待コードの検証に失敗しました。コードをご確認ください。",
        ),
      );
    } finally {
      settingsBusy.set(false);
    }
  };

  const handleClearInviteToken = async () => {
    if (settingsBusy()) return;
    settingsBusy.set(true);
    settingsError.set(null);
    settingsFeedback.set(null);

    try {
      clearInMemoryByokKey(null, { forceAbortCreate: true });
      clearPrivateCustomVoicesState();
      resetPlayerScriptState();
      settingsTokenDraft.set("");
      devToken.set("");
      await persistPreferencePatch({ devToken: "" });
      let nextAuthenticated = false;
      try {
        const me = await api.getMe({ devToken: "" });
        authMe.set(me);
        nextAuthenticated = me.authenticated;
      } catch {
        authMe.set(null);
      }
      await refreshEpisodes();
      if (nextAuthenticated) {
        await refreshCustomVoices("");
      } else {
        clearPrivateCustomVoicesState();
      }
      if (libraryError() !== null || !nextAuthenticated) {
        episodes.update((list) =>
          list.filter((ep) => ep.visibility !== "private"),
        );
        purgeUnlistedPrivateSessionState({ forceClearAllPrivate: true });
      } else {
        purgeUnlistedPrivateSessionState({
          forceClearActiveGeneration: true,
        });
      }
      settingsFeedback.set("招待コードをクリアしました。");
    } finally {
      settingsBusy.set(false);
    }
  };

  const handleApplyByokKey = () => {
    const me = authMe();
    if (me?.byokEnabled !== true) {
      byokError.set("このサーバーでは BYOK モードが無効です。");
      return;
    }
    if (!me.authenticated) {
      byokError.set(
        "BYOK を利用するには、先に認証トークン（招待コード／開発トークン）を検証・保存してください。",
      );
      return;
    }
    const check = validateByokApiKey(byokKeyDraft());
    if (!check.ok) {
      byokError.set(
        "API キーの形式が不正です（16〜256文字の半角英数記号・空白不可）。",
      );
      return;
    }
    batch(() => {
      byokApiKey.set(check.value);
      byokKeyDraft.set("");
      byokError.set(null);
      byokFeedback.set(
        "このセッションのメモリに API キーを適用しました（端末ストレージやサーバーには保存されません）。",
      );
    });
  };

  const handleClearByokKey = () => {
    clearInMemoryByokKey("メモリ内の API キーをクリアしました。", {
      forceAbortCreate: true,
    });
  };

  const handleRefreshMe = async () => {
    if (settingsBusy()) return;
    settingsBusy.set(true);
    settingsError.set(null);
    try {
      const me = await api.getMe({ devToken: devToken() });
      authMe.set(me);
      if (!me.authenticated) {
        clearInMemoryByokKey(null, { forceAbortCreate: true });
      } else if (me.byokEnabled !== true) {
        clearInMemoryByokKey();
      }
      serverBadge.set("online");
    } catch (err) {
      settingsError.set(
        formatApiError(err, "利用枠情報の取得に失敗しました。"),
      );
    } finally {
      settingsBusy.set(false);
    }
  };

  const handleExportMp3 = async () => {
    exportFeedback.set(null);
    try {
      const outcome = await adapter.exportMixMp3();
      if (!outcome) return;
      exportFeedback.set(
        outcome.opened
          ? "完全版 MP3 の書き出しリンクを開きました。端末のブラウザ／ファイルから保存できます。"
          : `書き出し URL を開けませんでした: ${outcome.url}`,
      );
    } catch (err) {
      exportFeedback.set(
        formatApiError(err, "MP3 書き出しリンクの起動に失敗しました。"),
      );
    }
  };

  const progressRatio = computed(() => {
    const dur = adapter.durationSec();
    const pos = adapter.currentTimeSec();
    if (!Number.isFinite(dur) || dur <= 0) return 0;
    return clampUnit(pos / dur);
  });

  const lockScreenHint = resolveLockScreenHint(platform.os);

  const serverStatusText = computed(() => {
    switch (serverBadge()) {
      case "online":
        return "接続済";
      case "degraded":
        return "一部制限";
      case "offline":
        return "オフライン";
      case "checking":
        return "確認中";
    }
  });

  const isAudioActive = computed(() => {
    const st = adapter.status();
    return st === "playing" || st === "ambient_tail" || st === "loading";
  });

  return (
    <View
      class="flex-1 bg-background"
      style={{
        paddingTop: Math.max(14, safeArea().top + 8),
        paddingBottom: Math.max(12, safeArea().bottom + 8),
      }}
    >
      {/* Top Serene Brand Bar & 4-View Navigation */}
      <View class="w-full max-w-[760px] self-center px-4 pb-3 gap-3">
        <View class="flex-row items-center justify-between gap-3">
          <View class="gap-0.5">
            <Text class="text-xl font-semibold text-foreground">
              yoshiyoshi · よしよし
            </Text>
            <Text class="text-xs text-muted-foreground">
              眠りのための日本語ささやき ASMR
            </Text>
          </View>

          <View
            role="button"
            testID="header-server-badge"
            onPress={() => void refreshHealthAndPresets()}
            class="flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5"
            activeStyle={{ opacity: 0.75 }}
          >
            <View
              class={`h-2 w-2 rounded-full ${
                serverBadge() === "online"
                  ? "bg-primary"
                  : serverBadge() === "offline"
                    ? "bg-destructive"
                    : "bg-muted-foreground"
              }`}
            />
            <Text class="text-xs text-muted-foreground">
              {`サーバー: ${serverStatusText()}`}
            </Text>
          </View>
        </View>

        {/* Primary 4-View Tab Bar */}
        <View
          role="tablist"
          class="flex-row rounded-xl border border-border bg-card p-1 gap-1"
        >
          <View
            role="tab"
            testID="nav-tab-library"
            accessibilityState={{ selected: activeTab() === "library" }}
            onPress={() => {
              navigateToTab("library");
              if (libraryNeedsAuthRefresh) {
                void refreshEpisodes();
                void refreshAuthMeQuietly();
                void refreshCustomVoices();
              }
            }}
            class={`flex-1 flex-row items-center justify-center gap-1 rounded-lg py-2 px-1.5 ${
              activeTab() === "library" ? "bg-primary" : "bg-transparent"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "library"
                  ? "text-primary-foreground"
                  : "text-muted-foreground"
              }`}
            >
              ライブラリ
            </Text>
            <If when={readyEpisodesCount() > 0}>
              <Text
                class={`text-xs ${
                  activeTab() === "library"
                    ? "text-primary-foreground"
                    : "text-primary"
                }`}
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`(${readyEpisodesCount()})`}
              </Text>
            </If>
          </View>

          <View
            role="tab"
            testID="nav-tab-create"
            accessibilityState={{ selected: activeTab() === "create" }}
            onPress={() => navigateToTab("create")}
            class={`flex-1 flex-row items-center justify-center gap-1 rounded-lg py-2 px-1.5 ${
              activeTab() === "create" ? "bg-primary" : "bg-transparent"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "create"
                  ? "text-primary-foreground"
                  : "text-muted-foreground"
              }`}
            >
              おやすみ工房
            </Text>
            <If when={pollingActive()}>
              <View
                class={`h-2 w-2 rounded-full ${
                  activeTab() === "create"
                    ? "bg-primary-foreground"
                    : "bg-primary"
                }`}
              />
            </If>
          </View>

          <View
            role="tab"
            testID="nav-tab-voices"
            accessibilityState={{ selected: activeTab() === "voices" }}
            onPress={() => {
              navigateToTab("voices");
              void refreshCustomVoices();
            }}
            class={`flex-1 flex-row items-center justify-center gap-1 rounded-lg py-2 px-1.5 ${
              activeTab() === "voices" ? "bg-primary" : "bg-transparent"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "voices"
                  ? "text-primary-foreground"
                  : "text-muted-foreground"
              }`}
            >
              ボイス
            </Text>
            <If when={customVoices().length > 0}>
              <Text
                class={`text-xs ${
                  activeTab() === "voices"
                    ? "text-primary-foreground"
                    : "text-primary"
                }`}
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`(${customVoices().length})`}
              </Text>
            </If>
          </View>

          <View
            role="tab"
            testID="nav-tab-player"
            accessibilityState={{ selected: activeTab() === "player" }}
            onPress={() => navigateToTab("player")}
            class={`flex-1 flex-row items-center justify-center gap-1 rounded-lg py-2 px-1.5 ${
              activeTab() === "player" ? "bg-primary" : "bg-transparent"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "player"
                  ? "text-primary-foreground"
                  : "text-muted-foreground"
              }`}
            >
              プレーヤー
            </Text>
            <If when={isAudioActive()}>
              <View
                class={`h-2 w-2 rounded-full ${
                  activeTab() === "player"
                    ? "bg-primary-foreground"
                    : "bg-primary"
                }`}
              />
            </If>
          </View>

          <View
            role="tab"
            testID="nav-tab-settings"
            accessibilityState={{ selected: activeTab() === "settings" }}
            onPress={() => {
              navigateToTab("settings");
              void refreshAuthMeQuietly();
            }}
            class={`flex-1 flex-row items-center justify-center gap-1 rounded-lg py-2 px-1.5 ${
              activeTab() === "settings" ? "bg-primary" : "bg-transparent"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "settings"
                  ? "text-primary-foreground"
                  : "text-muted-foreground"
              }`}
            >
              設定
            </Text>
          </View>
        </View>
      </View>

      {/* Main Scrollable Content Area */}
      <Scroll
        testID="main-scroll"
        class="flex-1"
        contentClass="w-full max-w-[760px] self-center px-4 pb-8 gap-4"
      >
        {/* ==================== VIEW 1: LIBRARY ==================== */}
        <If when={activeTab() === "library"}>
          <View testID="view-library" class="gap-4">
            <View class="flex-row items-center justify-between">
              <View class="gap-0.5">
                <Text class="text-lg font-semibold text-foreground">
                  マイ・おやすみライブラリ
                </Text>
                <Text class="text-xs text-muted-foreground">
                  厳選エピソード・マイ生成・お気に入り
                </Text>
              </View>

              <View
                role="button"
                testID="library-refresh-btn"
                disabled={libraryLoading()}
                onPress={() => void refreshEpisodes()}
                class="rounded-xl border border-border bg-secondary px-3.5 py-2"
                activeStyle={{ opacity: 0.75 }}
                disabledStyle={{ opacity: 0.5 }}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {libraryLoading() ? "更新中..." : "一覧を更新"}
                </Text>
              </View>
            </View>

            {/* Library Filter Switcher: All / Curated / Mine / Favorites */}
            <View
              role="tablist"
              testID="library-filter-bar"
              class="flex-row flex-wrap rounded-xl border border-border bg-card p-1 gap-1"
            >
              <View
                role="tab"
                testID="library-filter-all"
                accessibilityState={{ selected: libraryFilter() === "all" }}
                onPress={() => libraryFilter.set("all")}
                class={`flex-1 min-w-[76px] items-center justify-center rounded-lg py-2 px-2 ${
                  libraryFilter() === "all" ? "bg-primary" : "bg-transparent"
                }`}
              >
                <Text
                  class={`text-xs font-medium ${
                    libraryFilter() === "all"
                      ? "text-primary-foreground"
                      : "text-muted-foreground"
                  }`}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`すべて (${episodes().length})`}
                </Text>
              </View>

              <View
                role="tab"
                testID="library-filter-curated"
                accessibilityState={{ selected: libraryFilter() === "curated" }}
                onPress={() => libraryFilter.set("curated")}
                class={`flex-1 min-w-[76px] items-center justify-center rounded-lg py-2 px-2 ${
                  libraryFilter() === "curated"
                    ? "bg-primary"
                    : "bg-transparent"
                }`}
              >
                <Text
                  class={`text-xs font-medium ${
                    libraryFilter() === "curated"
                      ? "text-primary-foreground"
                      : "text-muted-foreground"
                  }`}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`厳選 (${curatedEpisodesCount()})`}
                </Text>
              </View>

              <View
                role="tab"
                testID="library-filter-mine"
                accessibilityState={{ selected: libraryFilter() === "mine" }}
                onPress={() => libraryFilter.set("mine")}
                class={`flex-1 min-w-[76px] items-center justify-center rounded-lg py-2 px-2 ${
                  libraryFilter() === "mine" ? "bg-primary" : "bg-transparent"
                }`}
              >
                <Text
                  class={`text-xs font-medium ${
                    libraryFilter() === "mine"
                      ? "text-primary-foreground"
                      : "text-muted-foreground"
                  }`}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`マイ生成 (${mineEpisodesCount()})`}
                </Text>
              </View>

              <View
                role="tab"
                testID="library-filter-favorites"
                accessibilityState={{
                  selected: libraryFilter() === "favorites",
                }}
                onPress={() => libraryFilter.set("favorites")}
                class={`flex-1 min-w-[84px] items-center justify-center rounded-lg py-2 px-2 ${
                  libraryFilter() === "favorites"
                    ? "bg-primary"
                    : "bg-transparent"
                }`}
              >
                <Text
                  class={`text-xs font-medium ${
                    libraryFilter() === "favorites"
                      ? "text-primary-foreground"
                      : "text-muted-foreground"
                  }`}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`★ お気に入り (${favoriteEpisodesCount()})`}
                </Text>
              </View>
            </View>

            <If when={libraryNotice()}>
              {(msg) => (
                <View
                  testID="library-notice-banner"
                  class="rounded-xl border border-border bg-accent px-3.5 py-2.5"
                >
                  <Text class="text-xs text-accent-foreground">{msg()}</Text>
                </View>
              )}
            </If>

            {/* Offline / Error State */}
            <If when={libraryError()}>
              {(errMsg) => (
                <SectionCard
                  testID="library-error-card"
                  title={
                    libraryOffline()
                      ? "サーバーに接続できません（オフライン）"
                      : "エピソード一覧を読み込めませんでした"
                  }
                  subtitle={errMsg()}
                >
                  <View class="flex-row flex-wrap gap-2.5 pt-1">
                    <View
                      role="button"
                      testID="library-retry-btn"
                      onPress={() => void refreshEpisodes()}
                      class="rounded-xl bg-primary px-4 py-2.5"
                      activeStyle={{ opacity: 0.8 }}
                    >
                      <Text class="text-xs font-semibold text-primary-foreground">
                        再試行する
                      </Text>
                    </View>
                    <View
                      role="button"
                      onPress={() => navigateToTab("create")}
                      class="rounded-xl border border-border bg-secondary px-4 py-2.5"
                      activeStyle={{ opacity: 0.8 }}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        おやすみ工房を開く
                      </Text>
                    </View>
                  </View>
                </SectionCard>
              )}
            </If>

            {/* Global Empty State */}
            <If
              when={
                !libraryError() &&
                !libraryLoading() &&
                episodes().length === 0
              }
            >
              <SectionCard
                testID="library-empty-card"
                title="まだエピソードがありません"
                subtitle="今夜の気分に寄り添う、あなただけの日本語ささやきをつくりましょう。"
              >
                <View class="pt-1 items-start">
                  <View
                    role="button"
                    testID="library-empty-create-btn"
                    onPress={() => navigateToTab("create")}
                    class="rounded-xl bg-primary px-5 py-3"
                    activeStyle={{ opacity: 0.85 }}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      工房で最初の音声をつくる
                    </Text>
                  </View>
                </View>
              </SectionCard>
            </If>

            {/* Filtered Empty State */}
            <If
              when={
                !libraryError() &&
                !libraryLoading() &&
                episodes().length > 0 &&
                filteredEpisodes().length === 0
              }
            >
              <SectionCard
                testID="library-filter-empty-card"
                title={
                  libraryFilter() === "favorites"
                    ? "お気に入りに登録されたエピソードはありません"
                    : libraryFilter() === "mine"
                      ? "まだマイ生成エピソードがありません"
                      : "厳選エピソードが見つかりません"
                }
                subtitle="カードの「☆ お気に入り」ボタンを押すと、いつでもここからすぐに聴けます。"
              >
                <View class="flex-row flex-wrap gap-2.5 pt-1">
                  <View
                    role="button"
                    testID="library-reset-filter-btn"
                    onPress={() => libraryFilter.set("all")}
                    class="rounded-xl border border-border bg-secondary px-4 py-2.5"
                    activeStyle={{ opacity: 0.8 }}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      すべて表示に戻す
                    </Text>
                  </View>
                  <If when={libraryFilter() === "mine"}>
                    <View
                      role="button"
                      onPress={() => navigateToTab("create")}
                      class="rounded-xl bg-primary px-4 py-2.5"
                      activeStyle={{ opacity: 0.85 }}
                    >
                      <Text class="text-xs font-semibold text-primary-foreground">
                        工房で音声をつくる
                      </Text>
                    </View>
                  </If>
                </View>
              </SectionCard>
            </If>

            {/* Episode Cards */}
            <Each of={filteredEpisodes()} key={(ep) => ep.id}>
              {(ep) => {
                const presetMeta = () => PRESET_MAP[ep().presetId];
                const durationLabel = () =>
                  ep().durationActualSec !== null
                    ? formatClockSec(ep().durationActualSec)
                    : `目標 ${ep().durationTargetMin}分`;
                const favorited = () => isEpisodeFavorited(ep());
                const canDelete = () =>
                  ep().visibility === "private" &&
                  isTerminalEpisodeStatus(ep().status);

                return (
                  <View
                    testID={`episode-card-${ep().id}`}
                    class="rounded-2xl border border-border bg-card p-4 gap-3"
                  >
                    <View class="flex-row items-start justify-between gap-3">
                      <View class="flex-1 gap-1">
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Text class="text-base font-semibold text-card-foreground">
                            {ep().title}
                          </Text>
                          <If when={ep().visibility === "public_curated"}>
                            <View class="rounded-md bg-secondary px-2 py-0.5">
                              <Text class="text-xs text-primary">厳選</Text>
                            </View>
                          </If>
                          <If
                            when={formatTriggerIntensityBadgeJa(
                              ep().triggerIntensity,
                            )}
                          >
                            {(triggerBadge) => (
                              <View
                                testID={`episode-trigger-badge-${ep().id}`}
                                class="rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5"
                              >
                                <Text class="text-xs text-primary">
                                  {triggerBadge()}
                                </Text>
                              </View>
                            )}
                          </If>
                        </View>
                        <Text class="text-xs text-muted-foreground">
                          {`${presetMeta()?.titleJa ?? ep().presetId} · ${resolveEpisodeVoiceLabel(ep())}`}
                        </Text>
                      </View>

                      <StatusBadge
                        status={ep().status}
                        label={formatEpisodeStageLabel(ep())}
                      />
                    </View>

                    <View class="flex-row flex-wrap items-center justify-between gap-2.5 pt-1">
                      <Text
                        class="text-xs text-muted-foreground"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {`再生時間: ${durationLabel()}`}
                      </Text>

                      <View class="flex-row flex-wrap items-center gap-2">
                        <View
                          role="button"
                          testID={`episode-fav-${ep().id}`}
                          accessibilityLabel={
                            favorited()
                              ? "お気に入りを解除"
                              : "お気に入りに追加"
                          }
                          accessibilityState={{ selected: favorited() }}
                          disabled={favoritingId() === ep().id}
                          onPress={() => void handleToggleFavorite(ep())}
                          class={`rounded-xl border px-3 py-2 ${
                            favorited()
                              ? "border-primary bg-primary/15"
                              : "border-border bg-secondary"
                          }`}
                          activeStyle={{ opacity: 0.75 }}
                          disabledStyle={{ opacity: 0.5 }}
                        >
                          <Text
                            class={`text-xs font-medium ${
                              favorited()
                                ? "text-primary"
                                : "text-secondary-foreground"
                            }`}
                          >
                            {favorited() ? "★ お気に入り" : "☆ お気に入り"}
                          </Text>
                        </View>

                        <View
                          role="button"
                          testID={`episode-delete-${ep().id}`}
                          disabled={!canDelete() || deletingId() === ep().id}
                          onPress={() => void handleDeleteEpisode(ep())}
                          class="rounded-xl border border-border bg-secondary px-3 py-2"
                          activeStyle={{ opacity: 0.75 }}
                          disabledStyle={{ opacity: 0.35 }}
                        >
                          <Text
                            class={`text-xs ${
                              canDelete()
                                ? "text-destructive"
                                : "text-muted-foreground"
                            }`}
                          >
                            {deletingId() === ep().id ? "削除中..." : "削除"}
                          </Text>
                        </View>

                        <View
                          role="button"
                          testID={`episode-open-${ep().id}`}
                          onPress={() => openEpisodeInPlayer(ep())}
                          class={`rounded-xl px-4 py-2 ${
                            ep().status === "ready"
                              ? "bg-primary"
                              : "border border-border bg-accent"
                          }`}
                          activeStyle={{ opacity: 0.85 }}
                        >
                          <Text
                            class={`text-xs font-semibold ${
                              ep().status === "ready"
                                ? "text-primary-foreground"
                                : "text-accent-foreground"
                            }`}
                          >
                            {ep().status === "ready" ? "聴く" : "進捗を見る"}
                          </Text>
                        </View>
                      </View>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        {/* ==================== VIEW 2: CREATE (WORKSHOP) ==================== */}
        <If when={activeTab() === "create"}>
          <View testID="view-create" class="gap-4">
            <If when={isByokActive() || privateRetentionLabel() !== null}>
              <View class="flex-row flex-wrap items-center justify-between gap-2">
                <If when={isByokActive()}>
                  <View
                    testID="create-byok-badge"
                    class="rounded-full border border-primary/40 bg-primary/15 px-3 py-1.5"
                  >
                    <Text class="text-xs font-medium text-primary">
                      自分の API キー使用中（サーバー枠消費なし）
                    </Text>
                  </View>
                </If>
                <If when={privateRetentionLabel()}>
                  {(retention) => (
                    <View
                      testID="create-private-episode-count"
                      class="rounded-full border border-border bg-card px-3 py-1.5"
                    >
                      <Text
                        class="text-xs text-muted-foreground"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {retention()}
                      </Text>
                    </View>
                  )}
                </If>
              </View>
            </If>

            {/* Active Generation Progress Card */}
            <If when={activeGeneration()}>
              {(job) => (
                <SectionCard
                  testID="generation-progress-card"
                  title={`生成ステータス: ${job().title}`}
                  subtitle={formatEpisodeStageLabel(job())}
                  rightSlot={
                    <StatusBadge
                      status={job().status}
                      label={formatEpisodeStageLabel(job())}
                    />
                  }
                >
                  {/* Visual Progress Bar */}
                  <View class="h-2.5 w-full overflow-hidden rounded-full bg-secondary">
                    <View
                      class={`h-full rounded-full ${
                        job().status === "failed"
                          ? "bg-destructive"
                          : "bg-primary"
                      }`}
                      style={{
                        width: `${computeGenerationProgressPercent(job())}%`,
                      }}
                    />
                  </View>

                  {/* 5-Stage Pipeline Steps */}
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={PIPELINE_STEPS} key={(step) => step.status}>
                      {(step, idx) => {
                        const rank = () => pipelineStepRank(job().status);
                        const active = () => rank() >= idx();
                        return (
                          <View
                            class={`rounded-lg px-2.5 py-1 border ${
                              active()
                                ? "border-primary/50 bg-primary/15"
                                : "border-border bg-secondary/50"
                            }`}
                          >
                            <Text
                              class={`text-xs ${
                                active()
                                  ? "text-primary font-medium"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {step().label}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>

                  <If when={job().status === "ready"}>
                    <View class="flex-row items-center justify-between gap-3 pt-1">
                      <Text class="text-xs text-primary">
                        バイノーラル整音が完了しました。すぐにお聴きいただけます。
                      </Text>
                      <View
                        role="button"
                        testID="open-ready-episode-btn"
                        onPress={() =>
                          openEpisodeInPlayer(
                            job(),
                            selectedAmbientId(),
                            selectedGainStep(),
                          )
                        }
                        class="rounded-xl bg-primary px-4 py-2.5"
                        activeStyle={{ opacity: 0.85 }}
                      >
                        <Text class="text-xs font-semibold text-primary-foreground">
                          プレーヤーで聴く
                        </Text>
                      </View>
                    </View>
                  </If>

                  <If when={job().status === "failed"}>
                    <View class="flex-row items-center justify-between gap-3 pt-1">
                      <Text class="flex-1 text-xs text-destructive">
                        {createError() ??
                          (job().errorCode
                            ? `エラー: ${job().errorCode}`
                            : "生成に失敗しました。")}
                      </Text>
                      <View
                        role="button"
                        testID="retry-create-btn"
                        onPress={() => void handleSubmitCreate()}
                        class="rounded-xl bg-primary px-4 py-2"
                        activeStyle={{ opacity: 0.85 }}
                      >
                        <Text class="text-xs font-semibold text-primary-foreground">
                          再試行
                        </Text>
                      </View>
                    </View>
                  </If>
                </SectionCard>
              )}
            </If>

            {/* 1. Scene Preset Selector (6 Japanese ASMR Scenarios including Roleplay) */}
            <SectionCard
              title={`1. おやすみシナリオ（${availablePresets().length}種）`}
              subtitle="すべてのシナリオは穏やかな挨拶から徐々に眠りへ沈む構成です"
            >
              <View class="gap-2.5">
                <Each of={availablePresets()} key={(preset) => preset.id}>
                  {(preset) => {
                    const isSelected = () => selectedPresetId() === preset().id;
                    return (
                      <View
                        role="radio"
                        testID={`preset-option-${preset().id}`}
                        accessibilityState={{ checked: isSelected() }}
                        onPress={() => selectPreset(preset())}
                        class={`rounded-xl border p-3.5 gap-1.5 ${
                          isSelected()
                            ? "border-primary bg-primary/15"
                            : "border-border bg-secondary/40"
                        }`}
                        activeStyle={{ opacity: 0.85 }}
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-sm font-semibold text-foreground">
                            {preset().titleJa}
                          </Text>
                          <Text class="text-xs text-primary">
                            {preset().labelZh}
                          </Text>
                        </View>
                        <Text class="text-xs text-muted-foreground">
                          {preset().descriptionJa}
                        </Text>
                        <Text class="text-xs text-muted-foreground">
                          {`上限ポーズ: ${preset().pauseMaxMs}ms · 推奨環境音: ${AMBIENT_MAP[preset().defaultAmbient].labelJa}`}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </SectionCard>

            {/* 2. Voice Selector (4 Preset Voices + Custom My Voices) */}
            <SectionCard
              title="2. 声色（プリセット・マイボイス）"
              subtitle={`現在のシナリオ推奨: ${VOICE_MAP[currentPresetMeta().defaultVoice].name}`}
              rightSlot={
                <View
                  role="button"
                  testID="create-goto-voices-btn"
                  onPress={() => {
                    navigateToTab("voices");
                    void refreshCustomVoices();
                  }}
                  class="rounded-lg border border-border bg-secondary px-2.5 py-1.5"
                  activeStyle={{ opacity: 0.8 }}
                >
                  <Text class="text-xs text-secondary-foreground">
                    声をつくる
                  </Text>
                </View>
              }
            >
              <View class="gap-3">
                <View class="gap-2">
                  <Text class="text-xs font-medium text-muted-foreground">
                    プリセット（4種）
                  </Text>
                  <Each of={availableVoices()} key={(v) => v.id}>
                    {(v) => {
                      const isSelected = () => selectedVoiceId() === v().id;
                      return (
                        <View
                          role="radio"
                          testID={`voice-option-${v().id}`}
                          accessibilityState={{ checked: isSelected() }}
                          onPress={() => selectVoice(v().id)}
                          class={`rounded-xl border px-3.5 py-3 gap-1 ${
                            isSelected()
                              ? "border-primary bg-primary/15"
                              : "border-border bg-secondary/40"
                          }`}
                          activeStyle={{ opacity: 0.85 }}
                        >
                          <View class="flex-row items-center justify-between">
                            <Text class="text-sm font-medium text-foreground">
                              {v().labelJa}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {v().labelZh}
                            </Text>
                          </View>
                          <Text class="text-xs text-muted-foreground">
                            {v().toneSummary}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                <View testID="create-custom-voices-section" class="gap-2 pt-1">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-medium text-muted-foreground">
                      {`マイボイス（${customVoices().length}件）`}
                    </Text>
                    <If when={voiceLimits()}>
                      {(lim) => (
                        <Text
                          class="text-xs text-muted-foreground"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {`${lim().used} / ${lim().perUserMax}`}
                        </Text>
                      )}
                    </If>
                  </View>

                  <If
                    when={customVoices().length > 0}
                    else={
                      <View class="rounded-xl border border-border/70 bg-secondary/30 px-3.5 py-2.5 flex-row items-center justify-between gap-2">
                        <Text class="flex-1 text-xs text-muted-foreground">
                          まだマイボイスがありません。「ボイス」タブで理想のささやき声を作成できます。
                        </Text>
                      </View>
                    }
                  >
                    <Each of={customVoices()} key={(cv) => cv.id}>
                      {(cv) => {
                        const isSelected = () => selectedVoiceId() === cv().id;
                        return (
                          <View
                            role="radio"
                            testID={`voice-option-${cv().id}`}
                            accessibilityState={{ checked: isSelected() }}
                            onPress={() => selectVoice(cv().id)}
                            class={`rounded-xl border px-3.5 py-3 gap-1 ${
                              isSelected()
                                ? "border-primary bg-primary/15"
                                : "border-border bg-secondary/40"
                            }`}
                            activeStyle={{ opacity: 0.85 }}
                          >
                            <View class="flex-row items-center justify-between gap-2">
                              <Text class="text-sm font-medium text-foreground">
                                {cv().displayName}
                              </Text>
                              <View class="rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5">
                                <Text class="text-xs text-primary">
                                  マイボイス
                                </Text>
                              </View>
                            </View>
                            <Text class="text-xs text-muted-foreground line-clamp-2">
                              {cv().prompt}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </If>
                </View>
              </View>
            </SectionCard>

            {/* 3. Duration Tier + Honest Wait Estimate & Playback Mode */}
            <SectionCard
              title="3. 長さと聴き方"
              subtitle={DURATION_WAIT_HINTS[selectedDuration()].detailJa}
            >
              <View class="gap-3">
                <View class="flex-row flex-wrap gap-2">
                  <Each of={DURATION_TIERS} key={(tier) => tier}>
                    {(tier) => {
                      const isSelected = () => selectedDuration() === tier();
                      return (
                        <View
                          role="radio"
                          testID={`duration-option-${tier()}`}
                          accessibilityState={{ checked: isSelected() }}
                          onPress={() => selectDuration(tier())}
                          class={`flex-1 min-w-[72px] rounded-xl border px-3 py-2.5 items-center gap-0.5 ${
                            isSelected()
                              ? "border-primary bg-primary"
                              : "border-border bg-secondary"
                          }`}
                          activeStyle={{ opacity: 0.85 }}
                        >
                          <Text
                            class={`text-sm font-semibold ${
                              isSelected()
                                ? "text-primary-foreground"
                                : "text-foreground"
                            }`}
                            style={{ fontVariant: ["tabular-nums"] }}
                          >
                            {`${tier()}分`}
                          </Text>
                          <Text
                            class={`text-xs ${
                              isSelected()
                                ? "text-primary-foreground"
                                : "text-muted-foreground"
                            }`}
                          >
                            {DURATION_WAIT_HINTS[tier()].shortJa}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                <View class="flex-row flex-wrap gap-2 pt-1">
                  <Each of={PLAYBACK_MODES} key={(m) => m}>
                    {(mode) => {
                      const isSelected = () =>
                        selectedPlaybackMode() === mode();
                      const label = () =>
                        mode() === "headphones"
                          ? "ヘッドホン双耳（立体音響）"
                          : "スピーカー外放（自然定位）";
                      return (
                        <View
                          role="radio"
                          testID={`mode-option-${mode()}`}
                          accessibilityState={{ checked: isSelected() }}
                          onPress={() => selectPlaybackMode(mode())}
                          class={`flex-1 min-w-[140px] rounded-xl border px-3.5 py-2.5 ${
                            isSelected()
                              ? "border-primary bg-primary/15"
                              : "border-border bg-secondary/40"
                          }`}
                          activeStyle={{ opacity: 0.85 }}
                        >
                          <Text
                            class={`text-xs font-semibold ${
                              isSelected() ? "text-primary" : "text-foreground"
                            }`}
                          >
                            {label()}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </SectionCard>

            {/* 4. Default Ambient & Discrete Gain Step */}
            <SectionCard
              title="4. 既定の環境音とバランス"
              subtitle="再生中いつでも切り替え・微調整できます"
            >
              <View class="gap-3">
                <View class="flex-row flex-wrap gap-2">
                  <Each of={availableAmbients()} key={(amb) => amb.id}>
                    {(amb) => {
                      const isSelected = () => selectedAmbientId() === amb().id;
                      return (
                        <View
                          role="radio"
                          testID={`create-ambient-${amb().id}`}
                          accessibilityState={{ checked: isSelected() }}
                          onPress={() => selectCreateAmbient(amb().id)}
                          class={`rounded-xl border px-3 py-2 ${
                            isSelected()
                              ? "border-primary bg-primary"
                              : "border-border bg-secondary"
                          }`}
                          activeStyle={{ opacity: 0.85 }}
                        >
                          <Text
                            class={`text-xs font-medium ${
                              isSelected()
                                ? "text-primary-foreground"
                                : "text-secondary-foreground"
                            }`}
                          >
                            {amb().labelJa}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                <View class="gap-1.5">
                  <Text class="text-xs text-muted-foreground">
                    環境音の初期音量ステップ（5段階）
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={GAIN_STEPS} key={(step) => step}>
                      {(step) => {
                        const isSelected = () => selectedGainStep() === step();
                        return (
                          <View
                            role="radio"
                            testID={`create-gain-${step()}`}
                            accessibilityState={{ checked: isSelected() }}
                            onPress={() => selectCreateGainStep(step())}
                            class={`flex-1 min-w-[52px] items-center rounded-xl border py-2 ${
                              isSelected()
                                ? "border-primary bg-primary/20"
                                : "border-border bg-secondary/50"
                            }`}
                            activeStyle={{ opacity: 0.85 }}
                          >
                            <Text
                              class={`text-xs font-semibold ${
                                isSelected()
                                  ? "text-primary"
                                  : "text-foreground"
                              }`}
                              style={{ fontVariant: ["tabular-nums"] }}
                            >
                              {`${step()}%`}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </View>
            </SectionCard>

            {/* 5. Binaural Triggers Track Intensity & 4 Trigger Previews */}
            <SectionCard
              testID="create-triggers-card"
              title="5. トリガー音（バイノーラル効果音）"
              subtitle="ささやきと同じ立体音場へ、やさしい ASMR トリガー音を織り込みます"
            >
              <View class="gap-3">
                <View class="flex-row flex-wrap gap-2">
                  <Each of={TRIGGER_INTENSITIES} key={(level) => level}>
                    {(level) => {
                      const isSelected = () =>
                        selectedTriggerIntensity() === level();
                      return (
                        <View
                          role="radio"
                          testID={`trigger-intensity-${level()}`}
                          accessibilityState={{ checked: isSelected() }}
                          onPress={() => selectTriggerIntensity(level())}
                          class={`flex-1 min-w-[96px] items-center rounded-xl border px-3 py-2.5 ${
                            isSelected()
                              ? "border-primary bg-primary"
                              : "border-border bg-secondary"
                          }`}
                          activeStyle={{ opacity: 0.85 }}
                        >
                          <Text
                            class={`text-xs font-semibold ${
                              isSelected()
                                ? "text-primary-foreground"
                                : "text-secondary-foreground"
                            }`}
                          >
                            {formatTriggerIntensityOptionJa(level())}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                <View class="gap-1.5">
                  <Text class="text-xs text-muted-foreground">
                    収録トリガー音（シナリオに合わせて自動編成・各段最大2種）
                  </Text>
                  <View class="gap-1.5">
                    <Each of={availableTriggers()} key={(trig) => trig.id}>
                      {(trig) => (
                        <View
                          testID={`trigger-info-${trig().id}`}
                          class="rounded-xl border border-border/70 bg-secondary/40 px-3 py-2 gap-0.5"
                        >
                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-xs font-medium text-foreground">
                              {trig().labelJa}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {trig().labelZh}
                            </Text>
                          </View>
                          <Text class="text-xs text-muted-foreground">
                            {trig().descriptionJa}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </View>
            </SectionCard>

            {/* 6. Optional One-Sentence Situation Hint */}
            <SectionCard
              title="6. ひとことシチュエーション補足（任意）"
              subtitle="今夜の気分や添えてほしい言葉を短く伝えられます"
              rightSlot={
                <Text
                  testID="custom-hint-counter"
                  class={`text-xs ${
                    trimmedHintLength() > MAX_CUSTOM_HINT_CHARS
                      ? "text-destructive"
                      : "text-muted-foreground"
                  }`}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`${trimmedHintLength()} / ${MAX_CUSTOM_HINT_CHARS}`}
                </Text>
              }
            >
              <Input
                testID="custom-hint-input"
                value={customHint()}
                maxLength={MAX_CUSTOM_HINT_CHARS}
                placeholder="例：今日一日よく頑張ったねと優しく撫でるように声をかけてほしい"
                onChange={(e) => customHint.set(e.value)}
                class="rounded-xl border border-border bg-input px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground"
              />

              <View class="flex-row flex-wrap gap-1.5">
                <Each of={QUICK_MOOD_HINTS} key={(h) => h}>
                  {(hint) => (
                    <View
                      role="button"
                      onPress={() => customHint.set(hint())}
                      class="rounded-lg border border-border bg-secondary/60 px-2.5 py-1.5"
                      activeStyle={{ opacity: 0.8 }}
                    >
                      <Text class="text-xs text-secondary-foreground">
                        {`＋ ${hint()}`}
                      </Text>
                    </View>
                  )}
                </Each>
                <If when={customHint().length > 0}>
                  <View
                    role="button"
                    testID="clear-custom-hint-btn"
                    onPress={() => customHint.set("")}
                    class="rounded-lg border border-border bg-secondary px-2.5 py-1.5"
                  >
                    <Text class="text-xs text-muted-foreground">クリア</Text>
                  </View>
                </If>
              </View>

              {/* Quick Invite / Bearer Token Disclosure (synced with Settings tab) */}
              <View class="pt-1 gap-2">
                <View
                  role="button"
                  testID="toggle-dev-token-btn"
                  onPress={() => showDevTokenInput.update((open) => !open)}
                  class="self-start"
                >
                  <Text class="text-xs text-muted-foreground">
                    {showDevTokenInput()
                      ? "▾ 招待コード／Bearer 認証を隠す"
                      : "▸ 招待コード／Bearer 認証（設定タブと連動）"}
                  </Text>
                </View>

                <If when={showDevTokenInput()}>
                  <Input
                    testID="dev-token-input"
                    masked
                    maxLength={MAX_DEV_TOKEN_CHARS}
                    value={devToken()}
                    placeholder="招待コード（ローカル開発 127.0.0.1 では空欄可）"
                    onChange={(e) => {
                      const prevTrimmed = devToken().trim();
                      const nextTrimmed = e.value.trim();
                      devToken.set(e.value);
                      settingsTokenDraft.set(e.value);
                      void persistPreferencePatch({ devToken: e.value });
                      if (nextTrimmed !== prevTrimmed) {
                        clearInMemoryByokKey(null, { forceAbortCreate: true });
                        libraryNeedsAuthRefresh = true;
                        clearPrivateCustomVoicesState();
                        resetPlayerScriptState();
                        episodes.update((list) =>
                          list.filter((ep) => ep.visibility !== "private"),
                        );
                        purgeUnlistedPrivateSessionState({
                          forceClearAllPrivate: true,
                        });
                      }
                    }}
                    class="rounded-xl border border-border bg-input px-3.5 py-2 text-xs text-foreground placeholder:text-muted-foreground"
                  />
                </If>
              </View>
            </SectionCard>

            <If when={isByokBlockedByCustomVoice()}>
              <View
                testID="create-byok-custom-voice-warning"
                class="rounded-xl border border-primary/40 bg-primary/10 px-4 py-3 gap-2.5"
              >
                <Text class="text-xs text-foreground">
                  BYOK モードではプリセット音声のみ利用できます。マイボイスはサーバー管理枠の通常モード専用です。プリセット音声へ切り替えるか、API キーをクリアしてください。
                </Text>
                <View class="flex-row flex-wrap gap-2">
                  <View
                    role="button"
                    testID="create-byok-switch-prebuilt-btn"
                    onPress={() =>
                      selectVoice(currentPresetMeta().defaultVoice)
                    }
                    class="rounded-xl bg-primary px-3.5 py-2"
                    activeStyle={{ opacity: 0.85 }}
                  >
                    <Text class="text-xs font-semibold text-primary-foreground">
                      プリセット音声に切替
                    </Text>
                  </View>
                  <View
                    role="button"
                    testID="create-byok-clear-key-btn"
                    onPress={() => handleClearByokKey()}
                    class="rounded-xl border border-border bg-secondary px-3.5 py-2"
                    activeStyle={{ opacity: 0.8 }}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      API キーをクリア
                    </Text>
                  </View>
                </View>
              </View>
            </If>

            <If when={createError() && activeGeneration()?.status !== "failed"}>
              {(errMsg) => (
                <View
                  testID="create-error-banner"
                  class="rounded-xl border border-destructive/40 bg-destructive/15 px-4 py-3"
                >
                  <Text class="text-xs text-destructive">{errMsg()}</Text>
                </View>
              )}
            </If>

            {/* Submit CTA */}
            <View
              role="button"
              testID="create-submit-btn"
              disabled={
                submittingCreate() ||
                pollingActive() ||
                isByokBlockedByCustomVoice() ||
                !createRequestValidation().ok
              }
              onPress={() => void handleSubmitCreate()}
              class="items-center justify-center rounded-2xl bg-primary py-4 px-6"
              activeStyle={{ opacity: 0.85 }}
              disabledStyle={{ opacity: 0.5 }}
            >
              <Text class="text-base font-semibold text-primary-foreground">
                {submittingCreate()
                  ? "リクエスト送信中..."
                  : pollingActive()
                    ? "音声を丁寧に紡いでいます..."
                    : "今夜のささやきを生成する"}
              </Text>
            </View>
          </View>
        </If>

        {/* ==================== VIEW 2.5: VOICE DESIGN STUDIO ==================== */}
        <If when={activeTab() === "voices"}>
          <View testID="view-voices" class="gap-4">
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-1 gap-0.5">
                <Text class="text-lg font-semibold text-foreground">
                  マイボイス工房（声デザイン）
                </Text>
                <Text class="text-xs text-muted-foreground">
                  声のイメージを言葉で伝えて、あなただけのささやき声を生成します
                </Text>
              </View>

              <View class="flex-row items-center gap-2">
                <If when={voiceLimits()}>
                  {(lim) => (
                    <View
                      testID="voices-quota-badge"
                      class="rounded-full border border-primary/40 bg-primary/15 px-3 py-1.5"
                    >
                      <Text
                        class="text-xs font-semibold text-primary"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {`${lim().used} / ${lim().perUserMax}`}
                      </Text>
                    </View>
                  )}
                </If>
                <View
                  role="button"
                  testID="voices-refresh-btn"
                  disabled={voicesLoading()}
                  onPress={() => void refreshCustomVoices()}
                  class="rounded-xl border border-border bg-secondary px-3 py-2"
                  activeStyle={{ opacity: 0.75 }}
                  disabledStyle={{ opacity: 0.5 }}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {voicesLoading() ? "更新中..." : "更新"}
                  </Text>
                </View>
              </View>
            </View>

            <If when={voicesNotice()}>
              {(msg) => (
                <View
                  testID="voices-notice-banner"
                  class="rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5"
                >
                  <Text class="text-xs text-primary">{msg()}</Text>
                </View>
              )}
            </If>

            <If when={voicesError()}>
              {(errMsg) => (
                <View
                  testID="voices-error-banner"
                  class="rounded-xl border border-destructive/40 bg-destructive/15 px-3.5 py-2.5"
                >
                  <Text class="text-xs text-destructive">{errMsg()}</Text>
                </View>
              )}
            </If>

            <If
              when={
                authMe()?.authenticated === false &&
                devToken().trim().length === 0
              }
            >
              <SectionCard
                testID="voices-auth-required-card"
                title="招待コードの設定が必要です"
                subtitle="マイボイスの作成・管理には招待コードによるログインが必要です。"
              >
                <View class="items-start pt-1">
                  <View
                    role="button"
                    testID="voices-goto-settings-btn"
                    onPress={() => navigateToTab("settings")}
                    class="rounded-xl bg-primary px-4 py-2.5"
                    activeStyle={{ opacity: 0.85 }}
                  >
                    <Text class="text-xs font-semibold text-primary-foreground">
                      設定タブで招待コードを入力
                    </Text>
                  </View>
                </View>
              </SectionCard>
            </If>

            {/* Saved Custom Voices List */}
            <SectionCard
              testID="custom-voices-list"
              title="保存済みマイボイス"
              subtitle={
                voiceLimits()
                  ? `現在の利用枠: ${voiceLimits()!.used} / ${voiceLimits()!.perUserMax}（残り ${voiceLimits()!.remaining} 件作成可能）`
                  : "作成した声は試聴しておやすみ工房からすぐに使えます"
              }
            >
              <If
                when={customVoices().length > 0}
                else={
                  <Text
                    testID="custom-voices-empty"
                    class="text-xs text-muted-foreground"
                  >
                    まだマイボイスはありません。下のフォームから最初の声を作成してみましょう。
                  </Text>
                }
              >
                <View class="gap-2.5">
                  <Each of={customVoices()} key={(v) => v.id}>
                    {(v) => {
                      const isPreviewing = () => previewingVoiceId() === v().id;
                      const isConfirmingDelete = () =>
                        confirmDeleteVoiceId() === v().id;
                      const isDeleting = () => deletingVoiceId() === v().id;
                      return (
                        <View
                          testID={`custom-voice-card-${v().id}`}
                          class="rounded-xl border border-border bg-secondary/40 p-3.5 gap-2.5"
                        >
                          <View class="flex-row items-start justify-between gap-2">
                            <View class="flex-1 gap-1">
                              <Text class="text-sm font-semibold text-foreground">
                                {v().displayName}
                              </Text>
                              <Text class="text-xs text-muted-foreground line-clamp-2">
                                {v().prompt}
                              </Text>
                            </View>
                            <If when={v().sampleDurationSec !== undefined}>
                              <Text
                                class="text-xs text-muted-foreground"
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {formatClockSec(v().sampleDurationSec ?? 0)}
                              </Text>
                            </If>
                          </View>

                          <View class="flex-row flex-wrap items-center justify-between gap-2">
                            <View class="flex-row flex-wrap items-center gap-2">
                              <View
                                role="button"
                                testID={`voice-preview-btn-${v().id}`}
                                onPress={() => handleToggleVoicePreview(v())}
                                class={`rounded-xl px-3.5 py-2 ${
                                  isPreviewing()
                                    ? "bg-primary"
                                    : "border border-primary/50 bg-primary/15"
                                }`}
                                activeStyle={{ opacity: 0.8 }}
                              >
                                <Text
                                  class={`text-xs font-semibold ${
                                    isPreviewing()
                                      ? "text-primary-foreground"
                                      : "text-primary"
                                  }`}
                                >
                                  {isPreviewing() ? "■ 停止" : "▶ 試聴"}
                                </Text>
                              </View>

                              <View
                                role="button"
                                testID={`voice-use-btn-${v().id}`}
                                onPress={() => {
                                  selectVoice(v().id);
                                  navigateToTab("create");
                                }}
                                class="rounded-xl border border-border bg-secondary px-3 py-2"
                                activeStyle={{ opacity: 0.8 }}
                              >
                                <Text class="text-xs font-medium text-secondary-foreground">
                                  工房で使う
                                </Text>
                              </View>
                            </View>

                            <If
                              when={isConfirmingDelete()}
                              else={
                                <View
                                  role="button"
                                  testID={`voice-delete-btn-${v().id}`}
                                  disabled={isDeleting()}
                                  onPress={() =>
                                    confirmDeleteVoiceId.set(v().id)
                                  }
                                  class="rounded-xl border border-border bg-secondary px-3 py-2"
                                  activeStyle={{ opacity: 0.75 }}
                                  disabledStyle={{ opacity: 0.45 }}
                                >
                                  <Text class="text-xs text-destructive">
                                    {isDeleting() ? "削除中..." : "削除"}
                                  </Text>
                                </View>
                              }
                            >
                              <View class="flex-row items-center gap-1.5">
                                <View
                                  role="button"
                                  testID={`voice-delete-cancel-${v().id}`}
                                  onPress={() => confirmDeleteVoiceId.set(null)}
                                  class="rounded-xl border border-border bg-secondary px-2.5 py-2"
                                  activeStyle={{ opacity: 0.75 }}
                                >
                                  <Text class="text-xs text-secondary-foreground">
                                    キャンセル
                                  </Text>
                                </View>
                                <View
                                  role="button"
                                  testID={`voice-delete-confirm-${v().id}`}
                                  disabled={isDeleting()}
                                  onPress={() =>
                                    void handleConfirmDeleteCustomVoice(v())
                                  }
                                  class="rounded-xl bg-destructive px-3 py-2"
                                  activeStyle={{ opacity: 0.85 }}
                                  disabledStyle={{ opacity: 0.5 }}
                                >
                                  <Text class="text-xs font-semibold text-foreground">
                                    本当に削除
                                  </Text>
                                </View>
                              </View>
                            </If>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </SectionCard>

            {/* Create Custom Voice Form */}
            <SectionCard
              testID="voice-create-form"
              title="新しいマイボイスをつくる"
              subtitle="生成には 25〜35 秒ほどかかります。作成後すぐに試聴サンプルが再生できます。"
            >
              <View class="gap-3">
                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-medium text-foreground">
                      表示名
                    </Text>
                    <Text
                      testID="voice-name-counter"
                      class={`text-xs ${
                        trimmedVoiceNameLength() >
                        CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS
                          ? "text-destructive"
                          : "text-muted-foreground"
                      }`}
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {`${trimmedVoiceNameLength()} / ${CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS}`}
                    </Text>
                  </View>
                  <Input
                    testID="voice-name-input"
                    value={voiceDisplayNameInput()}
                    maxLength={CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS}
                    placeholder="例：やさしい年上お姉さん"
                    onChange={(e) => {
                      voiceDisplayNameInput.set(e.value);
                      createVoiceError.set(null);
                    }}
                    class="rounded-xl border border-border bg-input px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground"
                  />
                </View>

                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-medium text-foreground">
                      声のイメージ（声質・トーン・テンポ）
                    </Text>
                    <Text
                      testID="voice-prompt-counter"
                      class={`text-xs ${
                        trimmedVoicePromptLength() >
                        CUSTOM_VOICE_PROMPT_MAX_CHARS
                          ? "text-destructive"
                          : "text-muted-foreground"
                      }`}
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {`${trimmedVoicePromptLength()} / ${CUSTOM_VOICE_PROMPT_MAX_CHARS}`}
                    </Text>
                  </View>
                  <Input
                    testID="voice-prompt-input"
                    value={voicePromptInput()}
                    maxLength={CUSTOM_VOICE_PROMPT_MAX_CHARS}
                    placeholder="例：耳元でやさしくささやく、温かく落ち着いた日本語の女性ボイス..."
                    onChange={(e) => {
                      voicePromptInput.set(e.value);
                      createVoiceError.set(null);
                    }}
                    class="rounded-xl border border-border bg-input px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground"
                  />
                </View>

                {/* Inspiration Chips */}
                <View class="gap-1.5">
                  <Text class="text-xs text-muted-foreground">
                    ワンタップ声レシピ（日本語 ASMR 向け）
                  </Text>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={VOICE_INSPIRATION_CHIPS} key={(chip) => chip.label}>
                      {(chip, idx) => (
                        <View
                          role="button"
                          testID={`voice-chip-${idx()}`}
                          onPress={() => {
                            if (voiceDisplayNameInput().trim().length === 0) {
                              voiceDisplayNameInput.set(chip().displayName);
                            }
                            voicePromptInput.set(chip().prompt);
                            createVoiceError.set(null);
                          }}
                          class="rounded-lg border border-border bg-secondary/60 px-2.5 py-1.5"
                          activeStyle={{ opacity: 0.8 }}
                        >
                          <Text class="text-xs text-secondary-foreground">
                            {`＋ ${chip().label}`}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>

                <If when={isVoiceQuotaFull()}>
                  <View
                    testID="voice-quota-full-notice"
                    class="rounded-xl border border-border bg-accent px-3.5 py-2.5"
                  >
                    <Text class="text-xs text-accent-foreground">
                      マイボイスの作成上限に達しています。不要な声を削除すると新しく作成できます。
                    </Text>
                  </View>
                </If>

                <If when={creatingVoice()}>
                  <View
                    testID="voice-creating-notice"
                    class="rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2.5"
                  >
                    <Text class="text-xs font-medium text-primary">
                      声を作成中… 30秒ほどかかります
                    </Text>
                  </View>
                </If>

                <If when={createVoiceError()}>
                  {(errMsg) => (
                    <View
                      testID="voice-create-error"
                      class="rounded-xl border border-destructive/40 bg-destructive/15 px-3.5 py-2.5"
                    >
                      <Text class="text-xs text-destructive">{errMsg()}</Text>
                    </View>
                  )}
                </If>

                <View
                  role="button"
                  testID="voice-create-submit-btn"
                  disabled={
                    creatingVoice() ||
                    isVoiceQuotaFull() ||
                    !createVoiceValidation().ok
                  }
                  onPress={() => void handleCreateCustomVoice()}
                  class="items-center justify-center rounded-2xl bg-primary py-3.5 px-5"
                  activeStyle={{ opacity: 0.85 }}
                  disabledStyle={{ opacity: 0.5 }}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {creatingVoice()
                      ? "声を作成中… 30秒ほどかかります"
                      : "このイメージで声をつくる"}
                  </Text>
                </View>
              </View>
            </SectionCard>
          </View>
        </If>

        {/* ==================== VIEW 3: IMMERSIVE PLAYER ==================== */}
        <If when={activeTab() === "player"}>
          <View testID="view-player" class="gap-4">
            <If
              when={adapter.episode()}
              else={
                <SectionCard
                  testID="player-empty-card"
                  title="再生中のエピソードがありません"
                  subtitle="ライブラリから選ぶか、おやすみ工房で新しいささやきを生成してください。"
                >
                  <View class="flex-row flex-wrap gap-2.5 pt-1">
                    <View
                      role="button"
                      testID="player-goto-library-btn"
                      onPress={() => navigateToTab("library")}
                      class="rounded-xl bg-primary px-4 py-2.5"
                    >
                      <Text class="text-xs font-semibold text-primary-foreground">
                        ライブラリから選ぶ
                      </Text>
                    </View>
                    <View
                      role="button"
                      testID="player-goto-create-btn"
                      onPress={() => navigateToTab("create")}
                      class="rounded-xl border border-border bg-secondary px-4 py-2.5"
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        おやすみ工房へ
                      </Text>
                    </View>
                  </View>
                </SectionCard>
              }
            >
              {(ep) => (
                <View class="gap-4">
                  {/* Hero Transport Card */}
                  <SectionCard testID="player-hero-card" class="p-5 gap-4">
                    <View class="gap-1.5 items-center">
                      <Text class="text-xs text-primary font-medium">
                        {`${PRESET_MAP[ep().presetId]?.titleJa ?? ep().presetId} · ${resolveEpisodeVoiceShortName(ep())}`}
                      </Text>
                      <Text class="text-xl font-semibold text-foreground text-center">
                        {ep().title}
                      </Text>
                      <If when={isByokActive()}>
                        <View
                          testID="player-byok-badge"
                          class="rounded-full border border-primary/40 bg-primary/15 px-3 py-1"
                        >
                          <Text class="text-xs font-medium text-primary">
                            自分の API キー使用中（サーバー枠消費なし）
                          </Text>
                        </View>
                      </If>
                      <If
                        when={formatTriggerIntensityBadgeJa(
                          ep().triggerIntensity,
                        )}
                      >
                        {(triggerBadge) => (
                          <View
                            testID="player-trigger-badge"
                            class="rounded-full border border-primary/30 bg-primary/10 px-3 py-1"
                          >
                            <Text class="text-xs font-medium text-primary">
                              {`${triggerBadge()} · バイノーラル音場へ統合済`}
                            </Text>
                          </View>
                        )}
                      </If>
                      <Text
                        testID="player-lifecycle-label"
                        class="text-xs text-muted-foreground text-center"
                      >
                        {adapter.status() === "ambient_tail"
                          ? "声の再生完了 · 環境音で穏やかに継続中"
                          : adapter.status() === "playing"
                            ? adapter.engineMode() === "dual"
                              ? "再生中 · 双耳2トラック独立ミキサー"
                              : "再生中 · 単一トラック混音 (/mix)"
                            : adapter.status() === "loading" ||
                                adapter.buffering()
                              ? "音声ストリームを準備中..."
                              : adapter.status() === "paused"
                                ? "一時停止中"
                                : adapter.status() === "ended"
                                  ? "おやすみなさい · 再生終了"
                                  : "再生ボタンを押して始めましょう"}
                      </Text>
                    </View>

                    {/* Seekable Progress Bar */}
                    <View class="gap-1.5 pt-1">
                      <View
                        role="adjustable"
                        testID="player-progress-track"
                        accessibilityLabel="再生位置"
                        onLayout={(e) => {
                          if (e.bounds.size.width > 0) {
                            progressTrackWidth.set(e.bounds.size.width);
                          }
                        }}
                        onPress={(e) => {
                          const width = progressTrackWidth();
                          const dur = adapter.durationSec();
                          if (width > 0 && Number.isFinite(dur) && dur > 0) {
                            adapter.seekTo(
                              clampUnit(e.position.x / width) * dur,
                            );
                          }
                        }}
                        class="h-7 justify-center"
                      >
                        <View class="h-2.5 w-full overflow-hidden rounded-full bg-secondary border border-border/60">
                          <View
                            class="h-full rounded-full bg-primary"
                            style={{
                              width: `${Math.round(progressRatio() * 100)}%`,
                            }}
                          />
                        </View>
                      </View>

                      <View class="flex-row items-center justify-between">
                        <Text
                          testID="player-current-time"
                          class="text-xs text-muted-foreground"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {formatClockSec(adapter.currentTimeSec())}
                        </Text>
                        <Text
                          testID="player-duration"
                          class="text-xs text-muted-foreground"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {formatClockSec(adapter.durationSec())}
                        </Text>
                      </View>
                    </View>

                    {/* Primary Transport Controls (-15s / Big Play-Pause / +15s) */}
                    <View class="flex-row items-center justify-center gap-5 pt-1">
                      <View
                        role="button"
                        testID="player-seek-back-15"
                        onPress={() => adapter.seekBy(-15)}
                        class="h-12 px-4 items-center justify-center rounded-xl border border-border bg-secondary"
                        activeStyle={{ opacity: 0.75 }}
                      >
                        <Text
                          class="text-xs font-semibold text-secondary-foreground"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          −15秒
                        </Text>
                      </View>

                      <View
                        role="button"
                        testID="player-play-toggle"
                        onPress={() => {
                          stopVoicePreview();
                          void adapter.togglePlayPause();
                        }}
                        class="h-16 min-w-[136px] px-7 items-center justify-center rounded-full bg-primary"
                        activeStyle={{ opacity: 0.85 }}
                      >
                        <Text class="text-base font-semibold text-primary-foreground">
                          {isAudioActive()
                            ? "一時停止"
                            : adapter.status() === "ended"
                              ? "もう一度聴く"
                              : "再生する"}
                        </Text>
                      </View>

                      <View
                        role="button"
                        testID="player-seek-forward-15"
                        onPress={() => adapter.seekBy(15)}
                        class="h-12 px-4 items-center justify-center rounded-xl border border-border bg-secondary"
                        activeStyle={{ opacity: 0.75 }}
                      >
                        <Text
                          class="text-xs font-semibold text-secondary-foreground"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          ＋15秒
                        </Text>
                      </View>
                    </View>

                    <If when={adapter.statusNotice()}>
                      {(notice) => (
                        <View
                          testID="player-status-notice"
                          class="rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5"
                        >
                          <Text class="text-xs text-primary text-center">
                            {notice()}
                          </Text>
                        </View>
                      )}
                    </If>

                    <If when={adapter.errorMessage()}>
                      {(errMsg) => (
                        <View
                          testID="player-error-banner"
                          class="rounded-xl border border-destructive/40 bg-destructive/15 px-3.5 py-2.5"
                        >
                          <Text class="text-xs text-destructive text-center">
                            {errMsg()}
                          </Text>
                        </View>
                      )}
                    </If>
                  </SectionCard>

                  {/* Dual-Track / Single-Track Mix Control Card */}
                  <SectionCard
                    testID="player-mixer-card"
                    title="ミキサー（声と環境音）"
                    subtitle={
                      adapter.engineMode() === "dual"
                        ? "2トラック独立再生 · リアルタイム音量調整"
                        : "単一トラック混音 (/mix) · 5段階プリミックス再生"
                    }
                    rightSlot={
                      <View
                        role="button"
                        testID="player-engine-mode-toggle"
                        onPress={() => {
                          const next =
                            adapter.engineMode() === "dual"
                              ? "single_mix"
                              : "dual";
                          adapter.setEngineMode(next, "manual");
                          void persistPreferencePatch({
                            preferSingleTrackMix: next === "single_mix",
                          });
                        }}
                        class="rounded-lg border border-border bg-secondary px-2.5 py-1.5"
                        activeStyle={{ opacity: 0.8 }}
                      >
                        <Text class="text-xs text-secondary-foreground">
                          {adapter.engineMode() === "dual"
                            ? "単一混音へ切替"
                            : "2トラックへ戻す"}
                        </Text>
                      </View>
                    }
                  >
                    <If when={adapter.reloadNotice()}>
                      {(msg) => (
                        <View
                          testID="player-reload-notice"
                          class="rounded-xl border border-border bg-accent px-3 py-2"
                        >
                          <Text class="text-xs text-accent-foreground">
                            {msg()}
                          </Text>
                        </View>
                      )}
                    </If>

                    {/* Voice Volume */}
                    <If
                      when={adapter.engineMode() === "dual"}
                      else={
                        <View class="flex-row items-center justify-between rounded-xl bg-secondary/40 px-3 py-2.5">
                          <Text class="text-xs text-muted-foreground">
                            ささやき声の音量
                          </Text>
                          <Text class="text-xs text-foreground">
                            最適基準固定 (-18 LUFS · 単一混音)
                          </Text>
                        </View>
                      }
                    >
                      <TactileSlider
                        label="ささやき声の音量"
                        valueText={`${Math.round(adapter.voiceVolume() * 100)}%`}
                        value={adapter.voiceVolume()}
                        trackTestID="voice-volume-track"
                        decTestID="voice-volume-dec"
                        incTestID="voice-volume-inc"
                        onChange={(v) => {
                          adapter.setVoiceVolume(v);
                          void persistPreferencePatch({
                            voiceVolumePercent: Math.round(v * 100),
                          });
                        }}
                      />
                    </If>

                    {/* Ambient Bed Switcher */}
                    <View class="gap-1.5 pt-1">
                      <Text class="text-xs text-muted-foreground">
                        自然環境音ループ
                      </Text>
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={availableAmbients()} key={(amb) => amb.id}>
                          {(amb) => {
                            const isSelected = () =>
                              adapter.ambient() === amb().id;
                            return (
                              <View
                                role="radio"
                                testID={`player-ambient-${amb().id}`}
                                accessibilityState={{ checked: isSelected() }}
                                onPress={() => {
                                  adapter.setAmbient(amb().id);
                                  void persistPreferencePatch({
                                    defaultAmbient: amb().id,
                                  });
                                }}
                                class={`rounded-xl border px-3 py-2 ${
                                  isSelected()
                                    ? "border-primary bg-primary"
                                    : "border-border bg-secondary"
                                }`}
                                activeStyle={{ opacity: 0.85 }}
                              >
                                <Text
                                  class={`text-xs font-medium ${
                                    isSelected()
                                      ? "text-primary-foreground"
                                      : "text-secondary-foreground"
                                  }`}
                                >
                                  {amb().labelJa}
                                </Text>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    </View>

                    {/* Ambient Volume: Continuous in Dual Mode vs 5 Discrete Steps in Single /mix Mode */}
                    <If
                      when={adapter.engineMode() === "dual"}
                      else={
                        <View class="gap-2 pt-1">
                          <View class="flex-row items-center justify-between">
                            <Text class="text-xs text-muted-foreground">
                              環境音バランス（5段階・切替時に再読み込み）
                            </Text>
                            <Text
                              class="text-xs font-semibold text-primary"
                              style={{ fontVariant: ["tabular-nums"] }}
                            >
                              {`${adapter.ambientGainStep()}%`}
                            </Text>
                          </View>
                          <View class="flex-row flex-wrap gap-2">
                            <Each of={GAIN_STEPS} key={(step) => step}>
                              {(step) => {
                                const isSelected = () =>
                                  adapter.ambientGainStep() === step();
                                return (
                                  <View
                                    role="radio"
                                    testID={`player-gain-step-${step()}`}
                                    accessibilityState={{
                                      checked: isSelected(),
                                    }}
                                    onPress={() => {
                                      adapter.setAmbientGainStep(step());
                                      void persistPreferencePatch({
                                        defaultGainStep: step(),
                                      });
                                    }}
                                    class={`flex-1 min-w-[52px] items-center rounded-xl border py-2 ${
                                      isSelected()
                                        ? "border-primary bg-primary"
                                        : "border-border bg-secondary"
                                    }`}
                                    activeStyle={{ opacity: 0.85 }}
                                  >
                                    <Text
                                      class={`text-xs font-semibold ${
                                        isSelected()
                                          ? "text-primary-foreground"
                                          : "text-secondary-foreground"
                                      }`}
                                      style={{ fontVariant: ["tabular-nums"] }}
                                    >
                                      {`${step()}%`}
                                    </Text>
                                  </View>
                                );
                              }}
                            </Each>
                          </View>
                        </View>
                      }
                    >
                      <TactileSlider
                        label="環境音の音量"
                        valueText={`${Math.round(adapter.ambientVolume() * 100)}%`}
                        value={adapter.ambientVolume()}
                        disabled={adapter.ambient() === "none"}
                        trackTestID="ambient-volume-track"
                        decTestID="ambient-volume-dec"
                        incTestID="ambient-volume-inc"
                        onChange={(v) => {
                          adapter.setAmbientVolume(v);
                          void persistPreferencePatch({
                            defaultGainStep: adapter.ambientGainStep(),
                          });
                        }}
                      />
                    </If>
                  </SectionCard>

                  {/* Sleep Timer Card */}
                  <SectionCard
                    testID="player-sleep-card"
                    title="スリープタイマー"
                    subtitle="終了10秒前から指数カーブで静かにフェードアウト停止します"
                  >
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={SLEEP_TIMER_OPTIONS} key={(opt) => opt}>
                        {(opt) => {
                          const isSelected = () =>
                            adapter.sleepTimerMinutes() === opt();
                          const label = () =>
                            opt() === 0 ? "オフ" : `${opt()}分`;
                          return (
                            <View
                              role="radio"
                              testID={`sleep-timer-${opt()}`}
                              accessibilityState={{ checked: isSelected() }}
                              onPress={() => {
                                adapter.setSleepTimerMinutes(opt());
                                void persistPreferencePatch({
                                  sleepTimerMinutes: opt(),
                                });
                              }}
                              class={`flex-1 min-w-[64px] items-center rounded-xl border py-2.5 ${
                                isSelected()
                                  ? "border-primary bg-primary"
                                  : "border-border bg-secondary"
                              }`}
                              activeStyle={{ opacity: 0.85 }}
                            >
                              <Text
                                class={`text-xs font-semibold ${
                                  isSelected()
                                    ? "text-primary-foreground"
                                    : "text-secondary-foreground"
                                }`}
                              >
                                {label()}
                              </Text>
                            </View>
                          );
                        }}
                      </Each>
                    </View>

                    <View class="flex-row items-center justify-between pt-1">
                      <Text
                        testID="sleep-timer-status"
                        class="flex-1 text-xs text-muted-foreground"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {adapter.sleepTimerMinutes() > 0
                          ? `タイマー残り: ${formatRemainingCountdown(adapter.sleepRemainingMs())}（声の終了後も環境音をタイマーまで継続）`
                          : adapter.ambient() !== "none"
                            ? `オフ選択中（省電力保護: 環境音は最大60分で自動フェードアウト停止 · 残り ${formatRemainingCountdown(adapter.sleepRemainingMs())}）`
                            : "オフ選択中（本編終了時に自動停止）"}
                      </Text>

                      <If when={adapter.fadeMultiplier() < 0.995}>
                        <Text
                          testID="sleep-fade-indicator"
                          class="text-xs font-medium text-primary"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {`フェード中 ${Math.round(adapter.fadeMultiplier() * 100)}%`}
                        </Text>
                      </If>
                    </View>
                  </SectionCard>

                  {/* Script Viewer & Single-Segment Editor Card */}
                  <SectionCard
                    testID="player-script-card"
                    title="台本・編集"
                    subtitle={
                      activeEpisodeDetail()?.id === ep().id &&
                      activeEpisodeDetail()?.segments
                        ? `全 ${activeEpisodeDetail()!.segments!.length} セグメント${
                            activeEpisodeDetail()!.canRegenerateSegments === true
                              ? " · 各段の台詞・定位・間を再生成できます"
                              : " · 閲覧のみ"
                          }`
                        : "各セグメントの日本語台本と定位・間を確認できます"
                    }
                    rightSlot={
                      <View
                        role="button"
                        testID="player-script-toggle"
                        onPress={() => handleToggleScriptPanel()}
                        class="rounded-lg border border-border bg-secondary px-3 py-1.5"
                        activeStyle={{ opacity: 0.8 }}
                      >
                        <Text class="text-xs font-medium text-secondary-foreground">
                          {scriptPanelExpanded() ? "閉じる" : "台本を開く"}
                        </Text>
                      </View>
                    }
                  >
                    <If when={scriptPanelExpanded()}>
                      <View testID="player-script-body" class="gap-3">
                        <If when={episodeDetailLoading()}>
                          <Text
                            testID="player-script-loading"
                            class="text-xs text-muted-foreground"
                          >
                            台本を読み込んでいます...
                          </Text>
                        </If>

                        <If when={episodeDetailError()}>
                          {(errMsg) => (
                            <View
                              testID="player-script-error"
                              class="rounded-xl border border-destructive/40 bg-destructive/15 px-3 py-2"
                            >
                              <Text class="text-xs text-destructive">
                                {errMsg()}
                              </Text>
                            </View>
                          )}
                        </If>

                        <If when={regeneratingSegmentIndex() !== null}>
                          <View
                            testID="segment-regen-progress"
                            class="rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2.5"
                          >
                            <Text class="text-xs font-medium text-primary">
                              {`セグメント #${(regeneratingSegmentIndex() ?? 0) + 1} を再生成し、バイノーラル整音を行っています… しばらくお待ちください。`}
                            </Text>
                          </View>
                        </If>

                        <If when={segmentRegenNotice()}>
                          {(msg) => (
                            <View
                              testID="segment-regen-notice"
                              class="rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5"
                            >
                              <Text class="text-xs text-primary">{msg()}</Text>
                            </View>
                          )}
                        </If>

                        <If when={segmentRegenError()}>
                          {(errMsg) => (
                            <View
                              testID="segment-regen-error"
                              class="rounded-xl border border-destructive/40 bg-destructive/15 px-3.5 py-2.5"
                            >
                              <Text class="text-xs text-destructive">
                                {errMsg()}
                              </Text>
                            </View>
                          )}
                        </If>

                        <If
                          when={
                            activeEpisodeDetail()?.id === ep().id &&
                            !episodeDetailLoading()
                          }
                        >
                          <If
                            when={
                              (activeEpisodeDetail()?.segments?.length ?? 0) > 0
                            }
                            else={
                              <Text
                                testID="player-script-empty"
                                class="text-xs text-muted-foreground"
                              >
                                このエピソードの台本データはありません。
                              </Text>
                            }
                          >
                            <View class="gap-2.5">
                              <If
                                when={
                                  activeEpisodeDetail()?.canRegenerateSegments !==
                                  true
                                }
                              >
                                <View
                                  testID="player-script-readonly-badge"
                                  class="rounded-xl border border-border bg-secondary/50 px-3 py-2"
                                >
                                  <Text class="text-xs text-muted-foreground">
                                    閲覧のみ（厳選エピソードや分段キャッシュ未保持の旧エピソードは編集対象外です）
                                  </Text>
                                </View>
                              </If>

                              <Each
                                of={activeEpisodeDetail()?.segments ?? []}
                                key={(seg) => seg.index}
                              >
                                {(seg) => {
                                  const isEditable = () =>
                                    activeEpisodeDetail()
                                      ?.canRegenerateSegments === true;
                                  const isEditing = () =>
                                    editingSegmentIndex() === seg().index;
                                  const isRegeneratingThis = () =>
                                    regeneratingSegmentIndex() === seg().index;
                                  const editValidation = () =>
                                    validateRegenerateSegmentRequest(
                                      buildRegeneratePayloadForSegment(seg()),
                                    );
                                  return (
                                    <View
                                      testID={`segment-row-${seg().index}`}
                                      class="rounded-xl border border-border bg-secondary/40 p-3 gap-2"
                                    >
                                      <View class="flex-row items-center justify-between gap-2">
                                        <View class="flex-row flex-wrap items-center gap-1.5 flex-1">
                                          <View class="rounded-md bg-primary/15 px-2 py-0.5">
                                            <Text
                                              class="text-xs font-semibold text-primary"
                                              style={{
                                                fontVariant: ["tabular-nums"],
                                              }}
                                            >
                                              {`#${seg().index + 1}`}
                                            </Text>
                                          </View>
                                          <Text
                                            class="text-xs text-muted-foreground"
                                            style={{
                                              fontVariant: ["tabular-nums"],
                                            }}
                                          >
                                            {`定位 ${formatSegmentPanLabelJa(seg().panStart, seg().panEnd)}`}
                                          </Text>
                                          <Text
                                            class="text-xs text-muted-foreground"
                                            style={{
                                              fontVariant: ["tabular-nums"],
                                            }}
                                          >
                                            {`· 間 ${formatSegmentPauseSecJa(seg().pauseAfterMs)}`}
                                          </Text>
                                        </View>

                                        <If when={isEditable()}>
                                          <View
                                            role="button"
                                            testID={`segment-edit-btn-${seg().index}`}
                                            disabled={
                                              regeneratingSegmentIndex() !== null
                                            }
                                            onPress={() =>
                                              handleOpenSegmentEditor(seg())
                                            }
                                            class="rounded-lg border border-border bg-secondary px-2.5 py-1"
                                            activeStyle={{ opacity: 0.75 }}
                                            disabledStyle={{ opacity: 0.45 }}
                                          >
                                            <Text class="text-xs font-medium text-secondary-foreground">
                                              {isEditing() ? "閉じる" : "編集"}
                                            </Text>
                                          </View>
                                        </If>
                                      </View>

                                      <Text class="text-sm text-foreground leading-relaxed">
                                        {seg().text}
                                      </Text>

                                      <If when={isEditing() && isEditable()}>
                                        <View
                                          testID={`segment-editor-${seg().index}`}
                                          class="mt-1 rounded-xl border border-primary/30 bg-card p-3 gap-3"
                                        >
                                          <View class="gap-1.5">
                                            <View class="flex-row items-center justify-between">
                                              <Text class="text-xs font-medium text-foreground">
                                                台詞テキスト（使用可能タグ: &lt;short pause&gt; / &lt;breath&gt; / &lt;sigh&gt;）
                                              </Text>
                                              <Text
                                                class={`text-xs ${
                                                  editSegmentText().trim()
                                                    .length >
                                                  REGENERATE_SEGMENT_TEXT_MAX_CHARS
                                                    ? "text-destructive"
                                                    : "text-muted-foreground"
                                                }`}
                                                style={{
                                                  fontVariant: ["tabular-nums"],
                                                }}
                                              >
                                                {`${editSegmentText().trim().length} / ${REGENERATE_SEGMENT_TEXT_MAX_CHARS}`}
                                              </Text>
                                            </View>
                                            <Input
                                              testID={`segment-edit-text-${seg().index}`}
                                              value={editSegmentText()}
                                              maxLength={
                                                REGENERATE_SEGMENT_TEXT_MAX_CHARS
                                              }
                                              onChange={(e) => {
                                                editSegmentText.set(e.value);
                                                segmentRegenError.set(null);
                                              }}
                                              class="rounded-xl border border-border bg-input px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground"
                                            />
                                          </View>

                                          {/* 5-step Binaural Pan Picker */}
                                          <View class="gap-1.5">
                                            <Text class="text-xs text-muted-foreground">
                                              声像方位（5段階）
                                            </Text>
                                            <View class="flex-row flex-wrap gap-1.5">
                                              <Each
                                                of={SEGMENT_EDIT_PAN_OPTIONS}
                                                key={(p) => p}
                                              >
                                                {(panOpt) => {
                                                  const isSelected = () =>
                                                    editSegmentPan() ===
                                                    panOpt();
                                                  const label = () => {
                                                    const val = panOpt();
                                                    if (val === -0.75)
                                                      return "左 (-0.75)";
                                                    if (val === -0.35)
                                                      return "やや左 (-0.35)";
                                                    if (val === 0)
                                                      return "中央 (0)";
                                                    if (val === 0.35)
                                                      return "やや右 (+0.35)";
                                                    return "右 (+0.75)";
                                                  };
                                                  return (
                                                    <View
                                                      role="radio"
                                                      testID={`segment-edit-pan-${seg().index}-${panOpt()}`}
                                                      accessibilityState={{
                                                        checked: isSelected(),
                                                      }}
                                                      onPress={() => {
                                                        editSegmentPan.set(
                                                          panOpt(),
                                                        );
                                                        editSegmentPanDirty.set(
                                                          true,
                                                        );
                                                        segmentRegenError.set(
                                                          null,
                                                        );
                                                      }}
                                                      class={`rounded-lg border px-2.5 py-1.5 ${
                                                        isSelected()
                                                          ? "border-primary bg-primary"
                                                          : "border-border bg-secondary"
                                                      }`}
                                                      activeStyle={{
                                                        opacity: 0.85,
                                                      }}
                                                    >
                                                      <Text
                                                        class={`text-xs font-medium ${
                                                          isSelected()
                                                            ? "text-primary-foreground"
                                                            : "text-secondary-foreground"
                                                        }`}
                                                      >
                                                        {label()}
                                                      </Text>
                                                    </View>
                                                  );
                                                }}
                                              </Each>
                                            </View>
                                          </View>

                                          {/* 5-step Pause Picker */}
                                          <View class="gap-1.5">
                                            <Text class="text-xs text-muted-foreground">
                                              語尾の無音ポーズ（間）
                                            </Text>
                                            <View class="flex-row flex-wrap gap-1.5">
                                              <Each
                                                of={
                                                  SEGMENT_EDIT_PAUSE_OPTIONS_MS
                                                }
                                                key={(ms) => ms}
                                              >
                                                {(pauseOpt) => {
                                                  const isSelected = () =>
                                                    editSegmentPauseMs() ===
                                                    pauseOpt();
                                                  return (
                                                    <View
                                                      role="radio"
                                                      testID={`segment-edit-pause-${seg().index}-${pauseOpt()}`}
                                                      accessibilityState={{
                                                        checked: isSelected(),
                                                      }}
                                                      onPress={() => {
                                                        editSegmentPauseMs.set(
                                                          pauseOpt(),
                                                        );
                                                        editSegmentPauseDirty.set(
                                                          true,
                                                        );
                                                        segmentRegenError.set(
                                                          null,
                                                        );
                                                      }}
                                                      class={`rounded-lg border px-2.5 py-1.5 ${
                                                        isSelected()
                                                          ? "border-primary bg-primary"
                                                          : "border-border bg-secondary"
                                                      }`}
                                                      activeStyle={{
                                                        opacity: 0.85,
                                                      }}
                                                    >
                                                      <Text
                                                        class={`text-xs font-medium ${
                                                          isSelected()
                                                            ? "text-primary-foreground"
                                                            : "text-secondary-foreground"
                                                        }`}
                                                        style={{
                                                          fontVariant: [
                                                            "tabular-nums",
                                                          ],
                                                        }}
                                                      >
                                                        {formatSegmentPauseSecJa(
                                                          pauseOpt(),
                                                        )}
                                                      </Text>
                                                    </View>
                                                  );
                                                }}
                                              </Each>
                                            </View>
                                          </View>

                                          <If when={!editValidation().ok}>
                                            <Text
                                              testID="segment-edit-validation-error"
                                              class="text-xs text-destructive"
                                            >
                                              {!editValidation().ok
                                                ? (
                                                    editValidation() as {
                                                      readonly error: string;
                                                    }
                                                  ).error
                                                : ""}
                                            </Text>
                                          </If>

                                          <If
                                            when={
                                              isByokActive() &&
                                              isDesignedVoiceId(ep().voice)
                                            }
                                          >
                                            <View
                                              testID="player-byok-custom-voice-warning"
                                              class="rounded-xl border border-primary/40 bg-primary/10 px-3 py-2 gap-1.5"
                                            >
                                              <Text class="text-xs text-foreground">
                                                このエピソードはマイボイスを使用しているため、BYOK モードでは再生成できません。設定タブで API キーをクリアしてから再生成してください。
                                              </Text>
                                            </View>
                                          </If>

                                          <View class="flex-row flex-wrap items-center justify-end gap-2 pt-1">
                                            <View
                                              role="button"
                                              testID={`segment-edit-cancel-${seg().index}`}
                                              disabled={
                                                regeneratingSegmentIndex() !==
                                                null
                                              }
                                              onPress={() => {
                                                editingSegmentIndex.set(null);
                                                segmentRegenError.set(null);
                                              }}
                                              class="rounded-xl border border-border bg-secondary px-3 py-2"
                                              activeStyle={{ opacity: 0.75 }}
                                              disabledStyle={{ opacity: 0.45 }}
                                            >
                                              <Text class="text-xs text-secondary-foreground">
                                                キャンセル
                                              </Text>
                                            </View>

                                            <View
                                              role="button"
                                              testID={`segment-regenerate-submit-${seg().index}`}
                                              disabled={
                                                regeneratingSegmentIndex() !==
                                                  null ||
                                                !editValidation().ok ||
                                                (isByokActive() &&
                                                  isDesignedVoiceId(ep().voice))
                                              }
                                              onPress={() =>
                                                void handleSubmitSegmentRegenerate(
                                                  seg(),
                                                )
                                              }
                                              class="rounded-xl bg-primary px-4 py-2"
                                              activeStyle={{ opacity: 0.85 }}
                                              disabledStyle={{ opacity: 0.5 }}
                                            >
                                              <Text class="text-xs font-semibold text-primary-foreground">
                                                {isRegeneratingThis()
                                                  ? "再生成中..."
                                                  : isByokActive()
                                                    ? "この段を再生成（自分の API キー）"
                                                    : "この段を再生成（1分枠）"}
                                              </Text>
                                            </View>
                                          </View>
                                        </View>
                                      </If>
                                    </View>
                                  );
                                }}
                              </Each>
                            </View>
                          </If>
                        </If>
                      </View>
                    </If>
                  </SectionCard>

                  {/* Export Full MP3 & Honest Lock-Screen Guidance */}
                  <SectionCard
                    testID="player-export-card"
                    title="完全版 MP3 書き出し・ロック画面再生"
                    subtitle={lockScreenHint.badge}
                  >
                    <Text class="text-xs text-muted-foreground">
                      {lockScreenHint.detail}
                    </Text>

                    <View
                      role="button"
                      testID="player-export-mp3-btn"
                      onPress={() => void handleExportMp3()}
                      class="items-center justify-center rounded-xl border border-primary bg-primary/15 py-3 px-4"
                      activeStyle={{ opacity: 0.85 }}
                    >
                      <Text class="text-sm font-semibold text-primary">
                        {`完全版 MP3 を書き出す（環境音: ${AMBIENT_MAP[adapter.ambient()].labelJa} · ${adapter.ambientGainStep()}%）`}
                      </Text>
                    </View>

                    <If when={exportFeedback()}>
                      {(msg) => (
                        <Text
                          testID="player-export-feedback"
                          class="text-xs text-muted-foreground"
                        >
                          {msg()}
                        </Text>
                      )}
                    </If>
                  </SectionCard>
                </View>
              )}
            </If>
          </View>
        </If>

        {/* ==================== VIEW 4: SETTINGS (INVITE & QUOTA) ==================== */}
        <If when={activeTab() === "settings"}>
          <View testID="view-settings" class="gap-4">
            <View class="gap-0.5">
              <Text class="text-lg font-semibold text-foreground">
                招待コード・利用枠設定
              </Text>
              <Text class="text-xs text-muted-foreground">
                フレンズ招待コードの設定と本日の生成可能分数を確認できます
              </Text>
            </View>

            {/* Invite Code Configuration Card (Bearer Token only, Storage < 4 KiB, no BYOK) */}
            <SectionCard
              testID="settings-invite-card"
              title="招待コード（Bearer トークン）"
              subtitle="端末内の軽量設定 (< 4 KiB) にのみ保存されます"
            >
              <Input
                testID="settings-invite-input"
                masked
                maxLength={MAX_DEV_TOKEN_CHARS}
                value={settingsTokenDraft()}
                placeholder="yoshi_...（招待コードを入力）"
                onChange={(e) => {
                  settingsTokenDraft.set(e.value);
                  settingsError.set(null);
                  settingsFeedback.set(null);
                }}
                class="rounded-xl border border-border bg-input px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground"
              />

              <View class="flex-row flex-wrap gap-2.5 pt-1">
                <View
                  role="button"
                  testID="settings-validate-btn"
                  disabled={settingsBusy()}
                  onPress={() => void handleValidateInviteToken()}
                  class="rounded-xl bg-primary px-4 py-2.5"
                  activeStyle={{ opacity: 0.85 }}
                  disabledStyle={{ opacity: 0.5 }}
                >
                  <Text class="text-xs font-semibold text-primary-foreground">
                    {settingsBusy()
                      ? "確認中..."
                      : "招待コードを検証・保存"}
                  </Text>
                </View>

                <View
                  role="button"
                  testID="settings-clear-token-btn"
                  disabled={
                    settingsBusy() ||
                    (devToken().length === 0 &&
                      settingsTokenDraft().length === 0)
                  }
                  onPress={() => void handleClearInviteToken()}
                  class="rounded-xl border border-border bg-secondary px-4 py-2.5"
                  activeStyle={{ opacity: 0.8 }}
                  disabledStyle={{ opacity: 0.45 }}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    招待コードをクリア
                  </Text>
                </View>
              </View>

              <If when={settingsFeedback()}>
                {(msg) => (
                  <View
                    testID="settings-auth-feedback"
                    class="rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2.5"
                  >
                    <Text class="text-xs text-primary">{msg()}</Text>
                  </View>
                )}
              </If>

              <If when={settingsError()}>
                {(errMsg) => (
                  <View
                    testID="settings-auth-error"
                    class="rounded-xl border border-destructive/40 bg-destructive/15 px-3.5 py-2.5"
                  >
                    <Text class="text-xs text-destructive">{errMsg()}</Text>
                  </View>
                )}
              </If>
            </SectionCard>

            {/* Daily Quota & Authentication Status Card (/api/me) */}
            <SectionCard
              testID="settings-quota-card"
              title="本日の生成枠・ステータス"
              subtitle="毎日 00:00 (Asia/Tokyo 基準) にリセットされます"
              rightSlot={
                <View
                  role="button"
                  testID="settings-refresh-me-btn"
                  disabled={settingsBusy()}
                  onPress={() => void handleRefreshMe()}
                  class="rounded-lg border border-border bg-secondary px-2.5 py-1.5"
                  activeStyle={{ opacity: 0.8 }}
                  disabledStyle={{ opacity: 0.5 }}
                >
                  <Text class="text-xs text-secondary-foreground">更新</Text>
                </View>
              }
            >
              <If
                when={authMe()}
                else={
                  <Text class="text-xs text-muted-foreground">
                    サーバーから利用枠情報を取得していません。「更新」または「招待コードを検証・保存」を押してください。
                  </Text>
                }
              >
                {(me) => (
                  <View class="gap-3">
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-muted-foreground">
                        認証ロール
                      </Text>
                      <Text
                        testID="settings-role-value"
                        class="text-xs font-medium text-foreground"
                      >
                        {me().label
                          ? `${formatRoleLabelJa(me().role)} · ${me().label}`
                          : formatRoleLabelJa(me().role)}
                      </Text>
                    </View>

                    <If when={privateRetentionLabel()}>
                      {(retention) => (
                        <View class="flex-row items-center justify-between">
                          <Text class="text-xs text-muted-foreground">
                            マイ生成エピソード保有数
                          </Text>
                          <Text
                            testID="settings-private-episode-count"
                            class="text-xs font-medium text-foreground"
                            style={{ fontVariant: ["tabular-nums"] }}
                          >
                            {retention()}
                          </Text>
                        </View>
                      )}
                    </If>

                    <If
                      when={me().quota}
                      else={
                        <Text class="text-xs text-muted-foreground">
                          招待コードを設定すると、あなた専用の日本語ささやき生成枠が有効になります。
                        </Text>
                      }
                    >
                      {(quota) => {
                        const usedPct = () =>
                          quota().dailyLimitMinutes > 0
                            ? Math.round(
                                clampUnit(
                                  quota().usedMinutes /
                                    quota().dailyLimitMinutes,
                                ) * 100,
                              )
                            : 0;
                        return (
                          <View class="gap-2">
                            <View class="flex-row items-baseline justify-between">
                              <Text
                                testID="settings-quota-remaining"
                                class="text-base font-semibold text-primary"
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {`残り ${quota().remainingMinutes} 分`}
                              </Text>
                              <Text
                                testID="settings-quota-summary"
                                class="text-xs text-foreground"
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {`本日使用: ${quota().usedMinutes} 分 / 上限 ${quota().dailyLimitMinutes} 分`}
                              </Text>
                            </View>

                            <View class="h-2.5 w-full overflow-hidden rounded-full bg-secondary">
                              <View
                                class="h-full rounded-full bg-primary"
                                style={{ width: `${usedPct()}%` }}
                              />
                            </View>

                            <Text
                              testID="settings-quota-day"
                              class="text-xs text-muted-foreground"
                              style={{ fontVariant: ["tabular-nums"] }}
                            >
                              {`集計日: ${quota().dayBucket} (${quota().timezone})`}
                            </Text>
                          </View>
                        );
                      }}
                    </If>
                  </View>
                )}
              </If>
            </SectionCard>

            {/* Opt-in Authenticated BYOK Card (Pure In-Memory, shown ONLY when authMe()?.byokEnabled === true) */}
            <If when={authMe()?.byokEnabled === true}>
              <SectionCard
                testID="settings-byok-card"
                title="自分の Gemini API キー（BYOK・メモリのみ）"
                subtitle="サーバーの日次利用枠を消費せず、このセッション限定で生成・再生成を行えます"
              >
                <If
                  when={authMe()?.authenticated !== true}
                  else={
                    <View class="gap-3">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs text-muted-foreground">
                          現在の状態
                        </Text>
                        <Text
                          testID="settings-byok-status"
                          class={`text-xs font-semibold ${
                            isByokActive()
                              ? "text-primary"
                              : "text-muted-foreground"
                          }`}
                        >
                          {isByokActive()
                            ? "設定済み（メモリのみ）"
                            : "未設定（サーバー管理枠を使用）"}
                        </Text>
                      </View>

                      <Input
                        testID="settings-byok-input"
                        masked
                        maxLength={BYOK_API_KEY_MAX_CHARS}
                        value={byokKeyDraft()}
                        placeholder="AIza...（このセッションのみ有効・保存されません）"
                        onChange={(e) => {
                          byokKeyDraft.set(e.value);
                          byokError.set(null);
                          byokFeedback.set(null);
                        }}
                        class="rounded-xl border border-border bg-input px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground"
                      />

                      <View class="flex-row flex-wrap gap-2.5">
                        <View
                          role="button"
                          testID="settings-byok-apply-btn"
                          disabled={byokKeyDraft().trim().length === 0}
                          onPress={() => handleApplyByokKey()}
                          class="rounded-xl bg-primary px-4 py-2.5"
                          activeStyle={{ opacity: 0.85 }}
                          disabledStyle={{ opacity: 0.5 }}
                        >
                          <Text class="text-xs font-semibold text-primary-foreground">
                            このセッションに適用
                          </Text>
                        </View>

                        <View
                          role="button"
                          testID="settings-byok-clear-btn"
                          disabled={
                            !isByokActive() && byokKeyDraft().length === 0
                          }
                          onPress={() => handleClearByokKey()}
                          class="rounded-xl border border-border bg-secondary px-4 py-2.5"
                          activeStyle={{ opacity: 0.8 }}
                          disabledStyle={{ opacity: 0.45 }}
                        >
                          <Text class="text-xs font-medium text-secondary-foreground">
                            キーをクリア
                          </Text>
                        </View>
                      </View>

                      <If when={byokFeedback()}>
                        {(msg) => (
                          <View
                            testID="settings-byok-feedback"
                            class="rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2.5"
                          >
                            <Text class="text-xs text-primary">{msg()}</Text>
                          </View>
                        )}
                      </If>

                      <If when={byokError()}>
                        {(errMsg) => (
                          <View
                            testID="settings-byok-error"
                            class="rounded-xl border border-destructive/40 bg-destructive/15 px-3.5 py-2.5"
                          >
                            <Text class="text-xs text-destructive">
                              {errMsg()}
                            </Text>
                          </View>
                        )}
                      </If>
                    </View>
                  }
                >
                  <View
                    testID="settings-byok-auth-required"
                    class="rounded-xl border border-border bg-secondary/50 px-3.5 py-2.5"
                  >
                    <Text class="text-xs text-muted-foreground">
                      ご自身の API キーを利用するには、先に上のカードで認証トークン（招待コード／開発トークン）を認証してください（匿名での BYOK 利用はできません）。
                    </Text>
                  </View>
                </If>

                <View
                  testID="settings-byok-notices"
                  class="rounded-xl border border-border/70 bg-secondary/40 px-3.5 py-2.5 gap-1.5"
                >
                  <Text class="text-xs text-muted-foreground">
                    ・このキーは現在のセッションのメモリ内にのみ保持され、ローカルストレージやサーバーには保存されません（ページ更新・終了・招待コード変更時に即座に消去されます）。
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    ・Google AI Studio の無料枠（Free Tier）キーを使用する場合、入力テキストが Google のモデル改善に利用される可能性があります。プライバシーを重視する場合は有料枠（Paid Tier）キーをご利用ください。
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    ・BYOK モードではプリセット音声のみ利用可能です（マイボイスはサーバー管理枠の通常モードでご利用ください）。
                  </Text>
                </View>
              </SectionCard>
            </If>
          </View>
        </If>
      </Scroll>

      {/* Persistent Mini-Player Dock when browsing Library, Create, or Settings while an episode is loaded */}
      <If when={activeTab() !== "player" ? adapter.episode() : null}>
        {(ep) => (
          <View
            testID="mini-player-dock"
            class="w-full max-w-[760px] self-center px-4 pt-2"
          >
            <View class="flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3">
              <View
                role="button"
                testID="mini-player-open-title"
                onPress={() => navigateToTab("player")}
                class="flex-1 gap-0.5"
              >
                <Text class="text-sm font-medium text-foreground line-clamp-1">
                  {ep().title}
                </Text>
                <Text
                  class="text-xs text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`${formatClockSec(adapter.currentTimeSec())} / ${formatClockSec(adapter.durationSec())} · ${AMBIENT_MAP[adapter.ambient()].labelJa}`}
                </Text>
              </View>

              <View class="flex-row items-center gap-2">
                <View
                  role="button"
                  testID="mini-player-toggle"
                  onPress={() => {
                    stopVoicePreview();
                    void adapter.togglePlayPause();
                  }}
                  class="rounded-xl bg-primary px-3.5 py-2"
                >
                  <Text class="text-xs font-semibold text-primary-foreground">
                    {isAudioActive() ? "一時停止" : "再生"}
                  </Text>
                </View>
                <View
                  role="button"
                  testID="mini-player-open-btn"
                  onPress={() => navigateToTab("player")}
                  class="rounded-xl border border-border bg-secondary px-3 py-2"
                >
                  <Text class="text-xs text-secondary-foreground">開く</Text>
                </View>
              </View>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

mount(App);
