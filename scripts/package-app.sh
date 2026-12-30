#!/usr/bin/env bash
# Cross-platform production packager for yoshiyoshi (NSH 0.10.1: web | macos | android).
# Compatible with macOS /bin/bash 3.2 (no associative arrays, mapfile, or bash 4+ expansions).
# Never modifies Git-tracked apps/app/nsh.json or source files; builds from an isolated
# temporary staging copy and always cleans up via `trap EXIT`.

set -euo pipefail

CALLER_PWD="$(pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_SRC_DIR="$REPO_ROOT/apps/app"

TARGET=""
OUT_DIR_RAW=""
API_ORIGIN=""
SAME_ORIGIN="0"
R2_ORIGINS_RAW=""
R2_ORIGIN_FLAG_COUNT="0"

usage() {
  cat <<'EOF'
Usage:
  bash scripts/package-app.sh --target <web|macos|android> [options]

Required:
  --target <web|macos|android>   Target platform to package

API Origin (choose one):
  --same-origin                  Web only: emit relative `/api/*` requests for single-container Hono hosting
  --api-origin <https://domain>  Production HTTPS API origin (required for macos & android; supported on web)

Optional:
  --r2-origin <https://domain>   Cloudflare R2 HTTPS origin(s) for 302 audio redirects (repeatable or comma-separated)
  --out <dir>                    Output directory (default: <repo>/dist/packages)
  -h, --help                     Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --target)
      if [ "$#" -lt 2 ]; then
        echo "error: --target requires a value (web | macos | android)" >&2
        exit 1
      fi
      TARGET="$2"
      shift 2
      ;;
    --target=*)
      TARGET="${1#--target=}"
      shift
      ;;
    --out)
      if [ "$#" -lt 2 ]; then
        echo "error: --out requires a directory path" >&2
        exit 1
      fi
      OUT_DIR_RAW="$2"
      shift 2
      ;;
    --out=*)
      OUT_DIR_RAW="${1#--out=}"
      shift
      ;;
    --api-origin)
      if [ "$#" -lt 2 ]; then
        echo "error: --api-origin requires an https:// URL" >&2
        exit 1
      fi
      API_ORIGIN="$2"
      shift 2
      ;;
    --api-origin=*)
      API_ORIGIN="${1#--api-origin=}"
      shift
      ;;
    --same-origin)
      SAME_ORIGIN="1"
      shift
      ;;
    --r2-origin)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "error: --r2-origin requires at least one https:// URL" >&2
        exit 1
      fi
      R2_ORIGIN_FLAG_COUNT="$((R2_ORIGIN_FLAG_COUNT + 1))"
      if [ -z "$R2_ORIGINS_RAW" ]; then
        R2_ORIGINS_RAW="$2"
      else
        R2_ORIGINS_RAW="${R2_ORIGINS_RAW}
$2"
      fi
      shift 2
      ;;
    --r2-origin=*)
      R2_ORIGIN_VAL="${1#--r2-origin=}"
      if [ -z "$R2_ORIGIN_VAL" ]; then
        echo "error: --r2-origin requires at least one https:// URL" >&2
        exit 1
      fi
      R2_ORIGIN_FLAG_COUNT="$((R2_ORIGIN_FLAG_COUNT + 1))"
      if [ -z "$R2_ORIGINS_RAW" ]; then
        R2_ORIGINS_RAW="$R2_ORIGIN_VAL"
      else
        R2_ORIGINS_RAW="${R2_ORIGINS_RAW}
$R2_ORIGIN_VAL"
      fi
      shift
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$TARGET" in
  web | macos | android) ;;
  "")
    echo "error: --target <web|macos|android> is required" >&2
    usage >&2
    exit 1
    ;;
  *)
    echo "error: unsupported --target '$TARGET' (expected: web | macos | android)" >&2
    exit 1
    ;;
esac

if [ "$SAME_ORIGIN" = "1" ] && [ -n "$API_ORIGIN" ]; then
  echo "error: --same-origin and --api-origin are mutually exclusive" >&2
  exit 1
fi

if [ "$SAME_ORIGIN" = "1" ] && [ "$TARGET" != "web" ]; then
  echo "error: --same-origin is only supported for --target web; --target $TARGET requires --api-origin https://<domain>" >&2
  exit 1
fi

if [ "$SAME_ORIGIN" = "0" ] && [ -z "$API_ORIGIN" ]; then
  if [ "$TARGET" = "web" ]; then
    echo "error: --target web requires either --same-origin or --api-origin https://<domain>" >&2
  else
    echo "error: --target $TARGET requires --api-origin https://<domain>" >&2
  fi
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node (>= 26.0.0) is required in PATH" >&2
  exit 1
