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
  buildAmbientAudioUrl,
  buildMixEpisodeUrl,
  buildVoiceAudioUrl,
  createApiClient,
  readBrowserHttpOrigin,
  resolveDefaultApiBaseUrl,
  resolveExternalOpenUrl,
  resolveRuntimeApiBaseUrl,
  resolveServerMediaUrl,
} from "./src/api";
import {
  PlaybackAdapter,
  type AudioPlayerLike,
  type HostBridgeLike,
} from "./src/playback-adapter";
import {
  DEFAULT_USER_PREFERENCES,
  MAX_PREFERENCES_BYTES,
  PREFERENCES_STORAGE_KEY,
  createSerialPreferenceWriter,
  loadPreferences,
  sanitizePreferences,
  savePreferences,
  utf8ByteLength,
  type StorageLike,
} from "./src/preferences";
import {
  SLEEP_FADE_WINDOW_MS,
  UNATTENDED_AMBIENT_CAP_MS,
  computeSleepFadeMultiplier,
  resolveEffectiveAutoStopMs,
  shouldContinueAmbientAfterVoiceEnd,
} from "./src/sleep-timer";
import { createHost } from "./web/audio-host.js";

class FakeAudioPlayer implements AudioPlayerLike {
  readonly src: string;
  loop: boolean;
  currentTime = 0;
  duration = 180;
  state: AudioPlayerState = "idle";
  disposed = false;
  playCalls = 0;
  seekHistory: number[] = [];
  playTickOrder = -1;
  private internalVolume: number;
  private readonly readOnlyVolume: boolean;
  private readonly failOnPlayError: Error | null;
  private readonly emitErrorOnPlayFail: AudioErrorInfo | null;
  private readonly ignorePreLoadSeek: boolean;
  private loaded = false;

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
      readonly emitErrorOnPlayFail?: AudioErrorInfo | null;
      readonly ignorePreLoadSeek?: boolean;
      readonly onPlaySync?: (player: FakeAudioPlayer) => void;
    },
  ) {
    this.src = src;
    this.readOnlyVolume = behavior?.readOnlyVolume ?? false;
    this.internalVolume = this.readOnlyVolume ? 1 : (options?.volume ?? 1);
    this.loop = Boolean(options?.loop);
    this.failOnPlayError = behavior?.failOnPlayError ?? null;
    this.emitErrorOnPlayFail = behavior?.emitErrorOnPlayFail ?? null;
    this.ignorePreLoadSeek = behavior?.ignorePreLoadSeek ?? false;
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
      if (this.emitErrorOnPlayFail) {
        this.emitError(this.emitErrorOnPlayFail);
      }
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
    this.seekHistory.push(seconds);
    if (this.ignorePreLoadSeek && !this.loaded) {
      // Simulate uninitialized HTMLAudioElement / AVPlayer before metadata arrives
      return;
    }
    this.currentTime = seconds;
  }

  emitLoad(duration: number = this.duration): void {
    this.loaded = true;
    this.duration = duration;
    for (const fn of [...this.loadListeners]) {
      fn({ duration });
    }
  }

  emitProgress(currentTime: number, duration: number = this.duration): void {
    this.currentTime = currentTime;
    this.duration = duration;
    for (const fn of [...this.progressListeners]) {
      fn({ currentTime, duration });
    }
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

async function withMockBrowserDom<T>(
  config: {
    readonly readOnlyVolume?: boolean;
    readonly initialContextState?: "suspended" | "interrupted" | "running";
    readonly throwOnCreateMediaElementSource?: boolean;
  },
  run: (env: {
    readonly createdAudios: {
      crossOrigin: string | null;
      crossOriginAtSrcAssign: string | null;
      src: string;
      volume: number;
      listeners: Map<string, Set<() => void>>;
      triggerPlayEvent(): void;
    }[];
    readonly ctx: {
      state: string;
      currentTime: number;
      resumeCalls: number;
      sourceDisconnectCalls: number;
      gainDisconnectCalls: number;
      lastGainValue: number;
    };
    readonly actionHandlers: Map<string, (details?: unknown) => void>;
  }) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevAudio = g.Audio;
  const prevNavigator = g.navigator;
  const prevMediaMetadata = g.MediaMetadata;

  const createdAudios: {
    crossOrigin: string | null;
    crossOriginAtSrcAssign: string | null;
    src: string;
    volume: number;
    listeners: Map<string, Set<() => void>>;
    triggerPlayEvent(): void;
  }[] = [];

  class MockHtmlAudio {
    crossOrigin: string | null = null;
    crossOriginAtSrcAssign: string | null = null;
    private internalSrc = "";
    private internalVolume = 1;
    readonly listeners = new Map<string, Set<() => void>>();

    constructor() {
      createdAudios.push(this);
    }

    get src(): string {
      return this.internalSrc;
    }

    set src(value: string) {
      this.crossOriginAtSrcAssign = this.crossOrigin;
      this.internalSrc = value;
    }

    get volume(): number {
      return this.internalVolume;
    }

    set volume(value: number) {
      if (config.readOnlyVolume) {
        this.internalVolume = 1;
        return;
      }
      this.internalVolume = value;
    }

    addEventListener(event: string, fn: () => void): void {
      const set = this.listeners.get(event) ?? new Set<() => void>();
      set.add(fn);
      this.listeners.set(event, set);
    }

    removeEventListener(event: string, fn: () => void): void {
      this.listeners.get(event)?.delete(fn);
    }

    triggerPlayEvent(): void {
      for (const fn of [...(this.listeners.get("play") ?? [])]) {
        fn();
      }
    }
  }

  const ctx = {
    state: config.initialContextState ?? "suspended",
    currentTime: 0,
    resumeCalls: 0,
    sourceDisconnectCalls: 0,
    gainDisconnectCalls: 0,
    lastGainValue: 1,
    destination: {},
    resume() {
      this.resumeCalls += 1;
      this.state = "running";
      return Promise.resolve();
    },
    createMediaElementSource(_el: unknown) {
      if (config.throwOnCreateMediaElementSource) {
        throw new Error("MediaElementAudioSource rejected");
      }
      return {
        connect: () => {},
        disconnect: () => {
          ctx.sourceDisconnectCalls += 1;
        },
      };
    },
    createGain() {
      const param = {
        value: 1,
        cancelScheduledValues: () => {},
        setTargetAtTime: (target: number) => {
          param.value = target;
          ctx.lastGainValue = target;
        },
        setValueAtTime: (target: number) => {
          param.value = target;
          ctx.lastGainValue = target;
        },
      };
      return {
        gain: param,
        connect: () => {},
        disconnect: () => {
          ctx.gainDisconnectCalls += 1;
        },
      };
    },
  };

  class MockAudioContext {
    constructor() {
      return ctx as never;
    }
  }

  const actionHandlers = new Map<string, (details?: unknown) => void>();
  const mediaSession = {
    metadata: null as unknown,
    playbackState: "none",
    setActionHandler(action: string, fn: (details?: unknown) => void) {
      actionHandlers.set(action, fn);
    },
    setPositionState() {},
  };

  class MockMediaMetadata {
    readonly init: unknown;
    constructor(init: unknown) {
      this.init = init;
    }
  }

  g.window = { AudioContext: MockAudioContext };
  g.document = {};
  g.Audio = MockHtmlAudio;
  g.navigator = { mediaSession };
  g.MediaMetadata = MockMediaMetadata;

  try {
    return await run({ createdAudios, ctx, actionHandlers });
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevAudio === undefined) delete g.Audio;
    else g.Audio = prevAudio;
    if (prevNavigator === undefined) delete g.navigator;
    else g.navigator = prevNavigator;
    if (prevMediaMetadata === undefined) delete g.MediaMetadata;
    else g.MediaMetadata = prevMediaMetadata;
  }
}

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

