import assert from "node:assert/strict";
import test from "node:test";
import {
  ALLOWED_INLINE_TAGS,
  AMBIENTS,
  AMBIENT_IDS,
  AMBIENT_MAP,
  BYOK_API_KEY_HEADER,
  BYOK_API_KEY_MAX_CHARS,
  BYOK_API_KEY_MIN_CHARS,
  CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS,
  CUSTOM_VOICE_PROMPT_MAX_CHARS,
  DEFAULT_BYOK_CONCURRENCY,
  DEFAULT_LOCALE,
  DEFAULT_MAX_CUSTOM_VOICES_GLOBAL,
  DEFAULT_MAX_CUSTOM_VOICES_PER_USER,
  DEFAULT_MAX_PRIVATE_EPISODES_PER_USER,
  DEFAULT_TRIGGER_INTENSITY,
  DESIGNED_VOICE_ID_PATTERN,
  DURATION_TIERS,
  GAIN_STEPS,
  MAX_BYOK_CONCURRENCY_CEILING,
  MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP,
  MAX_EPISODE_TITLE_CHARS,
  MAX_PRIVATE_EPISODES_PER_USER_CEILING,
  MAX_TRIGGERS_PER_SEGMENT,
  MAX_TRIGGER_OFFSET_MS,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_IDS,
  PRESET_MAP,
  REGENERATE_SEGMENT_PAUSE_MAX_MS,
  REGENERATE_SEGMENT_PAUSE_MIN_MS,
  REGENERATE_SEGMENT_TEXT_MAX_CHARS,
  REGENERATE_SEGMENT_TEXT_MIN_CHARS,
  SEGMENT_EDIT_PAN_OPTIONS,
  SEGMENT_EDIT_PAUSE_OPTIONS_MS,
  SLEEP_TIMER_OPTIONS,
  TRIGGERS,
  TRIGGER_GAIN_DB_BOUNDS,
  TRIGGER_IDS,
  TRIGGER_INTENSITIES,
  TRIGGER_MAP,
  VOICES,
  VOICE_IDS,
  VOICE_MAP,
  isAllowedInlineTag,
  isAmbientMeta,
  isAnyVoiceId,
  isAuthMeResponse,
  isCreateCustomVoiceResponse,
  isCustomVoiceLimits,
  isCustomVoiceSummary,
  isDesignedVoiceId,
  isEpisodeDetail,
  isEpisodeSummary,
  isListCustomVoicesResponse,
  isMixUrlResponse,
  isPresetMeta,
  isPresetsResponse,
  isRegenerateSegmentResponse,
  isTriggerCue,
  isTriggerId,
  isTriggerIntensity,
  isTriggerMeta,
  isVoiceMeta,
  parseGainStepParam,
  validateByokApiKey,
  validateCreateCustomVoiceRequest,
  validateCreateEpisodeRequest,
  validatePatchEpisodeRequest,
  validateRegenerateSegmentRequest,
  validateTriggerCue,
  type PresetsResponse,
} from "./index.ts";
import { buildCatalogMap } from "./presets.ts";