fi

if ! command -v nsh >/dev/null 2>&1; then
  echo "error: nsh CLI (0.10.1) was not found in PATH" >&2
  echo "hint:  Install NSH with: curl -fsSL https://nsh.dev/install.sh | sh" >&2
  exit 1
fi

if [ -z "$OUT_DIR_RAW" ]; then
  OUT_DIR="$REPO_ROOT/dist/packages"
else
  case "$OUT_DIR_RAW" in
    /*) OUT_DIR="$OUT_DIR_RAW" ;;
    *) OUT_DIR="$CALLER_PWD/$OUT_DIR_RAW" ;;
  esac
fi

check_nsh_component_installed() {
  local component_name="$1"
  local list_output
  list_output="$(nsh component list 2>&1)" || {
    echo "error: failed to inspect installed NSH components via 'nsh component list'" >&2
    return 1
  }
  COMPONENT_LIST_RAW="$list_output" node - "$component_name" <<'NODE'
const target = process.argv[2];
const raw = process.env.COMPONENT_LIST_RAW || "";
const stripped = raw.replace(/\x1b\[[0-9;]*m/g, "");
const lines = stripped.split(/\r?\n/);
for (const line of lines) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const match = /^([A-Za-z0-9_-]+)\s+(installed|not installed)\b/.exec(trimmed);
  if (match && match[1] === target) {
    process.exit(match[2] === "installed" ? 0 : 2);
  }
}
process.exit(3);
NODE
}

# Pre-flight target runtime & SDK verification (never silently install host components!)
case "$TARGET" in
  web)
    if ! check_nsh_component_installed "web"; then
      echo "error: NSH component 'web' is not installed (required for --target web)." >&2
      echo "hint:  Run on your host machine: nsh component add web" >&2
      exit 1
    fi
    ;;
  macos)
    if [ "$(uname -s)" != "Darwin" ]; then
      echo "error: --target macos requires a macOS host (current OS: $(uname -s))." >&2
      exit 1
    fi
    if ! check_nsh_component_installed "macos-linker"; then
      echo "error: NSH component 'macos-linker' is not installed (required for --target macos)." >&2
      echo "hint:  Install it explicitly before packaging:" >&2
      echo "         nsh component add macos-linker" >&2
      exit 1
    fi
    ;;
  android)
    if ! check_nsh_component_installed "android"; then
      echo "error: NSH component 'android' is not installed (required for --target android)." >&2
      echo "hint:  Install it explicitly before packaging:" >&2
      echo "         nsh component add android" >&2
      exit 1
    fi
    RESOLVED_ANDROID_SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
    if [ -z "$RESOLVED_ANDROID_SDK" ] || [ ! -d "$RESOLVED_ANDROID_SDK" ]; then
      echo "error: Android SDK environment variable ANDROID_HOME (or ANDROID_SDK_ROOT) is not configured or directory does not exist." >&2
      echo "hint:  Install Android SDK (Platform 36 + Build-Tools) and export ANDROID_HOME, e.g.:" >&2
      echo "         export ANDROID_HOME=\"\$HOME/Library/Android/sdk\"" >&2
      echo "         export ANDROID_SDK_ROOT=\"\$ANDROID_HOME\"" >&2
      exit 1
    fi
    ;;
esac

if [ ! -f "$REPO_ROOT/packages/shared/dist/index.js" ]; then
  if ! command -v pnpm >/dev/null 2>&1; then
    echo "error: @yoshiyoshi/shared is not built and pnpm was not found in PATH" >&2
    exit 1
  fi
  echo "[package-app] building @yoshiyoshi/shared..."
  pnpm --dir "$REPO_ROOT" --filter @yoshiyoshi/shared build
fi

if [ ! -d "$APP_SRC_DIR/node_modules" ]; then
  echo "error: $APP_SRC_DIR/node_modules is missing; run 'pnpm install' first" >&2
  exit 1
fi

STAGE_ROOT=""
cleanup() {
  if [ -n "$STAGE_ROOT" ] && [ -d "$STAGE_ROOT" ]; then
    rm -rf "$STAGE_ROOT"
  fi
}
trap cleanup EXIT INT TERM

STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/yoshiyoshi-pkg.XXXXXX")"
STAGE_APP_DIR="$STAGE_ROOT/app"
mkdir -p "$STAGE_APP_DIR"

cp "$APP_SRC_DIR/App.tsx" "$STAGE_APP_DIR/App.tsx"
cp "$APP_SRC_DIR/package.json" "$STAGE_APP_DIR/package.json"
cp "$APP_SRC_DIR/tsconfig.json" "$STAGE_APP_DIR/tsconfig.json"
cp -R "$APP_SRC_DIR/src" "$STAGE_APP_DIR/src"
cp -R "$APP_SRC_DIR/web" "$STAGE_APP_DIR/web"
ln -s "$APP_SRC_DIR/node_modules" "$STAGE_APP_DIR/node_modules"

# Generate production-converged nsh.json and src/build-config.ts inside STAGE_APP_DIR
node - "$APP_SRC_DIR/nsh.json" "$STAGE_APP_DIR" "$TARGET" "$SAME_ORIGIN" "$API_ORIGIN" "$R2_ORIGIN_FLAG_COUNT" "$R2_ORIGINS_RAW" <<'NODE'
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const [
  ,
  ,
  sourceManifestPath,
  stageAppDir,
  target,
  sameOriginFlag,
  rawApiOrigin,
  rawR2FlagCount,
  rawR2Origins,
] = process.argv;

const FORBIDDEN_LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "10.0.2.2",
  "::1",
  "[::1]",
]);

function isForbiddenHost(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    FORBIDDEN_LOOPBACK_HOSTS.has(clean) ||
    clean.endsWith(".localhost") ||
    clean.startsWith("127.")
  ) {
    return true;
  }
  if (net.isIP(clean) === 6 && (clean === "::1" || clean === "::")) {
    return true;
  }
  return false;
}

function parseStrictHttpsOrigin(raw, flagName) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${flagName} must be a valid HTTPS origin URL (got: ${raw})`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `${flagName} must use https:// in production packages (got: ${parsed.protocol})`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${flagName} must not include credentials`);
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error(
      `${flagName} must be a bare origin (https://host[:port]) without path, query, or hash (got: ${raw})`,
    );
  }
  if (isForbiddenHost(parsed.hostname)) {
    throw new Error(
      `${flagName} must not point to a loopback or emulator address in production (${parsed.hostname})`,
    );
  }
  return {
    origin: parsed.origin,
    hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
  };
}

const sameOrigin = sameOriginFlag === "1";
const r2FlagCount = Number(rawR2FlagCount || "0");
const allowedHosts = [];
const allowedHostsLower = new Set();
let buildApiBaseUrl = "";

function pushUniqueHost(hostname) {
  const key = hostname.toLowerCase();
  if (!allowedHostsLower.has(key)) {
    allowedHostsLower.add(key);
    allowedHosts.push(key);
  }
}

try {
  if (!sameOrigin) {
    const apiInfo = parseStrictHttpsOrigin(rawApiOrigin, "--api-origin");
    buildApiBaseUrl = apiInfo.origin;
    pushUniqueHost(apiInfo.hostname);
  }

  if (r2FlagCount > 0) {
    const segments = (rawR2Origins || "")
      .split(/\r?\n/)
      .flatMap((line) => line.split(","))
      .map((entry) => entry.trim());
    if (segments.length === 0 || segments.some((entry) => entry.length === 0)) {
      throw new Error(
        "--r2-origin must not contain empty entries when provided",
      );
    }
    for (const entry of segments) {
      const r2Info = parseStrictHttpsOrigin(entry, "--r2-origin");
      pushUniqueHost(r2Info.hostname);
    }
  }
} catch (err) {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(sourceManifestPath, "utf8"));
manifest.web = {
  ...(manifest.web || {}),
  base: "/",
};
manifest.capabilities = {
  ...manifest.capabilities,
  openUrl: {
    schemes: ["https"],
  },
  network: {
    hosts: allowedHosts,
  },
};
delete manifest.capabilities.network.http;

if (target === "android") {
  manifest.android = {
    ...(manifest.android || {}),
    targetSdk: 36,
  };
}

fs.writeFileSync(
  path.join(stageAppDir, "nsh.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
  "utf8",
);

const buildConfigSource = [
  "// Auto-generated in isolated staging directory by scripts/package-app.sh",
  `export const BUILD_API_BASE_URL: string = ${JSON.stringify(buildApiBaseUrl)};`,
  "export const IS_PRODUCTION_BUILD: boolean = true;",
  "export const DEV_LOOPBACK_AUDIO_HOSTS: readonly string[] = [];",
  "",
].join("\n");

fs.writeFileSync(
  path.join(stageAppDir, "src", "build-config.ts"),
  buildConfigSource,
  "utf8",
);
NODE

mkdir -p "$OUT_DIR"

case "$TARGET" in
  web)
    rm -rf "$OUT_DIR/yoshiyoshi"
    echo "[package-app] packaging production Web bundle into $OUT_DIR/yoshiyoshi..."
    nsh package --target web --out "$OUT_DIR" "$STAGE_APP_DIR"

    WEB_PKG_DIR="$OUT_DIR/yoshiyoshi"
    if [ ! -d "$WEB_PKG_DIR" ]; then
      echo "error: expected packaged web directory not found: $WEB_PKG_DIR" >&2
      exit 1
    fi

    # Validate required NSH Web artifacts (`index.html`, `*.wasm`, `host.*.js`) and extract/verify `capabilities.json`
    node - "$WEB_PKG_DIR" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const webDir = process.argv[2];
const entries = fs.readdirSync(webDir);

const indexHtmlPath = path.join(webDir, "index.html");
if (!fs.existsSync(indexHtmlPath) || fs.statSync(indexHtmlPath).size <= 0) {
  throw new Error(`Missing or empty index.html in ${webDir}`);
}

const wasmFiles = entries.filter((name) => name.endsWith(".wasm"));
if (wasmFiles.length === 0) {
  throw new Error(`Missing *.wasm artifact in ${webDir}`);
}
for (const file of wasmFiles) {
  if (fs.statSync(path.join(webDir, file)).size <= 0) {
    throw new Error(`Empty WebAssembly artifact: ${file}`);
  }
}

const hostJsFiles = entries.filter((name) => /^host\.[^/]+\.js$/.test(name));
if (hostJsFiles.length === 0) {
  throw new Error(`Missing host.*.js artifact in ${webDir}`);
}

const html = fs.readFileSync(indexHtmlPath, "utf8");
if (!/src="\/nsh-start\.[^"]+\.js"/i.test(html)) {
  throw new Error(
    "Packaged index.html does not use root-relative asset paths (expected web.base = '/')",
  );
}
const appScriptMatch =
  /<script\s+type="application\/json"\s+id="nsh-app">([\s\S]*?)<\/script>/i.exec(
    html,
  );
if (!appScriptMatch || !appScriptMatch[1]) {
  throw new Error("Failed to locate #nsh-app metadata block in packaged index.html");
}

const appMeta = JSON.parse(appScriptMatch[1]);
const capabilities =
  typeof appMeta.capabilities === "string"
    ? JSON.parse(appMeta.capabilities)
    : appMeta.capabilities;

if (!capabilities || typeof capabilities !== "object") {
  throw new Error("Invalid capabilities payload embedded in packaged index.html");
}

// Fail-closed security verification on compiled capabilities
const serializedCaps = JSON.stringify(capabilities);
for (const forbidden of ["127.0.0.1", "localhost", "10.0.2.2"]) {
  if (serializedCaps.includes(forbidden) || html.includes(forbidden)) {
    throw new Error(
      `Security check failed: packaged Web output still references loopback host '${forbidden}'`,
    );
  }
}
if (
  Array.isArray(capabilities.network?.http) &&
  capabilities.network.http.length > 0
) {
  throw new Error(
    "Security check failed: packaged capabilities.network.http must be empty in production",
  );
}
const openSchemes = capabilities.openUrl?.schemes ?? [];
if (openSchemes.length !== 1 || openSchemes[0] !== "https") {
  throw new Error(
    `Security check failed: capabilities.openUrl.schemes must be ["https"] (got ${JSON.stringify(openSchemes)})`,
  );
}

const capabilitiesPath = path.join(webDir, "capabilities.json");
fs.writeFileSync(
  capabilitiesPath,
  `${JSON.stringify(capabilities, null, 2)}\n`,
  "utf8",
);
NODE
    echo "[package-app] verified Web package: $WEB_PKG_DIR (index.html, *.wasm, host.*.js, capabilities.json)"
    ;;

  macos)
    echo "[package-app] packaging production macOS bundle (ad-hoc signed --sign -) into $OUT_DIR..."
    nsh package --target macos --sign - --out "$OUT_DIR" "$STAGE_APP_DIR"
    echo "[package-app] macOS package written to $OUT_DIR"
    ;;

  android)
    echo "[package-app] packaging production Android APK (targetSdk=36, abi=arm64-v8a) into $OUT_DIR..."
    nsh package --target android --abi arm64-v8a --out "$OUT_DIR" "$STAGE_APP_DIR"
    echo "[package-app] Android package written to $OUT_DIR"
    ;;
esac
