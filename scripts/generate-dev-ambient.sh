#!/usr/bin/env bash
# Compatible with macOS /bin/bash 3.2.
# Deterministically generates 3 stereo 44.1kHz -29 LUFS long-loop MP3 ambient fixtures
# into gitignored data/ambient/ with smooth 1.5s start/end envelopes.

set -euo pipefail

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "error: ffmpeg is required but was not found in PATH" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="${AMBIENT_OUT_DIR:-$REPO_ROOT/data/ambient}"
DURATION="${AMBIENT_DURATION_SEC-96}"
FADE_SEC="1.5"

case "$DURATION" in
  "" | *[!0-9.]* | *.*.* | .* | *.)
    echo "error: AMBIENT_DURATION_SEC must be a positive decimal number between 4 and 3600 (got: $DURATION)" >&2
    exit 1
    ;;
esac

FADE_OUT_START="$(LC_ALL=C awk -v d="$DURATION" -v f="$FADE_SEC" 'BEGIN {
  val = d + 0
  fade = f + 0
  if (val >= 4 && val <= 3600) {
    printf "%.2f", val - fade
    exit 0
  }
  exit 1
}')" || {
  echo "error: AMBIENT_DURATION_SEC must be between 4 and 3600 (got: $DURATION)" >&2
  exit 1
}

mkdir -p "$OUT_DIR"

render_track() {
  local track_id="$1"
  local color_l="$2"
  local seed_l="$3"
  local color_r="$4"
  local seed_r="$5"
  local shape_filter="$6"
  local out_file="$OUT_DIR/${track_id}.mp3"

  echo "[ambient] generating ${track_id}.mp3 (${DURATION}s, 44.1kHz stereo, -29 LUFS)..."
  ffmpeg -hide_banner -loglevel error \
    -f lavfi -i "anoisesrc=c=${color_l}:r=44100:d=${DURATION}:seed=${seed_l}" \
    -f lavfi -i "anoisesrc=c=${color_r}:r=44100:d=${DURATION}:seed=${seed_r}" \
    -filter_complex "[0:a][1:a]amerge=inputs=2,${shape_filter},loudnorm=I=-29:TP=-3:LRA=7,afade=t=in:st=0:d=${FADE_SEC},afade=t=out:st=${FADE_OUT_START}:d=${FADE_SEC},aformat=sample_rates=44100:channel_layouts=stereo[out]" \
    -map "[out]" \
    -ar 44100 \
    -ac 2 \
    -c:a libmp3lame \
    -b:a 128k \
    -write_xing 1 \
    -y "$out_file"
}

render_track \
  "rain" \
  "pink" "101" \
  "pink" "102" \
  "highpass=f=180,lowpass=f=6500"

render_track \
  "fireplace" \
  "brown" "201" \
  "brown" "202" \
  "highpass=f=55,lowpass=f=2400,equalizer=f=240:t=q:w=1.0:g=2.0"

render_track \
  "night_breeze" \
  "brown" "301" \
  "brown" "302" \
  "highpass=f=80,lowpass=f=1400,tremolo=f=0.12:d=0.25"

echo "[ambient] generated 3 tracks in $OUT_DIR"