test("preset catalog enforces locked style and pause bounds across all 6 presets", () => {
  assert.equal(PRESETS.length, 6);
  assert.equal(VOICES.length, 4);
  assert.equal(AMBIENTS.length, 4);
  assert.deepEqual(GAIN_STEPS, [0, 20, 40, 60, 80]);
  assert.deepEqual(DURATION_TIERS, [1, 3, 5, 10]);
  assert.deepEqual(PLAYBACK_MODES, ["headphones", "speaker"]);
  assert.deepEqual(SLEEP_TIMER_OPTIONS, [0, 15, 30, 60]);

  assert.equal(PRESET_MAP.sleep_breathing.pauseMaxMs, 6000);
  assert.equal(PRESET_MAP.yoshiyoshi_comfort.pauseMaxMs, 2500);
  assert.equal(PRESET_MAP.rainy_cafe_roleplay.titleJa, "雨の夜カフェ");
  assert.equal(PRESET_MAP.rainy_cafe_roleplay.defaultAmbient, "rain");
  assert.equal(PRESET_MAP.rainy_cafe_roleplay.defaultVoice, "Aoede");
  assert.equal(PRESET_MAP.sleep_clinic_roleplay.titleJa, "眠りのカウンセリング");
  assert.equal(PRESET_MAP.sleep_clinic_roleplay.defaultAmbient, "night_breeze");
  assert.equal(PRESET_MAP.sleep_clinic_roleplay.defaultVoice, "Despina");
  for (const preset of PRESETS) {
    assert.equal(isPresetMeta(preset), true);
    assert.ok(preset.lockedStyle.length > 20);
    assert.deepEqual(preset.panBounds, [-0.85, 0.85]);
    assert.equal(PRESET_MAP[preset.id], preset);
  }
  for (const [key, entry] of Object.entries(PRESET_MAP)) {
    assert.equal(entry.id, key);
  }

  for (const voice of VOICES) {
    assert.equal(isVoiceMeta(voice), true);
    assert.equal(VOICE_MAP[voice.id], voice);
  }
  for (const [key, entry] of Object.entries(VOICE_MAP)) {
    assert.equal(entry.id, key);
  }

  for (const ambient of AMBIENTS) {
    assert.equal(isAmbientMeta(ambient), true);
    assert.equal(AMBIENT_MAP[ambient.id], ambient);
  }
  for (const [key, entry] of Object.entries(AMBIENT_MAP)) {
    assert.equal(entry.id, key);
  }

  // Reordering source arrays never misaligns ID-indexed catalog maps
  const reversedPresetMap = buildCatalogMap(
    PRESET_IDS,
    [...PRESETS].reverse(),
    "preset",
  );
  for (const id of PRESET_IDS) {
    assert.equal(reversedPresetMap[id].id, id);
    assert.equal(reversedPresetMap[id], PRESET_MAP[id]);
  }
  const reversedVoiceMap = buildCatalogMap(
    VOICE_IDS,
    [...VOICES].reverse(),
    "voice",
  );
  for (const id of VOICE_IDS) {
    assert.equal(reversedVoiceMap[id].id, id);
  }
  const reversedAmbientMap = buildCatalogMap(
    AMBIENT_IDS,
    [...AMBIENTS].reverse(),
    "ambient",
  );
  for (const id of AMBIENT_IDS) {
    assert.equal(reversedAmbientMap[id].id, id);
  }
  assert.throws(
    () => buildCatalogMap(PRESET_IDS, PRESETS.slice(1), "preset"),
    /Missing preset entry/,
  );
  assert.throws(
    () => buildCatalogMap(PRESET_IDS, [...PRESETS, PRESETS[0]!], "preset"),
    /Duplicate preset id/,
  );
});

test("runtime guards accept discrete contract values and reject invalid inputs", () => {
  assert.equal(parseGainStepParam("40"), 40);
  assert.equal(parseGainStepParam(80), 80);
  assert.equal(parseGainStepParam("40.5"), null);
  assert.equal(parseGainStepParam("50"), null);

  const valid = validateCreateEpisodeRequest({
    presetId: "yoshiyoshi_comfort",
    voice: "Achernar",
    durationTargetMin: 3,
    playbackMode: "headphones",
    ambient: "rain",
    gainStep: 40,
    customHint: "  ゆっくり休みたい  ",
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value.customHint, "ゆっくり休みたい");
  }

  const invalid = validateCreateEpisodeRequest({
    presetId: "unknown_preset",
    voice: "Achernar",
    durationTargetMin: 3,
  });
  assert.equal(invalid.ok, false);
});

