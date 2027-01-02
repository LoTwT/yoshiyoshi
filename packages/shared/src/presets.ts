export const DEFAULT_LOCALE = "ja-JP" as const;

export const PRESET_IDS = [
  "yoshiyoshi_comfort",
  "sleep_breathing",
  "rainy_night_talk",
  "goodnight_counting",
  "rainy_cafe_roleplay",
  "sleep_clinic_roleplay",
] as const;
export type PresetId = (typeof PRESET_IDS)[number];

export const VOICE_IDS = [
  "Achernar",
  "Despina",
  "Aoede",
  "Enceladus",
] as const;
export type VoiceId = (typeof VOICE_IDS)[number];

/**
 * Strict pattern for custom designed voice IDs returned by Gemini `POST /v1beta/voices`
 * (empirically observed format: `voice_<12 lowercase alphanumerics>`, total length <= 128).
 */
export const DESIGNED_VOICE_ID_PATTERN = /^voice_[a-zA-Z0-9_-]{4,122}$/;
export type DesignedVoiceId = `voice_${string}`;
export type AnyVoiceId = VoiceId | DesignedVoiceId;

export const CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS = 80 as const;
export const CUSTOM_VOICE_PROMPT_MAX_CHARS = 500 as const;
export const DEFAULT_MAX_CUSTOM_VOICES_PER_USER = 5 as const;
export const DEFAULT_MAX_CUSTOM_VOICES_GLOBAL = 180 as const;
export const MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP = 195 as const;

export const AMBIENT_TRACK_IDS = [
  "rain",
  "fireplace",
  "night_breeze",
] as const;
export type AmbientTrackId = (typeof AMBIENT_TRACK_IDS)[number];

export const AMBIENT_IDS = ["none", ...AMBIENT_TRACK_IDS] as const;
export type AmbientId = (typeof AMBIENT_IDS)[number];

export const TRIGGER_IDS = [
  "soft_tapping",
  "page_turn",
  "brush_sweep",
  "ear_fluff",
] as const;
export type TriggerId = (typeof TRIGGER_IDS)[number];

export const TRIGGER_INTENSITIES = ["off", "subtle", "medium"] as const;
export type TriggerIntensity = (typeof TRIGGER_INTENSITIES)[number];
export const DEFAULT_TRIGGER_INTENSITY: TriggerIntensity = "off";

export const MAX_TRIGGERS_PER_SEGMENT = 2 as const;
export const MAX_TRIGGER_OFFSET_MS = 120_000 as const;
export const TRIGGER_GAIN_DB_BOUNDS: readonly [number, number] = [-24, -4];

export const GAIN_STEPS = [0, 20, 40, 60, 80] as const;
export type GainStep = (typeof GAIN_STEPS)[number];
export const DEFAULT_GAIN_STEP: GainStep = 40;

export const DURATION_TIERS = [1, 3, 5, 10] as const;
export type DurationTier = (typeof DURATION_TIERS)[number];
export const DEFAULT_DURATION_TIER: DurationTier = 3;

export const PLAYBACK_MODES = ["headphones", "speaker"] as const;
export type PlaybackMode = (typeof PLAYBACK_MODES)[number];
export const DEFAULT_PLAYBACK_MODE: PlaybackMode = "headphones";

export const SLEEP_TIMER_OPTIONS = [0, 15, 30, 60] as const;
export type SleepTimerMinutes = (typeof SLEEP_TIMER_OPTIONS)[number];
export const DEFAULT_SLEEP_TIMER_MINUTES: SleepTimerMinutes = 30;

export const EPISODE_VISIBILITIES = ["public_curated", "private"] as const;
export type EpisodeVisibility = (typeof EPISODE_VISIBILITIES)[number];

