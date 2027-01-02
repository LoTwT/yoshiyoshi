import {
  ALLOWED_INLINE_TAGS,
  AMBIENT_IDS,
  AMBIENT_TRACK_IDS,
  AUTH_MODES,
  AUTH_ROLES,
  BINAURAL_PAN_BOUNDS,
  BYOK_API_KEY_MAX_CHARS,
  BYOK_API_KEY_MIN_CHARS,
  CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS,
  CUSTOM_VOICE_PROMPT_MAX_CHARS,
  DEFAULT_LOCALE,
  DESIGNED_VOICE_ID_PATTERN,
  DURATION_TIERS,
  EPISODE_STATUSES,
  EPISODE_VISIBILITIES,
  GAIN_STEPS,
  MAX_TRIGGER_OFFSET_MS,
  PLAYBACK_MODES,
  PRESET_IDS,
  REGENERATE_SEGMENT_PAUSE_MAX_MS,
  REGENERATE_SEGMENT_PAUSE_MIN_MS,
  REGENERATE_SEGMENT_TEXT_MAX_CHARS,
  REGENERATE_SEGMENT_TEXT_MIN_CHARS,
  SLEEP_TIMER_OPTIONS,
  TRIGGER_GAIN_DB_BOUNDS,
  TRIGGER_IDS,
  TRIGGER_INTENSITIES,
  VOICE_IDS,
  type AllowedInlineTag,
  type AmbientId,
  type AmbientMeta,
  type AmbientTrackId,
  type AnyVoiceId,
  type AuthMode,
  type AuthRole,
  type DesignedVoiceId,
  type DurationTier,
  type EpisodeStatus,
  type EpisodeVisibility,
  type GainStep,
  type PlaybackMode,
  type PresetId,
  type PresetMeta,
  type SleepTimerMinutes,
  type TriggerId,
  type TriggerIntensity,
  type TriggerMeta,
  type VoiceId,
  type VoiceMeta,
} from "./presets.ts";
import type {
  AuthMeResponse,
  CreateCustomVoiceRequest,
  CreateCustomVoiceResponse,
  CreateEpisodeRequest,
  CustomVoiceLimits,
  CustomVoiceSummary,
  EpisodeDetail,
  EpisodeSummary,
  HealthResponse,
  ListCustomVoicesResponse,
  MixUrlResponse,
  PatchEpisodeRequest,
  PresetsResponse,
  QuotaSnapshot,
  RegenerateSegmentRequest,
  RegenerateSegmentResponse,
  ScriptSegment,
  TriggerCue,
} from "./types.ts";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNumberPair(value: unknown): value is readonly [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isFiniteNumber(value[0]) &&
    isFiniteNumber(value[1]) &&
    value[0] <= value[1]
  );
}

function hasUniqueIds<T extends { readonly id: string }>(
  items: readonly T[],
): boolean {
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (items[i]!.id === items[j]!.id) {
        return false;
      }
    }
  }
  return true;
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

export function isDesignedVoiceId(value: unknown): value is DesignedVoiceId {
  return typeof value === "string" && DESIGNED_VOICE_ID_PATTERN.test(value);
}

export function isAnyVoiceId(value: unknown): value is AnyVoiceId {
  return isVoiceId(value) || isDesignedVoiceId(value);
}

export function isAmbientTrackId(value: unknown): value is AmbientTrackId {
  return includesLiteral(AMBIENT_TRACK_IDS, value);
}

export function isAmbientId(value: unknown): value is AmbientId {
  return includesLiteral(AMBIENT_IDS, value);
}

export function isTriggerId(value: unknown): value is TriggerId {
  return includesLiteral(TRIGGER_IDS, value);
}