test("web/audio-host createHost injects crossOrigin before src, resumes suspended & interrupted AudioContext across all 4 paths, disconnects on playerClose, and emits gain_bridge_failed fallback", async () => {
  // 1) Normal Web / iOS GainNode bridge: crossOrigin timing, 4 resume paths, and playerClose disconnect
  await withMockBrowserDom(
    { readOnlyVolume: true, initialContextState: "suspended" },
    async ({ createdAudios, ctx, actionHandlers }) => {
      const hostEvents: { event: string; payload: unknown }[] = [];
      const entries = new Map<
        number,
        {
          id: number;
          src: string;
          settings: { volume: number; rate: number; loop: boolean };
          el: unknown;
        }
      >();

      const g = globalThis as Record<string, unknown>;
      const origAudioRef = g.Audio;
      const mockNshPlayer = {
        audioState: () => ({ players: entries }),
        audioContext: () => ctx,
        hostEvent: (event: string, payload: unknown) => {
          hostEvents.push({ event, payload });
        },
        playerElement(entry: {
          id: number;
          src: string;
          settings: { volume: number; rate: number; loop: boolean };
          el: any;
        }) {
          if (entry.el) return entry.el;
          const AudioCtor = (globalThis as Record<string, any>).Audio;
          const el = (entry.el = new AudioCtor());
          this.playerApply(entry);
          el.src = entry.src;
          return el;
        },
        playerApply(entry: { el: any; settings: { volume: number } }) {
          if (entry.el) entry.el.volume = entry.settings.volume;
        },
        playerResume(id: number) {
          const entry = entries.get(id);
          if (entry) this.playerElement(entry);
        },
        playerClose(id: number) {
          const entry = entries.get(id);
          if (entry) {
            entry.el = null;
            entries.delete(id);
          }
        },
      };

      const webHost = await createHost(mockNshPlayer);
      const caps = webHost.call("yoshi.audio.capabilities") as {
        gainBridge: boolean;
        volumeReadOnly: boolean;
        mediaSession: boolean;
      };
      expect(caps).toEqual({
        platform: "web",
        gainBridge: true,
        volumeReadOnly: true,
        mediaSession: true,
      });

      const entry = {
        id: 1,
        src: "http://127.0.0.1:8787/api/audio/ep_1",
        settings: { volume: 0.4, rate: 1, loop: false },
        el: null as any,
      };
      entries.set(1, entry);

      // Path 1: ensureGainGraph resumes "suspended" AudioContext and sets crossOrigin="anonymous" BEFORE src assignment
      const el = mockNshPlayer.playerElement(entry);
      expect(g.Audio).toBe(origAudioRef);
      const audioEl = createdAudios[createdAudios.length - 1]!;
      expect(audioEl.crossOriginAtSrcAssign).toBe("anonymous");
      expect(ctx.resumeCalls).toBe(1);
      expect(ctx.state).toBe("running");

      // Path 2: wrapped player.playerResume resumes iOS Safari "interrupted" AudioContext
      ctx.state = "interrupted";
      mockNshPlayer.playerResume(1);
      expect(ctx.resumeCalls).toBe(2);
      expect(ctx.state).toBe("running");

      // Path 3: <audio> "play" event listener resumes "interrupted" AudioContext
      ctx.state = "interrupted";
      el.triggerPlayEvent();
      expect(ctx.resumeCalls).toBe(3);
      expect(ctx.state).toBe("running");

      // Path 4: MediaSession "play" action handler resumes "interrupted" AudioContext and emits play host action
      webHost.post("yoshi.audio.mediaSession", {
        active: true,
        title: "雨夜",
        playbackState: "playing",
        positionSec: 5,
        durationSec: 120,
      });
      ctx.state = "interrupted";
      actionHandlers.get("play")?.();
      expect(ctx.resumeCalls).toBe(4);
      expect(ctx.state).toBe("running");
      expect(hostEvents[hostEvents.length - 1]).toEqual({
        event: "yoshi.audio.action",
        payload: { action: "play" },
      });

      // playerClose disconnects MediaElementSource + GainNode and removes play listener
      mockNshPlayer.playerClose(1);
      expect(ctx.sourceDisconnectCalls).toBe(1);
      expect(ctx.gainDisconnectCalls).toBe(1);
      expect(audioEl.listeners.get("play")?.size ?? 0).toBe(0);
    },
  );

  // 2) Lazy ensureGainGraph failure on read-only volume device emits `gain_bridge_failed` -> PlaybackAdapter degrades to `/mix`
  await withMockBrowserDom(
    {
      readOnlyVolume: true,
      initialContextState: "suspended",
      throwOnCreateMediaElementSource: true,
    },
    async () => {
      const hostListeners = new Set<(payload: unknown) => void>();
      const entries = new Map<number, any>();
      const mockNshPlayer = {
        audioState: () => ({ players: entries }),
        audioContext: () => {
          const win = (globalThis as Record<string, any>).window;
          const Ctx = win.AudioContext;
          return new Ctx();
        },
        hostEvent: (event: string, payload: unknown) => {
          if (event === "yoshi.audio.action") {
            for (const fn of [...hostListeners]) fn(payload);
          }
        },
        playerElement(entry: any) {
          if (entry.el) return entry.el;
          const AudioCtor = (globalThis as any).Audio;
          const el = (entry.el = new AudioCtor());
          el.src = entry.src;
          return el;
        },
        playerApply() {},
      };

      const webHost = await createHost(mockNshPlayer);
      const bridge: HostBridgeLike = {
        available: () => true,
        call: async (name, args) => webHost.call(name, args) as never,
        post: (name, args) => webHost.post(name, args),
        on: (_name, listener) => {
          hostListeners.add(listener as (payload: unknown) => void);
          return () => {
            hostListeners.delete(listener as (payload: unknown) => void);
          };
        },
      };

      const openedUrls: string[] = [];
      let nextEntryId = 1;
      const adapter = new PlaybackAdapter({
        hostBridge: bridge,
        initialAmbient: "rain",
        initialGainStep: 40,
        createAudioPlayer: (src, opts) => {
          openedUrls.push(src);
          return new FakeAudioPlayer(src, opts, {
            onPlaySync: () => {
              if (!src.includes("/mix?")) {
                const entry = {
                  id: nextEntryId++,
                  src,
                  settings: {
                    volume: opts?.volume ?? 1,
                    rate: 1,
                    loop: Boolean(opts?.loop),
                  },
                  el: null,
                };
                entries.set(entry.id, entry);
                mockNshPlayer.playerElement(entry);
              }
            },
          });
        },
      });

      await Promise.resolve();
      await Promise.resolve();
      // Before lazy element creation, adapter still believes GainNode bridge is available
      expect(adapter.engineMode()).toBe("dual");
      expect(adapter.webCapabilities().gainBridge).toBe(true);

      adapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
      await adapter.play();

      // Lazy graph failure notified PlaybackAdapter via `gain_bridge_failed` -> degraded to single_mix
      expect(adapter.webCapabilities().gainBridge).toBe(false);
      expect(adapter.engineMode()).toBe("single_mix");
      expect(adapter.fallbackReason()).toBe("readonly_volume");
      expect(
        openedUrls.some((u) =>
          u.includes("/api/episodes/ep_unit_01/mix?ambient=rain&gainStep=40&download=0"),
        ),
      ).toBe(true);
      adapter.dispose();
    },
  );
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

test("single_mix voice completion skips unattenuated ambient tail on readonly_volume and gracefully finishes on non-gesture not-allowed", async () => {
  // Branch A: `readonly_volume` fallback must NOT start bare unattenuated `ambientPlayer` on voice end
  const roPlayers: FakeAudioPlayer[] = [];
  const roBridge: HostBridgeLike = {
    available: () => true,
    on: () => () => {},
    post: () => {},
    call: async (name) =>
      (name === "yoshi.audio.capabilities"
        ? { gainBridge: false, volumeReadOnly: true, mediaSession: false }
        : null) as never,
  };
  const roAdapter = new PlaybackAdapter({
    hostBridge: roBridge,
    initialSleepTimerMinutes: 30,
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts, { readOnlyVolume: true });
      roPlayers.push(p);
      return p;
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  roAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 20 });
  await roAdapter.play();
  expect(roPlayers).toHaveLength(1);
  expect(roPlayers[0]!.src).toContain("/mix?");

  roPlayers[0]!.emitEnd();
  expect(roPlayers).toHaveLength(1); // No bare `/api/ambient/rain` player created!
  expect(roAdapter.status()).toBe("ended");
  expect(roAdapter.errorMessage()).toBeNull();
  roAdapter.dispose();

  // Branch B: manual/conflict `single_mix` where non-gesture `ambientPlayer.play()` rejects with `not-allowed`
  const mixPlayers: FakeAudioPlayer[] = [];
  const manualMixAdapter = new PlaybackAdapter({
    initialEngineMode: "single_mix",
    initialSleepTimerMinutes: 30,
    createAudioPlayer: (src, opts) => {
      const isAmbient = src.includes("/api/ambient/");
      const p = new FakeAudioPlayer(src, opts, {
        failOnPlayError: isAmbient
          ? Object.assign(new Error("play() without user gesture"), {
              code: "not-allowed",
            })
          : null,
        emitErrorOnPlayFail: isAmbient
          ? { code: "not-allowed", message: "NotAllowedError" }
          : null,
      });
      mixPlayers.push(p);
      return p;
    },
  });

  manualMixAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
  await manualMixAdapter.play();
  expect(mixPlayers).toHaveLength(1);

  mixPlayers[0]!.emitEnd();
  await Promise.resolve();
  await Promise.resolve();

  expect(mixPlayers).toHaveLength(2);
  expect(mixPlayers[1]!.disposed).toBe(true);
  expect(manualMixAdapter.status()).toBe("ended");
  expect(manualMixAdapter.errorMessage()).toBeNull();
  expect(manualMixAdapter.statusNotice()).toBeNull();
  manualMixAdapter.dispose();
});

test("PlaybackAdapter regression checks: seek revival from paused/ended/tail (3a), single_mix setAmbientVolume reload (3b), fade restore on ambient none (3c), and pendingVoiceSeekSec guard (3d)", async () => {
  // --- 3a: seekTo revives voice from paused ambient_tail and preserves custom seek from ended ---
  const tailPlayers: FakeAudioPlayer[] = [];
  const seekAdapter = new PlaybackAdapter({
    initialEngineMode: "single_mix",
    initialSleepTimerMinutes: 30,
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      tailPlayers.push(p);
      return p;
    },
  });

  seekAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
  await seekAdapter.play();
  // End mix track -> enters `ambient_tail` with tail ambient player
  tailPlayers[0]!.emitEnd();
  await Promise.resolve();
  expect(seekAdapter.status()).toBe("ambient_tail");
  const tailAmbientPlayer = tailPlayers[1]!;
  expect(tailAmbientPlayer.src).toContain("/api/ambient/rain");

  // Pause during `ambient_tail`, then seek to 55s -> disposes tail ambient, keeps `paused` at 55s, revives mix voice on play()
  seekAdapter.pause();
  expect(seekAdapter.status()).toBe("paused");
  seekAdapter.seekTo(55);
  expect(tailAmbientPlayer.disposed).toBe(true);
  expect(seekAdapter.status()).toBe("paused");
  expect(seekAdapter.currentTimeSec()).toBe(55);

  await seekAdapter.play();
  expect(seekAdapter.status()).toBe("playing");
  expect(seekAdapter.currentTimeSec()).toBe(55);
  const revivedMix = tailPlayers[tailPlayers.length - 1]!;
  expect(revivedMix.src).toContain("/mix?");

  // Reach natural `ended` (with ambient = "none"), seek to 45s -> transitions to `paused` at 45s and `play()` does NOT reset to 0s
  seekAdapter.setAmbient("none");
  const latestMix = tailPlayers[tailPlayers.length - 1]!;
  latestMix.emitEnd();
  expect(seekAdapter.status()).toBe("ended");

  seekAdapter.seekTo(45);
  expect(seekAdapter.status()).toBe("paused");
  expect(seekAdapter.currentTimeSec()).toBe(45);
  await seekAdapter.play();
  expect(seekAdapter.status()).toBe("playing");
  expect(seekAdapter.currentTimeSec()).toBe(45);
  seekAdapter.dispose();

  // --- 3b: setAmbientVolume() in single_mix mode reloads /mix stream instead of short-circuiting ---
  const mixReloadUrls: string[] = [];
  const mixVolAdapter = new PlaybackAdapter({
    initialEngineMode: "single_mix",
    initialAmbient: "rain",
    initialGainStep: 40,
    createAudioPlayer: (src, opts) => {
      mixReloadUrls.push(src);
      return new FakeAudioPlayer(src, opts);
    },
  });
  mixVolAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
  await mixVolAdapter.play();
  expect(mixReloadUrls).toHaveLength(1);
  expect(mixReloadUrls[0]).toContain("gainStep=40");

  mixVolAdapter.setAmbientVolume(0.8);
  expect(mixVolAdapter.ambientGainStep()).toBe(80);
  expect(mixReloadUrls).toHaveLength(2);
  expect(mixReloadUrls[1]).toContain("gainStep=80");
  mixVolAdapter.dispose();

  // --- 3c: switching ambient to "none" during 60-minute safety fade-out immediately restores voicePlayer volume ---
  let fakeClock = 10_000;
  const fadePlayers: FakeAudioPlayer[] = [];
  const fadeAdapter = new PlaybackAdapter({
    now: () => fakeClock,
    initialSleepTimerMinutes: 0,
    initialAmbient: "rain",
    initialGainStep: 40,
    initialVoiceVolume: 0.9,
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      fadePlayers.push(p);
      return p;
    },
  });
  fadeAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
  await fadeAdapter.play();
  const activeVoice = fadePlayers[0]!;
  expect(activeVoice.volume).toBe(0.9);

  // Enter final 5 seconds of 60-minute unattended ambient safety cap
  fakeClock = 10_000 + UNATTENDED_AMBIENT_CAP_MS - 5_000;
  fadeAdapter.evaluateSleepTimerNow();
  expect(fadeAdapter.fadeMultiplier()).toBeLessThan(0.2);
  expect(activeVoice.volume).toBeLessThan(0.2);

  // Switch ambient to "none": safety fade cancels and voicePlayer volume immediately recovers to 0.9
  fadeAdapter.setAmbient("none");
  expect(fadeAdapter.fadeMultiplier()).toBe(1);
  expect(activeVoice.volume).toBe(0.9);
  fadeAdapter.dispose();

  // --- 3d: pendingVoiceSeekSec prevents initial 0s progress event before `load` from clobbering sought position ---
  const preLoadPlayers: FakeAudioPlayer[] = [];
  const preSeekAdapter = new PlaybackAdapter({
    initialAmbient: "none",
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts, { ignorePreLoadSeek: true });
      preLoadPlayers.push(p);
      return p;
    },
  });
  preSeekAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "none" });
  preSeekAdapter.seekTo(72);
  expect(preSeekAdapter.currentTimeSec()).toBe(72);

  await preSeekAdapter.play();
  const voiceTrack = preLoadPlayers[0]!;
  // Stale 0s progress before `load` must NOT overwrite `currentTimeSec()`
  voiceTrack.emitProgress(0, 180);
  expect(preSeekAdapter.currentTimeSec()).toBe(72);

  // `load` consumes `pendingVoiceSeekSec`, applies seek(72), and subsequent progress updates normally
  voiceTrack.emitLoad(180);
  expect(voiceTrack.currentTime).toBe(72);
  expect(preSeekAdapter.currentTimeSec()).toBe(72);
  voiceTrack.emitProgress(73.5, 180);
  expect(preSeekAdapter.currentTimeSec()).toBe(73.5);
  preSeekAdapter.dispose();
});