test("isPresetsResponse validates item structures and rejects malformed or empty tiers", () => {
  const validPayload: PresetsResponse = {
    locale: DEFAULT_LOCALE,
    presets: PRESETS,
    voices: VOICES,
    ambients: AMBIENTS,
    gainSteps: GAIN_STEPS,
    durationTiers: DURATION_TIERS,
    playbackModes: PLAYBACK_MODES,
    sleepTimerOptions: SLEEP_TIMER_OPTIONS,
  };
  assert.equal(isPresetsResponse(validPayload), true);

  assert.equal(
    isPresetsResponse({
      ...validPayload,
      presets: [null, null, null, null, null, null],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      presets: [
        PRESETS[0],
        PRESETS[0],
        PRESETS[2],
        PRESETS[3],
        PRESETS[4],
        PRESETS[5],
      ],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      voices: [{ id: "Achernar" }, VOICES[1], VOICES[2], VOICES[3]],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      ambients: [
        AMBIENTS[0],
        { ...AMBIENTS[1]!, targetLufsRange: null },
        AMBIENTS[2],
        AMBIENTS[3],
      ],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      gainSteps: [],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      durationTiers: [],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      playbackModes: [],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      sleepTimerOptions: [],
    }),
    false,
  );
});

test("validatePatchEpisodeRequest, isAuthMeResponse, and isMixUrlResponse enforce Phase 2 contracts", () => {
  assert.equal(validatePatchEpisodeRequest({}).ok, false);
  assert.equal(validatePatchEpisodeRequest({ title: "   " }).ok, false);
  assert.equal(
    validatePatchEpisodeRequest({ title: "あ".repeat(MAX_EPISODE_TITLE_CHARS + 1) }).ok,
    false,
  );
  assert.equal(
    validatePatchEpisodeRequest({ title: "雨夜\n改行不可" }).ok,
    false,
  );

  const favOnly = validatePatchEpisodeRequest({ isFavorite: true });
  assert.deepEqual(favOnly, { ok: true, value: { isFavorite: true } });

  const both = validatePatchEpisodeRequest({
    isFavorite: false,
    title: "  今夜のおやすみ  ",
  });
  assert.deepEqual(both, {
    ok: true,
    value: { isFavorite: false, title: "今夜のおやすみ" },
  });

  assert.equal(
    isAuthMeResponse({
      authenticated: true,
      authMode: "invite",
      role: "invite",
      ownerId: "inv_123",
      label: "友人A",
      quota: {
        dayBucket: "2026-12-30",
        timezone: "Asia/Tokyo",
        dailyLimitMinutes: 10,
        usedMinutes: 3,
        remainingMinutes: 7,
      },
    }),
    true,
  );
  assert.equal(
    isAuthMeResponse({
      authenticated: false,
      authMode: "invite",
      role: "visitor",
      ownerId: null,
      label: null,
      quota: null,
    }),
    true,
  );
  assert.equal(
    isAuthMeResponse({
      authenticated: true,
      authMode: "invite",
      role: "invite",
      ownerId: "inv_123",
      label: "友人A",
      quota: {
        dayBucket: "12/30/2026",
        timezone: "Asia/Tokyo",
        dailyLimitMinutes: 10,
        usedMinutes: 3,
        remainingMinutes: 7,
      },
    }),
    false,
  );

  assert.equal(
    isMixUrlResponse({
      url: "/api/episodes/ep_1/mix?ambient=rain&gainStep=40&download=1&exp=1900000000&sig=abc",
      expiresAt: "2030-03-18T00:00:00.000Z",
    }),
    true,
  );
  assert.equal(
    isMixUrlResponse({
      url: "/api/episodes/curated_1/mix?ambient=none&gainStep=0&download=0",
      expiresAt: null,
    }),
    true,
  );
  assert.equal(isMixUrlResponse({ url: "", expiresAt: null }), false);
});

