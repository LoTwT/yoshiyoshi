import assert from "node:assert/strict";
import test from "node:test";
import {
  AMBIENTS,
  DEFAULT_LOCALE,
  DURATION_TIERS,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_MAP,
  SLEEP_TIMER_OPTIONS,
  VOICES,
  isAmbientMeta,
  isPresetMeta,
  isPresetsResponse,
  isVoiceMeta,
  parseGainStepParam,
  validateCreateEpisodeRequest,
  type PresetsResponse,
} from "./index.ts";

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
  }
  for (const voice of VOICES) {
    assert.equal(isVoiceMeta(voice), true);
  }
  for (const ambient of AMBIENTS) {
    assert.equal(isAmbientMeta(ambient), true);
  }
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