export function isTriggerIntensity(value: unknown): value is TriggerIntensity {
  return includesLiteral(TRIGGER_INTENSITIES, value);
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

export function isAuthMode(value: unknown): value is AuthMode {
  return includesLiteral(AUTH_MODES, value);
}

export function isAuthRole(value: unknown): value is AuthRole {
  return includesLiteral(AUTH_ROLES, value);
}

export function isEpisodeStatus(value: unknown): value is EpisodeStatus {
  return includesLiteral(EPISODE_STATUSES, value);
}

export function isAllowedInlineTag(value: unknown): value is AllowedInlineTag {
  return includesLiteral(ALLOWED_INLINE_TAGS, value);
}

export function isTerminalEpisodeStatus(status: EpisodeStatus): boolean {
  return status === "ready" || status === "failed";
}

export function isPresetMeta(value: unknown): value is PresetMeta {
  if (!isRecord(value)) return false;
  if (!isPresetId(value.id)) return false;
  if (!isNonEmptyString(value.titleJa)) return false;
  if (!isNonEmptyString(value.labelZh)) return false;
  if (!isNonEmptyString(value.descriptionJa)) return false;
  if (!isVoiceId(value.defaultVoice)) return false;
  if (!isAmbientId(value.defaultAmbient)) return false;
  if (!isNonEmptyString(value.lockedStyle)) return false;
  if (!isFiniteNumber(value.pauseMinMs) || value.pauseMinMs < 0) return false;
  if (!isFiniteNumber(value.pauseMaxMs) || value.pauseMaxMs < value.pauseMinMs) {
    return false;
  }
  if (!isNumberPair(value.panBounds)) return false;
  if (
    !isFiniteNumber(value.crossEarPanDeltaThreshold) ||
    value.crossEarPanDeltaThreshold <= 0
  ) {
    return false;
  }
  if (
    !isFiniteNumber(value.crossEarMinPauseMs) ||
    value.crossEarMinPauseMs < 0
  ) {
    return false;
  }
  return true;
}

export function isVoiceMeta(value: unknown): value is VoiceMeta {
  if (!isRecord(value)) return false;
  if (!isVoiceId(value.id)) return false;
  if (!isNonEmptyString(value.name)) return false;
  if (!isNonEmptyString(value.labelJa)) return false;
  if (!isNonEmptyString(value.labelZh)) return false;
  if (!isNonEmptyString(value.toneSummary)) return false;
  return true;
}

export function isAmbientMeta(value: unknown): value is AmbientMeta {
  if (!isRecord(value)) return false;
  if (!isAmbientId(value.id)) return false;
  if (!isNonEmptyString(value.labelJa)) return false;
  if (!isNonEmptyString(value.labelZh)) return false;
  if (typeof value.hasAudio !== "boolean") return false;
  if (value.hasAudio) {
    if (!isNumberPair(value.targetLufsRange)) return false;
    if (!isNumberPair(value.loopDurationRangeSec)) return false;
  } else {
    if (value.targetLufsRange !== null) return false;
    if (value.loopDurationRangeSec !== null) return false;
  }
  return true;
}

export function isTriggerMeta(value: unknown): value is TriggerMeta {
  if (!isRecord(value)) return false;
  if (!isTriggerId(value.id)) return false;
  if (!isNonEmptyString(value.labelJa)) return false;
  if (!isNonEmptyString(value.labelZh)) return false;
  if (!isNonEmptyString(value.descriptionJa)) return false;
  if (!isNumberPair(value.durationRangeSec) || value.durationRangeSec[0] <= 0) {
    return false;
  }
  return true;
}

export function validateTriggerCue(input: unknown): ValidationResult<TriggerCue> {
  if (!isRecord(input)) {
    return { ok: false, error: "Trigger cue must be an object" };
  }
  if (!isTriggerId(input.triggerId)) {
    return { ok: false, error: `Invalid triggerId: ${String(input.triggerId)}` };
  }
  if (
    !isFiniteNumber(input.offsetMs) ||
    input.offsetMs < 0 ||
    input.offsetMs > MAX_TRIGGER_OFFSET_MS
  ) {
    return {
      ok: false,
      error: `Trigger cue offsetMs must be within [0, ${MAX_TRIGGER_OFFSET_MS}] ms`,
    };
  }
  const [minPan, maxPan] = BINAURAL_PAN_BOUNDS;
  if (
    !isFiniteNumber(input.panStart) ||
    input.panStart < minPan ||
    input.panStart > maxPan
  ) {
    return {
      ok: false,
      error: `Trigger cue panStart must be within [${minPan}, ${maxPan}]`,
    };
  }
  if (
    !isFiniteNumber(input.panEnd) ||
    input.panEnd < minPan ||
    input.panEnd > maxPan
  ) {
    return {
      ok: false,
      error: `Trigger cue panEnd must be within [${minPan}, ${maxPan}]`,
    };
  }
  const [minGainDb, maxGainDb] = TRIGGER_GAIN_DB_BOUNDS;
  if (
    !isFiniteNumber(input.gainDb) ||
    input.gainDb < minGainDb ||
    input.gainDb > maxGainDb
  ) {
    return {
      ok: false,
      error: `Trigger cue gainDb must be within [${minGainDb}, ${maxGainDb}] dB`,
    };
  }
  return {
    ok: true,
    value: {
      triggerId: input.triggerId,
      offsetMs: input.offsetMs,
      panStart: input.panStart,
      panEnd: input.panEnd,
      gainDb: input.gainDb,
    },
  };
}

export function isTriggerCue(value: unknown): value is TriggerCue {
  return validateTriggerCue(value).ok;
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
export const MAX_EPISODE_TITLE_CHARS = 80;

const VOICE_DISPLAY_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const VOICE_PROMPT_DISALLOWED_CONTROL_CHARS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const VOICE_LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export function isCustomVoiceLimits(
  value: unknown,
): value is CustomVoiceLimits {
  if (!isRecord(value)) return false;
  if (
    !isFiniteNumber(value.perUserMax) ||
    !Number.isInteger(value.perUserMax) ||
    value.perUserMax < 0
  ) {
    return false;
  }
  if (
    !isFiniteNumber(value.used) ||
    !Number.isInteger(value.used) ||
    value.used < 0
  ) {
    return false;
  }
  if (
    !isFiniteNumber(value.remaining) ||
    !Number.isInteger(value.remaining) ||
    value.remaining < 0
  ) {
    return false;
  }
  return true;
}

export function isCustomVoiceSummary(
  value: unknown,
): value is CustomVoiceSummary {
  if (!isRecord(value)) return false;
  if (!isDesignedVoiceId(value.id)) return false;
  if (
    !isNonEmptyString(value.displayName) ||
    value.displayName.trim().length > CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS
  ) {
    return false;
  }
  if (
    !isNonEmptyString(value.prompt) ||
    value.prompt.trim().length > CUSTOM_VOICE_PROMPT_MAX_CHARS
  ) {
    return false;
  }
  if (!isNonEmptyString(value.language)) return false;
  if (!isNonEmptyString(value.sampleUrl)) return false;
  if (
    value.sampleDurationSec !== undefined &&
    (!isFiniteNumber(value.sampleDurationSec) || value.sampleDurationSec < 0)
  ) {
    return false;
  }
  if (!isNonEmptyString(value.createdAt)) return false;
  if (value.expiresAt !== undefined && !isNonEmptyString(value.expiresAt)) {
    return false;
  }
  if ("ownerId" in value && value.ownerId !== undefined) {
    return false;
  }
  return true;
}

export function isListCustomVoicesResponse(
  value: unknown,
): value is ListCustomVoicesResponse {
  if (!isRecord(value)) return false;
  if (
    !Array.isArray(value.voices) ||
    !value.voices.every((voice) => isCustomVoiceSummary(voice))
  ) {
    return false;
  }
  if (!isCustomVoiceLimits(value.limits)) return false;
  return true;
}

export function isCreateCustomVoiceResponse(
  value: unknown,
): value is CreateCustomVoiceResponse {
  if (!isRecord(value)) return false;
  if (!isCustomVoiceSummary(value.voice)) return false;
  if (!isCustomVoiceLimits(value.limits)) return false;
  return true;
}

export function validateCreateCustomVoiceRequest(
  input: unknown,
): ValidationResult<CreateCustomVoiceRequest> {
  if (!isRecord(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  if (typeof input.displayName !== "string") {
    return { ok: false, error: "displayName must be a string" };
  }
  const displayName = input.displayName.trim();
  if (displayName.length === 0) {
    return { ok: false, error: "displayName must not be empty" };
  }
  if (displayName.length > CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS) {
    return {
      ok: false,
      error: `displayName must be at most ${CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS} characters`,
    };
  }
  if (VOICE_DISPLAY_NAME_CONTROL_CHARS.test(displayName)) {
    return {
      ok: false,
      error: "displayName must not contain control characters",
    };
  }

  if (typeof input.prompt !== "string") {
    return { ok: false, error: "prompt must be a string" };
  }
  const prompt = input.prompt.trim();
  if (prompt.length === 0) {
    return { ok: false, error: "prompt must not be empty" };
  }
  if (prompt.length > CUSTOM_VOICE_PROMPT_MAX_CHARS) {
    return {
      ok: false,
      error: `prompt must be at most ${CUSTOM_VOICE_PROMPT_MAX_CHARS} characters`,
    };
  }
  if (VOICE_PROMPT_DISALLOWED_CONTROL_CHARS.test(prompt)) {
    return {
      ok: false,
      error: "prompt must not contain disallowed control characters",
    };
  }

  let language: string | undefined;
  if (input.language !== undefined) {
    if (typeof input.language !== "string") {
      return { ok: false, error: "language must be a string" };
    }
    const trimmedLang = input.language.trim();
    if (
      trimmedLang.length === 0 ||
      trimmedLang.length > 32 ||
      !VOICE_LANGUAGE_TAG_PATTERN.test(trimmedLang)
    ) {
      return { ok: false, error: "Invalid language tag" };
    }
    language = trimmedLang;
  }

  return {
    ok: true,
    value: {
      displayName,
      prompt,
      ...(language !== undefined ? { language } : {}),
    },
  };
}

export function isScriptSegment(value: unknown): value is ScriptSegment {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.index) || value.index < 0) return false;
  if (typeof value.text !== "string") return false;
  if (!isFiniteNumber(value.pauseAfterMs) || value.pauseAfterMs < 0) return false;
  if (!isFiniteNumber(value.panStart)) return false;
  if (!isFiniteNumber(value.panEnd)) return false;
  if (
    value.triggers !== undefined &&
    (!Array.isArray(value.triggers) ||
      !value.triggers.every((cue) => isTriggerCue(cue)))
  ) {
    return false;
  }
  return true;
}

export function isEpisodeSummary(value: unknown): value is EpisodeSummary {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.id)) return false;
  if (!isEpisodeVisibility(value.visibility)) return false;
  if (typeof value.title !== "string") return false;
  if (!isPresetId(value.presetId)) return false;
  if (!isAnyVoiceId(value.voice)) return false;
  if (
    value.voiceDisplayName !== undefined &&
    !isNonEmptyString(value.voiceDisplayName)
  ) {
    return false;
  }
  if (!isDurationTier(value.durationTargetMin)) return false;
  if (
    value.durationActualSec !== null &&
    (!isFiniteNumber(value.durationActualSec) || value.durationActualSec < 0)
  ) {
    return false;
  }
  if (
    value.triggerIntensity !== undefined &&
    !isTriggerIntensity(value.triggerIntensity)
  ) {
    return false;
  }
  if (!isEpisodeStatus(value.status)) return false;
  if (!isFiniteNumber(value.progressDone) || value.progressDone < 0) return false;
  if (!isFiniteNumber(value.progressTotal) || value.progressTotal < 0) return false;
  if (value.errorCode !== null && typeof value.errorCode !== "string") return false;
  if (value.audioUrl !== null && typeof value.audioUrl !== "string") return false;
  if (value.isFavorite !== undefined && typeof value.isFavorite !== "boolean") {
    return false;
  }
  if (typeof value.createdAt !== "string") return false;
  if (value.expiresAt !== null && typeof value.expiresAt !== "string") return false;
  return true;
}