test("trigger catalog, intensity guards, and TriggerCue validation maintain backward compatibility", () => {
  assert.equal(TRIGGERS.length, 4);
  assert.deepEqual(TRIGGER_IDS, [
    "soft_tapping",
    "page_turn",
    "brush_sweep",
    "ear_fluff",
  ]);
  assert.deepEqual(TRIGGER_INTENSITIES, ["off", "subtle", "medium"]);
  assert.equal(DEFAULT_TRIGGER_INTENSITY, "off");
  assert.equal(MAX_TRIGGERS_PER_SEGMENT, 2);
  assert.equal(MAX_TRIGGER_OFFSET_MS, 120_000);
  assert.deepEqual(TRIGGER_GAIN_DB_BOUNDS, [-24, -4]);

  for (const trigger of TRIGGERS) {
    assert.equal(isTriggerMeta(trigger), true);
    assert.equal(isTriggerId(trigger.id), true);
    assert.equal(TRIGGER_MAP[trigger.id], trigger);
  }
  assert.equal(isTriggerId("../evil"), false);
  assert.equal(isTriggerIntensity("subtle"), true);
  assert.equal(isTriggerIntensity("loud"), false);

  const validCue = {
    triggerId: "soft_tapping",
    offsetMs: 1200,
    panStart: -0.7,
    panEnd: -0.5,
    gainDb: -14,
  } as const;
  assert.equal(isTriggerCue(validCue), true);
  assert.equal(validateTriggerCue(validCue).ok, true);

  // Reject invalid triggerId and out-of-bounds gainDb / pan
  assert.equal(
    validateTriggerCue({ ...validCue, triggerId: "unknown_sound" }).ok,
    false,
  );
  assert.equal(validateTriggerCue({ ...validCue, gainDb: 0 }).ok, false);
  assert.equal(validateTriggerCue({ ...validCue, gainDb: -30 }).ok, false);
  assert.equal(validateTriggerCue({ ...validCue, panStart: -1.1 }).ok, false);
  assert.equal(validateTriggerCue({ ...validCue, offsetMs: -10 }).ok, false);
  assert.equal(
    validateTriggerCue({ ...validCue, offsetMs: MAX_TRIGGER_OFFSET_MS }).ok,
    true,
  );
  assert.equal(
    validateTriggerCue({ ...validCue, offsetMs: MAX_TRIGGER_OFFSET_MS + 1 }).ok,
    false,
  );
  assert.equal(validateTriggerCue({ ...validCue, offsetMs: 1e9 }).ok, false);

  // CreateEpisodeRequest accepts optional triggerIntensity and rejects unknown intensities
  const withTrigger = validateCreateEpisodeRequest({
    presetId: "yoshiyoshi_comfort",
    voice: "Achernar",
    durationTargetMin: 3,
    triggerIntensity: "medium",
  });
  assert.equal(withTrigger.ok, true);
  if (withTrigger.ok) {
    assert.equal(withTrigger.value.triggerIntensity, "medium");
  }
  assert.equal(
    validateCreateEpisodeRequest({
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 3,
      triggerIntensity: "extreme",
    }).ok,
    false,
  );

  // PresetsResponse accepts both legacy payloads (without triggers) and extended payloads (with triggers)
  const extendedPresets: PresetsResponse = {
    locale: DEFAULT_LOCALE,
    presets: PRESETS,
    voices: VOICES,
    ambients: AMBIENTS,
    triggers: TRIGGERS,
    triggerIntensities: TRIGGER_INTENSITIES,
    gainSteps: GAIN_STEPS,
    durationTiers: DURATION_TIERS,
    playbackModes: PLAYBACK_MODES,
    sleepTimerOptions: SLEEP_TIMER_OPTIONS,
  };
  assert.equal(isPresetsResponse(extendedPresets), true);
  assert.equal(
    isPresetsResponse({
      ...extendedPresets,
      triggers: [TRIGGERS[0], TRIGGERS[0], TRIGGERS[2], TRIGGERS[3]],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...extendedPresets,
      triggerIntensities: ["off", "invalid"],
    }),
    false,
  );
});