export const AUTH_MODES = ["dev", "invite"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const AUTH_ROLES = ["visitor", "invite", "admin", "dev"] as const;
export type AuthRole = (typeof AUTH_ROLES)[number];

export const DEFAULT_QUOTA_TIMEZONE = "Asia/Tokyo" as const;
export const DEFAULT_DAILY_USER_MINUTES = 10 as const;
export const DEFAULT_DAILY_GLOBAL_MINUTES = 60 as const;
export const PRIVATE_EPISODE_TTL_DAYS = 7 as const;

export const BYOK_API_KEY_HEADER = "X-Gemini-Api-Key" as const;
export const BYOK_API_KEY_MIN_CHARS = 16 as const;
export const BYOK_API_KEY_MAX_CHARS = 256 as const;
export const DEFAULT_MAX_PRIVATE_EPISODES_PER_USER = 20 as const;
export const MAX_PRIVATE_EPISODES_PER_USER_CEILING = 500 as const;
export const DEFAULT_BYOK_CONCURRENCY = 2 as const;
export const MAX_BYOK_CONCURRENCY_CEILING = 8 as const;

export const EPISODE_STATUSES = [
  "queued",
  "planning",
  "synthesizing",
  "mastering",
  "ready",
  "failed",
] as const;
export type EpisodeStatus = (typeof EPISODE_STATUSES)[number];

export const BINAURAL_PAN_BOUNDS: readonly [number, number] = [-0.85, 0.85];
export const CROSS_EAR_PAN_DELTA_THRESHOLD = 0.6;
export const CROSS_EAR_MIN_PAUSE_MS = 1500;

/**
 * Empirically validated point-in-time non-verbal inline tags for `gemini-3.8-flash-tts`.
 * `<whisper>` and unknown `<...>` tags are strictly forbidden.
 */
export const ALLOWED_INLINE_TAGS = [
  "<short pause>",
  "<breath>",
  "<sigh>",
] as const;
export type AllowedInlineTag = (typeof ALLOWED_INLINE_TAGS)[number];

export const REGENERATE_SEGMENT_TEXT_MIN_CHARS = 1 as const;
export const REGENERATE_SEGMENT_TEXT_MAX_CHARS = 320 as const;
export const REGENERATE_SEGMENT_PAUSE_MIN_MS = 200 as const;
export const REGENERATE_SEGMENT_PAUSE_MAX_MS = 6000 as const;

export const SEGMENT_EDIT_PAN_OPTIONS = [-0.75, -0.35, 0, 0.35, 0.75] as const;
export const SEGMENT_EDIT_PAUSE_OPTIONS_MS = [
  500, 1000, 1500, 2500, 4000,
] as const;

export interface PresetMeta {
  readonly id: PresetId;
  readonly titleJa: string;
  readonly labelZh: string;
  readonly descriptionJa: string;
  readonly defaultVoice: VoiceId;
  readonly defaultAmbient: AmbientId;
  /** Server-locked TTS style directive; never delegated to free-form LLM output. */
  readonly lockedStyle: string;
  readonly pauseMinMs: number;
  readonly pauseMaxMs: number;
  readonly panBounds: readonly [number, number];
  readonly crossEarPanDeltaThreshold: number;
  readonly crossEarMinPauseMs: number;
}

export interface VoiceMeta {
  readonly id: VoiceId;
  readonly name: string;
  readonly labelJa: string;
  readonly labelZh: string;
  readonly toneSummary: string;
}

export interface AmbientMeta {
  readonly id: AmbientId;
  readonly labelJa: string;
  readonly labelZh: string;
  readonly hasAudio: boolean;
  readonly targetLufsRange: readonly [number, number] | null;
  readonly loopDurationRangeSec: readonly [number, number] | null;
}

export interface TriggerMeta {
  readonly id: TriggerId;
  readonly labelJa: string;
  readonly labelZh: string;
  readonly descriptionJa: string;
  readonly durationRangeSec: readonly [number, number];
}

export const PRESETS: readonly PresetMeta[] = [
  {
    id: "yoshiyoshi_comfort",
    titleJa: "よしよし・頭なでなで",
    labelZh: "摸摸头温柔安抚",
    descriptionJa: "一日の疲れをそっと包み込む、耳元のやさしい肯定と安らぎのささやき。",
    defaultVoice: "Achernar",
    defaultAmbient: "night_breeze",
    lockedStyle:
      "Close-mic gentle Japanese whisper ASMR, warm affectionate soothing tone, slow unhurried pace, soft breathy endings, comforting bedtime reassurance",
    pauseMinMs: 400,
    pauseMaxMs: 2500,
    panBounds: BINAURAL_PAN_BOUNDS,
    crossEarPanDeltaThreshold: CROSS_EAR_PAN_DELTA_THRESHOLD,
    crossEarMinPauseMs: CROSS_EAR_MIN_PAUSE_MS,
  },
  {
    id: "sleep_breathing",
    titleJa: "ゆったり呼吸・入眠ガイド",
    labelZh: "慢速呼吸引导",
    descriptionJa: "静かなカウントに合わせて呼吸を深め、少しずつ眠りへ沈んでいく誘導。",
    defaultVoice: "Aoede",
    defaultAmbient: "none",
    lockedStyle:
      "Close-mic calm Japanese whisper ASMR, ultra-slow steady meditative pace, tranquil breath-guided cadence, hushed bedtime relaxation",
    pauseMinMs: 400,
    pauseMaxMs: 6000,
    panBounds: BINAURAL_PAN_BOUNDS,
    crossEarPanDeltaThreshold: CROSS_EAR_PAN_DELTA_THRESHOLD,
    crossEarMinPauseMs: CROSS_EAR_MIN_PAUSE_MS,
  },
  {
    id: "rainy_night_talk",
    titleJa: "雨の夜のささやき",
    labelZh: "雨夜耳畔低语",
    descriptionJa: "窓の外の雨音を聴きながら、静かな部屋で交わす穏やかなおやすみ前の会話。",
    defaultVoice: "Despina",
    defaultAmbient: "rain",
    lockedStyle:
      "Close-mic intimate Japanese whisper ASMR, quiet cozy rainy-night bedside murmur, gentle reassuring warmth, soft falling intonation",
    pauseMinMs: 400,
    pauseMaxMs: 2500,
    panBounds: BINAURAL_PAN_BOUNDS,
    crossEarPanDeltaThreshold: CROSS_EAR_PAN_DELTA_THRESHOLD,
    crossEarMinPauseMs: CROSS_EAR_MIN_PAUSE_MS,
  },
  {
    id: "goodnight_counting",
    titleJa: "おやすみカウント",
    labelZh: "轻柔数数哄睡",
    descriptionJa: "だんだんと声が小さく遠くなり、まどろみの中へ溶けていく優しいカウント。",
    defaultVoice: "Enceladus",
    defaultAmbient: "fireplace",
    lockedStyle:
      "Close-mic drowsy Japanese whisper ASMR, rhythmic slow bedtime counting, progressively softer and sleepier delivery",
    pauseMinMs: 400,
    pauseMaxMs: 2500,
    panBounds: BINAURAL_PAN_BOUNDS,
    crossEarPanDeltaThreshold: CROSS_EAR_PAN_DELTA_THRESHOLD,
    crossEarMinPauseMs: CROSS_EAR_MIN_PAUSE_MS,
  },
  {
    id: "rainy_cafe_roleplay",
    titleJa: "雨の夜カフェ",
    labelZh: "雨夜咖啡馆角色扮演",
    descriptionJa:
      "深夜の雨音が響く小さなカフェで、やさしい店主が温かい飲み物を添えながら耳元で寄り添うゆったりとしたひととき。",
    defaultVoice: "Aoede",
    defaultAmbient: "rain",
    lockedStyle:
      "Close-mic warm Japanese whisper ASMR roleplay, gentle late-night cafe host murmur, cozy reassuring unhurried pace, soft breathy endings, comforting midnight hospitality",
    pauseMinMs: 400,
    pauseMaxMs: 2500,
    panBounds: BINAURAL_PAN_BOUNDS,
    crossEarPanDeltaThreshold: CROSS_EAR_PAN_DELTA_THRESHOLD,
    crossEarMinPauseMs: CROSS_EAR_MIN_PAUSE_MS,
  },
  {
    id: "sleep_clinic_roleplay",
    titleJa: "眠りのカウンセリング",
    labelZh: "助眠诊所角色扮演",
    descriptionJa:
      "穏やかな眠りのクリニックで、やさしいカウンセラーが深い呼吸と肩・首の力をほぐしながら眠りへ導くささやき。",
    defaultVoice: "Despina",
    defaultAmbient: "night_breeze",
    lockedStyle:
      "Close-mic calm Japanese whisper ASMR roleplay, reassuring gentle sleep-clinic counselor voice, slow steady breathing and shoulder-relaxation guidance, soft unhurried hush",
    pauseMinMs: 400,
    pauseMaxMs: 4000,
    panBounds: BINAURAL_PAN_BOUNDS,
    crossEarPanDeltaThreshold: CROSS_EAR_PAN_DELTA_THRESHOLD,
    crossEarMinPauseMs: CROSS_EAR_MIN_PAUSE_MS,
  },
];

export const VOICES: readonly VoiceMeta[] = [
  {
    id: "Achernar",
    name: "Achernar",
    labelJa: "アケルナル（柔らかい癒やし声）",
    labelZh: "柔和疗愈音色",
    toneSummary: "Soft, airy, close-mic affectionate whisper",
  },
  {
    id: "Despina",
    name: "Despina",
    labelJa: "デスピナ（澄んだ優しい声）",
    labelZh: "清澈温柔音色",
    toneSummary: "Clear, delicate, intimate bedside murmur",
  },
  {
    id: "Aoede",
    name: "Aoede",
    labelJa: "アオイデ（落ち着いた包容力）",
    labelZh: "沉静包容音色",
    toneSummary: "Calm, composed, slow-breathing reassurance",
  },
  {
    id: "Enceladus",
    name: "Enceladus",
    labelJa: "エンケラドス（穏やかな低音）",
    labelZh: "温润低沉音色",
    toneSummary: "Mellow, steady, low-register soothing whisper",
  },
];

export const AMBIENTS: readonly AmbientMeta[] = [
  {
    id: "none",
    labelJa: "なし（声のみ）",
    labelZh: "无底噪",
    hasAudio: false,
    targetLufsRange: null,
    loopDurationRangeSec: null,
  },
  {
    id: "rain",
    labelJa: "夜の雨音",
    labelZh: "细雨微声",
    hasAudio: true,
    targetLufsRange: [-30, -28],
    loopDurationRangeSec: [90, 120],
  },
  {
    id: "fireplace",
    labelJa: "静かな焚き火",
    labelZh: "壁炉柴火",
    hasAudio: true,
    targetLufsRange: [-30, -28],
    loopDurationRangeSec: [90, 120],
  },
  {
    id: "night_breeze",
    labelJa: "穏やかな夜風",
    labelZh: "静夜微风",
    hasAudio: true,
    targetLufsRange: [-30, -28],
    loopDurationRangeSec: [90, 120],
  },
];

export const TRIGGERS: readonly TriggerMeta[] = [
  {
    id: "soft_tapping",
    labelJa: "やさしいタッピング",
    labelZh: "轻柔敲击",
    descriptionJa: "指先でそっと刻む、やわらかな木質のタッピング音。",
    durationRangeSec: [1.5, 4],
  },
  {
    id: "page_turn",
    labelJa: "ページめくり",
    labelZh: "轻柔翻书",
    descriptionJa: "静かな部屋で本をゆっくりめくる、穏やかな紙の音。",
    durationRangeSec: [1.5, 4],
  },
  {
    id: "brush_sweep",
    labelJa: "ブラシのなで音",
    labelZh: "轻柔刷毛",
    descriptionJa: "耳元をふわりと撫でる、繊細なブラシの感触。",
    durationRangeSec: [1.5, 4],
  },
  {
    id: "ear_fluff",
    labelJa: "ふわふわ耳かき",
    labelZh: "蓬松轻抚",
    descriptionJa: "やわらかな梵天で包まれるような、ふわふわの響き。",
    durationRangeSec: [1.5, 4],
  },
];

export function buildCatalogMap<
  K extends string,
  T extends { readonly id: K },
>(
  expectedIds: readonly K[],
  entries: readonly T[],
  catalogName: string,
): Readonly<Record<K, T>> {
  const map = {} as Record<K, T>;
  for (const entry of entries) {
    if (Object.prototype.hasOwnProperty.call(map, entry.id)) {
      throw new Error(`Duplicate ${catalogName} id: ${entry.id}`);
    }
    map[entry.id] = entry;
  }
  for (const id of expectedIds) {
    if (!Object.prototype.hasOwnProperty.call(map, id)) {
      throw new Error(`Missing ${catalogName} entry for id: ${id}`);
    }
  }
  return Object.freeze(map);
}

export const PRESET_MAP: Readonly<Record<PresetId, PresetMeta>> =
  buildCatalogMap(PRESET_IDS, PRESETS, "preset");

export const VOICE_MAP: Readonly<Record<VoiceId, VoiceMeta>> =
  buildCatalogMap(VOICE_IDS, VOICES, "voice");

export const AMBIENT_MAP: Readonly<Record<AmbientId, AmbientMeta>> =
  buildCatalogMap(AMBIENT_IDS, AMBIENTS, "ambient");

export const TRIGGER_MAP: Readonly<Record<TriggerId, TriggerMeta>> =
  buildCatalogMap(TRIGGER_IDS, TRIGGERS, "trigger");
