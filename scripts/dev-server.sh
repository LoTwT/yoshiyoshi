#!/usr/bin/env bash
# Compatible with macOS /bin/bash 3.2.
# Loads ~/.furifuri.env in process scope and maps FURIFURI_GEMINI_API_KEY -> GEMINI_API_KEY
# without ever echoing secret values.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${FURIFURI_ENV_FILE:-$HOME/.furifuri.env}"

if [ -z "${GEMINI_API_KEY:-}" ] && [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE" >/dev/null 2>&1
  set +a
  if [ -z "${GEMINI_API_KEY:-}" ] && [ -n "${FURIFURI_GEMINI_API_KEY:-}" ]; then
    export GEMINI_API_KEY="$FURIFURI_GEMINI_API_KEY"
  fi
fi

unset FURIFURI_GEMINI_API_KEY || true

export YOSHI_HOST="${YOSHI_HOST:-127.0.0.1}"
export YOSHI_PORT="${YOSHI_PORT:-8787}"

if [ "${YOSHI_NO_WATCH:-0}" = "1" ]; then
  exec pnpm --dir "$REPO_ROOT" --filter @yoshiyoshi/server start
else
  exec pnpm --dir "$REPO_ROOT" --filter @yoshiyoshi/server dev
fi