test("custom designed voice constants, guards, and episode compatibility enforce strict bounds", () => {
  assert.equal(CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS, 80);
  assert.equal(CUSTOM_VOICE_PROMPT_MAX_CHARS, 500);
  assert.equal(DEFAULT_MAX_CUSTOM_VOICES_PER_USER, 5);
  assert.equal(DEFAULT_MAX_CUSTOM_VOICES_GLOBAL, 180);
  assert.equal(MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP, 195);
  assert.equal(DESIGNED_VOICE_ID_PATTERN.test("voice_zwjl3eg2nahv"), true);

  // isDesignedVoiceId & isAnyVoiceId
  const maxDesignedId = `voice_${"a".repeat(122)}`;
  const overMaxDesignedId = `voice_${"a".repeat(123)}`;
  assert.equal(isDesignedVoiceId("voice_zwjl3eg2nahv"), true);
  assert.equal(isDesignedVoiceId(maxDesignedId), true);
  assert.equal(isDesignedVoiceId(overMaxDesignedId), false);
  assert.equal(isDesignedVoiceId("voice_ab"), false);
  assert.equal(isDesignedVoiceId("voice_../etc"), false);
  assert.equal(isDesignedVoiceId("Aoede"), false);

  assert.equal(isAnyVoiceId("Aoede"), true);
  assert.equal(isAnyVoiceId("voice_zwjl3eg2nahv"), true);
  assert.equal(isAnyVoiceId("random_voice"), false);
  assert.equal(isAnyVoiceId(""), false);

  // validateCreateCustomVoiceRequest boundaries
  const validVoiceReq = validateCreateCustomVoiceRequest({
    displayName: "  やさしい年上ボイス  ",
    prompt: "  耳元でそっとささやく温かい声  ",
    language: "ja-JP",
  });
  assert.deepEqual(validVoiceReq, {
    ok: true,
    value: {
      displayName: "やさしい年上ボイス",
      prompt: "耳元でそっとささやく温かい声",
      language: "ja-JP",
    },
  });

  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "あ".repeat(CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS),
      prompt: "い".repeat(CUSTOM_VOICE_PROMPT_MAX_CHARS),
    }).ok,
    true,
  );
  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "あ".repeat(CUSTOM_VOICE_DISPLAY_NAME_MAX_CHARS + 1),
      prompt: "valid prompt",
    }).ok,
    false,
  );
  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "valid name",
      prompt: "い".repeat(CUSTOM_VOICE_PROMPT_MAX_CHARS + 1),
    }).ok,
    false,
  );
  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "   ",
      prompt: "valid prompt",
    }).ok,
    false,
  );
  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "name\nnewline",
      prompt: "valid prompt",
    }).ok,
    false,
  );
  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "valid",
      prompt: "bad\u0007bell",
    }).ok,
    false,
  );
  assert.equal(
    validateCreateCustomVoiceRequest({
      displayName: "valid",
      prompt: "valid",
      language: "../evil",
    }).ok,
    false,
  );

  // CustomVoiceSummary, CustomVoiceLimits, List/Create responses (must reject ownerId leakage)
  const sampleSummary = {
    id: "voice_zwjl3eg2nahv",
    displayName: "やさしい年上ボイス",
    prompt: "柔らかいささやき声",
    language: "ja-JP",
    sampleUrl: "/api/voices/voice_zwjl3eg2nahv/sample?exp=1900000000&sig=abc",
    sampleDurationSec: 12.5,
    createdAt: "2027-01-02T00:00:00.000Z",
    expiresAt: "2028-01-02T00:00:00.000Z",
  };
  const limits = { perUserMax: 5, used: 1, remaining: 4 };
  assert.equal(isCustomVoiceLimits(limits), true);
  assert.equal(isCustomVoiceSummary(sampleSummary), true);
  assert.equal(
    isCustomVoiceSummary({ ...sampleSummary, ownerId: "inv_secret" }),
    false,
  );
  assert.equal(
    isListCustomVoicesResponse({ voices: [sampleSummary], limits }),
    true,
  );
  assert.equal(
    isCreateCustomVoiceResponse({ voice: sampleSummary, limits }),
    true,
  );

  // CreateEpisodeRequest / EpisodeSummary / EpisodeDetail allow both prebuilt and voice_... IDs
  const createWithCustom = validateCreateEpisodeRequest({
    presetId: "yoshiyoshi_comfort",
    voice: "voice_zwjl3eg2nahv",
    durationTargetMin: 3,
  });
  assert.equal(createWithCustom.ok, true);
  const createWithInvalid = validateCreateEpisodeRequest({
    presetId: "yoshiyoshi_comfort",
    voice: "invalid_voice_id",
    durationTargetMin: 3,
  });
  assert.equal(createWithInvalid.ok, false);

  const customEpisodeSummary = {
    id: "ep_custom_01",
    visibility: "private",
    title: "マイボイスおやすみ",
    presetId: "yoshiyoshi_comfort",
    voice: "voice_zwjl3eg2nahv",
    voiceDisplayName: "やさしい年上ボイス",
    durationTargetMin: 3,
    durationActualSec: 180,
    status: "ready",
    progressDone: 4,
    progressTotal: 4,
    errorCode: null,
    audioUrl: "/api/audio/ep_custom_01?exp=1900000000&sig=abc",
    createdAt: "2027-01-02T00:00:00.000Z",
    expiresAt: "2027-01-09T00:00:00.000Z",
  };
  assert.equal(isEpisodeSummary(customEpisodeSummary), true);
  assert.equal(
    isEpisodeDetail({ ...customEpisodeSummary, segments: null }),
    true,
  );
  assert.equal(
    isEpisodeSummary({ ...customEpisodeSummary, voice: "not_a_voice" }),
    false,
  );
});