export function isEpisodeDetail(value: unknown): value is EpisodeDetail {
  if (!isEpisodeSummary(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  if (record.segments !== null) {
    if (
      !Array.isArray(record.segments) ||
      !record.segments.every((seg) => isScriptSegment(seg))
    ) {
      return false;
    }
  }
  if (
    record.canRegenerateSegments !== undefined &&
    typeof record.canRegenerateSegments !== "boolean"
  ) {
    return false;
  }
  return true;
}

const SEGMENT_TEXT_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SEGMENT_SPOKEN_CONTENT_PATTERN = /[\p{L}\p{N}]/u;

export function validateRegenerateSegmentRequest(
  input: unknown,
): ValidationResult<RegenerateSegmentRequest> {
  if (!isRecord(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  let text: string | undefined;
  if (input.text !== undefined) {
    if (typeof input.text !== "string") {
      return { ok: false, error: "text must be a string" };
    }
    const trimmed = input.text.trim();
    if (trimmed.length < REGENERATE_SEGMENT_TEXT_MIN_CHARS) {
      return { ok: false, error: "text must not be empty" };
    }
    if (trimmed.length > REGENERATE_SEGMENT_TEXT_MAX_CHARS) {
      return {
        ok: false,
        error: `text must be at most ${REGENERATE_SEGMENT_TEXT_MAX_CHARS} characters`,
      };
    }
    if (SEGMENT_TEXT_CONTROL_CHARS.test(trimmed)) {
      return {
        ok: false,
        error: "text must not contain control characters",
      };
    }
    if (/[＜＞]/.test(trimmed)) {
      return {
        ok: false,
        error: "text must not contain full-width angle brackets",
      };
    }

    let idx = 0;
    let spoken = "";
    while (idx < trimmed.length) {
      const ch = trimmed[idx]!;
      if (ch === ">") {
        return {
          ok: false,
          error: "text contains an unmatched '>' character",
        };
      }
      if (ch === "<") {
        const closeIdx = trimmed.indexOf(">", idx + 1);
        if (closeIdx === -1) {
          return {
            ok: false,
            error: "text contains an unclosed '<' tag",
          };
        }
        const tag = trimmed.slice(idx, closeIdx + 1);
        if (tag.indexOf("<", 1) !== -1) {
          return {
            ok: false,
            error: "text contains malformed '<' tags",
          };
        }
        if (!isAllowedInlineTag(tag)) {
          return {
            ok: false,
            error: `Disallowed inline tag: ${tag} (allowed: ${ALLOWED_INLINE_TAGS.join(", ")})`,
          };
        }
        idx = closeIdx + 1;
        continue;
      }
      spoken += ch;
      idx += 1;
    }

    if (
      spoken.trim().length === 0 ||
      !SEGMENT_SPOKEN_CONTENT_PATTERN.test(spoken)
    ) {
      return {
        ok: false,
        error: "text must contain spoken letters or digits outside inline tags",
      };
    }
    text = trimmed;
  }

  let pan: number | undefined;
  if (input.pan !== undefined) {
    const [minPan, maxPan] = BINAURAL_PAN_BOUNDS;
    if (!isFiniteNumber(input.pan) || input.pan < minPan || input.pan > maxPan) {
      return {
        ok: false,
        error: `pan must be a finite number within [${minPan}, ${maxPan}]`,
      };
    }
    pan = Object.is(input.pan, -0) ? 0 : input.pan;
  }

  let pauseAfterMs: number | undefined;
  if (input.pauseAfterMs !== undefined) {
    if (
      !isFiniteNumber(input.pauseAfterMs) ||
      !Number.isInteger(input.pauseAfterMs) ||
      input.pauseAfterMs < REGENERATE_SEGMENT_PAUSE_MIN_MS ||
      input.pauseAfterMs > REGENERATE_SEGMENT_PAUSE_MAX_MS
    ) {
      return {
        ok: false,
        error: `pauseAfterMs must be an integer within [${REGENERATE_SEGMENT_PAUSE_MIN_MS}, ${REGENERATE_SEGMENT_PAUSE_MAX_MS}]`,
      };
    }
    pauseAfterMs = input.pauseAfterMs;
  }

  return {
    ok: true,
    value: {
      ...(text !== undefined ? { text } : {}),
      ...(pan !== undefined ? { pan } : {}),
      ...(pauseAfterMs !== undefined ? { pauseAfterMs } : {}),
    },
  };
}

export function isRegenerateSegmentResponse(
  value: unknown,
): value is RegenerateSegmentResponse {
  if (!isRecord(value)) return false;
  if (!isEpisodeDetail(value.episode)) return false;
  if (
    !isFiniteNumber(value.regeneratedIndex) ||
    !Number.isInteger(value.regeneratedIndex) ||
    value.regeneratedIndex < 0
  ) {
    return false;
  }
  if (!isNonEmptyString(value.audioVersion)) return false;
  return true;
}

export function validatePatchEpisodeRequest(
  input: unknown,
): ValidationResult<PatchEpisodeRequest> {
  if (!isRecord(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  let hasField = false;
  let isFavorite: boolean | undefined;
  let title: string | undefined;

  if (input.isFavorite !== undefined) {
    if (typeof input.isFavorite !== "boolean") {
      return { ok: false, error: "isFavorite must be a boolean" };
    }
    isFavorite = input.isFavorite;
    hasField = true;
  }

  if (input.title !== undefined) {
    if (typeof input.title !== "string") {
      return { ok: false, error: "title must be a string" };
    }
    const trimmed = input.title.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: "title must not be empty" };
    }
    if (trimmed.length > MAX_EPISODE_TITLE_CHARS) {
      return {
        ok: false,
        error: `title must be at most ${MAX_EPISODE_TITLE_CHARS} characters`,
      };
    }
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      return {
        ok: false,
        error: "title must not contain control characters",
      };
    }
    title = trimmed;
    hasField = true;
  }

  if (!hasField) {
    return {
      ok: false,
      error: "At least one of isFavorite or title must be provided",
    };
  }

  return {
    ok: true,
    value: {
      ...(isFavorite !== undefined ? { isFavorite } : {}),
      ...(title !== undefined ? { title } : {}),
    },
  };
}

export function isQuotaSnapshot(value: unknown): value is QuotaSnapshot {
  if (!isRecord(value)) return false;
  if (
    typeof value.dayBucket !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.dayBucket)
  ) {
    return false;
  }
  if (!isNonEmptyString(value.timezone)) return false;
  if (!isFiniteNumber(value.dailyLimitMinutes) || value.dailyLimitMinutes < 0) {
    return false;
  }
  if (!isFiniteNumber(value.usedMinutes) || value.usedMinutes < 0) return false;
  if (!isFiniteNumber(value.remainingMinutes) || value.remainingMinutes < 0) {
    return false;
  }
  return true;
}

const BYOK_VISIBLE_ASCII_PATTERN = /^[\x21-\x7e]+$/;

export function validateByokApiKey(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "API key must be a string" };
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < BYOK_API_KEY_MIN_CHARS ||
    trimmed.length > BYOK_API_KEY_MAX_CHARS
  ) {
    return {
      ok: false,
      error: `API key must be between ${BYOK_API_KEY_MIN_CHARS} and ${BYOK_API_KEY_MAX_CHARS} visible ASCII characters`,
    };
  }
  if (!BYOK_VISIBLE_ASCII_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "API key must contain only visible ASCII characters without whitespace or control characters",
    };
  }
  return { ok: true, value: trimmed };
}

