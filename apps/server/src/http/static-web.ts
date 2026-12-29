import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ApiErrorResponse } from "@yoshiyoshi/shared";
import type { Context, MiddlewareHandler } from "hono";

/**
 * Exact MIME type table for NSH 0.10.1 Web static output (`nsh package --target web`).
 * CRITICAL: `.wasm` MUST remain exact `"application/wasm"` without `; charset=utf-8`
 * so `WebAssembly.compileStreaming` in browsers and NSH's loader never degrades.
 */
const STATIC_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".wasm": "application/wasm",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".bin": "application/octet-stream",
};

const CONTENT_HASHED_ASSET_PATTERN =
  /(?:^|\/)(?:browser\.[0-9a-f]{8,}\/|[^/]+\.[0-9a-f]{8,}\.(?:wasm|js|mjs|css|bin))$/i;

export function resolveStaticMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function sanitizeCspOrigins(origins: readonly string[] | undefined): string[] {
  if (!origins || origins.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of origins) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        if (!seen.has(parsed.origin)) {
          seen.add(parsed.origin);
          out.push(parsed.origin);
        }
      }
    } catch {
      // Ignore malformed origin strings defensively.
    }
  }
  return out;
}

/**
 * Builds an NSH 0.10.1 WebAssembly-compatible Content-Security-Policy header for HTML documents.
 * Includes `script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:` and appends any
 * configured R2 origins to both `media-src` and `connect-src` for 302 redirect streaming.
 */