test("validateRegenerateSegmentRequest, isRegenerateSegmentResponse, and EpisodeDetail.canRegenerateSegments enforce strict boundaries", () => {
  assert.deepEqual(ALLOWED_INLINE_TAGS, ["<short pause>", "<breath>", "<sigh>"]);
  assert.equal(isAllowedInlineTag("<short pause>"), true);
  assert.equal(isAllowedInlineTag("<breath>"), true);
  assert.equal(isAllowedInlineTag("<sigh>"), true);
  assert.equal(isAllowedInlineTag("<whisper>"), false);
  assert.equal(REGENERATE_SEGMENT_TEXT_MIN_CHARS, 1);
  assert.equal(REGENERATE_SEGMENT_TEXT_MAX_CHARS, 320);
  assert.equal(REGENERATE_SEGMENT_PAUSE_MIN_MS, 200);
  assert.equal(REGENERATE_SEGMENT_PAUSE_MAX_MS, 6000);
  assert.deepEqual(SEGMENT_EDIT_PAN_OPTIONS, [-0.75, -0.35, 0, 0.35, 0.75]);
  assert.deepEqual(SEGMENT_EDIT_PAUSE_OPTIONS_MS, [500, 1000, 1500, 2500, 4000]);

  // Empty object `{}` is valid (pure re-roll with new seed)
  assert.deepEqual(validateRegenerateSegmentRequest({}), { ok: true, value: {} });
  assert.equal(validateRegenerateSegmentRequest(null).ok, false);
  assert.equal(validateRegenerateSegmentRequest([]).ok, false);

  // Valid text with allowed inline tags, boundary pan & pauseAfterMs
  const validFull = validateRegenerateSegmentRequest({
    text: "  こんばんは。<short pause> ゆっくり深呼吸しましょうね。<breath> おやすみ。<sigh>  ",
    pan: -0.85,
    pauseAfterMs: 6000,
  });
  assert.deepEqual(validFull, {
    ok: true,
    value: {
      text: "こんばんは。<short pause> ゆっくり深呼吸しましょうね。<breath> おやすみ。<sigh>",
      pan: -0.85,
      pauseAfterMs: 6000,
    },
  });

  // -0 normalizes to 0; min boundaries accepted
  const minBounds = validateRegenerateSegmentRequest({
    text: "あ",
    pan: -0,
    pauseAfterMs: 200,
  });
  assert.equal(minBounds.ok, true);
  if (minBounds.ok) {
    assert.equal(Object.is(minBounds.value.pan, 0), true);
  }
  assert.equal(
    validateRegenerateSegmentRequest({
      text: "あ".repeat(320),
      pan: 0.85,
      pauseAfterMs: 1500,
    }).ok,
    true,
  );

  // Reject disallowed text values & inline tags
  assert.equal(validateRegenerateSegmentRequest({ text: "" }).ok, false);
  assert.equal(validateRegenerateSegmentRequest({ text: "   " }).ok, false);
  assert.equal(
    validateRegenerateSegmentRequest({ text: "あ".repeat(321) }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "改行\n禁止" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "制御\u0007文字" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<whisper>おやすみ</whisper>" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<laugh>おやすみ" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<SHORT PAUSE>おやすみ" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "＜breath＞おやすみ" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "おやすみ < 未閉じ" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "おやすみ > 孤立" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<short pause> <breath>" }).ok,
    false,
  );
  // F2: punctuation-only strings outside inline tags must be rejected
  assert.equal(validateRegenerateSegmentRequest({ text: "。。。" }).ok, false);
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<breath> …" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "！？、。" }).ok,
    false,
  );
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<short pause> ・・・ <sigh>" }).ok,
    false,
  );
  // Spoken letters or digits alongside tags/punctuation are accepted
  assert.equal(
    validateRegenerateSegmentRequest({ text: "<breath> 1、2、3…" }).ok,
    true,
  );

  // Reject invalid pan & pauseAfterMs
  assert.equal(validateRegenerateSegmentRequest({ pan: -0.86 }).ok, false);
  assert.equal(validateRegenerateSegmentRequest({ pan: 0.86 }).ok, false);
  assert.equal(validateRegenerateSegmentRequest({ pan: Number.NaN }).ok, false);
  assert.equal(
    validateRegenerateSegmentRequest({ pan: Number.POSITIVE_INFINITY }).ok,
    false,
  );
  assert.equal(validateRegenerateSegmentRequest({ pauseAfterMs: 199 }).ok, false);
  assert.equal(validateRegenerateSegmentRequest({ pauseAfterMs: 6001 }).ok, false);
  assert.equal(
    validateRegenerateSegmentRequest({ pauseAfterMs: 1200.5 }).ok,
    false,
  );

  // CreateEpisodeRequest supports both new roleplay presets
  assert.equal(
    validateCreateEpisodeRequest({
      presetId: "rainy_cafe_roleplay",
      voice: "Aoede",
      durationTargetMin: 3,
    }).ok,
    true,
  );
  assert.equal(
    validateCreateEpisodeRequest({
      presetId: "sleep_clinic_roleplay",
      voice: "Despina",
      durationTargetMin: 5,
    }).ok,
    true,
  );

  // EpisodeDetail.canRegenerateSegments & RegenerateSegmentResponse guard
  const detail = {
    id: "ep_regen_01",
    visibility: "private" as const,
    title: "雨の夜カフェ",
    presetId: "rainy_cafe_roleplay" as const,
    voice: "Aoede" as const,
    durationTargetMin: 1 as const,
    durationActualSec: 42.5,
    status: "ready" as const,
    progressDone: 3,
    progressTotal: 3,
    errorCode: null,
    audioUrl: "/api/audio/ep_regen_01?exp=1900000000&sig=abc&v=1735776000001",
    createdAt: "2027-01-02T00:00:00.000Z",
    expiresAt: "2027-01-09T00:00:00.000Z",
    segments: [
      { index: 0, text: "いらっしゃいませ。", pauseAfterMs: 1200, panStart: -0.35, panEnd: -0.35 },
    ],
    canRegenerateSegments: true,
  };
  assert.equal(isEpisodeDetail(detail), true);
  assert.equal(
    isEpisodeDetail({ ...detail, canRegenerateSegments: "yes" }),
    false,
  );
  assert.equal(
    isRegenerateSegmentResponse({
      episode: detail,
      regeneratedIndex: 0,
      audioVersion: "1735776000001",
    }),
    true,
  );
  assert.equal(
    isRegenerateSegmentResponse({
      episode: detail,
      regeneratedIndex: -1,
      audioVersion: "1735776000001",
    }),
    false,
  );
  assert.equal(
    isRegenerateSegmentResponse({
      episode: detail,
      regeneratedIndex: 0,
      audioVersion: "",
    }),
    false,
  );
});