export function isAuthMeResponse(value: unknown): value is AuthMeResponse {
  if (!isRecord(value)) return false;
  if (typeof value.authenticated !== "boolean") return false;
  if (!isAuthMode(value.authMode)) return false;
  if (!isAuthRole(value.role)) return false;
  if (value.ownerId !== null && !isNonEmptyString(value.ownerId)) return false;
  if (value.label !== null && typeof value.label !== "string") return false;
  if (value.quota !== null && !isQuotaSnapshot(value.quota)) return false;
  if (
    value.byokEnabled !== undefined &&
    typeof value.byokEnabled !== "boolean"
  ) {
    return false;
  }
  if (
    value.privateEpisodeCount !== undefined &&
    (!isFiniteNumber(value.privateEpisodeCount) ||
      !Number.isInteger(value.privateEpisodeCount) ||
      value.privateEpisodeCount < 0)
  ) {
    return false;
  }
  if (
    value.maxPrivateEpisodesPerUser !== undefined &&
    (!isFiniteNumber(value.maxPrivateEpisodesPerUser) ||
      !Number.isInteger(value.maxPrivateEpisodesPerUser) ||
      value.maxPrivateEpisodesPerUser < 1)
  ) {
    return false;
  }
  return true;
}

export function isMixUrlResponse(value: unknown): value is MixUrlResponse {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.url)) return false;
  if (value.expiresAt !== null && !isNonEmptyString(value.expiresAt)) {
    return false;
  }
  return true;
}

