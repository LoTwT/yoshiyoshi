import type {
  AudioBuffering,
  AudioErrorInfo,
  AudioLoad,
  AudioPlayerOptions,
  AudioPlayerState,
  AudioProgress,
} from "nsh";
import { expect, test } from "nsh/test";
import {
  PlaybackAdapter,
  type AudioPlayerLike,
  type HostBridgeLike,
} from "./src/playback-adapter";
import {
  DEFAULT_USER_PREFERENCES,
  MAX_PREFERENCES_BYTES,
  PREFERENCES_STORAGE_KEY,
  loadPreferences,
  savePreferences,
  type StorageLike,
} from "./src/preferences";
import {
  SLEEP_FADE_WINDOW_MS,
  UNATTENDED_AMBIENT_CAP_MS,
  computeSleepFadeMultiplier,
  resolveEffectiveAutoStopMs,
  shouldContinueAmbientAfterVoiceEnd,
} from "./src/sleep-timer";

class FakeAudioPlayer implements AudioPlayerLike {
  readonly src: string;
  loop: boolean;
  currentTime = 0;
  duration = 180;
  state: AudioPlayerState = "idle";
  disposed = false;
  playCalls = 0;
  playTickOrder = -1;
  private internalVolume: number;
  private readonly readOnlyVolume: boolean;
  private readonly failOnPlayError: Error | null;

  private readonly loadListeners = new Set<(info: AudioLoad) => void>();
  private readonly progressListeners = new Set<(info: AudioProgress) => void>();
  private readonly bufferListeners = new Set<(info: AudioBuffering) => void>();
  private readonly endListeners = new Set<() => void>();
  private readonly errorListeners = new Set<(err: AudioErrorInfo) => void>();

  constructor(
    src: string,
    options?: AudioPlayerOptions,
    behavior?: {
      readonly readOnlyVolume?: boolean;
      readonly failOnPlayError?: Error | null;
      readonly onPlaySync?: (player: FakeAudioPlayer) => void;
    },
  ) {
    this.src = src;
    this.readOnlyVolume = behavior?.readOnlyVolume ?? false;
    this.internalVolume = this.readOnlyVolume ? 1 : (options?.volume ?? 1);
    this.loop = Boolean(options?.loop);
    this.failOnPlayError = behavior?.failOnPlayError ?? null;
    this.onPlaySync = behavior?.onPlaySync;
  }

  private readonly onPlaySync?: (player: FakeAudioPlayer) => void;

  get volume(): number {
    return this.internalVolume;
  }

  set volume(next: number) {
    if (this.readOnlyVolume) {
      this.internalVolume = 1;
      return;
    }
    this.internalVolume = next;
  }

  on(event: "load", listener: (load: AudioLoad) => void): () => void;
  on(event: "progress", listener: (progress: AudioProgress) => void): () => void;
  on(event: "buffer", listener: (buffer: AudioBuffering) => void): () => void;
  on(event: "end", listener: () => void): () => void;
  on(event: "error", listener: (error: AudioErrorInfo) => void): () => void;
  on(
    event: "load" | "progress" | "buffer" | "end" | "error",
    listener: (...args: any[]) => void,
  ): () => void {
    const target =
      event === "load"
        ? this.loadListeners
        : event === "progress"
          ? this.progressListeners
          : event === "buffer"
            ? this.bufferListeners
            : event === "end"
              ? this.endListeners
              : this.errorListeners;
    target.add(listener as never);
    return () => {
      target.delete(listener as never);
    };
  }

  play(): Promise<void> {
    this.playCalls += 1;
    this.onPlaySync?.(this);
    if (this.failOnPlayError) {
      this.state = "idle";
      return Promise.reject(this.failOnPlayError);
    }
    this.state = "playing";
    return Promise.resolve();
  }

  preload(): void {}

  pause(): void {
    if (this.state === "playing") {
      this.state = "paused";
    }
  }

  seek(seconds: number): void {
    this.currentTime = seconds;
  }

  emitEnd(): void {
    this.state = "ended";
    for (const fn of [...this.endListeners]) {
      fn();
    }
  }