test("PR9 BYOK constants, validateByokApiKey, and extended AuthMeResponse preserve backward compatibility", () => {
  assert.equal(BYOK_API_KEY_HEADER, "X-Gemini-Api-Key");
  assert.equal(DEFAULT_MAX_PRIVATE_EPISODES_PER_USER, 20);
  assert.equal(BYOK_API_KEY_MIN_CHARS, 16);
  assert.equal(BYOK_API_KEY_MAX_CHARS, 256);
  assert.equal(MAX_PRIVATE_EPISODES_PER_USER_CEILING, 500);
  assert.equal(DEFAULT_BYOK_CONCURRENCY, 2);
  assert.equal(MAX_BYOK_CONCURRENCY_CEILING, 8);

  // validateByokApiKey enforces 16..256 visible ASCII chars without whitespace/control chars
  assert.deepEqual(validateByokApiKey("  AIzaSyDemoKey1234567890  "), {
    ok: true,
    value: "AIzaSyDemoKey1234567890",
  });
  assert.equal(validateByokApiKey("a".repeat(16)).ok, true);
  assert.equal(validateByokApiKey("a".repeat(256)).ok, true);
  assert.equal(validateByokApiKey("a".repeat(15)).ok, false);
  assert.equal(validateByokApiKey("a".repeat(257)).ok, false);
  assert.equal(validateByokApiKey("AIzaSyBad Key1234567890").ok, false);
  assert.equal(validateByokApiKey("AIzaSyBad\nKey1234567890").ok, false);
  assert.equal(validateByokApiKey("AIzaSyBad\u0007Key1234567890").ok, false);
  assert.equal(validateByokApiKey("日本語のキーは不可です1234567890").ok, false);
  assert.equal(validateByokApiKey(1234567890123456).ok, false);

  const legacyMe = {
    authenticated: true,
    authMode: "invite" as const,
    role: "invite" as const,
    ownerId: "inv_legacy",
    label: "友人A",
    quota: {
      dayBucket: "2027-01-02",
      timezone: "Asia/Tokyo",
      dailyLimitMinutes: 10,
      usedMinutes: 2,
      remainingMinutes: 8,
    },
  };
  // Backward compatible when optional fields are omitted
  assert.equal(isAuthMeResponse(legacyMe), true);

  // Valid when new optional fields are present
  assert.equal(
    isAuthMeResponse({
      ...legacyMe,
      byokEnabled: true,
      privateEpisodeCount: 0,
      maxPrivateEpisodesPerUser: 20,
    }),
    true,
  );
  assert.equal(
    isAuthMeResponse({
      ...legacyMe,
      byokEnabled: false,
      privateEpisodeCount: 5,
      maxPrivateEpisodesPerUser: 50,
    }),
    true,
  );

  // Strict type checks when optional fields are present with invalid values
  assert.equal(
    isAuthMeResponse({ ...legacyMe, byokEnabled: "true" }),
    false,
  );
  assert.equal(
    isAuthMeResponse({ ...legacyMe, privateEpisodeCount: -1 }),
    false,
  );
  assert.equal(
    isAuthMeResponse({ ...legacyMe, privateEpisodeCount: 1.5 }),
    false,
  );
  assert.equal(
    isAuthMeResponse({ ...legacyMe, privateEpisodeCount: "2" }),
    false,
  );
  assert.equal(
    isAuthMeResponse({ ...legacyMe, maxPrivateEpisodesPerUser: 0 }),
    false,
  );
  assert.equal(
    isAuthMeResponse({ ...legacyMe, maxPrivateEpisodesPerUser: 20.5 }),
    false,
  );
  assert.equal(
    isAuthMeResponse({ ...legacyMe, maxPrivateEpisodesPerUser: "20" }),
    false,
  );
});
