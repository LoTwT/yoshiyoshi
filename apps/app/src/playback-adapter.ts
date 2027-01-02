import {
  DEFAULT_GAIN_STEP,
  DEFAULT_SLEEP_TIMER_MINUTES,
  PRESET_MAP,
  VOICE_MAP,
  gainStepToLinear,
  isAmbientTrackId,
  isVoiceId,
  type AmbientId,
  type EpisodeDetail,
  type EpisodeSummary,
  type GainStep,
  type MixEpisodeQuery,
  type SleepTimerMinutes,
} from "@yoshiyoshi/shared";
import {
  AudioPlayer,
  batch,
  host,
  openUrl,
  platform,
  signal,
  type Accessor,
  type AudioBuffering,
  type AudioErrorInfo,
  type AudioLoad,
  type AudioPlayerOptions,
  type AudioPlayerState,
  type AudioProgress,
  type OpenUrlResult,
  type Signal,
} from "nsh";
import {
  DEFAULT_API_BASE_URL,
  buildAmbientAudioUrl,
  buildMixEpisodeUrl,
  buildVoiceAudioUrl,
  resolveExternalOpenUrl,
  resolveServerMediaUrl,
} from "./api";
import {
  SLEEP_FADE_WINDOW_MS,
  clampUnit,
  computeSleepFadeMultiplier,
  resolveEffectiveAutoStopMs,
  shouldContinueAmbientAfterVoiceEnd,
  snapLinearToGainStep,
} from "./sleep-timer";

export type PlaybackEngineMode = "dual" | "single_mix";
export type PlaybackFallbackReason =
  | "none"
  | "manual"
  | "readonly_volume"
  | "dual_conflict";

export type PlaybackLifecycleStatus =
  | "idle"
  | "loading"
  | "playing"
  | "ambient_tail"
  | "paused"
  | "ended"
  | "error";

export interface AudioPlayerLike {
  on(event: "load", listener: (load: AudioLoad) => void): () => void;
  on(event: "progress", listener: (progress: AudioProgress) => void): () => void;
  on(event: "buffer", listener: (buffer: AudioBuffering) => void): () => void;
  on(event: "end", listener: () => void): () => void;
  on(event: "error", listener: (error: AudioErrorInfo) => void): () => void;
  play(): Promise<void>;
  preload(): void;
  pause(): void;
  seek(seconds: number): void;
  volume: number;
  loop: boolean;
  readonly currentTime: number;
  readonly duration: number;
  readonly state: AudioPlayerState;
  dispose(): void;
}

export interface WebAudioCapabilities {
  readonly gainBridge: boolean;
  readonly volumeReadOnly: boolean;
  readonly mediaSession: boolean;
}

export interface HostBridgeLike {
  available(): boolean;
  call<T = unknown>(name: string, data?: unknown): Promise<T>;
  post(name: string, data?: unknown): void;
  on<T = unknown>(name: string, listener: (data: T) => void): () => void;
}

export interface PlaybackAdapterOptions {
  readonly baseUrl?: string;
  readonly initialAmbient?: AmbientId;
  readonly initialGainStep?: GainStep;
  readonly initialVoiceVolume?: number;
  readonly initialSleepTimerMinutes?: SleepTimerMinutes;
  readonly initialEngineMode?: PlaybackEngineMode;
  readonly tickIntervalMs?: number;
  readonly createAudioPlayer?: (
    src: string,
    options?: AudioPlayerOptions,
  ) => AudioPlayerLike;
  readonly openExternalUrl?: (url: string) => Promise<OpenUrlResult>;
  readonly hostBridge?: HostBridgeLike;
  readonly now?: () => number;
  /** Renews an expired signed voice `audioUrl` via `GET /api/episodes/:id`. */
  readonly renewVoiceEpisode?: (
    episodeId: string,
  ) => Promise<EpisodeSummary | EpisodeDetail>;
  /** Issues a long-lived signed `/mix` stream or download URL for `private` episodes. */
  readonly resolveSignedMixUrl?: (
    episodeId: string,
    query: MixEpisodeQuery,
  ) => Promise<string>;
  /** Notifies outer state when `renewVoiceEpisode` returns a refreshed `EpisodeSummary`. */
  readonly onEpisodeRenewed?: (episode: EpisodeSummary) => void;
  /** Invoked synchronously before starting or resuming playback (including MediaSession `play`). */
  readonly onWillPlay?: () => void;
}

export interface ExportMp3Result {
  readonly url: string;
  readonly opened: boolean;
}

const DEFAULT_WEB_CAPABILITIES: WebAudioCapabilities = {
  gainBridge: false,
  volumeReadOnly: false,
  mediaSession: false,
};

export const MIN_SIGNED_MIX_URL_REMAINING_TTL_MS = 10 * 60_000;

interface CachedSignedMixUrlEntry {
  readonly url: string;
  readonly expiresAtMs: number | null;
}