test("Sleep timer computes smooth 10s exponential fade curve and enforces 60-minute ambient safety stop even when timer is off", async () => {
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

  fakeNow += 3 * 60_000;
  voicePlayer.emitEnd();
  expect(adapter.status()).toBe("ambient_tail");
  expect(ambientPlayer.disposed).toBe(false);

  fakeNow = 1_000_000 + UNATTENDED_AMBIENT_CAP_MS - 5_000;
  adapter.evaluateSleepTimerNow();
  expect(adapter.fadeMultiplier()).toBeLessThan(0.2);
  expect(adapter.fadeMultiplier()).toBeGreaterThan(0.05);
  expect(ambientPlayer.volume).toBeLessThan(0.4 * 0.2);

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

  backing.set(
    PREFERENCES_STORAGE_KEY,
    JSON.stringify({
      defaultPreset: "sleep_breathing",
      hugeScriptLeak: "あ".repeat(3000),
    }),
  );
  const fallbackFromOversized = await loadPreferences(memStorage);
  expect(fallbackFromOversized).toEqual(DEFAULT_USER_PREFERENCES);

  // Serialized preference writer prevents a slow earlier setItem from overwriting a faster subsequent patch
  const writeOrder: string[] = [];
  let releaseFirstWrite: (() => void) | null = null;
  let setCallCount = 0;
  const slowFirstStorage: StorageLike = {
    getItem: async (k) => backing.get(k) ?? null,
    setItem: async (k, v) => {
      setCallCount += 1;
      if (setCallCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
      writeOrder.push(v);
      backing.set(k, v);
    },
    removeItem: async (k) => {
      backing.delete(k);
    },
  };

  let signalState = DEFAULT_USER_PREFERENCES;
  const enqueue = createSerialPreferenceWriter(slowFirstStorage);
  const patchSyncAndQueue = (patch: Partial<typeof DEFAULT_USER_PREFERENCES>) => {
    signalState = sanitizePreferences({ ...signalState, ...patch });
    const serialized = JSON.stringify(signalState);
    return enqueue({
      preferences: signalState,
      serialized,
      bytes: utf8ByteLength(serialized),
    });
  };

  const p1 = patchSyncAndQueue({ defaultVoice: "Despina" });
  const p2 = patchSyncAndQueue({ defaultDurationTier: 10 });

  // Signal state already synchronously merged BOTH patches before Storage I/O completed
  expect(signalState.defaultVoice).toBe("Despina");
  expect(signalState.defaultDurationTier).toBe(10);
  await Promise.resolve();
  expect(setCallCount).toBe(1); // p2 is queued behind p1, not racing concurrently

  releaseFirstWrite!();
  await Promise.all([p1, p2]);
  expect(setCallCount).toBe(2);
  expect(writeOrder).toHaveLength(2);
  const finalPersisted = await loadPreferences(slowFirstStorage);
  expect(finalPersisted.defaultVoice).toBe("Despina");
  expect(finalPersisted.defaultDurationTier).toBe(10);
});

test("buildVoiceAudioUrl rejects protocol-relative //... URLs and finishPlaybackNaturally resets sleepRemainingMs", async () => {
  expect(
    resolveServerMediaUrl("//evil.example.com/hijack.mp3"),
  ).toBeNull();
  expect(
    buildVoiceAudioUrl({
      id: "ep_proto_rel",
      audioUrl: "//evil.example.com/hijack.mp3",
    }),
  ).toBe("http://127.0.0.1:8787/api/audio/ep_proto_rel");
  expect(
    buildVoiceAudioUrl({
      id: "ep_signed_ok",
      audioUrl: "/api/audio/ep_signed_ok?exp=1900000000&sig=valid_sig",
    }),
  ).toBe(
    "http://127.0.0.1:8787/api/audio/ep_signed_ok?exp=1900000000&sig=valid_sig",
  );

  // When voice ends with ambient="none" and sleepTimerMinutes=15, finishPlaybackNaturally must reset sleepRemainingMs to full 15m
  let fakeNow = 50_000;
  const players: FakeAudioPlayer[] = [];
  const adapter = new PlaybackAdapter({
    now: () => fakeNow,
    initialSleepTimerMinutes: 15,
    initialAmbient: "none",
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      players.push(p);
      return p;
    },
  });

  adapter.loadEpisode(SAMPLE_EPISODE, { ambient: "none" });
  expect(adapter.sleepRemainingMs()).toBe(15 * 60_000);
  await adapter.play();
  fakeNow += 3 * 60_000;
  adapter.evaluateSleepTimerNow();
  expect(adapter.sleepRemainingMs()).toBe(12 * 60_000);

  // Voice ends naturally (no ambient bed to continue) -> sleepRemainingMs resets cleanly to 15 * 60_000!
  players[0]!.emitEnd();
  expect(adapter.status()).toBe("ended");
  expect(adapter.sleepRemainingMs()).toBe(15 * 60_000);
  adapter.dispose();
});

