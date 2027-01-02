#!/usr/bin/env bash
# Compatible with macOS /bin/bash 3.2.
# Deterministically generates 4 gentle mono 24kHz 16-bit PCM WAV trigger fixtures
# into gitignored data/triggers/ with smooth fade envelopes and verifies each with ffprobe.

set -euo pipefail

if [ "$#" -ne 0 ]; then
  echo "error: generate-dev-triggers.sh does not accept positional arguments (got: $*)" >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "error: ffmpeg is required but was not found in PATH" >&2
  exit 1
fi

if ! command -v ffprobe >/dev/null 2>&1; then
  echo "error: ffprobe is required but was not found in PATH" >&2
  exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="${TRIGGERS_OUT_DIR:-$REPO_ROOT/data/triggers}"

mkdir -p -- "$OUT_DIR"
OUT_DIR="$(cd -- "$OUT_DIR" && pwd)"

verify_trigger_wav() {
  local wav_path="$1"
  local probe_line
  probe_line="$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name,sample_rate,channels,duration -of csv=p=0 -i "$wav_path")"

  local codec sample_rate channels duration
  IFS=',' read -r codec sample_rate channels duration <<EOF
$probe_line
EOF

  if [ "$codec" != "pcm_s16le" ] || [ "$sample_rate" != "24000" ] || [ "$channels" != "1" ]; then
    echo "error: trigger WAV failed format verification ($wav_path): codec=$codec sample_rate=$sample_rate channels=$channels" >&2
    exit 1
  fi

  LC_ALL=C awk -v d="$duration" 'BEGIN {
    val = d + 0
    if (val >= 1.45 && val <= 4.05) {
      exit 0
    }
    exit 1
  }' || {
    echo "error: trigger WAV duration out of [1.5, 4.0]s range ($wav_path): duration=$duration" >&2
    exit 1
  }

  echo "[triggers] verified $(basename -- "$wav_path"): codec=$codec rate=${sample_rate}Hz ch=$channels duration=${duration}s"
}

render_trigger_noise() {
  local trigger_id="$1"
  local color="$2"
  local seed="$3"
  local duration="$4"
  local fade_in="$5"
  local fade_out_start="$6"
  local fade_out="$7"
  local shape_filter="$8"
  local out_file="$OUT_DIR/${trigger_id}.wav"

  echo "[triggers] generating ${trigger_id}.wav (${duration}s, 24kHz mono s16le)..."
  ffmpeg -nostdin -hide_banner -loglevel error \
    -f lavfi -i "anoisesrc=c=${color}:r=24000:d=${duration}:seed=${seed}" \
    -filter_complex "[0:a]${shape_filter},afade=t=in:st=0:d=${fade_in},afade=t=out:st=${fade_out_start}:d=${fade_out},alimiter=limit=-4dB:level=false,aformat=sample_rates=24000:channel_layouts=mono[out]" \
    -map "[out]" \
    -ar 24000 \
    -ac 1 \
    -c:a pcm_s16le \
    -y "$out_file"

  verify_trigger_wav "$out_file"
}

# 1. soft_tapping: gentle rhythmic muffled wooden finger taps (2.2s)
echo "[triggers] generating soft_tapping.wav (2.2s, 24kHz mono s16le)..."
ffmpeg -nostdin -hide_banner -loglevel error \
  -f lavfi -i "anoisesrc=c=pink:r=24000:d=2.2:seed=701" \
  -f lavfi -i "sine=frequency=185:sample_rate=24000:duration=2.2" \
  -filter_complex "[0:a]highpass=f=320,lowpass=f=2600,equalizer=f=950:t=q:w=1.4:g=3.0,volume=1.35[tap_n];[1:a]lowpass=f=400,volume=0.22[tap_b];[tap_n][tap_b]amix=inputs=2:normalize=false,tremolo=f=2.4:d=0.92,afade=t=in:st=0:d=0.18,afade=t=out:st=1.82:d=0.38,alimiter=limit=-4dB:level=false,aformat=sample_rates=24000:channel_layouts=mono[out]" \
  -map "[out]" \
  -ar 24000 \
  -ac 1 \
  -c:a pcm_s16le \
  -y "$OUT_DIR/soft_tapping.wav"
verify_trigger_wav "$OUT_DIR/soft_tapping.wav"

# 2. page_turn: gentle soft paper rustle sweep (2.0s)
render_trigger_noise \
  "page_turn" \
  "pink" "702" "2.0" \
  "0.35" "1.40" "0.60" \
  "highpass=f=680,lowpass=f=4200,equalizer=f=1800:t=q:w=1.1:g=2.5,tremolo=f=0.85:d=0.55,volume=1.35"

# 3. brush_sweep: delicate airy bristle sweep across ear (2.6s)
render_trigger_noise \
  "brush_sweep" \
  "pink" "703" "2.6" \
  "0.40" "1.95" "0.65" \
  "highpass=f=1100,lowpass=f=5600,equalizer=f=2700:t=q:w=1.0:g=1.8,tremolo=f=0.65:d=0.45,volume=1.35"

# 4. ear_fluff: warm cocooning fluffy ear-pick rustle (2.8s)
render_trigger_noise \
  "ear_fluff" \
  "brown" "704" "2.8" \
  "0.45" "2.10" "0.70" \
  "highpass=f=140,lowpass=f=1600,equalizer=f=320:t=q:w=1.0:g=2.2,tremolo=f=0.75:d=0.42,volume=1.25"

echo "[triggers] generated and verified 4 mono 24kHz WAV triggers in $OUT_DIR"
