import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PRESET_MAP,
  type EpisodeDetail,
  type EpisodeSummary,
  type MixUrlResponse,
} from "@yoshiyoshi/shared";
import {
  createServerRuntime,
  extractRightmostForwardedIp,
  resolveServerConfig,
} from "./app.ts";
import { inspectSegmentAudio } from "./audio/binaural-dsp.ts";
import { AudioMixer } from "./audio/mixer.ts";
import { encodeFloat32WavBuffer } from "./audio/wav.ts";
import type { SynthesizeSegmentResult } from "./gemini/index.ts";
import {
  buildWebContentSecurityPolicy,
  resolveStaticMimeType,
} from "./http/static-web.ts";
import {
  R2AudioStore,
  resolveR2ConfigFromEnv,
} from "./storage/audio-store.ts";
import {
  EMPTY_PAYLOAD_SHA256,
  encodeS3CanonicalUri,
  presignAwsSigV4Url,
  sha256Hex,
  signAwsSigV4Headers,
} from "./storage/aws-sigv4.ts";

const TEST_SIGNING_SECRET = "yoshiyoshi-pr5-test-signing-secret-32chars!!";

function buildMockSynthesis(
  sampleRate = 24_000,
  durationSec = 1.0,
): SynthesizeSegmentResult {
  const frameCount = Math.round(sampleRate * durationSec);
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    const env = Math.sin((Math.PI * Math.min(i, frameCount - 1)) / frameCount);
    samples[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.15 * env;
  }
  const wavBuffer = encodeFloat32WavBuffer([samples], sampleRate);
  const pcmBuffer = wavBuffer.subarray(44);
  const parsedAudio = {
    sampleRate,
    channels: 1,
    bitsPerSample: 16 as const,
    frameCount,
    durationSec,
    pcmS16Le: pcmBuffer,
  };
  return {
    extracted: {
      pcmBuffer,
      wavBuffer,
      mimeType: "audio/wav",
      container: "wav",
      sampleRate,
      numChannels: 1,
      bitsPerSample: 16,
      sampleCount: frameCount,
      durationSec,
      audioPartCount: 1,
      ignoredTextPartCount: 0,
      strippedTrailingMetadataBytes: 0,
      finishReason: "STOP",
      modelVersion: "gemini-3.8-flash-tts",
      responseId: "resp_pr5_mock",
    },
    parsedAudio,
    inspection: inspectSegmentAudio(parsedAudio),
    seed: 11,
    qaAttempts: 1,
  };
}

const FAST_MOCK_PLANNER = {
  plan: async () => ({
    title: "雨夜のささやき",
    presetId: "rainy_night_talk" as const,
    lockedStyle: PRESET_MAP.rainy_night_talk.lockedStyle,
    segments: [
      {
        index: 0,
        text: "おやすみなさい。<breath>",
        pauseAfterMs: 500,
        panStart: 0,
        panEnd: 0,
      },
    ],
    totalEffectiveJaChars: 8,
    totalPauseMs: 500,
    estimatedDurationSec: 2.5,
    trimmedExcessSegments: 0,
  }),
};

const FAST_MOCK_MASTER = {
  masterWavToMp3: async (req: {
    readonly inputWavPath: string;
    readonly outputMp3Path: string;
  }) => {
    await copyFile(req.inputWavPath, req.outputMp3Path);
    const st = await stat(req.outputMp3Path);
    return {
      outputMp3Path: req.outputMp3Path,
      sizeBytes: st.size,
      pass1: {
        measuredI: -18,
        measuredTp: -3,
        measuredLra: 5,
        measuredThresh: -28,
        offset: 0,
        normalizationType: "linear" as const,
      },
      pass2: null,
    };
  },
};