test("PlaybackAdapter uses signed /mix-url for private episodes and auto-renews once on 403/network error with seek restoration (no infinite loop)", async () => {
  // 1) Dual-track mode: voicePlayer hits 403/network error at 84s -> calls renewVoiceEpisode once, opens new signed URL, seeks to 84s, and stops if 2nd error occurs
  const dualPlayers: FakeAudioPlayer[] = [];
  let renewCalls = 0;
  const renewedSummaries: string[] = [];

  const dualAdapter = new PlaybackAdapter({
    initialAmbient: "rain",
    initialGainStep: 40,
    renewVoiceEpisode: async (episodeId) => {
      renewCalls += 1;
      return {
        ...SAMPLE_EPISODE,
        id: episodeId,
        audioUrl: `/api/audio/${episodeId}?exp=1999999999&sig=renewed_sig_${renewCalls}`,
      };
    },
    onEpisodeRenewed: (ep) => {
      if (ep.audioUrl) renewedSummaries.push(ep.audioUrl);
    },
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts, { ignorePreLoadSeek: true });
      dualPlayers.push(p);
      return p;
    },
  });

  dualAdapter.loadEpisode({
    ...SAMPLE_EPISODE,
    audioUrl: "/api/audio/ep_unit_01?exp=1000&sig=expired_sig",
  });
  await dualAdapter.play();
  expect(dualPlayers).toHaveLength(2); // voice + rain ambient
  const initialVoice = dualPlayers[0]!;
  initialVoice.emitLoad(180);
  initialVoice.emitProgress(84, 180);
  expect(dualAdapter.currentTimeSec()).toBe(84);

  // Trigger HTTP 403 / network error on voice track
  initialVoice.emitError({ code: "network", message: "HTTP 403 Forbidden" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(renewCalls).toBe(1);
  expect(renewedSummaries).toEqual([
    "/api/audio/ep_unit_01?exp=1999999999&sig=renewed_sig_1",
  ]);
  expect(dualPlayers).toHaveLength(3);
  const renewedVoice = dualPlayers[2]!;
  expect(renewedVoice.src).toBe(
    "http://127.0.0.1:8787/api/audio/ep_unit_01?exp=1999999999&sig=renewed_sig_1",
  );
  expect(renewedVoice.playCalls).toBe(1);

  // When renewed voice track emits `load`, pendingVoiceSeekSec restores exact 84s position!
  renewedVoice.emitLoad(180);
  expect(renewedVoice.currentTime).toBe(84);
  expect(dualAdapter.currentTimeSec()).toBe(84);
  expect(dualAdapter.status()).toBe("playing");

  // Anti-infinite-retry: if renewedVoice immediately fails BEFORE playing forward >= 1s, must NOT call renewVoiceEpisode again,
  // and MUST dispose both renewedVoice AND looping ambientPlayer!
  renewedVoice.emitError({ code: "403", message: "Still 403 Forbidden" });
  await Promise.resolve();
  await Promise.resolve();

  expect(renewCalls).toBe(1);
  expect(dualAdapter.status()).toBe("error");
  expect(dualAdapter.errorMessage()).toContain("403");
  expect(renewedVoice.disposed).toBe(true);
  expect(dualPlayers[1]!.disposed).toBe(true); // Secondary looping ambient track is disposed!
  dualAdapter.dispose();

  // 2) Single-track /mix mode + exportMixMp3: private episodes request signed URLs via resolveSignedMixUrl and renew once on 403
  const mixPlayers: FakeAudioPlayer[] = [];
  let mixSignCalls = 0;
  let exportedUrls: string[] = [];

  const singleMixAdapter = new PlaybackAdapter({
    initialEngineMode: "single_mix",
    initialAmbient: "fireplace",
    initialGainStep: 60,
    resolveSignedMixUrl: async (episodeId, query) => {
      mixSignCalls += 1;
      return `/api/episodes/${episodeId}/mix?ambient=${query.ambient}&gainStep=${query.gainStep}&download=${query.download ?? 0}&exp=1999999999&sig=mix_sig_${mixSignCalls}`;
    },
    openExternalUrl: async (url) => {
      exportedUrls.push(url);
      return { opened: true };
    },
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      mixPlayers.push(p);
      return p;
    },
  });

  singleMixAdapter.loadEpisode(SAMPLE_EPISODE, {
    ambient: "fireplace",
    gainStep: 60,
  });
  await singleMixAdapter.play();
  expect(mixSignCalls).toBe(1);
  expect(mixPlayers[0]!.src).toBe(
    "http://127.0.0.1:8787/api/episodes/ep_unit_01/mix?ambient=fireplace&gainStep=60&download=0&exp=1999999999&sig=mix_sig_1",
  );

  mixPlayers[0]!.emitLoad(180);
  mixPlayers[0]!.emitProgress(63, 180);

  // Mid-stream 403 error in single_mix -> fetches fresh signed mix-url and seeks back to 63s
  mixPlayers[0]!.emitError({ code: "403", message: "Expired mix signature" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(mixSignCalls).toBe(2);
  expect(mixPlayers).toHaveLength(2);
  expect(mixPlayers[1]!.src).toContain("sig=mix_sig_2");
  expect(mixPlayers[1]!.currentTime).toBe(63);
  expect(singleMixAdapter.status()).toBe("playing");

  // exportMixMp3 requests a signed download=1 URL via resolveSignedMixUrl
  const exportRes = await singleMixAdapter.exportMixMp3();
  expect(exportRes?.opened).toBe(true);
  expect(exportedUrls).toEqual([
    "http://127.0.0.1:8787/api/episodes/ep_unit_01/mix?ambient=fireplace&gainStep=60&download=1&exp=1999999999&sig=mix_sig_3",
  ]);
  singleMixAdapter.dispose();

  // 3) Private episode exportMixMp3 refreshes signed URL after >2h idle stay, and signedMixUrlCache evicts entries with <10m TTL remaining
  let exportClockMs = 1_700_000_000_000;
  let timedSignCalls = 0;
  const timedOpenedUrls: string[] = [];
  const timedPlayers: FakeAudioPlayer[] = [];

  const timedAdapter = new PlaybackAdapter({
    now: () => exportClockMs,
    initialEngineMode: "single_mix",
    initialAmbient: "rain",
    initialGainStep: 40,
    resolveSignedMixUrl: async (episodeId, query) => {
      timedSignCalls += 1;
      const expSec = Math.floor(exportClockMs / 1000) + 7200; // 2h TTL
      return `/api/episodes/${episodeId}/mix?ambient=${query.ambient}&gainStep=${query.gainStep}&download=${query.download ?? 0}&exp=${expSec}&sig=timed_${timedSignCalls}`;
    },
    openExternalUrl: async (url) => {
      timedOpenedUrls.push(url);
      return { opened: true };
    },
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      timedPlayers.push(p);
      return p;
    },
  });

  timedAdapter.loadEpisode(SAMPLE_EPISODE, { ambient: "rain", gainStep: 40 });
  const firstExport = await timedAdapter.exportMixMp3();
  expect(firstExport?.url).toContain("sig=timed_1");
  expect(timedAdapter.buildExportUrl()).toContain("sig=timed_1");

  // Advance clock by 1h55m (only 5m left < 10m freshness threshold): cached entry is treated as stale,
  // and exportMixMp3 forces a fresh signed download URL after >2h total elapsed!
  exportClockMs += 115 * 60_000;
  expect(timedAdapter.buildExportUrl()).not.toContain("sig=timed_1");

  exportClockMs += 15 * 60_000; // Now 2h10m after first export (first URL completely expired)
  const secondExport = await timedAdapter.exportMixMp3();
  expect(timedSignCalls).toBe(2);
  expect(secondExport?.url).toContain("sig=timed_2");
  expect(timedOpenedUrls[1]).toContain("sig=timed_2");
  timedAdapter.dispose();
});