function parseSignedUrlExpiresAtMs(rawUrl: string): number | null {
  const queryStart = rawUrl.indexOf("?");
  if (queryStart === -1) {
    return null;
  }
  const hashStart = rawUrl.indexOf("#", queryStart);
  const queryString =
    hashStart === -1
      ? rawUrl.slice(queryStart + 1)
      : rawUrl.slice(queryStart + 1, hashStart);
  const params = new URLSearchParams(queryString);
  const rawExp = params.get("exp");
  if (!rawExp || !/^\d+$/.test(rawExp)) {
    return null;
  }
  const expSeconds = Number(rawExp);
  if (!Number.isFinite(expSeconds) || expSeconds <= 0) {
    return null;
  }
  return expSeconds * 1000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveLockScreenHint(os: string = platform.os): {
  readonly badge: string;
  readonly detail: string;
} {
  if (os === "web") {
    return {
      badge: "Web ブラウザ再生ヒント",
      detail:
        "MediaSession によりロック画面の再生操作に対応していますが、モバイルブラウザ（特に iOS Safari）の省電力制限で画面オフ後に停止する場合は「完全版 MP3 を書き出す」で端末の標準プレーヤーから聴くのが確実です。",
    };
  }
  if (os === "android" || os === "ios") {
    return {
      badge: "モバイル画面ロック時のご案内",
      detail:
        "MVP 版のネイティブ再生は常駐フォアグラウンドサービス未接続のため、OS 省電力制御でロック後に一時停止する場合があります。長時間の画面オフ入眠には「完全版 MP3 を書き出す」をご利用ください。",
    };
  }
  return {
    badge: "デスクトップ再生・書き出しヒント",
    detail:
      "アプリが起動中はバックグラウンドでも再生を継続します（本体のスリープ時は停止）。スマートフォンでのロック画面再生用には「完全版 MP3 を書き出す」で単一 MP3 を保存できます。",
  };
}

export class PlaybackAdapter {
  readonly episode: Accessor<EpisodeSummary | null>;
  readonly engineMode: Accessor<PlaybackEngineMode>;
  readonly fallbackReason: Accessor<PlaybackFallbackReason>;
  readonly status: Accessor<PlaybackLifecycleStatus>;
  readonly buffering: Accessor<boolean>;
  readonly currentTimeSec: Accessor<number>;
  readonly durationSec: Accessor<number>;
  readonly voiceVolume: Accessor<number>;
  readonly ambient: Accessor<AmbientId>;
  readonly ambientVolume: Accessor<number>;
  readonly ambientGainStep: Accessor<GainStep>;
  readonly sleepTimerMinutes: Accessor<SleepTimerMinutes>;
  readonly sleepRemainingMs: Accessor<number | null>;
  readonly fadeMultiplier: Accessor<number>;
  readonly reloadNotice: Accessor<string | null>;
  readonly errorMessage: Accessor<string | null>;
  readonly statusNotice: Accessor<string | null>;
  readonly webCapabilities: Accessor<WebAudioCapabilities>;

  private readonly episodeSig: Signal<EpisodeSummary | null> =
    signal<EpisodeSummary | null>(null);
  private readonly engineModeSig: Signal<PlaybackEngineMode>;
  private readonly fallbackReasonSig: Signal<PlaybackFallbackReason>;
  private readonly statusSig: Signal<PlaybackLifecycleStatus> =
    signal<PlaybackLifecycleStatus>("idle");
  private readonly bufferingSig: Signal<boolean> = signal(false);
  private readonly currentTimeSecSig: Signal<number> = signal(0);
  private readonly durationSecSig: Signal<number> = signal(0);
  private readonly voiceVolumeSig: Signal<number>;
  private readonly ambientSig: Signal<AmbientId>;
  private readonly ambientVolumeSig: Signal<number>;
  private readonly ambientGainStepSig: Signal<GainStep>;
  private readonly sleepTimerMinutesSig: Signal<SleepTimerMinutes>;
  private readonly sleepRemainingMsSig = signal<number | null>(null);
  private readonly fadeMultiplierSig = signal(1);
  private readonly reloadNoticeSig = signal<string | null>(null);
  private readonly errorMessageSig = signal<string | null>(null);
  private readonly statusNoticeSig = signal<string | null>(null);
  private readonly webCapabilitiesSig = signal<WebAudioCapabilities>(
    DEFAULT_WEB_CAPABILITIES,
  );

  private readonly baseUrl: string;
  private readonly tickIntervalMs: number;
  private readonly createAudioPlayer: (
    src: string,
    options?: AudioPlayerOptions,
  ) => AudioPlayerLike;
  private readonly openExternalUrl: (url: string) => Promise<OpenUrlResult>;
  private readonly hostBridge: HostBridgeLike;
  private readonly now: () => number;
  private readonly renewVoiceEpisode?: (
    episodeId: string,
  ) => Promise<EpisodeSummary | EpisodeDetail>;
  private readonly resolveSignedMixUrl?: (
    episodeId: string,
    query: MixEpisodeQuery,
  ) => Promise<string>;
  private readonly onEpisodeRenewed?: (episode: EpisodeSummary) => void;
  private readonly onWillPlay?: () => void;

  private voicePlayer: AudioPlayerLike | null = null;
  private voicePlayerCleanups: (() => void)[] = [];
  private ambientPlayer: AudioPlayerLike | null = null;
  private ambientPlayerCleanups: (() => void)[] = [];
  private mixPlayer: AudioPlayerLike | null = null;
  private mixPlayerCleanups: (() => void)[] = [];
  private hostActionCleanup: (() => void) | null = null;

  private readonly signedMixUrlCache = new Map<
    string,
    CachedSignedMixUrlEntry
  >();
  private urlRenewalAttempts = 0;
  private urlRenewalBaselineSec: number | null = null;
  private urlRenewalInFlight = false;

  private voiceEnded = false;
  private voiceMetadataLoaded = false;
  private mixMetadataLoaded = false;
  private pendingVoiceSeekSec: number | null = null;
  private pendingMixSeekSec: number | null = null;
  private timerDeadlineMs: number | null = null;
  private pausedRemainingMs: number | null = null;
  private timerHandle: number | undefined = undefined;
  private generationCounter = 0;
  private episodeLoadSeq = 0;
  private disposed = false;

  constructor(options: PlaybackAdapterOptions = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_API_BASE_URL;
    this.tickIntervalMs = options.tickIntervalMs ?? 250;
    this.createAudioPlayer =
      options.createAudioPlayer ??
      ((src, opts) => new AudioPlayer(src, opts));
    this.openExternalUrl = options.openExternalUrl ?? openUrl;
    this.hostBridge = options.hostBridge ?? host;
    this.now = options.now ?? (() => Date.now());
    this.renewVoiceEpisode = options.renewVoiceEpisode;
    this.resolveSignedMixUrl = options.resolveSignedMixUrl;
    this.onEpisodeRenewed = options.onEpisodeRenewed;
    this.onWillPlay = options.onWillPlay;

    const initialStep = options.initialGainStep ?? DEFAULT_GAIN_STEP;
    const initialMode = options.initialEngineMode ?? "dual";
    this.engineModeSig = signal<PlaybackEngineMode>(initialMode);
    this.fallbackReasonSig = signal<PlaybackFallbackReason>(
      initialMode === "single_mix" ? "manual" : "none",
    );
    this.voiceVolumeSig = signal(clampUnit(options.initialVoiceVolume ?? 1));
    this.ambientSig = signal<AmbientId>(
      options.initialAmbient ?? "night_breeze",
    );
    this.ambientGainStepSig = signal<GainStep>(initialStep);
    this.ambientVolumeSig = signal(gainStepToLinear(initialStep));
    this.sleepTimerMinutesSig = signal<SleepTimerMinutes>(
      options.initialSleepTimerMinutes ?? DEFAULT_SLEEP_TIMER_MINUTES,
    );

    this.episode = this.episodeSig;
    this.engineMode = this.engineModeSig;
    this.fallbackReason = this.fallbackReasonSig;
    this.status = this.statusSig;
    this.buffering = this.bufferingSig;
    this.currentTimeSec = this.currentTimeSecSig;
    this.durationSec = this.durationSecSig;
    this.voiceVolume = this.voiceVolumeSig;
    this.ambient = this.ambientSig;
    this.ambientVolume = this.ambientVolumeSig;
    this.ambientGainStep = this.ambientGainStepSig;
    this.sleepTimerMinutes = this.sleepTimerMinutesSig;
    this.sleepRemainingMs = this.sleepRemainingMsSig;
    this.fadeMultiplier = this.fadeMultiplierSig;
    this.reloadNotice = this.reloadNoticeSig;
    this.errorMessage = this.errorMessageSig;
    this.statusNotice = this.statusNoticeSig;
    this.webCapabilities = this.webCapabilitiesSig;

    this.attachHostBridge();
  }

  private attachHostBridge(): void {
    try {
      if (!this.hostBridge.available()) {
        return;
      }
      this.hostActionCleanup = this.hostBridge.on(
        "yoshi.audio.action",
        (payload: unknown) => {
          if (this.disposed || !isRecord(payload)) return;
          const action = payload.action;
          if (action === "play") {
            void this.play();
          } else if (action === "pause") {
            this.pause();
          } else if (action === "stop") {
            this.stop();
          } else if (action === "seekbackward") {
            const offset =
              typeof payload.seekOffset === "number" &&
              Number.isFinite(payload.seekOffset)
                ? payload.seekOffset
                : 15;
            this.seekBy(-Math.abs(offset));
          } else if (action === "seekforward") {
            const offset =
              typeof payload.seekOffset === "number" &&
              Number.isFinite(payload.seekOffset)
                ? payload.seekOffset
                : 15;
            this.seekBy(Math.abs(offset));
          } else if (
            action === "seekto" &&
            typeof payload.seekTime === "number" &&
            Number.isFinite(payload.seekTime)
          ) {
            this.seekTo(payload.seekTime);
          } else if (action === "gain_bridge_failed") {
            const prev = this.webCapabilitiesSig();
            this.webCapabilitiesSig.set({
              ...prev,
              gainBridge: false,
              volumeReadOnly: true,
            });
            if (this.engineModeSig() === "dual") {
              this.degradeToSingleMix(
                "readonly_volume",
                this.isActivelyPlaying(),
              );
            }
          } else if (action === "stream_error") {
            if (!this.isActivelyPlaying()) {
              return;
            }
            this.handlePrimaryTrackError({
              code:
                typeof payload.code === "string" ? payload.code : "network",
              message:
                typeof payload.message === "string"
                  ? payload.message
                  : "Audio stream error",
            });
          }
        },
      );

      void this.hostBridge
        .call("yoshi.audio.capabilities")
        .then((raw) => {
          if (this.disposed || !isRecord(raw)) return;
          const caps: WebAudioCapabilities = {
            gainBridge: Boolean(raw.gainBridge),
            volumeReadOnly: Boolean(raw.volumeReadOnly),
            mediaSession: Boolean(raw.mediaSession),
          };
          this.webCapabilitiesSig.set(caps);
          if (
            caps.volumeReadOnly &&
            !caps.gainBridge &&
            this.engineModeSig() === "dual"
          ) {
            this.degradeToSingleMix(
              "readonly_volume",
              this.isActivelyPlaying(),
            );
          }
        })
        .catch(() => {
          // Host bridge is optional outside Web.
        });
    } catch {
      // Host capability probe must never block native platforms.
    }
  }

  private isVolumeReadOnlyWithoutGainBridge(): boolean {
    const caps = this.webCapabilitiesSig();
    return (
      this.fallbackReasonSig() === "readonly_volume" ||
      (caps.volumeReadOnly && !caps.gainBridge)
    );
  }

  private isActivelyPlaying(): boolean {
    const current = this.statusSig();
    return (
      current === "playing" ||
      current === "ambient_tail" ||
      current === "loading"
    );
  }

  private buildMixCacheKey(episodeId: string, query: MixEpisodeQuery): string {
    const dl = query.download === 1 ? 1 : 0;
    return `${episodeId}:${query.ambient}:${query.gainStep}:${dl}`;
  }

  private getFreshCachedSignedMixUrl(cacheKey: string): string | null {
    const cached = this.signedMixUrlCache.get(cacheKey);
    if (!cached) {
      return null;
    }
    if (
      cached.expiresAtMs !== null &&
      cached.expiresAtMs - this.now() < MIN_SIGNED_MIX_URL_REMAINING_TTL_MS
    ) {
      this.signedMixUrlCache.delete(cacheKey);
      return null;
    }
    return cached.url;
  }

  private async obtainMixUrl(
    episode: EpisodeSummary,
    query: MixEpisodeQuery,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<string> {
    const normalizedQuery: MixEpisodeQuery = {
      ambient: query.ambient,
      gainStep: query.gainStep,
      download: query.download === 1 ? 1 : 0,
    };

    if (
      episode.visibility === "private" &&
      this.resolveSignedMixUrl !== undefined
    ) {
      const cacheKey = this.buildMixCacheKey(episode.id, normalizedQuery);
      if (!options?.forceRefresh) {
        const cachedUrl = this.getFreshCachedSignedMixUrl(cacheKey);
        if (cachedUrl !== null) {
          return cachedUrl;
        }
      }
      const rawSigned = await this.resolveSignedMixUrl(
        episode.id,
        normalizedQuery,
      );
      const resolved =
        resolveServerMediaUrl(rawSigned, this.baseUrl) ??
        buildMixEpisodeUrl(episode.id, normalizedQuery, this.baseUrl);
      this.signedMixUrlCache.set(cacheKey, {
        url: resolved,
        expiresAtMs: parseSignedUrlExpiresAtMs(resolved),
      });
      return resolved;
    }

    return buildMixEpisodeUrl(episode.id, normalizedQuery, this.baseUrl);
  }

  loadEpisode(
    episode: EpisodeSummary,
    overrides?: {
      readonly ambient?: AmbientId;
      readonly gainStep?: GainStep;
    },
  ): void {
    this.episodeLoadSeq += 1;
    this.generationCounter += 1;
    this.stopTimerTick();
    this.disposeAllPlayers();
    this.signedMixUrlCache.clear();
    this.urlRenewalAttempts = 0;
    this.urlRenewalBaselineSec = null;
    this.urlRenewalInFlight = false;
    this.voiceEnded = false;
    this.voiceMetadataLoaded = false;
    this.mixMetadataLoaded = false;
    this.pendingVoiceSeekSec = null;
    this.pendingMixSeekSec = null;
    this.timerDeadlineMs = null;
    this.pausedRemainingMs = null;

    const estimatedDuration =
      episode.durationActualSec !== null && episode.durationActualSec > 0
        ? episode.durationActualSec
        : episode.durationTargetMin * 60;

    batch(() => {
      if (overrides?.ambient !== undefined) {
        this.ambientSig.set(overrides.ambient);
      }
      if (overrides?.gainStep !== undefined) {
        this.ambientGainStepSig.set(overrides.gainStep);
        this.ambientVolumeSig.set(gainStepToLinear(overrides.gainStep));
      }
      this.episodeSig.set(episode);
      this.currentTimeSecSig.set(0);
      this.durationSecSig.set(estimatedDuration);
      this.fadeMultiplierSig.set(1);
      this.sleepRemainingMsSig.set(
        resolveEffectiveAutoStopMs(
          this.sleepTimerMinutesSig(),
          this.ambientSig() !== "none",
        ),
      );
      this.bufferingSig.set(false);
      this.errorMessageSig.set(null);
      this.reloadNoticeSig.set(null);
      this.statusNoticeSig.set(null);
      this.statusSig.set("idle");
    });

    this.syncMediaSession("none");
  }

  clearEpisode(): void {
    this.episodeLoadSeq += 1;
    this.generationCounter += 1;
    this.stopTimerTick();
    this.disposeAllPlayers();
    this.signedMixUrlCache.clear();
    this.urlRenewalAttempts = 0;
    this.urlRenewalBaselineSec = null;
    this.urlRenewalInFlight = false;
    this.voiceEnded = false;
    this.voiceMetadataLoaded = false;
    this.mixMetadataLoaded = false;
    this.pendingVoiceSeekSec = null;
    this.pendingMixSeekSec = null;
    this.timerDeadlineMs = null;
    this.pausedRemainingMs = null;

    batch(() => {
      this.episodeSig.set(null);
      this.currentTimeSecSig.set(0);
      this.durationSecSig.set(0);
      this.fadeMultiplierSig.set(1);
      this.sleepRemainingMsSig.set(null);
      this.bufferingSig.set(false);
      this.errorMessageSig.set(null);
      this.reloadNoticeSig.set(null);
      this.statusNoticeSig.set(null);
      this.statusSig.set("idle");
    });

    this.syncMediaSession("none");
  }

  /**
   * Starts or resumes playback.
   * IMPORTANT: Every `AudioPlayer` instantiation and `.play()` invocation runs
   * synchronously before any `await` in dual-track mode (and when mix URL is ready)
   * so mobile/desktop browsers treat both tracks as triggered inside the exact
   * same user tap gesture.
   */
  async play(): Promise<void> {
    if (this.disposed) return;
    const episode = this.episodeSig();
    if (!episode) return;

    this.onWillPlay?.();

    if (this.statusSig() === "ended") {
      const knownDuration = this.durationSecSig();
      const currentPos = this.currentTimeSecSig();
      const hasCustomSeek =
        !this.voiceEnded &&
        currentPos > 0 &&
        (knownDuration <= 0 || currentPos < Math.max(0, knownDuration - 0.5));
      this.voiceEnded = false;
      if (!hasCustomSeek) {
        this.currentTimeSecSig.set(0);
        this.pendingVoiceSeekSec = null;
        this.pendingMixSeekSec = null;
      }
      this.pausedRemainingMs = null;
      this.timerDeadlineMs = null;
      this.disposeAllPlayers();
    }

    this.errorMessageSig.set(null);
    this.statusNoticeSig.set(null);
    this.armOrResumeAutoStopTimer();

    const gen = ++this.generationCounter;

    if (this.engineModeSig() === "dual") {
      await this.playDualTrackSynchronously(episode, gen);
    } else {
      await this.playSingleMixSynchronously(episode, gen);
    }
  }

  private async playDualTrackSynchronously(
    episode: EpisodeSummary,
    gen: number,
  ): Promise<void> {
    const fade = this.fadeMultiplierSig();
    const targetVoiceVol = clampUnit(this.voiceVolumeSig() * fade);
    const ambientId = this.ambientSig();
    const targetAmbientVol = clampUnit(this.ambientVolumeSig() * fade);
    const shouldPlayAmbient =
      isAmbientTrackId(ambientId) && this.ambientVolumeSig() > 0;

    if (!this.voiceEnded && !this.voicePlayer) {
      const resumeAt = this.currentTimeSecSig();
      if (resumeAt > 0) {
        this.pendingVoiceSeekSec = resumeAt;
      }
      this.voicePlayer = this.createVoicePlayer(episode, targetVoiceVol);
      if (resumeAt > 0) {
        try {
          this.voicePlayer.seek(resumeAt);
        } catch {
          // Seek will re-apply on `load` if metadata is not ready yet.
        }
      }
    } else if (this.voicePlayer) {
      this.voicePlayer.volume = targetVoiceVol;
    }

    if (
      shouldPlayAmbient &&
      !this.ambientPlayer &&
      isAmbientTrackId(ambientId)
    ) {
      this.ambientPlayer = this.createAmbientPlayer(
        ambientId,
        targetAmbientVol,
      );
    } else if (this.ambientPlayer) {
      this.ambientPlayer.volume = targetAmbientVol;
    }

    // Detect read-only volume synchronously (e.g. iOS Safari without GainNode bridge)
    // and switch to `/mix` within the same user gesture before invoking `.play()`.
    if (
      this.detectReadOnlyPlayerVolume(this.voicePlayer, targetVoiceVol) ||
      this.detectReadOnlyPlayerVolume(this.ambientPlayer, targetAmbientVol)
    ) {
      this.switchToSingleMixState("readonly_volume");
      await this.playSingleMixSynchronously(episode, gen);
      return;
    }

    this.statusSig.set(this.voiceEnded ? "ambient_tail" : "loading");

    // Synchronously trigger BOTH tracks in the exact same user click gesture!
    const voicePlayPromise =
      !this.voiceEnded && this.voicePlayer
        ? this.voicePlayer.play()
        : Promise.resolve();
    const ambientPlayPromise =
      shouldPlayAmbient && this.ambientPlayer
        ? this.ambientPlayer.play()
        : Promise.resolve();

    const [voiceOutcome, ambientOutcome] = await Promise.allSettled([
      voicePlayPromise,
      ambientPlayPromise,
    ]);

    if (this.disposed || gen !== this.generationCounter) {
      return;
    }

    if (
      voiceOutcome.status === "fulfilled" &&
      ambientOutcome.status === "fulfilled"
    ) {
      this.statusSig.set(this.voiceEnded ? "ambient_tail" : "playing");
      this.syncMediaSession("playing");
      return;
    }

    // If voice track rejected with a 403 / network signature error, renew once rather than misclassifying as dual_conflict!
    if (voiceOutcome.status === "rejected") {
      const normalizedErr = this.normalizePlayRejection(voiceOutcome.reason);
      if (this.canAttemptUrlRenewal(normalizedErr)) {
        await this.attemptOneTimeUrlRenewal(normalizedErr);
        return;
      }
    }

    // If dual-track concurrency caused one track to reject while two tracks were active,
    // automatically degrade to single-track `/mix`!
    const hadTwoTracks = Boolean(!this.voiceEnded && shouldPlayAmbient);
    if (
      hadTwoTracks &&
      (voiceOutcome.status === "fulfilled" ||
        ambientOutcome.status === "fulfilled")
    ) {
      this.degradeToSingleMix("dual_conflict", true);
      return;
    }

    const reason =
      voiceOutcome.status === "rejected"
        ? voiceOutcome.reason
        : ambientOutcome.status === "rejected"
          ? ambientOutcome.reason
          : null;
    this.handleFatalPlayRejection(reason);
  }

  private async playSingleMixSynchronously(
    episode: EpisodeSummary,
    gen: number,
  ): Promise<void> {
    const fade = this.fadeMultiplierSig();
    const ambientId = this.ambientSig();

    if (this.voiceEnded) {
      if (
        !isAmbientTrackId(ambientId) ||
        this.ambientGainStepSig() === 0 ||
        this.isVolumeReadOnlyWithoutGainBridge()
      ) {
        this.finishPlaybackNaturally();
        return;
      }
      const tailVol = clampUnit(
        gainStepToLinear(this.ambientGainStepSig()) * fade,
      );
      if (!this.ambientPlayer) {
        this.ambientPlayer = this.createAmbientPlayer(ambientId, tailVol);
      } else {
        this.ambientPlayer.volume = tailVol;
      }
      this.statusSig.set("ambient_tail");
      try {
        await this.ambientPlayer.play();
        if (!this.disposed && gen === this.generationCounter) {
          this.statusSig.set("ambient_tail");
          this.syncMediaSession("playing");
        }
      } catch (err) {
        if (!this.disposed && gen === this.generationCounter) {
          this.handleFatalPlayRejection(err);
        }
      }
      return;
    }

    const mixVol = clampUnit(fade);
    if (!this.mixPlayer) {
      const resumeSec = this.currentTimeSecSig();
      if (resumeSec > 0) {
        this.pendingMixSeekSec = resumeSec;
      }

      const mixQuery: MixEpisodeQuery = {
        ambient: ambientId,
        gainStep: this.ambientGainStepSig(),
        download: 0,
      };

      let resolvedMixSrc: string | null = null;
      if (
        episode.visibility === "private" &&
        this.resolveSignedMixUrl !== undefined
      ) {
        const cached = this.getFreshCachedSignedMixUrl(
          this.buildMixCacheKey(episode.id, mixQuery),
        );
        if (cached !== null) {
          resolvedMixSrc = cached;
        } else {
          this.statusSig.set("loading");
          try {
            resolvedMixSrc = await this.obtainMixUrl(episode, mixQuery);
          } catch (err) {
            if (!this.disposed && gen === this.generationCounter) {
              this.handleFatalPlayRejection(err);
            }
            return;
          }
          if (this.disposed || gen !== this.generationCounter) {
            return;
          }
        }
      }

      this.mixPlayer = this.createMixPlayer(
        episode,
        mixVol,
        resolvedMixSrc ?? undefined,
      );
      if (resumeSec > 0) {
        try {
          this.mixPlayer.seek(resumeSec);
        } catch {
          // Will apply in `load` listener once metadata arrives.
        }
      }
    } else {
      this.mixPlayer.volume = mixVol;
    }

    this.statusSig.set("loading");
    try {
      await this.mixPlayer.play();
      if (!this.disposed && gen === this.generationCounter) {
        this.statusSig.set("playing");
        this.syncMediaSession("playing");
      }
    } catch (err) {
      if (!this.disposed && gen === this.generationCounter) {
        const normalizedErr = this.normalizePlayRejection(err);
        if (this.canAttemptUrlRenewal(normalizedErr)) {
          await this.attemptOneTimeUrlRenewal(normalizedErr);
          return;
        }
        this.handleFatalPlayRejection(err);
      }
    }
  }

  private detectReadOnlyPlayerVolume(
    player: AudioPlayerLike | null,
    expectedVolume: number,
  ): boolean {
    if (!player) return false;
    if (this.webCapabilitiesSig().gainBridge) return false;
    if (expectedVolume > 0.92) return false;
    try {
      const observed = player.volume;
      return (
        Number.isFinite(observed) && Math.abs(observed - expectedVolume) > 0.08
      );
    } catch {
      return true;
    }
  }

  pause(): void {
    if (this.disposed) return;
    const status = this.statusSig();
    if (
      status !== "playing" &&
      status !== "ambient_tail" &&
      status !== "loading"
    ) {
      return;
    }
    this.generationCounter += 1;
    this.voicePlayer?.pause();
    this.ambientPlayer?.pause();
    this.mixPlayer?.pause();

    if (this.timerDeadlineMs !== null) {
      this.pausedRemainingMs = Math.max(0, this.timerDeadlineMs - this.now());
      this.timerDeadlineMs = null;
    }
    this.stopTimerTick();
    this.bufferingSig.set(false);
    this.statusSig.set("paused");
    this.syncMediaSession("paused");
  }

  stop(notice: string | null = null): void {
    if (this.disposed) return;
    this.generationCounter += 1;
    this.stopTimerTick();
    this.disposeAllPlayers();
    this.voiceEnded = false;
    this.voiceMetadataLoaded = false;
    this.mixMetadataLoaded = false;
    this.pendingVoiceSeekSec = null;
    this.pendingMixSeekSec = null;
    this.timerDeadlineMs = null;
    this.pausedRemainingMs = null;

    batch(() => {
      this.currentTimeSecSig.set(0);
      this.fadeMultiplierSig.set(1);
      this.bufferingSig.set(false);
      this.sleepRemainingMsSig.set(
        resolveEffectiveAutoStopMs(
          this.sleepTimerMinutesSig(),
          this.ambientSig() !== "none",
        ),
      );
      this.statusNoticeSig.set(notice);
      this.statusSig.set("ended");
    });

    this.syncMediaSession("none");
  }

  async togglePlayPause(): Promise<void> {
    if (this.isActivelyPlaying()) {
      this.pause();
      return;
    }
    await this.play();
  }

  seekBy(deltaSeconds: number): void {
    this.seekTo(this.currentTimeSecSig() + deltaSeconds);
  }

  seekTo(targetSeconds: number): void {
    if (this.disposed || !this.episodeSig()) return;
    if (!Number.isFinite(targetSeconds)) return;

    const knownDuration = this.durationSecSig();
    const clamped =
      Number.isFinite(knownDuration) && knownDuration > 0
        ? Math.min(knownDuration, Math.max(0, targetSeconds))
        : Math.max(0, targetSeconds);

    const currentStatus = this.statusSig();
    const withinPlayableRange =
      knownDuration <= 0 || clamped < Math.max(0, knownDuration - 0.5);

    if (this.voiceEnded && withinPlayableRange) {
      this.voiceEnded = false;
      if (this.engineModeSig() === "single_mix") {
        this.disposeAmbientPlayer();
      }
      this.currentTimeSecSig.set(clamped);
      this.pendingVoiceSeekSec = clamped > 0 ? clamped : null;
      this.pendingMixSeekSec = clamped > 0 ? clamped : null;

      if (currentStatus === "ambient_tail") {
        void this.play();
        return;
      }
      if (currentStatus === "paused" || currentStatus === "ended") {
        this.statusSig.set("paused");
        this.syncMediaSession("paused");
      }
      return;
    }

    this.currentTimeSecSig.set(clamped);
    if (currentStatus === "ended" && withinPlayableRange) {
      this.pendingVoiceSeekSec = clamped > 0 ? clamped : null;
      this.pendingMixSeekSec = clamped > 0 ? clamped : null;
      this.statusSig.set("paused");
      this.syncMediaSession("paused");
      return;
    }

    if (this.engineModeSig() === "dual") {
      if (this.voicePlayer) {
        if (!this.voiceMetadataLoaded) {
          this.pendingVoiceSeekSec = clamped > 0 ? clamped : null;
        } else {
          this.pendingVoiceSeekSec = null;
        }
        try {
          this.voicePlayer.seek(clamped);
        } catch {
          this.pendingVoiceSeekSec = clamped > 0 ? clamped : null;
        }
      } else {
        this.pendingVoiceSeekSec = clamped > 0 ? clamped : null;
      }
    } else {
      if (this.mixPlayer) {
        if (!this.mixMetadataLoaded) {
          this.pendingMixSeekSec = clamped > 0 ? clamped : null;
        } else {
          this.pendingMixSeekSec = null;
        }
        try {
          this.mixPlayer.seek(clamped);
        } catch {
          this.pendingMixSeekSec = clamped > 0 ? clamped : null;
        }
      } else {
        this.pendingMixSeekSec = clamped > 0 ? clamped : null;
      }
    }
    this.syncMediaSession(this.isActivelyPlaying() ? "playing" : "paused");
  }

  setVoiceVolume(linear: number): void {
    const clamped = clampUnit(linear);
    this.voiceVolumeSig.set(clamped);
    if (this.engineModeSig() === "dual" && this.voicePlayer) {
      const effective = clampUnit(clamped * this.fadeMultiplierSig());
      this.voicePlayer.volume = effective;
      if (this.detectReadOnlyPlayerVolume(this.voicePlayer, effective)) {
        this.degradeToSingleMix("readonly_volume", this.isActivelyPlaying());
      }
    }
  }

  setAmbient(nextAmbient: AmbientId): void {
    if (this.ambientSig() === nextAmbient) return;
    const wasPlaying = this.isActivelyPlaying();
    this.ambientSig.set(nextAmbient);

    // Re-evaluate 60-minute unattended ambient safety timer when sleepTimerMinutes === 0.
    if (this.sleepTimerMinutesSig() === 0) {
      const nextAutoStop = resolveEffectiveAutoStopMs(
        0,
        nextAmbient !== "none",
      );
      if (nextAutoStop === null) {
        this.timerDeadlineMs = null;
        this.pausedRemainingMs = null;
        this.stopTimerTick();
        this.applyFadeMultiplier(1);
        this.sleepRemainingMsSig.set(null);
      } else if (wasPlaying && this.timerDeadlineMs === null) {
        this.timerDeadlineMs = this.now() + nextAutoStop;
        this.sleepRemainingMsSig.set(nextAutoStop);
        this.startTimerTick();
      } else if (!wasPlaying) {
        this.pausedRemainingMs = null;
        this.sleepRemainingMsSig.set(nextAutoStop);
      }
    }

    if (this.engineModeSig() === "single_mix") {
      if (this.voiceEnded) {
        this.disposeAmbientPlayer();
        if (nextAmbient === "none" || this.ambientGainStepSig() === 0) {
          this.finishPlaybackNaturally();
          return;
        }
        if (wasPlaying) {
          void this.play();
        }
        return;
      }
      this.reloadSingleMixStream(
        "環境音を切り替え、混音ストリームを再読み込みしました",
        wasPlaying,
      );
      return;
    }

    // Dual-track mode: hot-swap secondary looping ambient track without interrupting voice!
    this.disposeAmbientPlayer();
    if (nextAmbient === "none") {
      if (this.voiceEnded) {
        this.finishPlaybackNaturally();
      }
      return;
    }

    if (
      wasPlaying &&
      this.ambientVolumeSig() > 0 &&
      isAmbientTrackId(nextAmbient)
    ) {
      const effectiveVol = clampUnit(
        this.ambientVolumeSig() * this.fadeMultiplierSig(),
      );
      this.ambientPlayer = this.createAmbientPlayer(nextAmbient, effectiveVol);
      if (this.detectReadOnlyPlayerVolume(this.ambientPlayer, effectiveVol)) {
        this.degradeToSingleMix("readonly_volume", true);
        return;
      }
      void this.ambientPlayer.play().catch(() => {
        if (!this.disposed && this.engineModeSig() === "dual") {
          this.degradeToSingleMix("dual_conflict", true);
        }
      });
    }
  }

  setAmbientVolume(linear: number): void {
    const clamped = clampUnit(linear);
    const snapped = snapLinearToGainStep(clamped);

    if (this.engineModeSig() === "single_mix") {
      this.setAmbientGainStep(snapped);
      return;
    }

    batch(() => {
      this.ambientVolumeSig.set(clamped);
      this.ambientGainStepSig.set(snapped);
    });

    const ambientId = this.ambientSig();
    if (!isAmbientTrackId(ambientId)) return;

    if (clamped <= 0) {
      this.disposeAmbientPlayer();
      if (this.voiceEnded) {
        this.finishPlaybackNaturally();
      }
      return;
    }

    const effective = clampUnit(clamped * this.fadeMultiplierSig());
    if (this.ambientPlayer) {
      this.ambientPlayer.volume = effective;
      if (this.detectReadOnlyPlayerVolume(this.ambientPlayer, effective)) {
        this.degradeToSingleMix("readonly_volume", this.isActivelyPlaying());
      }
    } else if (this.isActivelyPlaying()) {
      this.ambientPlayer = this.createAmbientPlayer(ambientId, effective);
      if (this.detectReadOnlyPlayerVolume(this.ambientPlayer, effective)) {
        this.degradeToSingleMix("readonly_volume", true);
        return;
      }
      void this.ambientPlayer.play().catch(() => {
        if (!this.disposed && this.engineModeSig() === "dual") {
          this.degradeToSingleMix("dual_conflict", true);
        }
      });
    }
  }

  setAmbientGainStep(step: GainStep): void {
    const prevStep = this.ambientGainStepSig();
    const linear = gainStepToLinear(step);
    batch(() => {
      this.ambientGainStepSig.set(step);
      this.ambientVolumeSig.set(linear);
    });

    if (this.engineModeSig() === "dual") {
      if (step === 0) {
        this.disposeAmbientPlayer();
        if (this.voiceEnded) {
          this.finishPlaybackNaturally();
        }
      } else if (this.ambientPlayer) {
        this.ambientPlayer.volume = clampUnit(
          linear * this.fadeMultiplierSig(),
        );
      } else if (
        this.isActivelyPlaying() &&
        isAmbientTrackId(this.ambientSig())
      ) {
        const amb = this.ambientSig();
        if (isAmbientTrackId(amb)) {
          this.ambientPlayer = this.createAmbientPlayer(
            amb,
            clampUnit(linear * this.fadeMultiplierSig()),
          );
          void this.ambientPlayer.play().catch(() => {
            if (!this.disposed && this.engineModeSig() === "dual") {
              this.degradeToSingleMix("dual_conflict", true);
            }
          });
        }
      }
      return;
    }

    // Single-track `/mix` mode: changing discrete gainStep reloads `/mix` URL.
    if (prevStep === step && this.mixPlayer) {
      return;
    }
    if (this.voiceEnded) {
      if (step === 0) {
        this.finishPlaybackNaturally();
      } else if (this.ambientPlayer) {
        this.ambientPlayer.volume = clampUnit(
          linear * this.fadeMultiplierSig(),
        );
      }
      return;
    }
    if (this.episodeSig()) {
      this.reloadSingleMixStream(
        `環境音段階を ${step}% に変更し、混音ストリームを再読み込みしました`,
        this.isActivelyPlaying(),
      );
    }
  }

  setEngineMode(
    nextMode: PlaybackEngineMode,
    reason: PlaybackFallbackReason = "manual",
  ): void {
    if (this.engineModeSig() === nextMode) return;
    if (nextMode === "single_mix") {
      this.degradeToSingleMix(reason, this.isActivelyPlaying());
      return;
    }

    const wasPlaying = this.isActivelyPlaying();
    const keepPosition = this.currentTimeSecSig();
    const episode = this.episodeSig();
    this.disposeAllPlayers();
    this.pendingVoiceSeekSec = keepPosition > 0 ? keepPosition : null;
    batch(() => {
      this.engineModeSig.set("dual");
      this.fallbackReasonSig.set("none");
      this.reloadNoticeSig.set(null);
    });
    if (wasPlaying && episode) {
      void this.play();
    }
  }

  setSleepTimerMinutes(minutes: SleepTimerMinutes): void {
    this.sleepTimerMinutesSig.set(minutes);
    const effectiveMs = resolveEffectiveAutoStopMs(
      minutes,
      this.ambientSig() !== "none",
    );

    if (effectiveMs === null) {
      this.timerDeadlineMs = null;
      this.pausedRemainingMs = null;
      this.stopTimerTick();
      this.sleepRemainingMsSig.set(null);
      this.applyFadeMultiplier(1);
      return;
    }

    if (this.isActivelyPlaying()) {
      this.timerDeadlineMs = this.now() + effectiveMs;
      this.pausedRemainingMs = null;
      this.sleepRemainingMsSig.set(effectiveMs);
      this.applyFadeMultiplier(
        computeSleepFadeMultiplier(effectiveMs, SLEEP_FADE_WINDOW_MS),
      );
      this.startTimerTick();
    } else {
      this.timerDeadlineMs = null;
      this.pausedRemainingMs = effectiveMs;
      this.sleepRemainingMsSig.set(effectiveMs);
      this.applyFadeMultiplier(1);
    }
  }

  buildExportUrl(): string | null {
    const episode = this.episodeSig();
    if (!episode) return null;
    const query: MixEpisodeQuery = {
      ambient: this.ambientSig(),
      gainStep: this.ambientGainStepSig(),
      download: 1,
    };
    const cached = this.getFreshCachedSignedMixUrl(
      this.buildMixCacheKey(episode.id, query),
    );
    if (cached !== null) {
      return cached;
    }
    return buildMixEpisodeUrl(episode.id, query, this.baseUrl);
  }

  async exportMixMp3(): Promise<ExportMp3Result | null> {
    const episode = this.episodeSig();
    if (!episode) return null;
    const rawUrl = await this.obtainMixUrl(
      episode,
      {
        ambient: this.ambientSig(),
        gainStep: this.ambientGainStepSig(),
        download: 1,
      },
      { forceRefresh: true },
    );
    const url = resolveExternalOpenUrl(rawUrl);
    const result = await this.openExternalUrl(url);
    return {
      url,
      opened: result.opened,
    };
  }

  /** Exposed for deterministic unit tests alongside NSH's manual test clock. */
  evaluateSleepTimerNow(): void {
    if (this.disposed || this.timerDeadlineMs === null) return;
    const remaining = this.timerDeadlineMs - this.now();
    if (remaining <= 0) {
      this.applyFadeMultiplier(0);
      const wasOffGuard = this.sleepTimerMinutesSig() === 0;
      this.stop(
        wasOffGuard
          ? "60分自動保護タイマーにより環境音をやさしくフェードアウト停止しました"
          : "スリープタイマー終了により静かにフェードアウト停止しました",
      );
      return;
    }

    this.sleepRemainingMsSig.set(remaining);
    const nextFade = computeSleepFadeMultiplier(
      remaining,
      SLEEP_FADE_WINDOW_MS,
    );
    this.applyFadeMultiplier(nextFade);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.episodeLoadSeq += 1;
    this.generationCounter += 1;
    this.stopTimerTick();
    this.disposeAllPlayers();
    if (this.hostActionCleanup) {
      try {
        this.hostActionCleanup();
      } catch {}
      this.hostActionCleanup = null;
    }
    this.syncMediaSession("none");
  }

  private switchToSingleMixState(reason: PlaybackFallbackReason): void {
    const keepPosition = this.currentTimeSecSig();
    this.disposeAllPlayers();
    this.pendingVoiceSeekSec = null;
    this.pendingMixSeekSec = keepPosition > 0 ? keepPosition : null;
    const snapped = snapLinearToGainStep(this.ambientVolumeSig());
    batch(() => {
      this.ambientGainStepSig.set(snapped);
      this.ambientVolumeSig.set(gainStepToLinear(snapped));
      this.engineModeSig.set("single_mix");
      this.fallbackReasonSig.set(reason);
      this.reloadNoticeSig.set(
        reason === "readonly_volume"
          ? "端末の音量制限を検出したため、単一トラック混音モード (/mix) に自動切替しました"
          : reason === "dual_conflict"
            ? "2トラック同時再生の競合を検出したため、単一トラック混音モード (/mix) に自動切替しました"
            : "単一トラック混音モード (/mix) に切り替えました",
      );
    });
  }

  private degradeToSingleMix(
    reason: PlaybackFallbackReason,
    resumePlayback: boolean,
  ): void {
    const episode = this.episodeSig();
    this.switchToSingleMixState(reason);
    if (resumePlayback && episode && !this.disposed) {
      void this.play();
    }
  }

  private reloadSingleMixStream(notice: string, resumePlayback: boolean): void {
    const episode = this.episodeSig();
    if (!episode) return;
    const keepPosition = this.currentTimeSecSig();
    this.disposeMixPlayer();
    this.pendingMixSeekSec = keepPosition > 0 ? keepPosition : null;
    this.reloadNoticeSig.set(notice);
    if (resumePlayback) {
      void this.play();
    }
  }

  private armOrResumeAutoStopTimer(): void {
    const hasAmbient = this.ambientSig() !== "none";
    const configuredMs = resolveEffectiveAutoStopMs(
      this.sleepTimerMinutesSig(),
      hasAmbient,
    );
    if (configuredMs === null) {
      this.timerDeadlineMs = null;
      this.pausedRemainingMs = null;
      this.sleepRemainingMsSig.set(null);
      this.applyFadeMultiplier(1);
      this.stopTimerTick();
      return;
    }

    const durationToUse =
      this.pausedRemainingMs !== null && this.pausedRemainingMs > 0
        ? this.pausedRemainingMs
        : this.timerDeadlineMs !== null
          ? Math.max(0, this.timerDeadlineMs - this.now())
          : configuredMs;

    const safeMs = durationToUse > 0 ? durationToUse : configuredMs;
    this.pausedRemainingMs = null;
    this.timerDeadlineMs = this.now() + safeMs;
    this.sleepRemainingMsSig.set(safeMs);
    this.applyFadeMultiplier(
      computeSleepFadeMultiplier(safeMs, SLEEP_FADE_WINDOW_MS),
    );
    this.startTimerTick();
  }

  private startTimerTick(): void {
    if (this.timerHandle !== undefined) return;
    this.timerHandle = setInterval(() => {
      this.evaluateSleepTimerNow();
    }, this.tickIntervalMs);
  }

  private stopTimerTick(): void {
    if (this.timerHandle !== undefined) {
      clearInterval(this.timerHandle);
      this.timerHandle = undefined;
    }
  }

  private applyFadeMultiplier(multiplier: number): void {
    const clamped = clampUnit(multiplier);
    this.fadeMultiplierSig.set(clamped);

    if (this.voicePlayer) {
      try {
        this.voicePlayer.volume = clampUnit(this.voiceVolumeSig() * clamped);
      } catch {}
    }
    if (this.ambientPlayer) {
      const baseAmb =
        this.engineModeSig() === "single_mix"
          ? gainStepToLinear(this.ambientGainStepSig())
          : this.ambientVolumeSig();
      try {
        this.ambientPlayer.volume = clampUnit(baseAmb * clamped);
      } catch {}
    }
    if (this.mixPlayer) {
      try {
        this.mixPlayer.volume = clamped;
      } catch {}
    }
  }

  private isUrlRenewalEligibleError(err: AudioErrorInfo): boolean {
    const code = err.code.toLowerCase();
    if (
      code === "not-allowed" ||
      code === "unavailable" ||
      code === "quota-exceeded"
    ) {
      return false;
    }
    if (
      code === "network" ||
      code === "403" ||
      code === "forbidden" ||
      code === "not-supported" ||
      code === "decode"
    ) {
      return true;
    }
    return /403|forbidden|expired|signature|network/i.test(
      `${err.code} ${err.message}`,
    );
  }

  private canAttemptUrlRenewal(err: AudioErrorInfo): boolean {
    if (this.disposed || this.urlRenewalInFlight) {
      return false;
    }
    if (this.urlRenewalAttempts >= 1) {
      return false;
    }
    const episode = this.episodeSig();
    if (!episode) {
      return false;
    }
    if (!this.isUrlRenewalEligibleError(err)) {
      return false;
    }
    if (this.engineModeSig() === "dual") {
      return this.renewVoiceEpisode !== undefined;
    }
    return (
      this.resolveSignedMixUrl !== undefined ||
      this.renewVoiceEpisode !== undefined
    );
  }

  private markUrlRenewalConfirmedIfProgressed(currentTimeSec: number): void {
    if (this.urlRenewalInFlight || this.urlRenewalBaselineSec === null) {
      return;
    }
    if (currentTimeSec >= this.urlRenewalBaselineSec + 1) {
      this.urlRenewalAttempts = 0;
      this.urlRenewalBaselineSec = null;
    }
  }

  private async attemptOneTimeUrlRenewal(
    triggerError: AudioErrorInfo,
  ): Promise<void> {
    const episode = this.episodeSig();
    if (!episode) return;

    const myLoadSeq = this.episodeLoadSeq;
    this.urlRenewalAttempts += 1;
    this.urlRenewalInFlight = true;
    const resumeSec = this.currentTimeSecSig();
    this.urlRenewalBaselineSec = resumeSec;
    const gen = ++this.generationCounter;

    const rollbackAttemptIfSameEpisode = (): void => {
      if (!this.disposed && myLoadSeq === this.episodeLoadSeq) {
        this.urlRenewalAttempts = Math.max(0, this.urlRenewalAttempts - 1);
      }
    };

    batch(() => {
      this.bufferingSig.set(true);
      this.errorMessageSig.set(null);
      this.statusNoticeSig.set(
        "署名付きURLを再取得し、元の位置から再生を再開しています...",
      );
      this.statusSig.set("loading");
    });

    if (this.engineModeSig() === "dual") {
      this.disposeVoicePlayer();
      try {
        const refreshed = await this.renewVoiceEpisode!(episode.id);
        if (
          this.disposed ||
          myLoadSeq !== this.episodeLoadSeq ||
          gen !== this.generationCounter
        ) {
          rollbackAttemptIfSameEpisode();
          return;
        }
        this.episodeSig.set(refreshed);
        this.onEpisodeRenewed?.(refreshed);

        this.pendingVoiceSeekSec = resumeSec > 0 ? resumeSec : null;
        const targetVoiceVol = clampUnit(
          this.voiceVolumeSig() * this.fadeMultiplierSig(),
        );
        this.voicePlayer = this.createVoicePlayer(refreshed, targetVoiceVol);
        if (resumeSec > 0) {
          try {
            this.voicePlayer.seek(resumeSec);
          } catch {}
        }
        await this.voicePlayer.play();
        if (
          this.disposed ||
          myLoadSeq !== this.episodeLoadSeq ||
          gen !== this.generationCounter
        ) {
          return;
        }
        batch(() => {
          this.bufferingSig.set(false);
          this.statusNoticeSig.set(
            "音声URLを自動更新し、元の位置から再生を再開しました",
          );
          this.statusSig.set("playing");
        });
        this.syncMediaSession("playing");
      } catch {
        if (
          !this.disposed &&
          myLoadSeq === this.episodeLoadSeq &&
          gen === this.generationCounter
        ) {
          this.handlePlayerError(triggerError);
        }
      } finally {
        if (myLoadSeq === this.episodeLoadSeq) {
          this.urlRenewalInFlight = false;
        }
      }
      return;
    }

    // `single_mix` mode renewal
    this.disposeMixPlayer();
    const mixQuery: MixEpisodeQuery = {
      ambient: this.ambientSig(),
      gainStep: this.ambientGainStepSig(),
      download: 0,
    };
    this.signedMixUrlCache.delete(this.buildMixCacheKey(episode.id, mixQuery));

    try {
      let freshSrc: string;
      let targetEpisode = episode;
      if (this.resolveSignedMixUrl !== undefined) {
        freshSrc = await this.obtainMixUrl(episode, mixQuery, {
          forceRefresh: true,
        });
      } else {
        const refreshed = await this.renewVoiceEpisode!(episode.id);
        if (
          this.disposed ||
          myLoadSeq !== this.episodeLoadSeq ||
          gen !== this.generationCounter
        ) {
          rollbackAttemptIfSameEpisode();
          return;
        }
        targetEpisode = refreshed;
        this.episodeSig.set(refreshed);
        this.onEpisodeRenewed?.(refreshed);
        freshSrc = buildMixEpisodeUrl(refreshed.id, mixQuery, this.baseUrl);
      }

      if (
        this.disposed ||
        myLoadSeq !== this.episodeLoadSeq ||
        gen !== this.generationCounter
      ) {
        rollbackAttemptIfSameEpisode();
        return;
      }

      this.pendingMixSeekSec = resumeSec > 0 ? resumeSec : null;
      const mixVol = clampUnit(this.fadeMultiplierSig());
      this.mixPlayer = this.createMixPlayer(targetEpisode, mixVol, freshSrc);
      if (resumeSec > 0) {
        try {
          this.mixPlayer.seek(resumeSec);
        } catch {}
      }
      await this.mixPlayer.play();
      if (
        this.disposed ||
        myLoadSeq !== this.episodeLoadSeq ||
        gen !== this.generationCounter
      ) {
        return;
      }
      batch(() => {
        this.bufferingSig.set(false);
        this.statusNoticeSig.set(
          "混音URLを自動更新し、元の位置から再生を再開しました",
        );
        this.statusSig.set("playing");
      });
      this.syncMediaSession("playing");
    } catch {
      if (
        !this.disposed &&
        myLoadSeq === this.episodeLoadSeq &&
        gen === this.generationCounter
      ) {
        this.handlePlayerError(triggerError);
      }
    } finally {
      if (myLoadSeq === this.episodeLoadSeq) {
        this.urlRenewalInFlight = false;
      }
    }
  }

  private handlePrimaryTrackError(err: AudioErrorInfo): void {
    if (this.canAttemptUrlRenewal(err)) {
      void this.attemptOneTimeUrlRenewal(err);
      return;
    }
    if (
      this.ambientPlayer &&
      this.engineModeSig() === "dual" &&
      !this.isUrlRenewalEligibleError(err)
    ) {
      this.degradeToSingleMix("dual_conflict", this.isActivelyPlaying());
      return;
    }
    this.handlePlayerError(err);
  }

  private createVoicePlayer(
    episode: EpisodeSummary,
    initialVolume: number,
  ): AudioPlayerLike {
    this.voiceMetadataLoaded = false;
    const src = buildVoiceAudioUrl(episode, this.baseUrl);
    const player = this.createAudioPlayer(src, {
      volume: initialVolume,
      loop: false,
    });
    const cleanups: (() => void)[] = [];

    cleanups.push(
      player.on("load", (info) => {
        if (this.voicePlayer !== player) return;
        this.voiceMetadataLoaded = true;
        if (Number.isFinite(info.duration) && info.duration > 0) {
          this.durationSecSig.set(info.duration);
        }
        const pendingSeek = this.pendingVoiceSeekSec;
        this.pendingVoiceSeekSec = null;
        const resumeAt = pendingSeek ?? this.currentTimeSecSig();
        if (resumeAt > 0) {
          if (Math.abs(player.currentTime - resumeAt) > 0.5) {
            try {
              player.seek(resumeAt);
            } catch {}
          }
          this.currentTimeSecSig.set(resumeAt);
        }
      }),
    );

    cleanups.push(
      player.on("progress", (prog) => {
        if (this.voicePlayer !== player) return;
        if (
          this.pendingVoiceSeekSec !== null &&
          this.pendingVoiceSeekSec > 0 &&
          prog.currentTime < 0.5 &&
          Math.abs(prog.currentTime - this.pendingVoiceSeekSec) > 0.5
        ) {
          return;
        }
        if (Number.isFinite(prog.currentTime) && prog.currentTime >= 0) {
          this.currentTimeSecSig.set(prog.currentTime);
          this.markUrlRenewalConfirmedIfProgressed(prog.currentTime);
        }
        if (Number.isFinite(prog.duration) && prog.duration > 0) {
          this.durationSecSig.set(prog.duration);
        }
        this.syncMediaSession(this.isActivelyPlaying() ? "playing" : "paused");
      }),
    );

    cleanups.push(
      player.on("buffer", (buf) => {
        if (this.voicePlayer !== player) return;
        this.bufferingSig.set(buf.buffering);
      }),
    );

    cleanups.push(
      player.on("end", () => {
        if (this.voicePlayer !== player) return;
        this.handleVoiceTrackEnded();
      }),
    );

    cleanups.push(
      player.on("error", (err) => {
        if (this.voicePlayer !== player) return;
        this.handlePrimaryTrackError(err);
      }),
    );

    this.voicePlayerCleanups = cleanups;
    return player;
  }

  private createAmbientPlayer(
    ambientId: Exclude<AmbientId, "none">,
    initialVolume: number,
    options?: { readonly gracefulAutoStart?: () => boolean },
  ): AudioPlayerLike {
    const src = buildAmbientAudioUrl(ambientId, this.baseUrl);
    const player = this.createAudioPlayer(src, {
      volume: initialVolume,
      loop: true,
    });
    const cleanups: (() => void)[] = [];

    cleanups.push(
      player.on("error", (err) => {
        if (this.ambientPlayer !== player) return;
        if (options?.gracefulAutoStart?.()) {
          this.disposeAmbientPlayer();
          this.finishPlaybackNaturally();
          return;
        }
        if (this.engineModeSig() === "dual" && !this.voiceEnded) {
          this.degradeToSingleMix("dual_conflict", this.isActivelyPlaying());
          return;
        }
        this.handlePlayerError(err);
      }),
    );

    this.ambientPlayerCleanups = cleanups;
    return player;
  }

  private createMixPlayer(
    episode: EpisodeSummary,
    initialVolume: number,
    explicitSrc?: string,
  ): AudioPlayerLike {
    this.mixMetadataLoaded = false;
    const src =
      explicitSrc ??
      buildMixEpisodeUrl(
        episode.id,
        {
          ambient: this.ambientSig(),
          gainStep: this.ambientGainStepSig(),
          download: 0,
        },
        this.baseUrl,
      );
    const player = this.createAudioPlayer(src, {
      volume: initialVolume,
      loop: false,
    });
    const cleanups: (() => void)[] = [];

    cleanups.push(
      player.on("load", (info) => {
        if (this.mixPlayer !== player) return;
        this.mixMetadataLoaded = true;
        if (Number.isFinite(info.duration) && info.duration > 0) {
          this.durationSecSig.set(info.duration);
        }
        if (this.pendingMixSeekSec !== null && this.pendingMixSeekSec > 0) {
          const target = this.pendingMixSeekSec;
          this.pendingMixSeekSec = null;
          try {
            player.seek(target);
          } catch {}
          this.currentTimeSecSig.set(target);
        }
      }),
    );

    cleanups.push(
      player.on("progress", (prog) => {
        if (this.mixPlayer !== player) return;
        if (
          this.pendingMixSeekSec !== null &&
          this.pendingMixSeekSec > 0 &&
          prog.currentTime < 0.5 &&
          Math.abs(prog.currentTime - this.pendingMixSeekSec) > 0.5
        ) {
          return;
        }
        if (Number.isFinite(prog.currentTime) && prog.currentTime >= 0) {
          this.currentTimeSecSig.set(prog.currentTime);
          this.markUrlRenewalConfirmedIfProgressed(prog.currentTime);
        }
        if (Number.isFinite(prog.duration) && prog.duration > 0) {
          this.durationSecSig.set(prog.duration);
        }
        this.syncMediaSession(this.isActivelyPlaying() ? "playing" : "paused");
      }),
    );

    cleanups.push(
      player.on("buffer", (buf) => {
        if (this.mixPlayer !== player) return;
        this.bufferingSig.set(buf.buffering);
      }),
    );

    cleanups.push(
      player.on("end", () => {
        if (this.mixPlayer !== player) return;
        this.handleVoiceTrackEnded();
      }),
    );

    cleanups.push(
      player.on("error", (err) => {
        if (this.mixPlayer !== player) return;
        this.handlePrimaryTrackError(err);
      }),
    );

    this.mixPlayerCleanups = cleanups;
    return player;
  }

  private handleVoiceTrackEnded(): void {
    this.voiceEnded = true;
    const dur = this.durationSecSig();
    if (Number.isFinite(dur) && dur > 0) {
      this.currentTimeSecSig.set(dur);
    }

    const remainingMs =
      this.timerDeadlineMs !== null
        ? Math.max(0, this.timerDeadlineMs - this.now())
        : resolveEffectiveAutoStopMs(
            this.sleepTimerMinutesSig(),
            this.ambientSig() !== "none",
          );

    const effectiveAmbientGain =
      this.engineModeSig() === "single_mix"
        ? gainStepToLinear(this.ambientGainStepSig())
        : this.ambientVolumeSig();

    const keepAmbient = shouldContinueAmbientAfterVoiceEnd({
      ambient: this.ambientSig(),
      ambientVolumeLinear: effectiveAmbientGain,
      remainingAutoStopMs: remainingMs,
    });

    this.disposeVoicePlayer();
    this.disposeMixPlayer();

    if (
      !keepAmbient ||
      (this.engineModeSig() === "single_mix" &&
        this.isVolumeReadOnlyWithoutGainBridge())
    ) {
      this.finishPlaybackNaturally();
      return;
    }

    // Continue ambient bed until sleep timer or 60-minute safety cap expires!
    this.statusSig.set("ambient_tail");
    this.statusNoticeSig.set(
      this.sleepTimerMinutesSig() > 0
        ? "声の再生が完了しました · スリープタイマー終了まで環境音を継続します"
        : "声の再生が完了しました · 環境音を最大60分まで穏やかに継続します",
    );

    const amb = this.ambientSig();
    if (!this.ambientPlayer && isAmbientTrackId(amb)) {
      const vol = clampUnit(effectiveAmbientGain * this.fadeMultiplierSig());
      let autoStartingInSingleMix = this.engineModeSig() === "single_mix";
      const createdPlayer = this.createAmbientPlayer(amb, vol, {
        gracefulAutoStart: () => autoStartingInSingleMix,
      });
      this.ambientPlayer = createdPlayer;
      void createdPlayer.play().then(
        () => {
          autoStartingInSingleMix = false;
        },
        (err) => {
          if (this.disposed) return;
          if (autoStartingInSingleMix) {
            autoStartingInSingleMix = false;
            if (this.ambientPlayer === createdPlayer) {
              this.disposeAmbientPlayer();
              this.finishPlaybackNaturally();
            }
            return;
          }
          this.handleFatalPlayRejection(err);
        },
      );
    }
    this.syncMediaSession("playing");
  }

  private finishPlaybackNaturally(): void {
    this.stopTimerTick();
    this.disposeAllPlayers();
    this.timerDeadlineMs = null;
    this.pausedRemainingMs = null;
    batch(() => {
      this.fadeMultiplierSig.set(1);
      this.bufferingSig.set(false);
      this.sleepRemainingMsSig.set(
        resolveEffectiveAutoStopMs(
          this.sleepTimerMinutesSig(),
          this.ambientSig() !== "none",
        ),
      );
      this.statusNoticeSig.set(null);
      this.errorMessageSig.set(null);
      this.statusSig.set("ended");
    });
    this.syncMediaSession("none");
  }

  private handlePlayerError(err: AudioErrorInfo): void {
    this.generationCounter += 1;
    this.stopTimerTick();
    this.disposeAllPlayers();
    this.timerDeadlineMs = null;
    this.pausedRemainingMs = null;
    this.pendingVoiceSeekSec = null;
    this.pendingMixSeekSec = null;
    const label =
      err.code === "not-allowed"
        ? "再生開始には画面上の再生ボタンを押してください (not-allowed)"
        : err.code === "network"
          ? "音声ストリームの取得に失敗しました。サーバー接続をご確認ください"
          : `音声再生エラー (${err.code}): ${err.message}`;
    batch(() => {
      this.bufferingSig.set(false);
      this.fadeMultiplierSig.set(1);
      this.statusNoticeSig.set(null);
      this.errorMessageSig.set(label);
      this.statusSig.set("error");
    });
    this.syncMediaSession("paused");
  }

  private normalizePlayRejection(reason: unknown): AudioErrorInfo {
    if (isRecord(reason) && typeof reason.code === "string") {
      return {
        code: reason.code,
        message: typeof reason.message === "string" ? reason.message : "",
      };
    }
    const msg =
      reason instanceof Error
        ? reason.message
        : String(reason ?? "playback failed");
    const isNotAllowed = /not-allowed|NotAllowedError/i.test(msg);
    return {
      code: isNotAllowed ? "not-allowed" : "failed",
      message: msg,
    };
  }

  private handleFatalPlayRejection(reason: unknown): void {
    this.handlePlayerError(this.normalizePlayRejection(reason));
  }

  private syncMediaSession(
    playbackState: "playing" | "paused" | "none",
  ): void {
    try {
      if (!this.hostBridge.available()) return;
      const ep = this.episodeSig();
      if (!ep || playbackState === "none") {
        this.hostBridge.post("yoshi.audio.mediaSession", {
          active: false,
          playbackState: "none",
        });
        return;
      }
      const presetTitle = PRESET_MAP[ep.presetId]?.titleJa ?? ep.presetId;
      const voiceLabel =
        ep.voiceDisplayName ??
        (isVoiceId(ep.voice) ? VOICE_MAP[ep.voice].name : ep.voice);
      this.hostBridge.post("yoshi.audio.mediaSession", {
        active: true,
        title: ep.title,
        subtitle: `${presetTitle} · ${voiceLabel}`,
        album: "yoshiyoshi · よしよし",
        playbackState,
        positionSec: this.currentTimeSecSig(),
        durationSec: this.durationSecSig(),
      });
    } catch {
      // Optional Web MediaSession sync must never throw on native hosts.
    }
  }

  private disposeVoicePlayer(): void {
    this.voiceMetadataLoaded = false;
    for (const fn of this.voicePlayerCleanups) {
      try {
        fn();
      } catch {}
    }
    this.voicePlayerCleanups = [];
    if (this.voicePlayer) {
      try {
        this.voicePlayer.pause();
        this.voicePlayer.dispose();
      } catch {}
      this.voicePlayer = null;
    }
  }

  private disposeAmbientPlayer(): void {
    for (const fn of this.ambientPlayerCleanups) {
      try {
        fn();
      } catch {}
    }
    this.ambientPlayerCleanups = [];
    if (this.ambientPlayer) {
      try {
        this.ambientPlayer.pause();
        this.ambientPlayer.dispose();
      } catch {}
      this.ambientPlayer = null;
    }
  }

  private disposeMixPlayer(): void {
    this.mixMetadataLoaded = false;
    for (const fn of this.mixPlayerCleanups) {
      try {
        fn();
      } catch {}
    }
    this.mixPlayerCleanups = [];
    if (this.mixPlayer) {
      try {
        this.mixPlayer.pause();
        this.mixPlayer.dispose();
      } catch {}
      this.mixPlayer = null;
    }
  }

  private disposeAllPlayers(): void {
    this.disposeVoicePlayer();
    this.disposeAmbientPlayer();
    this.disposeMixPlayer();
  }
}
