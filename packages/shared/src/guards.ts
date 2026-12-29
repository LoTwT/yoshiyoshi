import {
  AMBIENT_IDS,
  AMBIENT_TRACK_IDS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  EPISODE_STATUSES,
  EPISODE_VISIBILITIES,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESET_IDS,
  SLEEP_TIMER_OPTIONS,
  VOICE_IDS,
  type AmbientId,
  type AmbientTrackId,
  type DurationTier,
  type EpisodeStatus,
  type EpisodeVisibility,
  type GainStep,
  type PlaybackMode,
  type PresetId,
  type SleepTimerMinutes,
  type VoiceId,
} from "./presets.ts";
import type {
  CreateEpisodeRequest,
  HealthResponse,
  PresetsResponse,
} from "./types.ts";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function includesLiteral<const T extends readonly unknown[]>(
  list: T,
  value: unknown,
): value is T[number] {
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === value) {
      return true;
    }
  }
  return false;
}

export function isPresetId(value: unknown): value is PresetId {
  return includesLiteral(PRESET_IDS, value);
}

export function isVoiceId(value: unknown): value is VoiceId {
  return includesLiteral(VOICE_IDS, value);
}

export function isAmbientTrackId(value: unknown): value is AmbientTrackId {
  return includesLiteral(AMBIENT_TRACK_IDS, value);
}

export function isAmbientId(value: unknown): value is AmbientId {
  return includesLiteral(AMBIENT_IDS, value);
}

export function isGainStep(value: unknown): value is GainStep {
  return includesLiteral(GAIN_STEPS, value);
}

export function isDurationTier(value: unknown): value is DurationTier {
  return includesLiteral(DURATION_TIERS, value);
}

export function isPlaybackMode(value: unknown): value is PlaybackMode {
  return includesLiteral(PLAYBACK_MODES, value);
}

export function isSleepTimerMinutes(value: unknown): value is SleepTimerMinutes {
  return includesLiteral(SLEEP_TIMER_OPTIONS, value);
}

export function isEpisodeVisibility(value: unknown): value is EpisodeVisibility {
  return includesLiteral(EPISODE_VISIBILITIES, value);
}

export function isEpisodeStatus(value: unknown): value is EpisodeStatus {
  return includesLiteral(EPISODE_STATUSES, value);
}

export function isTerminalEpisodeStatus(status: EpisodeStatus): boolean {
  return status === "ready" || status === "failed";
}

export function gainStepToLinear(step: GainStep): number {
  return step / 100;
}

export function parseGainStepParam(
  raw: string | number | null | undefined,
): GainStep | null {
  if (typeof raw === "number") {
    return isGainStep(raw) ? raw : null;
  }
  if (typeof raw === "string" && /^(0|20|40|60|80)$/.test(raw)) {
    const parsed = Number(raw);
    return isGainStep(parsed) ? parsed : null;
  }
  return null;
}

export const MAX_CUSTOM_HINT_CHARS = 120;

export function validateCreateEpisodeRequest(
  input: unknown,
): ValidationResult<CreateEpisodeRequest> {
  if (!isRecord(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  if (!isPresetId(input.presetId)) {
    return { ok: false, error: "Invalid presetId" };
  }
  if (!isVoiceId(input.voice)) {
    return { ok: false, error: "Invalid voice" };
  }
  if (!isDurationTier(input.durationTargetMin)) {
    return { ok: false, error: "Invalid durationTargetMin" };
  }
  if (input.playbackMode !== undefined && !isPlaybackMode(input.playbackMode)) {
    return { ok: false, error: "Invalid playbackMode" };
  }
  if (input.ambient !== undefined && !isAmbientId(input.ambient)) {
    return { ok: false, error: "Invalid ambient" };
  }
  if (input.gainStep !== undefined && !isGainStep(input.gainStep)) {
    return { ok: false, error: "Invalid gainStep" };
  }
  let customHint: string | undefined;
  if (input.customHint !== undefined) {
    if (typeof input.customHint !== "string") {
      return { ok: false, error: "customHint must be a string" };
    }
    const trimmed = input.customHint.trim();
    if (trimmed.length > MAX_CUSTOM_HINT_CHARS) {
      return {
        ok: false,
        error: `customHint must be at most ${MAX_CUSTOM_HINT_CHARS} characters`,
      };
    }
    if (trimmed.length > 0) {
      customHint = trimmed;
    }
  }

  return {
    ok: true,
    value: {
      presetId: input.presetId,
      voice: input.voice,
      durationTargetMin: input.durationTargetMin,
      ...(input.playbackMode !== undefined
        ? { playbackMode: input.playbackMode }
        : {}),
      ...(input.ambient !== undefined ? { ambient: input.ambient } : {}),
      ...(input.gainStep !== undefined ? { gainStep: input.gainStep } : {}),
      ...(customHint !== undefined ? { customHint } : {}),
    },
  };
}

export function isHealthResponse(value: unknown): value is HealthResponse {
  if (!isRecord(value)) return false;
  if (typeof value.ok !== "boolean") return false;
  if (value.service !== "yoshiyoshi-server") return false;
  if (typeof value.version !== "string") return false;
  if (typeof value.timestamp !== "string") return false;
  if (!isRecord(value.capabilities)) return false;
  const { ffmpeg, geminiApiKeyConfigured } = value.capabilities;
  if (typeof geminiApiKeyConfigured !== "boolean") return false;
  if (!isRecord(ffmpeg)) return false;
  if (typeof ffmpeg.available !== "boolean") return false;
  if (ffmpeg.version !== null && typeof ffmpeg.version !== "string") {
    return false;
  }
  return true;
}

export function isPresetsResponse(value: unknown): value is PresetsResponse {
  if (!isRecord(value)) return false;
  if (value.locale !== DEFAULT_LOCALE) return false;
  if (!Array.isArray(value.presets) || value.presets.length !== PRESET_IDS.length) {
    return false;
  }
  if (!Array.isArray(value.voices) || value.voices.length !== VOICE_IDS.length) {
    return false;
  }
  if (!Array.isArray(value.ambients) || value.ambients.length !== AMBIENT_IDS.length) {
    return false;
  }
  if (
    !Array.isArray(value.gainSteps) ||
    !value.gainSteps.every((step) => isGainStep(step))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.durationTiers) ||
    !value.durationTiers.every((tier) => isDurationTier(tier))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.playbackModes) ||
    !value.playbackModes.every((mode) => isPlaybackMode(mode))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.sleepTimerOptions) ||
    !value.sleepTimerOptions.every((opt) => isSleepTimerMinutes(opt))
  ) {
    return false;
  }
  return true;
}
