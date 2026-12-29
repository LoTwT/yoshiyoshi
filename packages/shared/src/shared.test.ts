import assert from "node:assert/strict";
import test from "node:test";
import {
  AMBIENTS,
  DURATION_TIERS,
  GAIN_STEPS,
  PLAYBACK_MODES,
  PRESETS,
  PRESET_MAP,
  SLEEP_TIMER_OPTIONS,
  VOICES,
  parseGainStepParam,
  validateCreateEpisodeRequest,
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
    assert.ok(preset.lockedStyle.length > 20);
    assert.deepEqual(preset.panBounds, [-0.85, 0.85]);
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