  emitError(err: AudioErrorInfo): void {
    for (const fn of [...this.errorListeners]) {
      fn(err);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.state = "idle";
  }
}

const SAMPLE_EPISODE = {
  id: "ep_unit_01",
  visibility: "private" as const,
  title: "よしよし安眠テスト",
  presetId: "yoshiyoshi_comfort" as const,
  voice: "Achernar" as const,
  durationTargetMin: 3 as const,
  durationActualSec: 180,
  status: "ready" as const,
  progressDone: 3,
  progressTotal: 3,
  errorCode: null,
  audioUrl: "/api/audio/ep_unit_01",
  createdAt: "2026-12-29T12:00:00.000Z",
  expiresAt: null,
};

test("PlaybackAdapter triggers voice and ambient play() synchronously in the same user gesture tick", async () => {
  const created: FakeAudioPlayer[] = [];
  let gesturePhase: "inside_click_turn" | "after_microtask" = "inside_click_turn";

  const adapter = new PlaybackAdapter({
    initialAmbient: "night_breeze",
    initialGainStep: 40,
    createAudioPlayer: (src, opts) => {
      const fake = new FakeAudioPlayer(src, opts, {
        onPlaySync: () => {
          fake.playTickOrder =
            gesturePhase === "inside_click_turn" ? created.length : 999;
        },
      });
      created.push(fake);
      return fake;
    },
  });

  adapter.loadEpisode(SAMPLE_EPISODE);

  const playPromise = adapter.play();
  // Before awaiting `playPromise`, BOTH tracks must already have called `.play()` synchronously!
  expect(created).toHaveLength(2);
  expect(created[0]!.src).toBe("http://127.0.0.1:8787/api/audio/ep_unit_01");
  expect(created[0]!.loop).toBe(false);
  expect(created[0]!.playCalls).toBe(1);
  expect(created[1]!.src).toBe("http://127.0.0.1:8787/api/ambient/night_breeze");
  expect(created[1]!.loop).toBe(true);
  expect(created[1]!.playCalls).toBe(1);

  gesturePhase = "after_microtask";
  await playPromise;
  expect(adapter.status()).toBe("playing");
  adapter.dispose();
});

test("PlaybackAdapter auto-degrades to single-track /mix on dual-track conflict or read-only volume, and reloads on discrete gainStep change", async () => {
  const createdUrls: string[] = [];
  const players: FakeAudioPlayer[] = [];

  // 1) Dual-track concurrency conflict on ambient track -> automatic fallback to /mix
  const conflictAdapter = new PlaybackAdapter({
    initialAmbient: "rain",
    initialGainStep: 40,
    createAudioPlayer: (src, opts) => {
      createdUrls.push(src);
      const isAmbient = src.includes("/api/ambient/");
      const fake = new FakeAudioPlayer(src, opts, {
        failOnPlayError: isAmbient
          ? Object.assign(new Error("audio focus conflict"), {
              code: "unavailable",
            })
          : null,
      });
      players.push(fake);
      return fake;
    },
  });

  conflictAdapter.loadEpisode(SAMPLE_EPISODE, {
    ambient: "rain",
    gainStep: 40,
  });
  await conflictAdapter.play();

  expect(conflictAdapter.engineMode()).toBe("single_mix");
  expect(conflictAdapter.fallbackReason()).toBe("dual_conflict");
  expect(
    createdUrls.some((u) =>
      u.includes("/api/episodes/ep_unit_01/mix?ambient=rain&gainStep=40&download=0"),
    ),
  ).toBe(true);

  // Changing discrete gainStep in single_mix reloads /mix stream while preserving seek position
  conflictAdapter.seekTo(42);
  conflictAdapter.setAmbientGainStep(60);
  expect(
    createdUrls.some((u) =>
      u.includes("/api/episodes/ep_unit_01/mix?ambient=rain&gainStep=60&download=0"),
    ),
  ).toBe(true);
  expect(conflictAdapter.currentTimeSec()).toBe(42);
  conflictAdapter.dispose();

  // 2) Host bridge reports iOS-like read-only volume without GainNode -> auto-switches to single_mix
  const hostBridge: HostBridgeLike = {
    available: () => true,
    on: () => () => {},
    post: () => {},
    call: async (name) => {
      if (name === "yoshi.audio.capabilities") {
        return {
          gainBridge: false,
          volumeReadOnly: true,
          mediaSession: false,
        } as never;
      }
      return null as never;
    },
  };

  const iosFallbackUrls: string[] = [];
  const iosAdapter = new PlaybackAdapter({
    hostBridge,
    createAudioPlayer: (src, opts) => {
      iosFallbackUrls.push(src);
      return new FakeAudioPlayer(src, opts, { readOnlyVolume: true });
    },
  });

  // Let capability probe microtask settle
  await Promise.resolve();
  await Promise.resolve();

  expect(iosAdapter.engineMode()).toBe("single_mix");
  expect(iosAdapter.fallbackReason()).toBe("readonly_volume");
  iosAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "fireplace", gainStep: 20 });
  await iosAdapter.play();
  expect(iosFallbackUrls[0]).toBe(
    "http://127.0.0.1:8787/api/episodes/ep_unit_01/mix?ambient=fireplace&gainStep=20&download=0",
  );
  iosAdapter.dispose();
});

