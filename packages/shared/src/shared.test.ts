import assert from "node:assert/strict";
import test from "node:test";
import {
  AMBIENTS,
  AMBIENT_IDS,
  AMBIENT_MAP,
  DEFAULT_LOCALE,
  DEFAULT_TRIGGER_INTENSITY,
  DURATION_TIERS,
  GAIN_STEPS,
  MAX_EPISODE_TITLE_CHARS,
  MAX_TRIGGERS_PER_SEGMENT,
  MAX_TRIGGER_OFFSET_MS,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_IDS,
  PRESET_MAP,
  SLEEP_TIMER_OPTIONS,
  TRIGGERS,
  TRIGGER_GAIN_DB_BOUNDS,
  TRIGGER_IDS,
  TRIGGER_INTENSITIES,
  TRIGGER_MAP,
  VOICES,
  VOICE_IDS,
  VOICE_MAP,
  isAmbientMeta,
  isAuthMeResponse,
  isMixUrlResponse,
  isPresetMeta,
  isPresetsResponse,
  isTriggerCue,
  isTriggerId,
  isTriggerIntensity,
  isTriggerMeta,
  isVoiceMeta,
  parseGainStepParam,
  validateCreateEpisodeRequest,
  validatePatchEpisodeRequest,
  validateTriggerCue,
  type PresetsResponse,
} from "./index.ts";
import { buildCatalogMap } from "./presets.ts";

test("preset catalog enforces locked style and pause bounds", () => {
  assert.equal(PRESETS.length, 4);
  assert.equal(VOICES.length, 4);
  assert.equal(AMBIENTS.length, 4);
  assert.deepEqual(GAIN_STEPS, [0, 20, 40, 60, 80]);
  assert.deepEqual(DURATION_TIERS, [1, 3, 5, 10]);
  assert.deepEqual(PLAYBACK_MODES, ["headphones", "speaker"]);
  assert.deepEqual(SLEEP_TIMER_OPTIONS, [0, 15, 30, 60]);

  assert.equal(PRESET_MAP.sleep_breathing.pauseMaxMs, 6000);
  assert.equal(PRESET_MAP.yoshiyoshi_comfort.pauseMaxMs, 2500);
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
      presets: [null, null, null, null],
    }),
    false,
  );
  assert.equal(
    isPresetsResponse({
      ...validPayload,
      presets: [PRESETS[0], PRESETS[0], PRESETS[2], PRESETS[3]],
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
