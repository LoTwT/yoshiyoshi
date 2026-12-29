import type {
  AmbientId,
  AmbientMeta,
  DEFAULT_LOCALE,
  DurationTier,
  EpisodeStatus,
  EpisodeVisibility,
  GainStep,
  PlaybackMode,
  PresetId,
  PresetMeta,
  SleepTimerMinutes,
  VoiceId,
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
  readonly gainSteps: readonly GainStep[];
  readonly durationTiers: readonly DurationTier[];
  readonly playbackModes: readonly PlaybackMode[];
  readonly sleepTimerOptions: readonly SleepTimerMinutes[];
}

export interface ScriptSegment {
  readonly index: number;
  readonly text: string;
  readonly pauseAfterMs: number;
  readonly panStart: number;
  readonly panEnd: number;
}

export interface CreateEpisodeRequest {
  readonly presetId: PresetId;
  readonly voice: VoiceId;
  readonly durationTargetMin: DurationTier;
  readonly playbackMode?: PlaybackMode;
  readonly ambient?: AmbientId;
  readonly gainStep?: GainStep;
  readonly customHint?: string;
}

export interface EpisodeSummary {
  readonly id: string;
  readonly visibility: EpisodeVisibility;
  readonly title: string;
  readonly presetId: PresetId;
  readonly voice: VoiceId;
  readonly durationTargetMin: DurationTier;
  readonly durationActualSec: number | null;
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
}

export interface ListEpisodesResponse {
  readonly episodes: readonly EpisodeSummary[];
}

export interface MixEpisodeQuery {
  readonly ambient: AmbientId;
  readonly gainStep: GainStep;
  readonly download?: 0 | 1;
}

export interface ApiErrorResponse {
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}