export function validateCreateEpisodeRequest(
  input: unknown,
): ValidationResult<CreateEpisodeRequest> {
  if (!isRecord(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  if (!isPresetId(input.presetId)) {
    return { ok: false, error: "Invalid presetId" };
  }
  if (!isAnyVoiceId(input.voice)) {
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
  if (
    input.triggerIntensity !== undefined &&
    !isTriggerIntensity(input.triggerIntensity)
  ) {
    return { ok: false, error: "Invalid triggerIntensity" };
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
      ...(input.triggerIntensity !== undefined
        ? { triggerIntensity: input.triggerIntensity }
        : {}),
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
  if (
    !Array.isArray(value.presets) ||
    value.presets.length !== PRESET_IDS.length ||
    !value.presets.every((preset) => isPresetMeta(preset)) ||
    !hasUniqueIds(value.presets)
  ) {
    return false;
  }
  if (
    !Array.isArray(value.voices) ||
    value.voices.length !== VOICE_IDS.length ||
    !value.voices.every((voice) => isVoiceMeta(voice)) ||
    !hasUniqueIds(value.voices)
  ) {
    return false;
  }
  if (
    !Array.isArray(value.ambients) ||
    value.ambients.length !== AMBIENT_IDS.length ||
    !value.ambients.every((ambient) => isAmbientMeta(ambient)) ||
    !hasUniqueIds(value.ambients)
  ) {
    return false;
  }
  if (
    value.triggers !== undefined &&
    (!Array.isArray(value.triggers) ||
      value.triggers.length !== TRIGGER_IDS.length ||
      !value.triggers.every((trigger) => isTriggerMeta(trigger)) ||
      !hasUniqueIds(value.triggers))
  ) {
    return false;
  }
  if (
    value.triggerIntensities !== undefined &&
    (!Array.isArray(value.triggerIntensities) ||
      value.triggerIntensities.length === 0 ||
      !value.triggerIntensities.every((intensity) =>
        isTriggerIntensity(intensity),
      ))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.gainSteps) ||
    value.gainSteps.length === 0 ||
    !value.gainSteps.every((step) => isGainStep(step))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.durationTiers) ||
    value.durationTiers.length === 0 ||
    !value.durationTiers.every((tier) => isDurationTier(tier))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.playbackModes) ||
    value.playbackModes.length === 0 ||
    !value.playbackModes.every((mode) => isPlaybackMode(mode))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.sleepTimerOptions) ||
    value.sleepTimerOptions.length === 0 ||
    !value.sleepTimerOptions.every((opt) => isSleepTimerMinutes(opt))
  ) {
    return false;
  }
  return true;
}