test("PlaybackAdapter disposes ambientPlayer on fatal error and isolates urlRenewalInFlight/urlRenewalAttempts across loadEpisode switches", async () => {
  // 1) Fatal dual-track error without renewal hook immediately disposes looping ambientPlayer
  const fatalPlayers: FakeAudioPlayer[] = [];
  const fatalAdapter = new PlaybackAdapter({
    initialAmbient: "rain",
    initialGainStep: 40,
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      fatalPlayers.push(p);
      return p;
    },
  });
  fatalAdapter.loadEpisode(SAMPLE_EPISODE);
  await fatalAdapter.play();
  expect(fatalPlayers).toHaveLength(2);
  const fatalVoice = fatalPlayers[0]!;
  const fatalAmbient = fatalPlayers[1]!;

  fatalVoice.emitError({ code: "network", message: "Connection dropped" });
  expect(fatalAdapter.status()).toBe("error");
  expect(fatalVoice.disposed).toBe(true);
  expect(fatalAmbient.disposed).toBe(true);
  fatalAdapter.dispose();

  // 2) Switching episodes while ep_A URL renewal is still in-flight must NOT corrupt ep_B's renewal lock or attempt counter
  const racePlayers: FakeAudioPlayer[] = [];
  const pendingRenewResolvers = new Map<
    string,
    (ep: typeof SAMPLE_EPISODE) => void
  >();
  const renewCountByEpisode = new Map<string, number>();

  const raceAdapter = new PlaybackAdapter({
    initialAmbient: "none",
    renewVoiceEpisode: (episodeId) => {
      renewCountByEpisode.set(
        episodeId,
        (renewCountByEpisode.get(episodeId) ?? 0) + 1,
      );
      return new Promise((resolve) => {
        pendingRenewResolvers.set(episodeId, resolve);
      });
    },
    createAudioPlayer: (src, opts) => {
      const p = new FakeAudioPlayer(src, opts);
      racePlayers.push(p);
      return p;
    },
  });

  const epA = {
    ...SAMPLE_EPISODE,
    id: "ep_race_A",
    audioUrl: "/api/audio/ep_race_A?exp=100&sig=old_a",
  };
  const epB = {
    ...SAMPLE_EPISODE,
    id: "ep_race_B",
    title: "エピソードB",
    audioUrl: "/api/audio/ep_race_B?exp=100&sig=old_b",
  };

  // Start ep_A and trigger in-flight URL renewal
  raceAdapter.loadEpisode(epA, { ambient: "none" });
  await raceAdapter.play();
  racePlayers[0]!.emitError({ code: "403", message: "ep_A expired" });
  expect(renewCountByEpisode.get("ep_race_A")).toBe(1);
  expect(pendingRenewResolvers.has("ep_race_A")).toBe(true);

  // While ep_A renewal is still awaiting network, switch to ep_B, play, and trigger ep_B's own renewal
  raceAdapter.loadEpisode(epB, { ambient: "none" });
  await raceAdapter.play();
  const epBInitialVoice = racePlayers[racePlayers.length - 1]!;
  epBInitialVoice.emitError({ code: "403", message: "ep_B expired" });
  expect(renewCountByEpisode.get("ep_race_B")).toBe(1);

  // Now resolve stale ep_A renewal: must NOT overwrite ep_B's episodeSig, urlRenewalInFlight, or urlRenewalAttempts!
  pendingRenewResolvers.get("ep_race_A")!({
    ...epA,
    audioUrl: "/api/audio/ep_race_A?exp=999999&sig=new_a",
  });
  await Promise.resolve();
  await Promise.resolve();

  expect(raceAdapter.episode()?.id).toBe("ep_race_B");
  // While ep_B renewal is still in flight, a duplicate error event must not spawn a 2nd renewal for ep_B
  epBInitialVoice.emitError({ code: "403", message: "duplicate while in flight" });
  expect(renewCountByEpisode.get("ep_race_B")).toBe(1);

  // Resolve ep_B renewal -> ep_B plays with renewed URL, and its 1-attempt cap remains intact (not reset to 0 by ep_A!)
  pendingRenewResolvers.get("ep_race_B")!({
    ...epB,
    audioUrl: "/api/audio/ep_race_B?exp=999999&sig=new_b",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const epBRenewedVoice = racePlayers[racePlayers.length - 1]!;
  expect(epBRenewedVoice.src).toContain("sig=new_b");
  expect(raceAdapter.status()).toBe("playing");

  // Because ep_A did NOT roll back ep_B's urlRenewalAttempts, an immediate 2nd 403 on ep_B stops cleanly without infinite retry!
  epBRenewedVoice.emitError({ code: "403", message: "ep_B still 403" });
  await Promise.resolve();
  await Promise.resolve();
  expect(raceCountByEpisodeGet(renewCountByEpisode, "ep_race_B")).toBe(1);
  expect(raceAdapter.status()).toBe("error");
  raceAdapter.dispose();
});

function raceCountByEpisodeGet(
  map: Map<string, number>,
  key: string,
): number {
  return map.get(key) ?? 0;
}

test("Same-origin relative API mode (baseUrl === '') drives createApiClient, PlaybackAdapter, exportMixMp3 openUrl upgrade, and web/audio-host crossOrigin", async () => {
  expect(resolveDefaultApiBaseUrl("")).toBe("");
  expect(resolveDefaultApiBaseUrl("https://yoshi.example.com/")).toBe(
    "https://yoshi.example.com",
  );

  // Verify URL builders with same-origin `baseUrl === ""`
  expect(buildVoiceAudioUrl("ep_same_01", "")).toBe("/api/audio/ep_same_01");
  expect(
    buildVoiceAudioUrl(
      {
        id: "ep_same_01",
        audioUrl: "/api/audio/ep_same_01?exp=1900000000&sig=same_sig",
      },
      "",
    ),
  ).toBe("/api/audio/ep_same_01?exp=1900000000&sig=same_sig");
  expect(buildAmbientAudioUrl("rain", "")).toBe("/api/ambient/rain");
  expect(
    buildMixEpisodeUrl(
      "ep_same_01",
      { ambient: "rain", gainStep: 40, download: 1 },
      "",
    ),
  ).toBe("/api/episodes/ep_same_01/mix?ambient=rain&gainStep=40&download=1");
  expect(resolveServerMediaUrl("//evil.example.com/a.mp3", "")).toBeNull();
  expect(resolveServerMediaUrl("https://evil.example.com/a.mp3", "")).toBeNull();

  // Verify `createApiClient({ baseUrl: "" })` dispatches clean same-origin `/api/...` paths
  const seenFetchUrls: string[] = [];
  const sameOriginClient = createApiClient({
    baseUrl: "",
    getDevToken: () => "invite_same_origin",
    fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      seenFetchUrls.push(url);
      if (url === "/api/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            service: "yoshiyoshi-server",
            version: "0.1.0",
            timestamp: "2026-12-30T00:00:00.000Z",
            capabilities: {
              ffmpeg: { available: true, version: "9.1" },
              geminiApiKeyConfigured: true,
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/episodes/ep_same_01/mix-url?")) {
        return new Response(
          JSON.stringify({
            url: "/api/episodes/ep_same_01/mix?ambient=rain&gainStep=40&download=1&exp=1999999999&sig=mix_same",
            expiresAt: "2033-05-18T03:33:19.000Z",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ episodes: [] }), { status: 200 });
    }) as typeof fetch,
  });

  expect(sameOriginClient.baseUrl).toBe("");
  const health = await sameOriginClient.getHealth();
  expect(health.ok).toBe(true);
  await sameOriginClient.listEpisodes();
  const mixSigned = await sameOriginClient.getMixUrl("ep_same_01", {
    ambient: "rain",
    gainStep: 40,
    download: 1,
  });
  expect(seenFetchUrls).toEqual([
    "/api/health",
    "/api/episodes",
    "/api/episodes/ep_same_01/mix-url?ambient=rain&gainStep=40&download=1",
  ]);

  // Verify `PlaybackAdapter({ baseUrl: "" })` inside a realistic NSH 0.10.1 `about:blank` realm iframe
  // (`location.href === "about:blank"`, `location.origin === "null"`, `globalThis.origin` & `document.baseURI` set):
  // - opens relative `/api/audio/...` & `/api/ambient/...` (avoiding `network.hosts: []` ERR_ACCESS_DENIED);
  // - normalizes same-origin absolute media URLs back to relative `/api/...` paths while rejecting wrong port/scheme;
  // - promotes relative export URL to `https://yoshi.example.com/api/...` so `openUrl` never throws `ERR_INVALID_URL`.
  const g = globalThis as Record<string, unknown>;
  const prevLocation = g.location;
  const prevOrigin = g.origin;
  const prevDocument = g.document;
  const prevRuntimeOverride = g.__YOSHI_API_BASE_URL__;
  g.location = {
    href: "about:blank",
    origin: "null",
    protocol: "about:",
  };
  g.origin = "https://yoshi.example.com";
  g.document = {
    baseURI: "https://yoshi.example.com/player/",
  };
  g.__YOSHI_API_BASE_URL__ = "";

  try {
    expect(resolveRuntimeApiBaseUrl()).toBe("");
    expect(readBrowserHttpOrigin()).toBe("https://yoshi.example.com");
    expect(resolveExternalOpenUrl(mixSigned.url)).toBe(
      "https://yoshi.example.com/api/episodes/ep_same_01/mix?ambient=rain&gainStep=40&download=1&exp=1999999999&sig=mix_same",
    );

    // Even if `globalThis.origin` is `"null"`, `document.baseURI` fallback still resolves the real HTTPS origin
    g.origin = "null";
    expect(readBrowserHttpOrigin()).toBe("https://yoshi.example.com");
    expect(resolveExternalOpenUrl(mixSigned.url)).toBe(
      "https://yoshi.example.com/api/episodes/ep_same_01/mix?ambient=rain&gainStep=40&download=1&exp=1999999999&sig=mix_same",
    );
    g.origin = "https://yoshi.example.com";

    // Same-origin absolute URL normalizes to relative path when `baseUrl === ""` (preventing ERR_ACCESS_DENIED),
    // whereas mismatched scheme or port is strictly rejected (`parsed.origin === baseParsed.origin`)
    expect(
      resolveServerMediaUrl(
        "https://yoshi.example.com/api/audio/ep_same_01?exp=1900000000&sig=ok",
        "",
      ),
    ).toBe("/api/audio/ep_same_01?exp=1900000000&sig=ok");
    expect(
      resolveServerMediaUrl(
        "http://yoshi.example.com/api/audio/ep_same_01",
        "",
      ),
    ).toBeNull();
    expect(
      resolveServerMediaUrl(
        "https://yoshi.example.com:8443/api/audio/ep_same_01",
        "",
      ),
    ).toBeNull();

    const sameOriginPlayers: FakeAudioPlayer[] = [];
    const openedExternalUrls: string[] = [];
    const sameOriginAdapter = new PlaybackAdapter({
      baseUrl: "",
      initialAmbient: "rain",
      initialGainStep: 40,
      resolveSignedMixUrl: async () => mixSigned.url,
      openExternalUrl: async (url) => {
        openedExternalUrls.push(url);
        return { opened: true };
      },
      createAudioPlayer: (src, opts) => {
        const p = new FakeAudioPlayer(src, opts);
        sameOriginPlayers.push(p);
        return p;
      },
    });

    sameOriginAdapter.loadEpisode({
      ...SAMPLE_EPISODE,
      id: "ep_same_01",
      audioUrl:
        "https://yoshi.example.com/api/audio/ep_same_01?exp=1999999999&sig=voice_same",
    });
    await sameOriginAdapter.play();
    expect(sameOriginPlayers).toHaveLength(2);
    expect(sameOriginPlayers[0]!.src).toBe(
      "/api/audio/ep_same_01?exp=1999999999&sig=voice_same",
    );
    expect(sameOriginPlayers[1]!.src).toBe("/api/ambient/rain");

    const exported = await sameOriginAdapter.exportMixMp3();
    expect(exported?.opened).toBe(true);
    expect(openedExternalUrls).toEqual([
      "https://yoshi.example.com/api/episodes/ep_same_01/mix?ambient=rain&gainStep=40&download=1&exp=1999999999&sig=mix_same",
    ]);
    sameOriginAdapter.dispose();
  } finally {
    if (prevLocation === undefined) delete g.location;
    else g.location = prevLocation;
    if (prevOrigin === undefined) delete g.origin;
    else g.origin = prevOrigin;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevRuntimeOverride === undefined) delete g.__YOSHI_API_BASE_URL__;
    else g.__YOSHI_API_BASE_URL__ = prevRuntimeOverride;
  }

  // Verify `web/audio-host.js` ALSO sets `crossOrigin = "anonymous"` before `src` on relative `/api/audio/...` paths
  // (preventing Web Audio GainNode CORS tainting when `/api/audio/:id` responds with 302 redirect to R2!)
  await withMockBrowserDom(
    { readOnlyVolume: false, initialContextState: "running" },
    async ({ createdAudios, ctx }) => {
      const entries = new Map<number, any>();
      const mockNshPlayer = {
        audioState: () => ({ players: entries }),
        audioContext: () => ctx,
        hostEvent: () => {},
        playerElement(entry: any) {
          if (entry.el) return entry.el;
          const AudioCtor = (globalThis as any).Audio;
          const el = (entry.el = new AudioCtor());
          el.src = entry.src;
          return el;
        },
        playerApply() {},
      };
      await createHost(mockNshPlayer);
      const relEntry = {
        id: 7,
        src: "/api/audio/ep_same_01?exp=1999999999&sig=voice_same",
        settings: { volume: 0.8, rate: 1, loop: false },
        el: null,
      };
      entries.set(7, relEntry);
      mockNshPlayer.playerElement(relEntry);
      const created = createdAudios[createdAudios.length - 1]!;
      expect(created.crossOriginAtSrcAssign).toBe("anonymous");
    },
  );
});
