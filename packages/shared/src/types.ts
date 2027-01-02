import type {
  AmbientId,
  AmbientMeta,
  AnyVoiceId,
  AuthMode,
  AuthRole,
  DEFAULT_LOCALE,
  DesignedVoiceId,
  DurationTier,
  EpisodeStatus,
  EpisodeVisibility,
  GainStep,
  PlaybackMode,
  PresetId,
  PresetMeta,
  SleepTimerMinutes,
  TriggerId,
  TriggerIntensity,
  TriggerMeta,
  VoiceMeta,
} from "./presets.ts";

export interface FfmpegHealthInfo {
  readonly available: boolean;
  readonly version: string | null;
}

export interface HealthResponse {
  readonly ok: boolean;
  readonly service: "yoshiyoshi-server";
  readonly version: string;
  readonly timestamp: string;
  readonly capabilities: {
    readonly ffmpeg: FfmpegHealthInfo;
    readonly geminiApiKeyConfigured: boolean;
  };
}

export interface PresetsResponse {
  readonly locale: typeof DEFAULT_LOCALE;
  readonly presets: readonly PresetMeta[];
  readonly voices: readonly VoiceMeta[];
  readonly ambients: readonly AmbientMeta[];
  readonly triggers?: readonly TriggerMeta[];
  readonly triggerIntensities?: readonly TriggerIntensity[];
  readonly gainSteps: readonly GainStep[];
  readonly durationTiers: readonly DurationTier[];
  readonly playbackModes: readonly PlaybackMode[];
  readonly sleepTimerOptions: readonly SleepTimerMinutes[];
}

export interface TriggerCue {
  readonly triggerId: TriggerId;
  readonly offsetMs: number;
  readonly panStart: number;
  readonly panEnd: number;
  readonly gainDb: number;
}

export interface ScriptSegment {
  readonly index: number;
  readonly text: string;
  readonly pauseAfterMs: number;
  readonly panStart: number;
  readonly panEnd: number;
  readonly triggers?: readonly TriggerCue[];
}

export interface CreateEpisodeRequest {
  readonly presetId: PresetId;
  readonly voice: AnyVoiceId;
  readonly durationTargetMin: DurationTier;
  readonly playbackMode?: PlaybackMode;
  readonly ambient?: AmbientId;
  readonly gainStep?: GainStep;
  readonly triggerIntensity?: TriggerIntensity;
  readonly customHint?: string;
}

export interface EpisodeSummary {
  readonly id: string;
  readonly visibility: EpisodeVisibility;
  readonly title: string;
  readonly presetId: PresetId;
  readonly voice: AnyVoiceId;
  readonly voiceDisplayName?: string;
  readonly durationTargetMin: DurationTier;
  readonly durationActualSec: number | null;
  readonly triggerIntensity?: TriggerIntensity;
  readonly status: EpisodeStatus;
  readonly progressDone: number;
  readonly progressTotal: number;
  readonly errorCode: string | null;
  readonly audioUrl: string | null;
  readonly isFavorite?: boolean;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface EpisodeDetail extends EpisodeSummary {
  readonly segments: readonly ScriptSegment[] | null;
  readonly canRegenerateSegments?: boolean;
}

export interface RegenerateSegmentRequest {
  readonly text?: string;
  readonly pan?: number;
  readonly pauseAfterMs?: number;
}

export interface RegenerateSegmentResponse {
  readonly episode: EpisodeDetail;
  readonly regeneratedIndex: number;
  readonly audioVersion: string;
}

export interface CustomVoiceSummary {
  readonly id: DesignedVoiceId;
  readonly displayName: string;
  readonly prompt: string;
  readonly language: string;
  readonly sampleUrl: string;
  readonly sampleDurationSec?: number;
  readonly createdAt: string;
  readonly expiresAt?: string;
}

export interface CustomVoiceLimits {
  readonly perUserMax: number;
  readonly used: number;
  readonly remaining: number;
}

export interface ListCustomVoicesResponse {
  readonly voices: readonly CustomVoiceSummary[];
  readonly limits: CustomVoiceLimits;
}

export interface CreateCustomVoiceRequest {
  readonly displayName: string;
  readonly prompt: string;
  readonly language?: string;
}

export interface CreateCustomVoiceResponse {
  readonly voice: CustomVoiceSummary;
  readonly limits: CustomVoiceLimits;
}

export interface ListEpisodesResponse {
  readonly episodes: readonly EpisodeSummary[];
}

export interface MixEpisodeQuery {
  readonly ambient: AmbientId;
  readonly gainStep: GainStep;
  readonly download?: 0 | 1;
}

export interface MixUrlResponse {
  readonly url: string;
  readonly expiresAt: string | null;
}

export interface PatchEpisodeRequest {
  readonly isFavorite?: boolean;
  readonly title?: string;
}

export interface QuotaSnapshot {
  readonly dayBucket: string;
  readonly timezone: string;
  readonly dailyLimitMinutes: number;
  readonly usedMinutes: number;
  readonly remainingMinutes: number;
}

export interface AuthMeResponse {
  readonly authenticated: boolean;
  readonly authMode: AuthMode;
  readonly role: AuthRole;
  readonly ownerId: string | null;
  readonly label: string | null;
  readonly quota: QuotaSnapshot | null;
  readonly byokEnabled?: boolean;
  readonly privateEpisodeCount?: number;
  readonly maxPrivateEpisodesPerUser?: number;
}

export interface ApiErrorResponse {
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}