test("Sleep timer computes smooth 10s exponential fade curve and enforces 60-minute ambient safety stop even when timer is off", async () => {
  // Mathematical invariants of 10-second fade curve
  expect(computeSleepFadeMultiplier(12_000, SLEEP_FADE_WINDOW_MS)).toBe(1);
  expect(computeSleepFadeMultiplier(10_000, SLEEP_FADE_WINDOW_MS)).toBe(1);
  const f8 = computeSleepFadeMultiplier(8_000, SLEEP_FADE_WINDOW_MS);
  const f5 = computeSleepFadeMultiplier(5_000, SLEEP_FADE_WINDOW_MS);
  const f2 = computeSleepFadeMultiplier(2_000, SLEEP_FADE_WINDOW_MS);
  expect(f8).toBeLessThan(1);
  expect(f8).toBeGreaterThan(f5);
  expect(f5).toBeGreaterThan(f2);
  expect(f2).toBeGreaterThan(0);
  expect(computeSleepFadeMultiplier(0, SLEEP_FADE_WINDOW_MS)).toBe(0);

  expect(resolveEffectiveAutoStopMs(0, true)).toBe(UNATTENDED_AMBIENT_CAP_MS);
  expect(resolveEffectiveAutoStopMs(0, false)).toBeNull();
  expect(
    shouldContinueAmbientAfterVoiceEnd({
      ambient: "night_breeze",
      ambientVolumeLinear: 0.4,
      remainingAutoStopMs: 3_000_000,
    }),
  ).toBe(true);

  // Adapter behavioral check with sleepTimerMinutes = 0 ("关闭") + active ambient
  let fakeNow = 1_000_000;
  const players: FakeAudioPlayer[] = [];
  const adapter = new PlaybackAdapter({
    now: () => fakeNow,
    initialSleepTimerMinutes: 0,
    initialAmbient: "rain",
    initialGainStep: 40,
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      players.push(p);
      return p;
    },
  });

  adapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
  await adapter.play();
  expect(players).toHaveLength(2);
  const voicePlayer = players[0]!;
  const ambientPlayer = players[1]!;

  // Voice finishes at 3 minutes; ambient continues under 60-minute safety guard
  fakeNow += 3 * 60_000;
  voicePlayer.emitEnd();
  expect(adapter.status()).toBe("ambient_tail");
  expect(ambientPlayer.disposed).toBe(false);

  // Advance to 59m55s (5 seconds left before 60-minute cap): ambient volume smoothly attenuated
  fakeNow = 1_000_000 + UNATTENDED_AMBIENT_CAP_MS - 5_000;
  adapter.evaluateSleepTimerNow();
  expect(adapter.fadeMultiplier()).toBeLessThan(0.2);
  expect(adapter.fadeMultiplier()).toBeGreaterThan(0.05);
  expect(ambientPlayer.volume).toBeLessThan(0.4 * 0.2);

  // Reach 60m00s: ambient fades to 0 and stops cleanly
  fakeNow = 1_000_000 + UNATTENDED_AMBIENT_CAP_MS;
  adapter.evaluateSleepTimerNow();
  expect(adapter.status()).toBe("ended");
  expect(ambientPlayer.disposed).toBe(true);
  adapter.dispose();
});

test("Storage preferences enforce < 4 KiB ceiling and sanitize malformed fields", async () => {
  const backing = new Map<string, string>();
  const memStorage: StorageLike = {
    getItem: async (k) => backing.get(k) ?? null,
    setItem: async (k, v) => {
      backing.set(k, v);
    },
    removeItem: async (k) => {
      backing.delete(k);
    },
  };

  const saved = await savePreferences(
    {
      defaultPreset: "rainy_night_talk",
      defaultVoice: "Despina",
      defaultGainStep: 60,
      sleepTimerMinutes: 15,
      devToken: "valid_token_123",
    },
    DEFAULT_USER_PREFERENCES,
    memStorage,
  );
  expect(saved.saved).toBe(true);
  expect(saved.bytes).toBeLessThan(MAX_PREFERENCES_BYTES);

  const loaded = await loadPreferences(memStorage);
  expect(loaded.defaultPreset).toBe("rainy_night_talk");
  expect(loaded.defaultVoice).toBe("Despina");
  expect(loaded.defaultGainStep).toBe(60);
  expect(loaded.sleepTimerMinutes).toBe(15);
  expect(loaded.devToken).toBe("valid_token_123");

  // Oversized > 4 KiB payload in storage is rejected and safely falls back to defaults
  backing.set(
    PREFERENCES_STORAGE_KEY,
    JSON.stringify({
      defaultPreset: "sleep_breathing",
      hugeScriptLeak: "あ".repeat(3000),
    }),
  );
  const fallbackFromOversized = await loadPreferences(memStorage);
  expect(fallbackFromOversized).toEqual(DEFAULT_USER_PREFERENCES);
});