export function buildWebContentSecurityPolicy(
  extraMediaAndConnectOrigins?: readonly string[],
): string {
  const extra = sanitizeCspOrigins(extraMediaAndConnectOrigins);
  const extraSuffix = extra.length > 0 ? ` ${extra.join(" ")}` : "";

  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "img-src 'self' blob: data:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    `media-src 'self' blob: data:${extraSuffix}`,
    `connect-src 'self'${extraSuffix}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function extractRawUrlPathname(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf("://");
  let pathPart: string;
  if (schemeIdx !== -1) {
    const slashAfterHost = rawUrl.indexOf("/", schemeIdx + 3);
    pathPart = slashAfterHost === -1 ? "/" : rawUrl.slice(slashAfterHost);
  } else {
    pathPart = rawUrl;
  }
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx !== -1) {
    pathPart = pathPart.slice(0, queryIdx);
  }
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx !== -1) {
    pathPart = pathPart.slice(0, hashIdx);
  }
  return pathPart || "/";
}

/**
 * Inspects both the raw unnormalized request path and its percent-decoded form,
 * strictly rejecting null bytes, backslashes, malformed percent-encoding, and
 * any `..` traversal segment before touching the filesystem.
 */
export function decodeAndValidateStaticRequestPath(
  rawUrl: string,
  reqPath: string,
): { readonly ok: true; readonly cleanRelPath: string } | { readonly ok: false } {
  const rawPathname = extractRawUrlPathname(rawUrl);

  if (
    rawPathname.includes("\0") ||
    rawPathname.includes("\\") ||
    /%00|%5c|%2f/i.test(rawPathname)
  ) {
    return { ok: false };
  }

  for (const candidateRaw of [rawPathname, reqPath]) {
    const rawSegments = candidateRaw.split("/");
    for (const seg of rawSegments) {
      if (seg === "..") {
        return { ok: false };
      }
      let decodedSeg: string;
      try {
        decodedSeg = decodeURIComponent(seg);
      } catch {
        return { ok: false };
      }
      if (
        decodedSeg === ".." ||
        decodedSeg.includes("\0") ||
        decodedSeg.includes("/") ||
        decodedSeg.includes("\\")
      ) {
        return { ok: false };
      }
    }
  }

  let decodedFull: string;
  try {
    decodedFull = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false };
  }

  if (
    decodedFull.includes("\0") ||
    decodedFull.includes("\\") ||
    !decodedFull.startsWith("/")
  ) {
    return { ok: false };
  }

  const normalizedSegments: string[] = [];
  for (const seg of decodedFull.split("/")) {
    if (seg.length === 0 || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return { ok: false };
    }
    normalizedSegments.push(seg);
  }

  return {
    ok: true,
    cleanRelPath: normalizedSegments.join("/"),
  };
}

function isWithinRootDir(rootRealPath: string, targetPath: string): boolean {
  return (
    targetPath === rootRealPath ||
    targetPath.startsWith(`${rootRealPath}${path.sep}`)
  );
}

async function resolveConfinedStaticFile(
  rootRealPath: string,
  relPath: string,
): Promise<
  | {
      readonly kind: "found";
      readonly realFilePath: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
    }
  | { readonly kind: "missing" }
  | { readonly kind: "escaped" }
> {
  const candidatePath = path.resolve(rootRealPath, relPath);
  if (!isWithinRootDir(rootRealPath, candidatePath)) {
    return { kind: "escaped" };
  }

  const st = await stat(candidatePath).catch(() => null);
  if (st === null || !st.isFile()) {
    return { kind: "missing" };
  }

  const realCandidate = await realpath(candidatePath).catch(() => null);
  if (realCandidate === null) {
    return { kind: "missing" };
  }
  if (!isWithinRootDir(rootRealPath, realCandidate)) {
    return { kind: "escaped" };
  }

  return {
    kind: "found",
    realFilePath: realCandidate,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
  };
}

function jsonStaticError(
  c: Context,
  status: 400 | 403 | 404,
  code: string,
  message: string,
): Response {
  const body: ApiErrorResponse = {
    error: { code, message },
  };
  return c.json(body, status);
}

export interface StaticWebHostingOptions {
  readonly webDir: string;
  readonly extraMediaAndConnectOrigins?: readonly string[];
}

export function createStaticWebMiddleware(
  options: StaticWebHostingOptions,
): MiddlewareHandler {
  const configuredWebDir = path.resolve(options.webDir);
  const cspHeaderValue = buildWebContentSecurityPolicy(
    options.extraMediaAndConnectOrigins,
  );
  let cachedRootRealPathPromise: Promise<string | null> | null = null;

  const getRootRealPath = (): Promise<string | null> => {
    if (cachedRootRealPathPromise === null) {
      cachedRootRealPathPromise = realpath(configuredWebDir).catch(() => null);
    }
    return cachedRootRealPathPromise;
  };

  return async (c, next) => {
    const reqPath = c.req.path;
    // `/api` and `/api/*` strictly belong to the API router and its JSON 404 handler.
    if (reqPath === "/api" || reqPath.startsWith("/api/")) {
      return next();
    }

    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return next();
    }

    const rawIncomingUrl = (
      c.env as { readonly incoming?: { readonly url?: unknown } } | undefined
    )?.incoming?.url;
    const rawTargetForValidation =
      typeof rawIncomingUrl === "string" && rawIncomingUrl.length > 0
        ? rawIncomingUrl
        : c.req.url;

    const validated = decodeAndValidateStaticRequestPath(
      rawTargetForValidation,
      reqPath,
    );
    if (!validated.ok) {
      return jsonStaticError(
        c,
        400,
        "INVALID_STATIC_PATH",
        "Malformed or traversal path is not permitted",
      );
    }

    // Re-check after percent-decoding so `/%61pi/...` can never bypass `/api/*` isolation into SPA fallback.
    if (
      validated.cleanRelPath === "api" ||
      validated.cleanRelPath.startsWith("api/")
    ) {
      return next();
    }

    const rootRealPath = await getRootRealPath();
    if (rootRealPath === null) {
      // Allow webDir created slightly after runtime construction to retry on next request.
      cachedRootRealPathPromise = null;
      return next();
    }

    const requestedRel =
      validated.cleanRelPath.length === 0
        ? "index.html"
        : validated.cleanRelPath;

    let resolved = await resolveConfinedStaticFile(rootRealPath, requestedRel);
    if (resolved.kind === "escaped") {
      return jsonStaticError(
        c,
        403,
        "FORBIDDEN_STATIC_PATH",
        "Symbolic link or path escapes YOSHI_WEB_DIR boundary",
      );
    }

    let servedRelPath = requestedRel;
    if (resolved.kind === "missing") {
      // Only fall back to SPA `index.html` for extensionless client routes (never for missing `.wasm`/`.js`/`.css` assets).
      const baseName = path.posix.basename(requestedRel);
      if (baseName.includes(".")) {
        return jsonStaticError(
          c,
          404,
          "STATIC_ASSET_NOT_FOUND",
          `Static asset not found: /${requestedRel}`,
        );
      }

      const spaIndex = await resolveConfinedStaticFile(
        rootRealPath,
        "index.html",
      );
      if (spaIndex.kind === "escaped") {
        return jsonStaticError(
          c,
          403,
          "FORBIDDEN_STATIC_PATH",
          "index.html escapes YOSHI_WEB_DIR boundary",
        );
      }
      if (spaIndex.kind === "missing") {
        return jsonStaticError(
          c,
          404,
          "STATIC_INDEX_NOT_FOUND",
          "Web bundle index.html not found in YOSHI_WEB_DIR",
        );
      }
      resolved = spaIndex;
      servedRelPath = "index.html";
    }

    const mimeType = resolveStaticMimeType(resolved.realFilePath);
    const isHtml = mimeType.startsWith("text/html");
    const isImmutableHashed = CONTENT_HASHED_ASSET_PATTERN.test(servedRelPath);

    const headers = new Headers();
    headers.set("Content-Type", mimeType);
    headers.set("Content-Length", String(resolved.sizeBytes));
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set(
      "Cache-Control",
      isHtml || servedRelPath.endsWith(".webmanifest")
        ? "no-cache"
        : isImmutableHashed
          ? "public, max-age=31536000, immutable"
          : "public, max-age=3600",
    );
    if (isHtml) {
      headers.set("Content-Security-Policy", cspHeaderValue);
    }

    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers,
      });
    }

    const stream = Readable.toWeb(
      createReadStream(resolved.realFilePath),
    ) as ReadableStream<Uint8Array>;
    return new Response(stream, {
      status: 200,
      headers,
    });
  };
}