test("Hono static Web hosting (YOSHI_WEB_DIR): serves index.html + NSH WASM CSP, exact application/wasm without charset, strict JSON 404 on /api/*, and blocks ../ & symlink traversal", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "yoshi-static-web-"));
  const webDir = path.join(tempRoot, "web");
  const outsideFile = path.join(tempRoot, "outside-secret.txt");

  try {
    await mkdir(path.join(webDir, "browser.4e07050d7c"), { recursive: true });
    await writeFile(outsideFile, "TOP_SECRET_OUTSIDE_WEB_DIR", "utf8");

    const htmlContent =
      "<!doctype html><html><head><title>yoshiyoshi</title></head><body><div id=\"app\"></div></body></html>";
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    await writeFile(path.join(webDir, "index.html"), htmlContent, "utf8");
    await writeFile(path.join(webDir, "nsh.319d3a5318.wasm"), wasmBytes);
    await writeFile(
      path.join(webDir, "host.309724bb7b.js"),
      "export async function createHost(){ return {}; }",
      "utf8",
    );
    await writeFile(
      path.join(webDir, "nsh-page.2a71dc2b3e.css"),
      "body { background: #121016; }",
      "utf8",
    );
    await writeFile(
      path.join(webDir, "manifest.webmanifest"),
      JSON.stringify({ name: "yoshiyoshi" }),
      "utf8",
    );
    await writeFile(
      path.join(webDir, "capabilities.json"),
      JSON.stringify({ audio: true }),
      "utf8",
    );
    await writeFile(
      path.join(webDir, "icon.svg"),
      "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
      "utf8",
    );
    await writeFile(
      path.join(webDir, "icon.png"),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    );
    await writeFile(
      path.join(webDir, "favicon.ico"),
      new Uint8Array([0x00, 0x00, 0x01, 0x00]),
    );
    await symlink(outsideFile, path.join(webDir, "escape-link.txt"));

    // Verify MIME mapping table directly
    assert.equal(resolveStaticMimeType("nsh.319d3a5318.wasm"), "application/wasm");
    assert.equal(resolveStaticMimeType("index.html"), "text/html; charset=utf-8");
    assert.equal(resolveStaticMimeType("host.js"), "text/javascript; charset=utf-8");
    assert.equal(resolveStaticMimeType("page.css"), "text/css; charset=utf-8");
    assert.equal(resolveStaticMimeType("cap.json"), "application/json; charset=utf-8");
    assert.equal(
      resolveStaticMimeType("manifest.webmanifest"),
      "application/manifest+json; charset=utf-8",
    );
    assert.equal(resolveStaticMimeType("logo.svg"), "image/svg+xml");
    assert.equal(resolveStaticMimeType("logo.png"), "image/png");
    assert.equal(resolveStaticMimeType("favicon.ico"), "image/x-icon");

    const runtime = createServerRuntime({
      env: {
        YOSHI_WEB_DIR: webDir,
      },
      dataDir: path.join(tempRoot, "data"),
      ttlCleanupIntervalMs: null,
    });

    try {
      // 1) GET / -> 200 index.html + X-Content-Type-Options: nosniff + WASM CSP
      const rootRes = await runtime.app.request("/");
      assert.equal(rootRes.status, 200);
      assert.equal(
        rootRes.headers.get("content-type"),
        "text/html; charset=utf-8",
      );
      assert.equal(rootRes.headers.get("x-content-type-options"), "nosniff");
      const csp = rootRes.headers.get("content-security-policy") ?? "";
      assert.equal(
        csp.includes("script-src 'self' 'wasm-unsafe-eval'"),
        true,
        `CSP missing wasm-unsafe-eval: ${csp}`,
      );
      assert.equal(
        csp.includes("img-src 'self' blob: data:"),
        true,
        `CSP missing img-src blob: data:: ${csp}`,
      );
      assert.equal(await rootRes.text(), htmlContent);

      // Extensionless SPA route `/player` falls back to `index.html` + CSP
      const spaRes = await runtime.app.request("/player");
      assert.equal(spaRes.status, 200);
      assert.equal(
        spaRes.headers.get("content-type"),
        "text/html; charset=utf-8",
      );
      assert.ok(spaRes.headers.get("content-security-policy"));
      assert.equal(await spaRes.text(), htmlContent);

      // 2) GET & HEAD /*.wasm -> exact `application/wasm` with NO `; charset=...`
      const wasmGet = await runtime.app.request("/nsh.319d3a5318.wasm");
      assert.equal(wasmGet.status, 200);
      assert.equal(wasmGet.headers.get("content-type"), "application/wasm");
      assert.equal(
        wasmGet.headers.get("content-type")?.includes("charset"),
        false,
      );
      assert.equal(wasmGet.headers.get("x-content-type-options"), "nosniff");
      assert.equal(
        wasmGet.headers.get("cache-control"),
        "public, max-age=31536000, immutable",
      );
      assert.deepEqual(
        new Uint8Array(await wasmGet.arrayBuffer()),
        wasmBytes,
      );

      const wasmHead = await runtime.app.request("/nsh.319d3a5318.wasm", {
        method: "HEAD",
      });
      assert.equal(wasmHead.status, 200);
      assert.equal(wasmHead.headers.get("content-type"), "application/wasm");
      assert.equal((await wasmHead.arrayBuffer()).byteLength, 0);

      // Verify other static asset MIME types
      for (const [assetPath, expectedMime] of [
        ["/host.309724bb7b.js", "text/javascript; charset=utf-8"],
        ["/nsh-page.2a71dc2b3e.css", "text/css; charset=utf-8"],
        ["/manifest.webmanifest", "application/manifest+json; charset=utf-8"],
        ["/capabilities.json", "application/json; charset=utf-8"],
        ["/icon.svg", "image/svg+xml"],
        ["/icon.png", "image/png"],
        ["/favicon.ico", "image/x-icon"],
      ] as const) {
        const res = await runtime.app.request(assetPath);
        assert.equal(res.status, 200, `Expected 200 for ${assetPath}`);
        assert.equal(res.headers.get("content-type"), expectedMime);
      }

      // Missing static asset with extension returns 404 JSON (never HTML fallback!)
      const missingWasm = await runtime.app.request("/missing.deadbeef.wasm");
      assert.equal(missingWasm.status, 404);
      assert.equal(
        missingWasm.headers.get("content-type")?.includes("application/json"),
        true,
      );

      // 3) Unmatched `/api/*` (and encoded `/%61pi/*`) strictly return JSON 404, NEVER SPA HTML
      for (const apiMiss of ["/api/unknown", "/api/v2/episodes", "/%61pi/unknown"]) {
        const res = await runtime.app.request(apiMiss);
        assert.equal(res.status, 404, `Expected 404 for ${apiMiss}`);
        assert.equal(
          res.headers.get("content-type")?.includes("application/json"),
          true,
        );
        const body = (await res.json()) as { error: { code: string } };
        assert.equal(body.error.code, "NOT_FOUND");
      }

      // `/api/health` still takes precedence over static middleware
      const healthRes = await runtime.app.request("/api/health");
      assert.equal(healthRes.status, 200);
      assert.equal(
        healthRes.headers.get("content-type")?.includes("application/json"),
        true,
      );

      // 4) Path traversal (`../`, encoded `%2e%2e`, `%2f`, null byte, backslash) and symlink escape
      // Raw HTTP socket path-as-is (`incoming.url` before WHATWG URL normalization) -> strict 400
      for (const rawIncomingTarget of [
        "/../outside-secret.txt",
        "/%2e%2e/outside-secret.txt",
        "/browser.4e07050d7c/../../outside-secret.txt",
      ]) {
        const res = await runtime.app.request(
          "http://localhost/placeholder",
          undefined,
          { incoming: { url: rawIncomingTarget } },
        );
        assert.equal(
          res.status,
          400,
          `Expected 400 for raw incoming ${rawIncomingTarget}, got ${res.status}`,
        );
        assert.equal(
          (await res.text()).includes("TOP_SECRET_OUTSIDE_WEB_DIR"),
          false,
        );
      }

      // Encoded slash / null-byte / backslash payloads via WHATWG Request -> strict 400
      for (const encodedTraversalReq of [
        "http://localhost/..%2foutside-secret.txt",
        "http://localhost/%2e%2e%2foutside-secret.txt",
        "http://localhost/index.html%00.png",
        "http://localhost/..%5coutside-secret.txt",
      ]) {
        const res = await runtime.app.request(encodedTraversalReq);
        assert.equal(
          res.status,
          400,
          `Expected 400 for traversal ${encodedTraversalReq}, got ${res.status}`,
        );
        assert.equal(
          (await res.text()).includes("TOP_SECRET_OUTSIDE_WEB_DIR"),
          false,
        );
      }

      // WHATWG URL-normalized `/../` or `/%2e%2e/` stays confined to `webDir` and returns 400/404
      for (const normalizedReq of [
        "http://localhost/../outside-secret.txt",
        "http://localhost/%2e%2e/outside-secret.txt",
        "http://localhost/browser.4e07050d7c/%2e%2e/%2e%2e/outside-secret.txt",
      ]) {
        const res = await runtime.app.request(normalizedReq);
        assert.ok(
          res.status === 400 || res.status === 404,
          `Expected 400 or 404 for ${normalizedReq}, got ${res.status}`,
        );
        assert.equal(
          (await res.text()).includes("TOP_SECRET_OUTSIDE_WEB_DIR"),
          false,
        );
      }

      // Symlink inside `YOSHI_WEB_DIR` pointing outside `YOSHI_WEB_DIR` is blocked with 403
      const symlinkRes = await runtime.app.request("/escape-link.txt");
      assert.equal(symlinkRes.status, 403);
      assert.equal(
        (await symlinkRes.text()).includes("TOP_SECRET_OUTSIDE_WEB_DIR"),
        false,
      );
    } finally {
      await runtime.close();
    }

    // 5) Verify CSP includes R2 origins in `media-src` and `connect-src` when R2 is configured
    const r2Csp = buildWebContentSecurityPolicy([
      "https://acc123.r2.cloudflarestorage.com",
      "https://cdn.yoshi.example.com",
    ]);
    assert.equal(
      r2Csp.includes(
        "media-src 'self' blob: data: https://acc123.r2.cloudflarestorage.com https://cdn.yoshi.example.com",
      ),
      true,
    );
    assert.equal(
      r2Csp.includes(
        "connect-src 'self' https://acc123.r2.cloudflarestorage.com https://cdn.yoshi.example.com",
      ),
      true,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("AWS SigV4 deterministic canonical signing, presigned GET/HEAD URLs, fail-closed R2 config validation, and R2AudioStore 302 redirect & /mix temp cleanup", async () => {
  // 1) Deterministic AWS SigV4 canonical request & signature verification
  const fixedDate = new Date("2026-12-29T16:00:00.000Z");
  const credentials = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "auto",
    service: "s3",
  };

  const putSigned = signAwsSigV4Headers({
    method: "PUT",
    url: new URL(
      "https://acc123.r2.cloudflarestorage.com/yoshi-bucket/episodes/ep_01.mp3",
    ),
    credentials,
    now: fixedDate,
    payloadHash: sha256Hex(Buffer.from("hello-asmr-mp3", "utf8")),
    headers: {
      "Content-Type": "audio/mpeg",
    },
  });

  assert.equal(putSigned.amzDate, "20261229T160000Z");
  assert.equal(putSigned.credentialScope, "20261229/auto/s3/aws4_request");
  assert.equal(
    putSigned.signedHeaders,
    "content-type;host;x-amz-content-sha256;x-amz-date",
  );
  assert.equal(
    putSigned.canonicalRequest,
    [
      "PUT",
      "/yoshi-bucket/episodes/ep_01.mp3",
      "",
      "content-type:audio/mpeg",
      "host:acc123.r2.cloudflarestorage.com",
      `x-amz-content-sha256:${sha256Hex(Buffer.from("hello-asmr-mp3", "utf8"))}`,
      "x-amz-date:20261229T160000Z",
      "",
      "content-type;host;x-amz-content-sha256;x-amz-date",
      sha256Hex(Buffer.from("hello-asmr-mp3", "utf8")),
    ].join("\n"),
  );
  // Repeating with identical inputs yields identical deterministic signature
  const putSignedRepeat = signAwsSigV4Headers({
    method: "PUT",
    url: new URL(
      "https://acc123.r2.cloudflarestorage.com/yoshi-bucket/episodes/ep_01.mp3",
    ),
    credentials,
    now: fixedDate,
    payloadHash: sha256Hex(Buffer.from("hello-asmr-mp3", "utf8")),
    headers: { "content-type": "audio/mpeg" },
  });
  assert.equal(putSigned.signature, putSignedRepeat.signature);
  assert.match(putSigned.signature, /^[0-9a-f]{64}$/);

  const presignedGet = presignAwsSigV4Url({
    method: "GET",
    url: new URL(
      "https://acc123.r2.cloudflarestorage.com/yoshi-bucket/episodes/ep_01.mp3",
    ),
    credentials,
    expiresSec: 900,
    now: fixedDate,
  });
  const presignedHead = presignAwsSigV4Url({
    method: "HEAD",
    url: new URL(
      "https://acc123.r2.cloudflarestorage.com/yoshi-bucket/episodes/ep_01.mp3",
    ),
    credentials,
    expiresSec: 900,
    now: fixedDate,
  });
  assert.notEqual(presignedGet.signature, presignedHead.signature);
  const parsedPresignedGet = new URL(presignedGet.url);
  assert.equal(
    parsedPresignedGet.searchParams.get("X-Amz-Algorithm"),
    "AWS4-HMAC-SHA256",
  );
  assert.equal(
    parsedPresignedGet.searchParams.get("X-Amz-Credential"),
    "AKIAIOSFODNN7EXAMPLE/20261229/auto/s3/aws4_request",
  );
  assert.equal(parsedPresignedGet.searchParams.get("X-Amz-Expires"), "900");
  assert.equal(parsedPresignedGet.searchParams.get("X-Amz-SignedHeaders"), "host");
  assert.equal(
    parsedPresignedGet.searchParams.get("X-Amz-Signature"),
    presignedGet.signature,
  );

  // 2) Fail-Closed startup validation for `YOSHI_AUDIO_STORE=r2`
  assert.throws(
    () => resolveServerConfig({ YOSHI_AUDIO_STORE: "invalid" }),
    /Invalid YOSHI_AUDIO_STORE/,
  );
  assert.throws(
    () =>
      resolveServerConfig({
        YOSHI_AUDIO_STORE: "r2",
      }),
    /R2_BUCKET is required/,
  );
  assert.throws(
    () =>
      resolveR2ConfigFromEnv({
        R2_BUCKET: "yoshi-audio",
        R2_SECRET_ACCESS_KEY: "sec",
        R2_ACCOUNT_ID: "acc12345",
      }),
    /R2_ACCESS_KEY_ID is required/,
  );
  assert.throws(
    () =>
      resolveR2ConfigFromEnv({
        R2_BUCKET: "yoshi-audio",
        R2_ACCESS_KEY_ID: "ak",
        R2_ACCOUNT_ID: "acc12345",
      }),
    /R2_SECRET_ACCESS_KEY is required/,
  );
  assert.throws(
    () =>
      resolveR2ConfigFromEnv({
        R2_BUCKET: "yoshi-audio",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sec",
      }),
    /either R2_ENDPOINT or R2_ACCOUNT_ID is required/,
  );
  assert.throws(
    () =>
      resolveR2ConfigFromEnv({
        R2_BUCKET: "yoshi-audio",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sec",
        R2_ENDPOINT: "http://acc12345.r2.cloudflarestorage.com",
      }),
    /HTTPS protocol is required/,
  );
  assert.throws(
    () =>
      resolveR2ConfigFromEnv({
        R2_BUCKET: "yoshi-audio",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sec",
        R2_ACCOUNT_ID: "acc12345",
        R2_KEY_PREFIX: "episodes/../escape",
      }),
    /Invalid R2_KEY_PREFIX/,
  );

  const derivedR2Cfg = resolveR2ConfigFromEnv({
    R2_BUCKET: "yoshi-audio",
    R2_ACCESS_KEY_ID: "r2_ak_test",
    R2_SECRET_ACCESS_KEY: "r2_sk_test",
    R2_ACCOUNT_ID: "cfacct98765",
    R2_KEY_PREFIX: "/prod/episodes/",
    R2_PUBLIC_BASE_URL: "https://media.yoshi.example.com/",
  });
  assert.equal(
    derivedR2Cfg.endpoint,
    "https://cfacct98765.r2.cloudflarestorage.com",
  );
  assert.equal(derivedR2Cfg.keyPrefix, "prod/episodes");
  assert.equal(derivedR2Cfg.publicBaseUrl, "https://media.yoshi.example.com");

  // 3) Mock `fetch` R2 object store + full Hono server integration (`PUT` / `HEAD` / `GET` / `DELETE` + `302` redirect + `/mix` temp cleanup)
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "yoshi-r2-int-"));
  const webDir = path.join(tempRoot, "web");
  const ambientDir = path.join(tempRoot, "ambient");
  await mkdir(webDir, { recursive: true });
  await mkdir(ambientDir, { recursive: true });
  await writeFile(path.join(webDir, "index.html"), "<html></html>", "utf8");
  await writeFile(path.join(ambientDir, "rain.mp3"), Buffer.alloc(512, 0x55));

  const mockBucketObjects = new Map<
    string,
    { readonly bytes: Uint8Array; readonly contentType: string }
  >();
  const recordedR2Calls: Array<{
    readonly method: string;
    readonly url: string;
    readonly authHeader: string | null;
    readonly sha256Header: string | null;
  }> = [];

  const mockR2Fetch: typeof fetch = async (input, init) => {
    const reqUrl = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    recordedR2Calls.push({
      method,
      url: reqUrl,
      authHeader: headers.get("authorization"),
      sha256Header: headers.get("x-amz-content-sha256"),
    });

    const parsed = new URL(reqUrl);
    const keyPath = parsed.pathname;

    if (method === "PUT") {
      const rawBody = init?.body;
      const buf =
        rawBody instanceof Uint8Array
          ? new Uint8Array(rawBody)
          : Buffer.from(String(rawBody ?? ""), "utf8");
      assert.equal(headers.get("x-amz-content-sha256"), sha256Hex(buf));
      mockBucketObjects.set(keyPath, {
        bytes: buf,
        contentType: headers.get("content-type") ?? "application/octet-stream",
      });
      return new Response(null, {
        status: 200,
        headers: { etag: `"${sha256Hex(buf).slice(0, 16)}"` },
      });
    }

    if (method === "HEAD") {
      assert.equal(headers.get("x-amz-content-sha256"), EMPTY_PAYLOAD_SHA256);
      const existing = mockBucketObjects.get(keyPath);
      if (!existing) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(existing.bytes.byteLength),
          "content-type": existing.contentType,
          "last-modified": fixedDate.toUTCString(),
          etag: '"mock-etag"',
        },
      });
    }

    if (method === "GET") {
      assert.equal(headers.get("x-amz-content-sha256"), EMPTY_PAYLOAD_SHA256);
      const existing = mockBucketObjects.get(keyPath);
      if (!existing) {
        return new Response(null, { status: 404 });
      }
      return new Response(existing.bytes, {
        status: 200,
        headers: {
          "content-length": String(existing.bytes.byteLength),
          "content-type": existing.contentType,
        },
      });
    }

    if (method === "DELETE") {
      assert.equal(headers.get("x-amz-content-sha256"), EMPTY_PAYLOAD_SHA256);
      const existed = mockBucketObjects.delete(keyPath);
      return new Response(null, { status: existed ? 204 : 404 });
    }

    return new Response(null, { status: 405 });
  };

  let clockMs = fixedDate.getTime();
  const r2Store = new R2AudioStore({
    config: derivedR2Cfg,
    fetchImpl: mockR2Fetch,
    now: () => clockMs,
  });

  const fastMixer = new AudioMixer({
    cacheDir: path.join(tempRoot, "mix-cache"),
    ambientDir,
    renderMix: async (job) => {
      // Deterministic fast offline mix copy proving voiceMp3Path exists on disk during mix
      const voiceStat = await stat(job.voiceMp3Path);
      assert.ok(voiceStat.isFile() && voiceStat.size > 0);
      await copyFile(job.voiceMp3Path, job.outputTempMp3Path);
    },
  });

  const runtime = createServerRuntime({
    env: {
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_WEB_DIR: webDir,
    },
    dataDir: tempRoot,
    ambientDir,
    audioStore: r2Store,
    mixer: fastMixer,
    now: () => clockMs,
    ttlCleanupIntervalMs: null,
    scriptPlanner: FAST_MOCK_PLANNER,
    ttsClient: {
      synthesizeSegment: async () => buildMockSynthesis(),
    },
    ffmpegMaster: FAST_MOCK_MASTER,
  });

  try {
    // Verify HTML CSP automatically includes both R2 endpoint origin and R2 public base origin
    const htmlRes = await runtime.app.request("/");
    assert.equal(htmlRes.status, 200);
    const htmlCsp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.equal(
      htmlCsp.includes("https://cfacct98765.r2.cloudflarestorage.com"),
      true,
    );
    assert.equal(htmlCsp.includes("https://media.yoshi.example.com"), true);

    // Direct R2 HEAD on non-existent object returns null
    assert.equal(await r2Store.headObject("missing_ep.mp3"), null);

    // Create invite user & generate a private episode -> uploads to R2 via SigV4 PUT
    const invite = runtime.repository.createInviteToken({
      label: "R2Tester",
      dailyMinutesLimit: 15,
    });
    const createRes = await runtime.app.request("/api/episodes", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${invite.plaintextCode}`,
      },
      body: JSON.stringify({
        presetId: "rainy_night_talk",
        voice: "Despina",
        durationTargetMin: 1,
      }),
    });
    assert.equal(createRes.status, 202);
    const createdEp = (await createRes.json()) as EpisodeSummary;
    await runtime.runner.waitForEpisode(createdEp.id);

    const expectedR2Path = `/yoshi-audio/prod/episodes/${createdEp.id}.mp3`;
    assert.equal(mockBucketObjects.has(expectedR2Path), true);
    const headInfo = await r2Store.headObject(`${createdEp.id}.mp3`);
    assert.ok(headInfo !== null && headInfo.sizeBytes > 0);

    // Fetch signed audioUrl from GET /api/episodes/:id
    const detailRes = await runtime.app.request(
      `/api/episodes/${createdEp.id}`,
      {
        headers: { Authorization: `Bearer ${invite.plaintextCode}` },
      },
    );
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as EpisodeDetail;
    assert.ok(detail.audioUrl?.startsWith(`/api/audio/${createdEp.id}?`));

    // Unsigned or tampered GET/HEAD /api/audio/:id MUST STILL return 403!
    const unsignedGet = await runtime.app.request(`/api/audio/${createdEp.id}`);
    assert.equal(unsignedGet.status, 403);
    const unsignedHead = await runtime.app.request(
      `/api/audio/${createdEp.id}`,
      { method: "HEAD" },
    );
    assert.equal(unsignedHead.status, 403);

    // Valid signed GET /api/audio/:id returns 302 Found + presigned GET Location + Cache-Control: private, no-store
    const signedGet = await runtime.app.request(detail.audioUrl!);
    assert.equal(signedGet.status, 302);
    assert.equal(signedGet.headers.get("cache-control"), "private, no-store");
    const getLoc = signedGet.headers.get("location") ?? "";
    assert.ok(
      getLoc.startsWith(
        `https://cfacct98765.r2.cloudflarestorage.com${expectedR2Path}?`,
      ),
      `Unexpected GET redirect Location: ${getLoc}`,
    );
    assert.ok(getLoc.includes("X-Amz-Algorithm=AWS4-HMAC-SHA256"));

    // Valid signed HEAD /api/audio/:id returns 302 Found + presigned HEAD Location (distinct method signature!)
    const signedHead = await runtime.app.request(detail.audioUrl!, {
      method: "HEAD",
    });
    assert.equal(signedHead.status, 302);
    assert.equal(signedHead.headers.get("cache-control"), "private, no-store");
    const headLoc = signedHead.headers.get("location") ?? "";
    assert.ok(
      headLoc.startsWith(
        `https://cfacct98765.r2.cloudflarestorage.com${expectedR2Path}?`,
      ),
    );
    assert.notEqual(
      new URL(getLoc).searchParams.get("X-Amz-Signature"),
      new URL(headLoc).searchParams.get("X-Amz-Signature"),
    );

    // Curated public episode redirects to R2_PUBLIC_BASE_URL when configured (while private episodes never do!)
    const curatedAudioKey = "curated_rainy_night_talk.mp3";
    const sampleLocalFile = path.join(tempRoot, "curated-sample.mp3");
    await writeFile(sampleLocalFile, Buffer.alloc(1024, 0x77));
    await r2Store.putFile(curatedAudioKey, sampleLocalFile);
    runtime.repository.upsertCuratedEpisode({
      id: "curated_rainy_night_talk",
      title: "厳選・雨夜",
      presetId: "rainy_night_talk",
      voice: "Despina",
      durationTargetMin: 1,
      durationActualSec: 12,
      segments: [],
      audioKey: curatedAudioKey,
    });
    const curatedGet = await runtime.app.request(
      "/api/audio/curated_rainy_night_talk",
    );
    assert.equal(curatedGet.status, 302);
    assert.equal(curatedGet.headers.get("cache-control"), "private, no-store");
    assert.equal(
      curatedGet.headers.get("location"),
      "https://media.yoshi.example.com/prod/episodes/curated_rainy_night_talk.mp3",
    );

    // `/api/episodes/:id/mix` on an R2 episode downloads temp voice file, mixes (and passthroughs), and cleans up `tmp/`!
    const mixSignRes = await runtime.app.request(
      `/api/episodes/${createdEp.id}/mix-url?ambient=rain&gainStep=40&download=1`,
      {
        headers: { Authorization: `Bearer ${invite.plaintextCode}` },
      },
    );
    assert.equal(mixSignRes.status, 200);
    const mixSigned = (await mixSignRes.json()) as MixUrlResponse;

    const mixRes = await runtime.app.request(mixSigned.url);
    assert.equal(mixRes.status, 200);
    assert.equal(mixRes.headers.get("content-type"), "audio/mpeg");
    assert.ok(
      mixRes.headers
        .get("content-disposition")
        ?.includes(`yoshiyoshi-${createdEp.id}.mp3`),
    );
    assert.ok((await mixRes.arrayBuffer()).byteLength > 0);

    // Cache hit & Range/HEAD on already-cached `/mix` MUST incur ZERO extra R2 GET downloads!
    const getCountBeforeCachedHits = recordedR2Calls.filter(
      (c) => c.method === "GET",
    ).length;
    const cachedRangeRes = await runtime.app.request(mixSigned.url, {
      headers: { Range: "bytes=0-31" },
    });
    assert.equal(cachedRangeRes.status, 206);
    assert.equal((await cachedRangeRes.arrayBuffer()).byteLength, 32);

    const cachedHeadRes = await runtime.app.request(mixSigned.url, {
      method: "HEAD",
    });
    assert.equal(cachedHeadRes.status, 200);
    assert.equal(
      recordedR2Calls.filter((c) => c.method === "GET").length,
      getCountBeforeCachedHits,
    );

    // `HEAD` on passthrough `/mix?ambient=none&gainStep=0` uses R2 HEAD (`stat`), incurring ZERO R2 GET downloads!
    const passthroughHeadRes = await runtime.app.request(
      "/api/episodes/curated_rainy_night_talk/mix?ambient=none&gainStep=0&download=0",
      { method: "HEAD", headers: { Range: "bytes=0-127" } },
    );
    assert.equal(passthroughHeadRes.status, 206);
    assert.equal(passthroughHeadRes.headers.get("content-length"), "128");
    assert.equal(
      recordedR2Calls.filter((c) => c.method === "GET").length,
      getCountBeforeCachedHits,
    );

    // Also test GET passthrough `/mix?ambient=none&gainStep=0` stream cleanup on R2 episode
    const passthroughRes = await runtime.app.request(
      "/api/episodes/curated_rainy_night_talk/mix?ambient=none&gainStep=0&download=0",
    );
    assert.equal(passthroughRes.status, 200);
    assert.equal((await passthroughRes.arrayBuffer()).byteLength, 1024);

    const tmpFilesAfterMix = await readdir(path.join(tempRoot, "tmp")).catch(
      () => [] as string[],
    );
    assert.deepEqual(
      tmpFilesAfterMix.filter((f) => f.startsWith(".r2-")),
      [],
    );

    // DELETE /api/episodes/:id removes object from R2 via signed DELETE
    const delRes = await runtime.app.request(`/api/episodes/${createdEp.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${invite.plaintextCode}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(mockBucketObjects.has(expectedR2Path), false);
    assert.equal(await r2Store.delete(`${createdEp.id}.mp3`), false);
    assert.ok(
      recordedR2Calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.authHeader?.startsWith("AWS4-HMAC-SHA256 Credential="),
      ),
    );
  } finally {
    await runtime.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("R2 single-flight /mix coalesces concurrent requests into 1 R2 GET, survives first-caller abort without unlinking temp file under second caller, and skips R2 GET on cache hit", async () => {
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), "yoshi-r2-singleflight-"),
  );
  const ambientDir = path.join(tempRoot, "ambient");
  await mkdir(ambientDir, { recursive: true });
  await writeFile(path.join(ambientDir, "rain.mp3"), Buffer.alloc(512, 0x33));

  const sampleMp3Bytes = Buffer.alloc(2048, 0x61);
  let r2GetCalls = 0;

  const r2Cfg = resolveR2ConfigFromEnv({
    R2_BUCKET: "yoshi-coalesce",
    R2_ACCESS_KEY_ID: "ak_coalesce",
    R2_SECRET_ACCESS_KEY: "sk_coalesce",
    R2_ACCOUNT_ID: "cfcoalesce01",
  });

  const r2Store = new R2AudioStore({
    config: r2Cfg,
    fetchImpl: async (_input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        r2GetCalls += 1;
        return new Response(sampleMp3Bytes, {
          status: 200,
          headers: {
            "content-length": String(sampleMp3Bytes.byteLength),
            "content-type": "audio/mpeg",
          },
        });
      }
      if (method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(sampleMp3Bytes.byteLength),
            "content-type": "audio/mpeg",
          },
        });
      }
      return new Response(null, { status: 204 });
    },
  });

  let releaseRenderGate: (() => void) | null = null;
  const renderStartedPromise = new Promise<void>((resolve) => {
    releaseRenderGate = resolve;
  });
  let continueRenderAfterAbort: (() => void) | null = null;
  const waitAbortHandledPromise = new Promise<void>((resolve) => {
    continueRenderAfterAbort = resolve;
  });

  const gatedMixer = new AudioMixer({
    cacheDir: path.join(tempRoot, "mix-cache"),
    ambientDir,
    renderMix: async (job) => {
      releaseRenderGate!();
      await waitAbortHandledPromise;
      // After caller 1 has aborted, `job.voiceMp3Path` MUST still exist on disk for caller 2!
      const st = await stat(job.voiceMp3Path);
      assert.equal(st.isFile(), true);
      assert.equal(st.size, sampleMp3Bytes.byteLength);
      await copyFile(job.voiceMp3Path, job.outputTempMp3Path);
    },
  });

  const runtime = createServerRuntime({
    env: {
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
    },
    dataDir: tempRoot,
    ambientDir,
    audioStore: r2Store,
    mixer: gatedMixer,
    ttlCleanupIntervalMs: null,
  });

  try {
    runtime.repository.upsertCuratedEpisode({
      id: "curated_coalesce_01",
      title: "厳選・同時混音テスト",
      presetId: "rainy_night_talk",
      voice: "Despina",
      durationTargetMin: 1,
      durationActualSec: 15,
      segments: [],
      audioKey: "curated_coalesce_01.mp3",
    });

    const mixPath =
      "http://localhost/api/episodes/curated_coalesce_01/mix?ambient=rain&gainStep=60&download=0";

    const caller1Abort = new AbortController();
    const req1Promise = runtime.app.request(
      new Request(mixPath, { signal: caller1Abort.signal }),
    );
    const req2Promise = runtime.app.request(new Request(mixPath));

    // Wait until single-flight job has downloaded R2 voice once and entered renderMix
    await renderStartedPromise;
    assert.equal(r2GetCalls, 1);

    // Abort caller 1 while caller 2 is still awaiting the same coalesced mix flight
    caller1Abort.abort();
    const res1 = await req1Promise;
    assert.equal(res1.status, 500);

    // Now let renderMix read `job.voiceMp3Path` and finish for caller 2
    continueRenderAfterAbort!();
    const res2 = await req2Promise;
    assert.equal(res2.status, 200);
    assert.equal((await res2.arrayBuffer()).byteLength, sampleMp3Bytes.byteLength);
    assert.equal(r2GetCalls, 1);

    // Subsequent hit on cached mix serves from 500 MiB LRU disk cache with ZERO additional R2 GETs
    const res3Cached = await runtime.app.request(new Request(mixPath));
    assert.equal(res3Cached.status, 200);
    assert.equal(
      (await res3Cached.arrayBuffer()).byteLength,
      sampleMp3Bytes.byteLength,
    );
    assert.equal(r2GetCalls, 1);

    // Verify temporary `.r2-*` file was cleaned up in `runCoalescedMixJob` finally block
    const tmpRemaining = await readdir(path.join(tempRoot, "tmp")).catch(
      () => [] as string[],
    );
    assert.deepEqual(
      tmpRemaining.filter((name) => name.startsWith(".r2-")),
      [],
    );
  } finally {
    await runtime.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("YOSHI_TRUST_PROXY=1 prioritizes O(1) rightmost X-Forwarded-For over unstripped X-Real-IP and handles >2048-byte XFF headers", async () => {
  // Unit checks for O(1) rightmost XFF extractor
  assert.equal(
    extractRightmostForwardedIp("10.0.0.1, 198.51.100.42"),
    "198.51.100.42",
  );
  const hugePadding = "1.1.1.1, ".repeat(600); // > 5,400 bytes (> old 2048 limit)
  assert.ok(hugePadding.length > 5000);
  assert.equal(
    extractRightmostForwardedIp(`${hugePadding}::ffff:203.0.113.77`),
    "203.0.113.77",
  );
  assert.equal(extractRightmostForwardedIp("1.2.3.4, not-an-ip"), null);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-proxy-ip-"));
  const clockMs = Date.parse("2026-12-29T18:00:00.000Z");

  const runtime = createServerRuntime({
    env: {
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      YOSHI_TRUST_PROXY: "1",
    },
    dataDir: tempDir,
    now: () => clockMs,
    ttlCleanupIntervalMs: null,
    authRateLimiterOptions: {
      maxFailures: 3,
      windowMs: 60_000,
    },
  });

  try {
    const validInvite = runtime.repository.createInviteToken({
      label: "ProxyFriend",
      dailyMinutesLimit: 10,
    });
    const proxySocketEnv = {
      incoming: { socket: { remoteAddress: "127.0.0.1" } },
    };

    // 1) Reverse proxy appends real attacker IP `203.0.113.88` to X-Forwarded-For (even with >4KB spoofed prefix)
    //    WITHOUT stripping attacker's rotated `X-Real-IP: 192.0.2.${i}`!
    for (let i = 0; i < 3; i += 1) {
      const failRes = await runtime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer brute-attempt-${i}`,
            "x-real-ip": `192.0.2.${i + 10}`,
            "x-forwarded-for": `${hugePadding}203.0.113.88`,
          },
        },
        proxySocketEnv,
      );
      assert.equal(failRes.status, 401);
    }

    // 4th attempt with a brand-new spoofed `X-Real-IP` is STILL throttled (429) on `203.0.113.88`!
    const blockedRes = await runtime.app.request(
      "/api/me",
      {
        headers: {
          Authorization: "Bearer brute-attempt-4",
          "x-real-ip": "198.51.100.250",
          "x-forwarded-for": "9.9.9.9, 203.0.113.88",
        },
      },
      proxySocketEnv,
    );
    assert.equal(blockedRes.status, 429);

    // 2) Malformed rightmost X-Forwarded-For MUST fall back to `socketAddress` (`127.0.0.1`),
    //    NEVER falling back to an attacker-supplied `X-Real-IP` (`203.0.113.88`)!
    const malformedXffRes = await runtime.app.request(
      "/api/me",
      {
        headers: {
          Authorization: `Bearer ${validInvite.plaintextCode}`,
          "x-forwarded-for": "1.2.3.4, malformed-proxy-token",
          "x-real-ip": "203.0.113.88", // rate-limited IP; would 429 if mistakenly used!
        },
      },
      proxySocketEnv,
    );
    assert.equal(malformedXffRes.status, 200);

    // 3) When `X-Forwarded-For` is completely absent, valid `X-Real-IP` is used as fallback
    for (let i = 0; i < 3; i += 1) {
      const failRealIp = await runtime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer realip-bad-${i}`,
            "x-real-ip": "198.51.100.123",
          },
        },
        proxySocketEnv,
      );
      assert.equal(failRealIp.status, 401);
    }
    const throttledRealIp = await runtime.app.request(
      "/api/me",
      {
        headers: {
          Authorization: "Bearer realip-bad-4",
          "x-real-ip": "198.51.100.123",
        },
      },
      proxySocketEnv,
    );
    assert.equal(throttledRealIp.status, 429);

    // 4) Blank / whitespace-only `X-Forwarded-For` (`""` or `"   "`) MUST NOT fall through to spoofed `X-Real-IP`!
    //    `198.51.100.123` is currently blocked (429), whereas socket `127.0.0.1` is clean (200).
    for (const blankXff of ["", "    "]) {
      const blankXffRes = await runtime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer ${validInvite.plaintextCode}`,
            "x-forwarded-for": blankXff,
            "x-real-ip": "198.51.100.123",
          },
        },
        proxySocketEnv,
      );
      assert.equal(blankXffRes.status, 200);
    }

    // 5) `extractRightmostForwardedIp` pre-rejects raw trailing segment > 256 chars before trimming
    const oversizedSingleSegment = `${" ".repeat(250)}203.0.113.9`; // 261 raw chars > 256
    assert.equal(extractRightmostForwardedIp(oversizedSingleSegment), null);
    assert.equal(
      extractRightmostForwardedIp(`10.0.0.1,${oversizedSingleSegment}`),
      null,
    );
    const withinLimitSegment = `${" ".repeat(20)}203.0.113.9`; // 31 raw chars <= 256
    assert.equal(
      extractRightmostForwardedIp(`10.0.0.1,${withinLimitSegment}`),
      "203.0.113.9",
    );
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("AWS SigV4 normalizes unencoded/pre-encoded RFC 3986 path segments and signs optional sessionToken in headers and presigned URLs", () => {
  const fixedNow = new Date("2026-12-30T04:00:00.000Z");
  const credentialsWithToken = {
    accessKeyId: "ASIAEXAMPLEKEY123",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "auto",
    sessionToken: "FwoGZXIvYXdzEBYaDHSessionTokenValue==",
  };

  // Unencoded sub-delims `!$'()*+,;=:@` in URL.pathname must normalize identically to pre-encoded paths while keeping `~` and `/`
  const rawSpecialUrl = new URL(
    "https://acct.r2.cloudflarestorage.com/yoshi-bucket/dir~v1/ep!$'()*+,;=:@~%7e 100%25.mp3",
  );
  const preEncodedUrl = new URL(
    "https://acct.r2.cloudflarestorage.com/yoshi-bucket/dir~v1/ep%21%24%27%28%29%2A%2B%2C%3B%3D%3A%40~~%20100%25.mp3",
  );

  const expectedCanonicalUri =
    "/yoshi-bucket/dir~v1/ep%21%24%27%28%29%2A%2B%2C%3B%3D%3A%40~~%20100%25.mp3";

  const signedRaw = signAwsSigV4Headers({
    method: "PUT",
    url: rawSpecialUrl,
    credentials: credentialsWithToken,
    now: fixedNow,
    payloadHash: EMPTY_PAYLOAD_SHA256,
  });
  const signedPreEncoded = signAwsSigV4Headers({
    method: "PUT",
    url: preEncodedUrl,
    credentials: credentialsWithToken,
    now: fixedNow,
    payloadHash: EMPTY_PAYLOAD_SHA256,
  });

  assert.equal(
    signedRaw.canonicalRequest.split("\n")[1],
    expectedCanonicalUri,
  );
  assert.equal(signedRaw.signature, signedPreEncoded.signature);
  assert.equal(signedRaw.url, signedPreEncoded.url);
  assert.equal(
    signedRaw.signedHeaders.includes("x-amz-security-token"),
    true,
  );
  assert.equal(
    signedRaw.headers["x-amz-security-token"],
    credentialsWithToken.sessionToken,
  );

  const presignedRaw = presignAwsSigV4Url({
    method: "GET",
    url: rawSpecialUrl,
    credentials: credentialsWithToken,
    expiresSec: 900,
    now: fixedNow,
  });
  const presignedPreEncoded = presignAwsSigV4Url({
    method: "GET",
    url: preEncodedUrl,
    credentials: credentialsWithToken,
    expiresSec: 900,
    now: fixedNow,
  });

  assert.equal(
    presignedRaw.canonicalRequest.split("\n")[1],
    expectedCanonicalUri,
  );
  assert.equal(presignedRaw.signature, presignedPreEncoded.signature);
  assert.equal(presignedRaw.url, presignedPreEncoded.url);
  const parsedPresigned = new URL(presignedRaw.url);
  assert.equal(
    parsedPresigned.searchParams.get("X-Amz-Security-Token"),
    credentialsWithToken.sessionToken,
  );

  // Octet-level RFC 3986 segment normalization: non-UTF-8 `%ff`, mixed `%7e%20%ff`, bare `%` (`100%raw` / `%GG`), and 2nd-pass idempotency
  assert.equal(encodeS3CanonicalUri("/bucket/%ff"), "/bucket/%FF");
  assert.equal(
    encodeS3CanonicalUri("/bucket/%7e%20%ff"),
    "/bucket/~%20%FF",
  );
  assert.equal(
    encodeS3CanonicalUri("/bucket/100%raw/%GG/trail%"),
    "/bucket/100%25raw/%25GG/trail%25",
  );

  const octetCases = [
    "/bucket/%ff",
    "/bucket/%7e%20%ff",
    "/bucket/100%raw/%GG/trail%",
    "/yoshi-bucket/dir~v1/ep!$'()*+,;=:@~%7e%20%ff/100%raw.mp3",
  ];
  for (const inputPath of octetCases) {
    const once = encodeS3CanonicalUri(inputPath);
    const twice = encodeS3CanonicalUri(once);
    assert.equal(twice, once, `Expected idempotency for ${inputPath}`);
  }

  const rawNonUtf8Url = new URL(
    "https://acct.r2.cloudflarestorage.com/yoshi-bucket/%7e%20%ff/100%raw.mp3",
  );
  const canonicalNonUtf8Url = new URL(
    "https://acct.r2.cloudflarestorage.com/yoshi-bucket/~%20%FF/100%25raw.mp3",
  );
  const signedNonUtf8A = signAwsSigV4Headers({
    method: "GET",
    url: rawNonUtf8Url,
    credentials: credentialsWithToken,
    now: fixedNow,
    payloadHash: EMPTY_PAYLOAD_SHA256,
  });
  const signedNonUtf8B = signAwsSigV4Headers({
    method: "GET",
    url: canonicalNonUtf8Url,
    credentials: credentialsWithToken,
    now: fixedNow,
    payloadHash: EMPTY_PAYLOAD_SHA256,
  });
  assert.equal(
    signedNonUtf8A.canonicalRequest.split("\n")[1],
    "/yoshi-bucket/~%20%FF/100%25raw.mp3",
  );
  assert.equal(signedNonUtf8A.url, signedNonUtf8B.url);
  assert.equal(signedNonUtf8A.signature, signedNonUtf8B.signature);

  const presignedNonUtf8A = presignAwsSigV4Url({
    method: "GET",
    url: rawNonUtf8Url,
    credentials: credentialsWithToken,
    expiresSec: 900,
    now: fixedNow,
  });
  const presignedNonUtf8B = presignAwsSigV4Url({
    method: "GET",
    url: canonicalNonUtf8Url,
    credentials: credentialsWithToken,
    expiresSec: 900,
    now: fixedNow,
  });
  assert.equal(
    presignedNonUtf8A.canonicalRequest.split("\n")[1],
    "/yoshi-bucket/~%20%FF/100%25raw.mp3",
  );
  assert.equal(presignedNonUtf8A.url, presignedNonUtf8B.url);
  assert.equal(presignedNonUtf8A.signature, presignedNonUtf8B.signature);
});
