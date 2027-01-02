#!/usr/bin/env bash
# Compatible with macOS /bin/bash 3.2.
# Loads GEMINI_API_KEY (preferring GEMINI_API_KEY over FURIFURI_GEMINI_API_KEY)
# from ~/.furifuri.env inside an isolated subshell without echoing any secret values,
# then executes the on-demand Gemini v1beta Voice Design contract probe.

set +x
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${FURIFURI_ENV_FILE:-$HOME/.furifuri.env}"

if [ -z "${GEMINI_API_KEY:-}" ] && [ -e "$ENV_FILE" ]; then
  if [ ! -f "$ENV_FILE" ] || [ ! -r "$ENV_FILE" ]; then
    echo "error: failed to load environment file: $ENV_FILE" >&2
    exit 1
  fi

  RESOLVED_KEY="$(
    set +x
    set -euo pipefail
    unset GEMINI_API_KEY FURIFURI_GEMINI_API_KEY || true
    # shellcheck disable=SC1090
    . "$ENV_FILE" >/dev/null 2>&1 || exit 1
    set +x
    if [ -n "${GEMINI_API_KEY:-}" ]; then
      printf '%s' "$GEMINI_API_KEY"
    elif [ -n "${FURIFURI_GEMINI_API_KEY:-}" ]; then
      printf '%s' "$FURIFURI_GEMINI_API_KEY"
    fi
  )" || {
    echo "error: failed to load environment file: $ENV_FILE" >&2
    exit 1
  }

  if [ -n "$RESOLVED_KEY" ]; then
    export GEMINI_API_KEY="$RESOLVED_KEY"
  fi
  unset RESOLVED_KEY || true
fi

if [ -z "${GEMINI_API_KEY:-}" ] && [ -n "${FURIFURI_GEMINI_API_KEY:-}" ]; then
  export GEMINI_API_KEY="$FURIFURI_GEMINI_API_KEY"
fi

unset FURIFURI_GEMINI_API_KEY || true

if [ -z "${GEMINI_API_KEY:-}" ]; then
  echo "error: GEMINI_API_KEY is not configured" >&2
  exit 1
fi

exec node "$REPO_ROOT/apps/server/src/gemini/probe-voice-design.ts" "$@"
