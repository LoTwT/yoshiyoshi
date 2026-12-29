import {
  GAIN_STEPS,
  type AmbientId,
  type GainStep,
  type SleepTimerMinutes,
} from "@yoshiyoshi/shared";

/** Final 10-second fade-out window before sleep timer or 60-min safety stop. */
export const SLEEP_FADE_WINDOW_MS = 10_000;

/**
 * Even when sleep timer is set to "关闭" (`0`), looping ambient audio
 * automatically fades out and stops after at most 60 minutes to prevent
 * all-night battery drain.
 */
export const UNATTENDED_AMBIENT_CAP_MINUTES = 60;
export const UNATTENDED_AMBIENT_CAP_MS = UNATTENDED_AMBIENT_CAP_MINUTES * 60_000;

const EXPONENTIAL_FADE_STEEPNESS = 4;
const EXPONENTIAL_DENOMINATOR = Math.exp(EXPONENTIAL_FADE_STEEPNESS) - 1;

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Smooth exponential fade-out curve on `[0, fadeWindowMs]`:
 * - `remainingMs >= fadeWindowMs` -> `1`
 * - `remainingMs <= 0` -> `0`
 * - `(0, fadeWindowMs)` -> `(exp(k * u) - 1) / (exp(k) - 1)` where `u = remainingMs / fadeWindowMs`.
 *
 * Continuous at both endpoints (`g(1) = 1`, `g(0) = 0`) with natural perceptual
 * dB attenuation (~ -18.5 dB at midpoint 5s) and zero step pop on final stop.
 */
export function computeSleepFadeMultiplier(
  remainingMs: number,
  fadeWindowMs: number = SLEEP_FADE_WINDOW_MS,
): number {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return 0;
  }
  if (!Number.isFinite(fadeWindowMs) || fadeWindowMs <= 0) {
    return 1;
  }
  if (remainingMs >= fadeWindowMs) {
    return 1;
  }
  const u = remainingMs / fadeWindowMs;
  return clampUnit(
    (Math.exp(EXPONENTIAL_FADE_STEEPNESS * u) - 1) / EXPONENTIAL_DENOMINATOR,
  );
}

/**
 * Resolves the active auto-stop duration in milliseconds:
 * - Explicit sleep timer (`15 / 30 / 60` min) -> `sleepTimerMinutes * 60_000`
 * - Sleep timer `"off"` (`0`) with active ambient bed -> `60 * 60_000` safety cap
 * - Sleep timer `"off"` (`0`) with no ambient (`"none"`) -> `null` (voice ends naturally)
 */
export function resolveEffectiveAutoStopMs(
  sleepTimerMinutes: SleepTimerMinutes,
  hasAmbientAudio: boolean,
): number | null {
  if (sleepTimerMinutes > 0) {
    return sleepTimerMinutes * 60_000;
  }
  if (hasAmbientAudio) {
    return UNATTENDED_AMBIENT_CAP_MS;
  }
  return null;
}

export interface AmbientContinuationCheck {
  readonly ambient: AmbientId;
  readonly ambientVolumeLinear: number;
  readonly remainingAutoStopMs: number | null;
}

/**
 * Determines whether the looping ambient bed should keep playing after the
 * voice track reaches its `end` event.
 */
export function shouldContinueAmbientAfterVoiceEnd(
  check: AmbientContinuationCheck,
): boolean {
  if (check.ambient === "none") {
    return false;
  }
  if (!Number.isFinite(check.ambientVolumeLinear) || check.ambientVolumeLinear <= 0) {
    return false;
  }
  if (check.remainingAutoStopMs === null || check.remainingAutoStopMs <= 0) {
    return false;
  }
  return true;
}

/**
 * Snaps an arbitrary linear gain `[0, 1]` to the nearest server-whitelisted
 * discrete `GainStep` (`0 | 20 | 40 | 60 | 80`).
 */
export function snapLinearToGainStep(linear: number): GainStep {
  const pct = clampUnit(linear) * 100;
  let best: GainStep = GAIN_STEPS[0]!;
  let bestDist = Math.abs(pct - best);
  for (let i = 1; i < GAIN_STEPS.length; i += 1) {
    const candidate = GAIN_STEPS[i]!;
    const dist = Math.abs(pct - candidate);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

export function formatClockSec(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatRemainingCountdown(remainingMs: number | null): string {
  if (remainingMs === null || !Number.isFinite(remainingMs)) {
    return "オフ";
  }
  const ceilSec = Math.max(0, Math.ceil(remainingMs / 1000));
  return formatClockSec(ceilSec);
}
