import {
  DEFAULT_DURATION_TIER,
  DEFAULT_GAIN_STEP,
  DEFAULT_PLAYBACK_MODE,
  DEFAULT_SLEEP_TIMER_MINUTES,
  DEFAULT_TRIGGER_INTENSITY,
  PRESETS,
  isAmbientId,
  isAnyVoiceId,
  isDurationTier,
  isGainStep,
  isPlaybackMode,
  isPresetId,
  isSleepTimerMinutes,
  isTriggerIntensity,
  type AmbientId,
  type AnyVoiceId,
  type DurationTier,
  type GainStep,
  type PlaybackMode,
  type PresetId,
  type SleepTimerMinutes,
  type TriggerIntensity,
  type VoiceId,
} from "@yoshiyoshi/shared";
import { Storage, type StorageModule } from "nsh";

export const PREFERENCES_STORAGE_KEY = "yoshiyoshi:preferences:v1";
const LEGACY_PRESET_STORAGE_KEY = "yoshiyoshi:selectedPresetId";

/**
 * Hard guard well below NSH Storage's 5 MiB ceiling:
 * preferences only persist lightweight scalar settings + bounded guest favorite IDs (< 4 KiB),
 * never audio binaries, API keys (no BYOK), or episode scripts.
 */
export const MAX_PREFERENCES_BYTES = 4096;
export const MAX_DEV_TOKEN_CHARS = 256;
export const MAX_GUEST_FAVORITES = 32;

const SAFE_FAVORITE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export const FALLBACK_PRESET_VOICE: VoiceId = "Aoede";

export interface UserPreferences {
  readonly defaultPreset: PresetId;
  readonly defaultVoice: AnyVoiceId;
  readonly defaultDurationTier: DurationTier;
  readonly defaultAmbient: AmbientId;
  readonly defaultGainStep: GainStep;
  readonly defaultTriggerIntensity: TriggerIntensity;
  readonly playbackMode: PlaybackMode;
  readonly sleepTimerMinutes: SleepTimerMinutes;
  readonly voiceVolumePercent: number;
  readonly preferSingleTrackMix: boolean;
  /** Unified Bearer credential (invite code in Phase 2, or dev token on loopback). */
  readonly devToken: string;
  /** Lightweight local favorite fallback for unauthenticated visitors browsing curated episodes. */
  readonly guestFavoriteIds: readonly string[];
}

export type StorageLike = Pick<
  StorageModule,
  "getItem" | "setItem" | "removeItem"
>;

const INITIAL_PRESET = PRESETS[0]!;

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  defaultPreset: INITIAL_PRESET.id,
  defaultVoice: INITIAL_PRESET.defaultVoice,
  defaultDurationTier: DEFAULT_DURATION_TIER,
  defaultAmbient: INITIAL_PRESET.defaultAmbient,
  defaultGainStep: DEFAULT_GAIN_STEP,
  defaultTriggerIntensity: DEFAULT_TRIGGER_INTENSITY,
  playbackMode: DEFAULT_PLAYBACK_MODE,
  sleepTimerMinutes: DEFAULT_SLEEP_TIMER_MINUTES,
  voiceVolumePercent: 100,
  preferSingleTrackMix: false,
  devToken: "",
  guestFavoriteIds: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeVoiceVolumePercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_USER_PREFERENCES.voiceVolumePercent;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

function sanitizeDevToken(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DEV_TOKEN_CHARS) {
    return "";
  }
  // Bearer token should only hold printable non-whitespace ASCII characters.
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    return "";
  }
  return trimmed;
}

function sanitizeGuestFavoriteIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (
      !SAFE_FAVORITE_EPISODE_ID_PATTERN.test(trimmed) ||
      seen.has(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_GUEST_FAVORITES) {
      break;
    }
  }
  return out;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function sanitizePreferences(raw: unknown): UserPreferences {
  if (!isRecord(raw)) {
    return { ...DEFAULT_USER_PREFERENCES };
  }

  const defaultPreset = isPresetId(raw.defaultPreset)
    ? raw.defaultPreset
    : DEFAULT_USER_PREFERENCES.defaultPreset;
  const defaultVoice = isAnyVoiceId(raw.defaultVoice)
    ? raw.defaultVoice
    : DEFAULT_USER_PREFERENCES.defaultVoice;
  const defaultDurationTier = isDurationTier(raw.defaultDurationTier)
    ? raw.defaultDurationTier
    : DEFAULT_USER_PREFERENCES.defaultDurationTier;
  const defaultAmbient = isAmbientId(raw.defaultAmbient)
    ? raw.defaultAmbient
    : DEFAULT_USER_PREFERENCES.defaultAmbient;
  const defaultGainStep = isGainStep(raw.defaultGainStep)
    ? raw.defaultGainStep
    : DEFAULT_USER_PREFERENCES.defaultGainStep;
  const defaultTriggerIntensity = isTriggerIntensity(
    raw.defaultTriggerIntensity,
  )
    ? raw.defaultTriggerIntensity
    : DEFAULT_USER_PREFERENCES.defaultTriggerIntensity;
  const playbackMode = isPlaybackMode(raw.playbackMode)
    ? raw.playbackMode
    : DEFAULT_USER_PREFERENCES.playbackMode;
  const sleepTimerMinutes = isSleepTimerMinutes(raw.sleepTimerMinutes)
    ? raw.sleepTimerMinutes
    : DEFAULT_USER_PREFERENCES.sleepTimerMinutes;
  const voiceVolumePercent = sanitizeVoiceVolumePercent(raw.voiceVolumePercent);
  const preferSingleTrackMix =
    typeof raw.preferSingleTrackMix === "boolean"
      ? raw.preferSingleTrackMix
      : DEFAULT_USER_PREFERENCES.preferSingleTrackMix;
  const devToken =
    sanitizeDevToken(raw.devToken) || sanitizeDevToken(raw.inviteToken);
  const guestFavoriteIds = sanitizeGuestFavoriteIds(raw.guestFavoriteIds);

  return {
    defaultPreset,
    defaultVoice,
    defaultDurationTier,
    defaultAmbient,
    defaultGainStep,
    defaultTriggerIntensity,
    playbackMode,
    sleepTimerMinutes,
    voiceVolumePercent,
    preferSingleTrackMix,
    devToken,
    guestFavoriteIds,
  };
}

export async function loadPreferences(
  storage: StorageLike = Storage,
): Promise<UserPreferences> {
  try {
    const raw = await storage.getItem(PREFERENCES_STORAGE_KEY);
    if (typeof raw === "string" && raw.trim().length > 0) {
      if (utf8ByteLength(raw) >= MAX_PREFERENCES_BYTES) {
        return { ...DEFAULT_USER_PREFERENCES };
      }
      const parsed: unknown = JSON.parse(raw);
      return sanitizePreferences(parsed);
    }

    const legacyPreset = await storage.getItem(LEGACY_PRESET_STORAGE_KEY);
    if (isPresetId(legacyPreset)) {
      const matched = PRESETS.find((preset) => preset.id === legacyPreset);
      return {
        ...DEFAULT_USER_PREFERENCES,
        defaultPreset: legacyPreset,
        ...(matched
          ? {
              defaultVoice: matched.defaultVoice,
              defaultAmbient: matched.defaultAmbient,
            }
          : {}),
      };
    }
  } catch {
    // Corrupt JSON or blocked device storage safely falls back to defaults.
  }
  return { ...DEFAULT_USER_PREFERENCES };
}

export interface SavePreferencesResult {
  readonly saved: boolean;
  readonly bytes: number;
  readonly preferences: UserPreferences;
  readonly error?: string;
}

export interface QueuedPreferenceWrite {
  readonly preferences: UserPreferences;
  readonly serialized: string;
  readonly bytes: number;
}

/**
 * Serializes `Storage.setItem(PREFERENCES_STORAGE_KEY, ...)` calls into a strict
 * FIFO queue so rapid consecutive UI updates never overwrite newer snapshots with
 * slower earlier writes.
 */
export function createSerialPreferenceWriter(
  storage: StorageLike = Storage,
): (entry: QueuedPreferenceWrite) => Promise<SavePreferencesResult> {
  let writeChain: Promise<void> = Promise.resolve();

  return (entry: QueuedPreferenceWrite): Promise<SavePreferencesResult> => {
    const task = writeChain.then(async (): Promise<SavePreferencesResult> => {
      try {
        await storage.setItem(PREFERENCES_STORAGE_KEY, entry.serialized);
        return {
          saved: true,
          bytes: entry.bytes,
          preferences: entry.preferences,
        };
      } catch (err) {
        return {
          saved: false,
          bytes: entry.bytes,
          preferences: entry.preferences,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };
}

export async function savePreferences(
  next: Partial<UserPreferences>,
  current: UserPreferences = DEFAULT_USER_PREFERENCES,
  storage: StorageLike = Storage,
): Promise<SavePreferencesResult> {
  const sanitized = sanitizePreferences({
    ...current,
    ...next,
  });
  const serialized = JSON.stringify(sanitized);
  const bytes = utf8ByteLength(serialized);

  if (bytes >= MAX_PREFERENCES_BYTES) {
    return {
      saved: false,
      bytes,
      preferences: current,
      error: `Preferences payload (${bytes} B) exceeds ${MAX_PREFERENCES_BYTES} B budget`,
    };
  }

  try {
    await storage.setItem(PREFERENCES_STORAGE_KEY, serialized);
    return {
      saved: true,
      bytes,
      preferences: sanitized,
    };
  } catch (err) {
    return {
      saved: false,
      bytes,
      preferences: sanitized,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
