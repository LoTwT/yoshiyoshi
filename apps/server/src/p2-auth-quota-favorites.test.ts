import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  PRESET_MAP,
  isAuthMeResponse,
  isMixUrlResponse,
  type AuthMeResponse,
  type EpisodeDetail,
  type EpisodeSummary,
  type ListEpisodesResponse,
  type MixUrlResponse,
} from "@yoshiyoshi/shared";
import { createServerRuntime } from "./app.ts";
import { inspectSegmentAudio } from "./audio/binaural-dsp.ts";
import { encodeFloat32WavBuffer } from "./audio/wav.ts";
import { computeMediaSignatureTtlSec } from "./auth/media-signer.ts";
import { computeQuotaDayBucket } from "./auth/quota-date.ts";
import {
  DEFAULT_AUTH_RATE_LIMIT_MAX_IPS,
  MAX_AUTH_RATE_LIMIT_KEY_CHARS,
  SlidingWindowAuthRateLimiter,
} from "./auth/rate-limiter.ts";
import { runInviteCli } from "./cli/invite.ts";
import {
  CURATED_EPISODE_SPECS,
  runSeedCuratedCli,
  seedCuratedEpisodes,
} from "./cli/seed-curated.ts";
import {
  GeminiContractError,
  type SynthesizeSegmentResult,
} from "./gemini/index.ts";
import {
  EpisodeRepository,
  ZOMBIE_ERROR_CODE,
  hashInviteCodeSha256,
} from "./storage/episode-repository.ts";

const TEST_SIGNING_SECRET = "yoshiyoshi-test-signing-secret-32chars-min!!";

function buildFastMockSynthesis(
  sampleRate = 24_000,
  durationSec = 1.0,
): SynthesizeSegmentResult {
  const frameCount = Math.round(sampleRate * durationSec);
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    const env = Math.sin((Math.PI * Math.min(i, frameCount - 1)) / frameCount);
    samples[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.16 * env;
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
  const inspection = inspectSegmentAudio(parsedAudio);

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
      responseId: "resp_p2_mock",
    },
    parsedAudio,
    inspection,
    seed: 7,
    qaAttempts: 1,
  };
}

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
        normalizationType: "linear",
      },
      pass2: null,
    };
  },
};

const FAST_MOCK_PLANNER = {
  plan: async () => ({
    title: "やさしいおやすみ",
    presetId: "yoshiyoshi_comfort" as const,
    lockedStyle: PRESET_MAP.yoshiyoshi_comfort.lockedStyle,
    segments: [
      {
        index: 0,
        text: "きょうもおつかれさまでした。<breath>",
        pauseAfterMs: 500,
        panStart: 0,
        panEnd: 0,
      },
    ],
    totalEffectiveJaChars: 15,
    totalPauseMs: 500,
    estimatedDurationSec: 4.4,
    trimmedExcessSegments: 0,
  }),
};

test("Invite CLI create/list/revoke stores SHA-256 hash only (>=128-bit code) and rate-limits failed Bearer attempts (429)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-invite-cli-"));
  const dbPath = path.join(tempDir, "yoshiyoshi.sqlite");

  try {
    const outLines: string[] = [];
    const errLines: string[] = [];
    const exitCreate1 = runInviteCli(
      [
        "--",
        "create",
        "--label",
        "友人A",
        "--daily-minutes",
        "15",
        "--json",
        "--db",
        dbPath,
      ],
      {
        io: {
          stdout: (l) => outLines.push(l),
          stderr: (l) => errLines.push(l),
        },
      },
    );
    assert.equal(exitCreate1, 0);
    assert.equal(errLines.length, 0);
    const created1 = JSON.parse(outLines[0]!) as {
      token: {
        id: string;
        label: string;
        dailyMinutesLimit: number;
        isAdmin: boolean;
        disabled: boolean;
      };
      inviteCode: string;
    };
    assert.equal(created1.token.label, "友人A");
    assert.equal(created1.token.dailyMinutesLimit, 15);
    assert.equal(created1.token.isAdmin, false);
    assert.ok(Buffer.byteLength(created1.inviteCode, "utf8") >= 24);

    // Create admin invite via plain text output
    const plainLines: string[] = [];
    assert.equal(
      runInviteCli(
        ["create", "--label", "管理者", "--admin", "--db", dbPath],
        {
          io: {
            stdout: (l) => plainLines.push(l),
            stderr: (l) => errLines.push(l),
          },
        },
      ),
      0,
    );
    assert.equal(
      plainLines.some((l) => l.includes("Role:          admin")),
      true,
    );

    // Verify SQLite persists ONLY SHA-256 hash, never plaintext code
    const rawDb = new DatabaseSync(dbPath);
    const storedRow = rawDb
      .prepare("SELECT code_hash FROM invite_tokens WHERE id = ?")
      .get(created1.token.id) as { code_hash: string };
    rawDb.close();
    assert.equal(
      storedRow.code_hash,
      hashInviteCodeSha256(created1.inviteCode),
    );
    assert.notEqual(storedRow.code_hash, created1.inviteCode);

    // CLI `list` must never expose plaintext code or hash
    const listOut: string[] = [];
    assert.equal(
      runInviteCli(["list", "--db", dbPath], {
        io: {
          stdout: (l) => listOut.push(l),
          stderr: (l) => errLines.push(l),
        },
      }),
      0,
    );
    const combinedListOutput = listOut.join("\n");
    assert.equal(combinedListOutput.includes(created1.token.id), true);
    assert.equal(combinedListOutput.includes("友人A"), true);
    assert.equal(combinedListOutput.includes(created1.inviteCode), false);
    assert.equal(combinedListOutput.includes(storedRow.code_hash), false);

    // Verify invite auth mode + GET /api/me + sliding-window brute-force limiter:
    // Case A: `YOSHI_TRUST_PROXY=0` (default) strictly ignores spoofed X-Forwarded-For / X-Real-IP
    // and enforces rate limits solely by normalized `socket.remoteAddress`.
    let clockMs = Date.parse("2026-12-29T12:00:00.000Z");
    const untrustedProxyRuntime = createServerRuntime({
      env: {
        YOSHI_AUTH_MODE: "invite",
        YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      },
      dataDir: tempDir,
      dbPath,
      now: () => clockMs,
      authRateLimiterOptions: {
        maxFailures: 3,
        windowMs: 60_000,
      },
    });

    try {
      const attackerSocketEnv = {
        incoming: { socket: { remoteAddress: "::ffff:198.51.100.77" } },
      };
      const innocentSocketEnv = {
        incoming: { socket: { remoteAddress: "198.51.100.88" } },
      };

      // Unauthenticated visitor GET /api/me -> 200 visitor
      const visitorMe = await untrustedProxyRuntime.app.request("/api/me");
      assert.equal(visitorMe.status, 200);
      const visitorBody = (await visitorMe.json()) as AuthMeResponse;
      assert.equal(isAuthMeResponse(visitorBody), true);
      assert.equal(visitorBody.authenticated, false);
      assert.equal(visitorBody.role, "visitor");
      assert.equal(visitorBody.quota, null);

      // Valid invite code -> 200 authenticated with 15 min/day quota
      const authMeRes = await untrustedProxyRuntime.app.request(
        "/api/me",
        {
          headers: { Authorization: `Bearer ${created1.inviteCode}` },
        },
        innocentSocketEnv,
      );
      assert.equal(authMeRes.status, 200);
      const authMeBody = (await authMeRes.json()) as AuthMeResponse;
      assert.equal(authMeBody.authenticated, true);
      assert.equal(authMeBody.role, "invite");
      assert.equal(authMeBody.ownerId, created1.token.id);
      assert.equal(authMeBody.label, "友人A");
      assert.equal(authMeBody.quota?.dailyLimitMinutes, 15);
      assert.equal(authMeBody.quota?.remainingMinutes, 15);

      // Attacker rotates spoofed X-Forwarded-For & X-Real-IP on every request,
      // but YOSHI_TRUST_PROXY=0 pins all failures to normalized socket IP 198.51.100.77!
      for (let i = 0; i < 3; i += 1) {
        const badRes = await untrustedProxyRuntime.app.request(
          "/api/me",
          {
            headers: {
              Authorization: `Bearer bad-guess-${i}`,
              "x-forwarded-for": `1.1.1.${i + 10}`,
              "x-real-ip": `2.2.2.${i + 10}`,
            },
          },
          attackerSocketEnv,
        );
        assert.equal(badRes.status, 401);
      }

      const blockedDespiteSpoofedHeader =
        await untrustedProxyRuntime.app.request(
          "/api/me",
          {
            headers: {
              Authorization: "Bearer bad-guess-4",
              "x-forwarded-for": "9.9.9.9",
              "x-real-ip": "8.8.8.8",
            },
          },
          attackerSocketEnv,
        );
      assert.equal(blockedDespiteSpoofedHeader.status, 429);
      assert.ok(
        Number(blockedDespiteSpoofedHeader.headers.get("retry-after")) >= 1,
      );

      // Innocent socket IP is NOT blocked even if it carries X-Forwarded-For matching attacker's IP
      const innocentRes = await untrustedProxyRuntime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer ${created1.inviteCode}`,
            "x-forwarded-for": "198.51.100.77",
          },
        },
        innocentSocketEnv,
      );
      assert.equal(innocentRes.status, 200);
    } finally {
      await untrustedProxyRuntime.close();
    }

    // Case B: `YOSHI_TRUST_PROXY=1` extracts the rightmost proxy-appended IP from X-Forwarded-For
    // (or valid X-Real-IP), validates via `isIP`, and falls back to socketAddress on malformed values.
    const trustedProxyRuntime = createServerRuntime({
      env: {
        YOSHI_AUTH_MODE: "invite",
        YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
        YOSHI_TRUST_PROXY: "1",
      },
      dataDir: tempDir,
      dbPath,
      now: () => clockMs,
      authRateLimiterOptions: {
        maxFailures: 3,
        windowMs: 60_000,
      },
    });

    try {
      const proxySocketEnv = {
        incoming: { socket: { remoteAddress: "127.0.0.1" } },
      };

      // Attacker injects random spoofed leftmost IPs (`10.20.30.${i}`), while trusted proxy appends `::ffff:203.0.113.9` at rightmost slot
      for (let i = 0; i < 3; i += 1) {
        const badRes = await trustedProxyRuntime.app.request(
          "/api/me",
          {
            headers: {
              Authorization: `Bearer proxy-bad-${i}`,
              "x-forwarded-for": `10.20.30.${i + 1}, ::ffff:203.0.113.9`,
            },
          },
          proxySocketEnv,
        );
        assert.equal(badRes.status, 401);
      }

      const throttledRes = await trustedProxyRuntime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: "Bearer proxy-bad-4",
            "x-forwarded-for": "172.16.99.99, [::ffff:203.0.113.9]",
          },
        },
        proxySocketEnv,
      );
      assert.equal(throttledRes.status, 429);
      assert.ok(Number(throttledRes.headers.get("retry-after")) >= 1);

      // Different rightmost client IP behind the same reverse proxy is unaffected
      const otherIpRes = await trustedProxyRuntime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer ${created1.inviteCode}`,
            "x-forwarded-for": "203.0.113.9, [2001:db8::42]:8443",
          },
        },
        proxySocketEnv,
      );
      assert.equal(otherIpRes.status, 200);

      // Malformed rightmost X-Forwarded-For value falls back safely to socketAddress (`127.0.0.1`), not leftmost attacker string
      const fallbackSocketRes = await trustedProxyRuntime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer ${created1.inviteCode}`,
            "x-forwarded-for": "203.0.113.9, invalid-host-token",
          },
        },
        proxySocketEnv,
      );
      assert.equal(fallbackSocketRes.status, 200);

      // Advance clock beyond 60s sliding window -> 203.0.113.9 recovers
      clockMs += 61_000;
      const recoveredRes = await trustedProxyRuntime.app.request(
        "/api/me",
        {
          headers: {
            Authorization: `Bearer ${created1.inviteCode}`,
            "x-forwarded-for": "1.2.3.4, 203.0.113.9",
          },
        },
        proxySocketEnv,
      );
      assert.equal(recoveredRes.status, 200);
    } finally {
      await trustedProxyRuntime.close();
    }

    // Case C: > 4096 distinct IP flood + repeated failures per IP strictly enforce bucket count & array size ceilings
    const floodLimiter = new SlidingWindowAuthRateLimiter({
      maxFailures: 3,
      windowMs: 60_000,
      now: () => clockMs,
    });
    for (let i = 0; i < 5000; i += 1) {
      const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      floodLimiter.recordFailure(ip);
    }
    assert.equal(floodLimiter.trackedIpCount, DEFAULT_AUTH_RATE_LIMIT_MAX_IPS);
    // Oldest 904 IPs (0..903) were evicted; newest IP (4999) is retained
    assert.equal(floodLimiter.getBucketSize("10.0.0.0"), 0);
    assert.equal(floodLimiter.getBucketSize("10.0.19.135"), 1);

    // Repeated failures on a single IP (and oversized key) never grow timestamp array past `maxFailures` (3)
    const oversizedIp = `203.0.113.250-${"x".repeat(400)}`;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const status = floodLimiter.recordFailure(oversizedIp);
      assert.equal(status.blocked, attempt >= 3);
      assert.ok(status.failuresInWindow <= 3);
    }
    assert.equal(floodLimiter.getBucketSize(oversizedIp), 3);
    assert.equal(
      floodLimiter.getBucketSize(
        oversizedIp.slice(0, MAX_AUTH_RATE_LIMIT_KEY_CHARS),
      ),
      3,
    );
    assert.equal(floodLimiter.trackedIpCount, DEFAULT_AUTH_RATE_LIMIT_MAX_IPS);

    // Revoke token via CLI and verify immediate rejection
    assert.equal(
      runInviteCli(["revoke", created1.token.id, "--db", dbPath], {
        io: { stdout: () => undefined, stderr: () => undefined },
      }),
      0,
    );

    // Loopback `dev` mode: unauthenticated uses `dev:local` (10m/day), while valid invite code uses real invite identity & quota
    const loopbackRuntime = createServerRuntime({
      env: { YOSHI_HOST: "127.0.0.1" },
      dataDir: tempDir,
      dbPath,
    });
    try {
      const devDefaultMe = (await (
        await loopbackRuntime.app.request("/api/me")
      ).json()) as AuthMeResponse;
      assert.equal(devDefaultMe.authenticated, true);
      assert.equal(devDefaultMe.authMode, "dev");
      assert.equal(devDefaultMe.role, "dev");
      assert.equal(devDefaultMe.ownerId, "dev:local");
      assert.equal(devDefaultMe.quota?.dailyLimitMinutes, 10);

      const liveInvite = loopbackRuntime.repository.createInviteToken({
        label: "LoopbackFriend",
        dailyMinutesLimit: 25,
      });
      const inviteOnDevMe = (await (
        await loopbackRuntime.app.request("/api/me", {
          headers: { Authorization: `Bearer ${liveInvite.plaintextCode}` },
        })
      ).json()) as AuthMeResponse;
      assert.equal(inviteOnDevMe.authenticated, true);
      assert.equal(inviteOnDevMe.role, "invite");
      assert.equal(inviteOnDevMe.ownerId, liveInvite.token.id);
      assert.equal(inviteOnDevMe.quota?.dailyLimitMinutes, 25);
    } finally {
      await loopbackRuntime.close();
    }

    const runtimeAfterRevoke = createServerRuntime({
      env: {
        YOSHI_AUTH_MODE: "invite",
        YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
      },
      dataDir: tempDir,
      dbPath,
    });
    try {
      const revokedRes = await runtimeAfterRevoke.app.request("/api/me", {
        headers: { Authorization: `Bearer ${created1.inviteCode}` },
      });
      assert.equal(revokedRes.status, 401);
    } finally {
      await runtimeAfterRevoke.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("BEGIN IMMEDIATE atomic quota ledger enforces Asia/Tokyo day rollover, user/global concurrency, user/global daily budgets, failure refund, and shutdown/startup SERVER_RESTARTED refund", async () => {
  // Verify Asia/Tokyo midnight boundary (15:00 UTC = 00:00 JST next day)
  assert.equal(
    computeQuotaDayBucket(new Date("2026-12-29T14:59:59.000Z"), "Asia/Tokyo"),
    "2026-12-29",
  );
  assert.equal(
    computeQuotaDayBucket(new Date("2026-12-29T15:00:00.000Z"), "Asia/Tokyo"),
    "2026-12-30",
  );

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-quota-ledger-"));
  const dbPath = path.join(tempDir, "quota.sqlite");

  try {
    let clockMs = Date.parse("2026-12-29T14:30:00.000Z"); // 23:30 JST on 2026-12-29
    const gates = new Map<string, () => void>();
    let failNextWithSafety = false;

    const runtime = createServerRuntime({
      env: {
        YOSHI_AUTH_MODE: "invite",
        YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
        YOSHI_QUOTA_TIMEZONE: "Asia/Tokyo",
        YOSHI_DAILY_GLOBAL_MINUTES: "16",
      },
      dataDir: tempDir,
      dbPath,
      now: () => clockMs,
      scriptPlanner: FAST_MOCK_PLANNER,
      ttsClient: {
        synthesizeSegment: async (input) => {
          await new Promise<void>((resolve) => {
            gates.set(input.episodeId, resolve);
            const onAbort = () => resolve();
            input.signal?.addEventListener("abort", onAbort, { once: true });
          });
          if (failNextWithSafety) {
            failNextWithSafety = false;
            throw new GeminiContractError({
              code: "SAFETY_BLOCKED",
              message: "Blocked by Gemini safety filter",
              retryable: false,
              refundQuota: true,
            });
          }
          return buildFastMockSynthesis();
        },
      },
      ffmpegMaster: FAST_MOCK_MASTER,
    });

    const userA = runtime.repository.createInviteToken({
      label: "UserA",
      dailyMinutesLimit: 10,
    });
    const userB = runtime.repository.createInviteToken({
      label: "UserB",
      dailyMinutesLimit: 10,
    });
    const userC = runtime.repository.createInviteToken({
      label: "UserC",
      dailyMinutesLimit: 10,
    });

    const createFor = (code: string, durationTargetMin: 1 | 3 | 5 | 10) =>
      runtime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${code}`,
        },
        body: JSON.stringify({
          presetId: "yoshiyoshi_comfort",
          voice: "Achernar",
          durationTargetMin,
        }),
      });

    // 1. User A reserves a 10-minute episode -> ledger status='reserved', remaining=0
    const resA1 = await createFor(userA.plaintextCode, 10);
    assert.equal(resA1.status, 202);
    const epA1 = (await resA1.json()) as EpisodeSummary;
    assert.equal(
      runtime.repository.getUsageLedgerByEpisodeId(epA1.id)?.status,
      "reserved",
    );

    const meAReserved = (await (
      await runtime.app.request("/api/me", {
        headers: { Authorization: `Bearer ${userA.plaintextCode}` },
      })
    ).json()) as AuthMeResponse;
    assert.equal(meAReserved.quota?.usedMinutes, 10);
    assert.equal(meAReserved.quota?.remainingMinutes, 0);

    // 2. Per-user concurrency limit = 1 rejects 2nd request from User A while epA1 is active
    const resA2Concurrent = await createFor(userA.plaintextCode, 1);
    assert.equal(resA2Concurrent.status, 429);
    assert.equal(
      ((await resA2Concurrent.json()) as { error: { code: string } }).error
        .code,
      "USER_CONCURRENCY_LIMIT",
    );

    // 3. User B starts a 5-minute episode (global active = 2)
    const resB1 = await createFor(userB.plaintextCode, 5);
    assert.equal(resB1.status, 202);
    const epB1 = (await resB1.json()) as EpisodeSummary;

    // 4. Global concurrency limit = 2 rejects User C while A & B are active
    const resC1GlobalBusy = await createFor(userC.plaintextCode, 1);
    assert.equal(resC1GlobalBusy.status, 429);
    assert.equal(
      ((await resC1GlobalBusy.json()) as { error: { code: string } }).error
        .code,
      "GLOBAL_CONCURRENCY_LIMIT",
    );

    // Wait until synthesis gates are registered, then fail epA1 with SAFETY_BLOCKED -> must refund User A's 10m!
    while (!gates.has(epA1.id) || !gates.has(epB1.id)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    failNextWithSafety = true;
    gates.get(epA1.id)!();
    await runtime.runner.waitForEpisode(epA1.id);

    assert.equal(
      runtime.repository.getEpisodeRecord(epA1.id)?.status,
      "failed",
    );
    assert.equal(
      runtime.repository.getEpisodeRecord(epA1.id)?.errorCode,
      "GEMINI_SAFETY_BLOCKED",
    );
    assert.equal(
      runtime.repository.getUsageLedgerByEpisodeId(epA1.id)?.status,
      "refunded",
    );

    const meARefunded = (await (
      await runtime.app.request("/api/me", {
        headers: { Authorization: `Bearer ${userA.plaintextCode}` },
      })
    ).json()) as AuthMeResponse;
    assert.equal(meARefunded.quota?.usedMinutes, 0);
    assert.equal(meARefunded.quota?.remainingMinutes, 10);

    // Complete epB1 -> commits 5m for User B
    gates.get(epB1.id)!();
    await runtime.runner.waitForEpisode(epB1.id);
    assert.equal(runtime.repository.getEpisodeRecord(epB1.id)?.status, "ready");
    assert.equal(
      runtime.repository.getUsageLedgerByEpisodeId(epB1.id)?.status,
      "committed",
    );

    // User A creates and completes a 10m episode -> User A used=10/10, Global used=15/16
    const resA3 = await createFor(userA.plaintextCode, 10);
    assert.equal(resA3.status, 202);
    const epA3 = (await resA3.json()) as EpisodeSummary;
    while (!gates.has(epA3.id)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    gates.get(epA3.id)!();
    await runtime.runner.waitForEpisode(epA3.id);
    assert.equal(
      runtime.repository.getUsageLedgerByEpisodeId(epA3.id)?.status,
      "committed",
    );

    // Deleting a ready episode must NOT refund committed daily quota!
    const delA3 = await runtime.app.request(`/api/episodes/${epA3.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${userA.plaintextCode}` },
    });
    assert.equal(delA3.status, 200);

    const resAOverDaily = await createFor(userA.plaintextCode, 1);
    assert.equal(resAOverDaily.status, 429);
    assert.equal(
      ((await resAOverDaily.json()) as { error: { code: string } }).error.code,
      "DAILY_QUOTA_EXCEEDED",
    );

    // 5. Global daily circuit breaker (global used=15, limit=16): User C requesting 3m -> GLOBAL_DAILY_QUOTA_EXCEEDED
    const resCOverGlobal = await createFor(userC.plaintextCode, 3);
    assert.equal(resCOverGlobal.status, 429);
    assert.equal(
      ((await resCOverGlobal.json()) as { error: { code: string } }).error.code,
      "GLOBAL_DAILY_QUOTA_EXCEEDED",
    );

    // 6. Graceful shutdown while User C has a 1m episode in-progress -> marks SERVER_RESTARTED & refunds ledger!
    const resCShutdown = await createFor(userC.plaintextCode, 1);
    assert.equal(resCShutdown.status, 202);
    const epCShutdown = (await resCShutdown.json()) as EpisodeSummary;
    while (!gates.has(epCShutdown.id)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await runtime.close();

    // 7. Also simulate ungraceful crash leaving a raw 'synthesizing' episode + 'reserved' ledger row on disk,
    // and verify startup self-healing refunds both!
    const crashDb = new DatabaseSync(dbPath);
    crashDb
      .prepare(
        `
        INSERT INTO episodes (
          id, owner_id, visibility, title, title_customized, preset_id, voice,
          playback_mode, duration_target_min, status, progress_done, progress_total, created_at
        ) VALUES ('ep_crash_zombie', ?, 'private', 'クラッシュ', 0, 'yoshiyoshi_comfort', 'Achernar', 'headphones', 5, 'synthesizing', 1, 3, '2026-12-29T14:40:00.000Z')
      `,
      )
      .run(userC.token.id);
    crashDb
      .prepare(
        `
        INSERT INTO usage_ledger (
          id, owner_id, day_bucket, minutes_charged, episode_id, status, created_at
        ) VALUES ('led_crash_zombie', ?, '2026-12-29', 5, 'ep_crash_zombie', 'reserved', '2026-12-29T14:40:00.000Z')
      `,
      )
      .run(userC.token.id);
    crashDb.close();

    const healedRepo = new EpisodeRepository(dbPath);
    try {
      assert.equal(healedRepo.healedZombieCount, 1);
      assert.equal(
        healedRepo.getEpisodeRecord(epCShutdown.id)?.errorCode,
        ZOMBIE_ERROR_CODE,
      );
      assert.equal(
        healedRepo.getUsageLedgerByEpisodeId(epCShutdown.id)?.status,
        "refunded",
      );
      assert.equal(
        healedRepo.getEpisodeRecord("ep_crash_zombie")?.errorCode,
        ZOMBIE_ERROR_CODE,
      );
      assert.equal(
        healedRepo.getUsageLedgerByEpisodeId("ep_crash_zombie")?.status,
        "refunded",
      );

      // Advance past midnight Asia/Tokyo -> User A quota resets to full 10m on 2026-12-30
      const nextDaySnap = healedRepo.getQuotaSnapshot({
        ownerId: userA.token.id,
        dayBucket: computeQuotaDayBucket(
          new Date("2026-12-29T15:05:00.000Z"),
          "Asia/Tokyo",
        ),
        timezone: "Asia/Tokyo",
        dailyLimitMinutes: 10,
      });
      assert.equal(nextDaySnap.dayBucket, "2026-12-30");
      assert.equal(nextDaySnap.usedMinutes, 0);
      assert.equal(nextDaySnap.remainingMinutes, 10);
    } finally {
      healedRepo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Multi-user favorites isolation, cross-user 403 authorization, HMAC signed audio/mix URLs, and 7-day TTL favorite exemption", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-p2-isolation-"));
  const ambientDir = path.join(tempDir, "ambient");
  await mkdir(ambientDir, { recursive: true });

  let clockMs = Date.parse("2026-12-29T10:00:00.000Z");

  const runtime = createServerRuntime({
    env: {
      YOSHI_AUTH_MODE: "invite",
      YOSHI_SIGNING_SECRET: TEST_SIGNING_SECRET,
    },
    dataDir: tempDir,
    ambientDir,
    now: () => clockMs,
    ttlCleanupIntervalMs: null,
    scriptPlanner: FAST_MOCK_PLANNER,
    ttsClient: {
      synthesizeSegment: async () => buildFastMockSynthesis(),
    },
    ffmpegMaster: FAST_MOCK_MASTER,
  });

  try {
    // Seed 3 curated public episodes offline
    const seedRes = await seedCuratedEpisodes({
      dataDir: tempDir,
      repository: runtime.repository,
      audioStore: runtime.audioStore,
      offlineDurationSec: 2,
    });
    assert.equal(seedRes.mode, "offline");
    assert.equal(seedRes.seededIds.length, 3);

    // Seed rain ambient fixture from first curated MP3 so real ffmpeg /mix works offline
    const sampleCuratedMp3 = runtime.audioStore.resolveFilePath(
      `${CURATED_EPISODE_SPECS[0]!.id}.mp3`,
    );
    await copyFile(sampleCuratedMp3, path.join(ambientDir, "rain.mp3"));

    // Idempotent 2nd run skips all 3
    const seedRes2 = await seedCuratedEpisodes({
      dataDir: tempDir,
      repository: runtime.repository,
      audioStore: runtime.audioStore,
      offlineDurationSec: 2,
    });
    assert.equal(seedRes2.seededIds.length, 0);
    assert.equal(seedRes2.skippedIds.length, 3);

    const alice = runtime.repository.createInviteToken({
      label: "Alice",
      dailyMinutesLimit: 10,
    });
    const bob = runtime.repository.createInviteToken({
      label: "Bob",
      dailyMinutesLimit: 10,
    });

    const createEpisodeFor = async (code: string): Promise<EpisodeDetail> => {
      const res = await runtime.app.request("/api/episodes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${code}`,
        },
        body: JSON.stringify({
          presetId: "yoshiyoshi_comfort",
          voice: "Achernar",
          durationTargetMin: 1,
        }),
      });
      assert.equal(res.status, 202);
      const created = (await res.json()) as EpisodeSummary;
      await runtime.runner.waitForEpisode(created.id);
      const detailRes = await runtime.app.request(
        `/api/episodes/${created.id}`,
        {
          headers: { Authorization: `Bearer ${code}` },
        },
      );
      assert.equal(detailRes.status, 200);
      return (await detailRes.json()) as EpisodeDetail;
    };

    const aliceEpKeep = await createEpisodeFor(alice.plaintextCode);
    const aliceEpExpire = await createEpisodeFor(alice.plaintextCode);
    const bobEp = await createEpisodeFor(bob.plaintextCode);
    const curatedId = CURATED_EPISODE_SPECS[0]!.id;

    // 1. Multi-user favorites isolation (curated + own private)
    const favCuratedAlice = await runtime.app.request(
      `/api/episodes/${curatedId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${alice.plaintextCode}`,
        },
        body: JSON.stringify({ isFavorite: true }),
      },
    );
    assert.equal(favCuratedAlice.status, 200);
    assert.equal(
      ((await favCuratedAlice.json()) as EpisodeSummary).isFavorite,
      true,
    );

    const favPrivateAlice = await runtime.app.request(
      `/api/episodes/${aliceEpKeep.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${alice.plaintextCode}`,
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({
          isFavorite: true,
          title: "アリスのお気に入り睡眠回",
        }),
      },
    );
    assert.equal(favPrivateAlice.status, 200);
    const patchedAliceSummary =
      (await favPrivateAlice.json()) as EpisodeSummary;
    assert.equal(patchedAliceSummary.isFavorite, true);
    assert.equal(patchedAliceSummary.title, "アリスのお気に入り睡眠回");

    // Re-running seedCuratedEpisodes with --force must preserve Alice's curated favorite!
    await seedCuratedEpisodes({
      dataDir: tempDir,
      repository: runtime.repository,
      audioStore: runtime.audioStore,
      force: true,
      offlineDurationSec: 2,
    });

    // Alice sees 3 curated + 2 own private (never Bob's private), with her favorites intact
    const aliceList = (await (
      await runtime.app.request("/api/episodes", {
        headers: { Authorization: `Bearer ${alice.plaintextCode}` },
      })
    ).json()) as ListEpisodesResponse;
    assert.equal(aliceList.episodes.length, 5);
    assert.equal(
      aliceList.episodes.some((e) => e.id === bobEp.id),
      false,
    );
    assert.equal(
      aliceList.episodes.find((e) => e.id === curatedId)?.isFavorite,
      true,
    );

    // Bob sees 3 curated + 1 own private (never Alice's private), and curatedId isFavorite=false for Bob!
    const bobList = (await (
      await runtime.app.request("/api/episodes", {
        headers: { Authorization: `Bearer ${bob.plaintextCode}` },
      })
    ).json()) as ListEpisodesResponse;
    assert.equal(bobList.episodes.length, 4);
    assert.equal(
      bobList.episodes.some((e) => e.id === aliceEpKeep.id),
      false,
    );
    assert.equal(
      bobList.episodes.find((e) => e.id === curatedId)?.isFavorite,
      false,
    );

    // Unauthenticated visitor sees ONLY the 3 curated episodes
    const visitorList = (await (
      await runtime.app.request("/api/episodes")
    ).json()) as ListEpisodesResponse;
    assert.equal(visitorList.episodes.length, 3);

    // 2. Cross-user unauthorized read / favorite / rename / delete / mix-url -> 403
    assert.equal(
      (
        await runtime.app.request(`/api/episodes/${aliceEpKeep.id}`, {
          headers: { Authorization: `Bearer ${bob.plaintextCode}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(`/api/episodes/${aliceEpKeep.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${bob.plaintextCode}`,
          },
          body: JSON.stringify({ title: "乗っ取りタイトル" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(`/api/episodes/${aliceEpKeep.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${bob.plaintextCode}`,
          },
          body: JSON.stringify({ isFavorite: true }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(`/api/episodes/${aliceEpKeep.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${bob.plaintextCode}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(
          `/api/episodes/${aliceEpKeep.id}/mix-url?ambient=rain&gainStep=40&download=1`,
          {
            headers: { Authorization: `Bearer ${bob.plaintextCode}` },
          },
        )
      ).status,
      403,
    );

    // Renaming or deleting `public_curated` -> 403
    assert.equal(
      (
        await runtime.app.request(`/api/episodes/${curatedId}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${alice.plaintextCode}`,
          },
          body: JSON.stringify({ title: "厳選改名不可" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(`/api/episodes/${curatedId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${alice.plaintextCode}` },
        })
      ).status,
      403,
    );

    // 3. HMAC signature verification: missing / tampered / cross-episode / cross-purpose / altered params / expired -> 403
    assert.ok(computeMediaSignatureTtlSec(180) >= 7200);
    assert.equal(computeMediaSignatureTtlSec(3600), 3600 + 3600 + 600);

    const signedAudio = aliceEpKeep.audioUrl!;
    const parsedSignedAudio = new URL(signedAudio, "http://127.0.0.1:8787");
    const audioExp = Number(parsedSignedAudio.searchParams.get("exp"));
    const audioSig = parsedSignedAudio.searchParams.get("sig")!;
    assert.ok(audioExp - Math.floor(clockMs / 1000) >= 7200);

    // Valid HEAD & 206 Range on signed private audio
    assert.equal(
      (await runtime.app.request(signedAudio, { method: "HEAD" })).status,
      200,
    );
    assert.equal(
      (
        await runtime.app.request(signedAudio, {
          headers: { Range: "bytes=0-3" },
        })
      ).status,
      206,
    );

    // Public curated audio & /mix work WITHOUT signature (while enforcing whitelist)
    assert.equal(
      (await runtime.app.request(`/api/audio/${curatedId}`)).status,
      200,
    );
    assert.equal(
      (
        await runtime.app.request(
          `/api/episodes/${curatedId}/mix?ambient=rain&gainStep=20&download=0`,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await runtime.app.request(
          `/api/episodes/${curatedId}/mix?ambient=rain&gainStep=33`,
        )
      ).status,
      400,
    );

    // Missing sig on private audio -> 403
    assert.equal(
      (await runtime.app.request(`/api/audio/${aliceEpKeep.id}`)).status,
      403,
    );
    // Tampered sig -> 403
    const flippedFirst = audioSig[0] === "A" ? "B" : "A";
    const tamperedSig = `${flippedFirst}${audioSig.slice(1)}`;
    assert.equal(
      (
        await runtime.app.request(
          `/api/audio/${aliceEpKeep.id}?exp=${audioExp}&sig=${tamperedSig}`,
        )
      ).status,
      403,
    );
    // Cross-episode replay (aliceEpKeep sig on bobEp) -> 403
    assert.equal(
      (
        await runtime.app.request(
          `/api/audio/${bobEp.id}?exp=${audioExp}&sig=${audioSig}`,
        )
      ).status,
      403,
    );
    // Cross-purpose replay (audio sig on /mix) -> 403
    assert.equal(
      (
        await runtime.app.request(
          `/api/episodes/${aliceEpKeep.id}/mix?ambient=none&gainStep=0&download=0&exp=${audioExp}&sig=${audioSig}`,
        )
      ).status,
      403,
    );

    // Issue signed /mix download URL via POST /api/episodes/:id/mix-url
    const issueMixRes = await runtime.app.request(
      `/api/episodes/${aliceEpKeep.id}/mix-url`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${alice.plaintextCode}`,
        },
        body: JSON.stringify({
          ambient: "rain",
          gainStep: 40,
          download: 1,
        }),
      },
    );
    assert.equal(issueMixRes.status, 200);
    const mixUrlPayload = (await issueMixRes.json()) as MixUrlResponse;
    assert.equal(isMixUrlResponse(mixUrlPayload), true);

    // Also render a mix for aliceEpExpire so we can verify TTL cleanup purges mix-cache too!
    const expireMixUrlRes = await runtime.app.request(
      `/api/episodes/${aliceEpExpire.id}/mix-url?ambient=rain&gainStep=20&download=0`,
      {
        headers: { Authorization: `Bearer ${alice.plaintextCode}` },
      },
    );
    const expireMixUrl = ((await expireMixUrlRes.json()) as MixUrlResponse).url;
    assert.equal((await runtime.app.request(expireMixUrl)).status, 200);

    // Valid signed /mix download -> 200 with Content-Disposition
    const validMixRes = await runtime.app.request(mixUrlPayload.url);
    assert.equal(validMixRes.status, 200);
    assert.equal(
      validMixRes.headers.get("content-disposition"),
      `attachment; filename="yoshiyoshi-${aliceEpKeep.id}.mp3"`,
    );

    // Altering any query parameter (gainStep, ambient, or download) on signed /mix -> 403
    assert.equal(
      (
        await runtime.app.request(
          mixUrlPayload.url.replace("gainStep=40", "gainStep=60"),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(
          mixUrlPayload.url.replace("ambient=rain", "ambient=none"),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await runtime.app.request(
          mixUrlPayload.url.replace("download=1", "download=0"),
        )
      ).status,
      403,
    );

    // Advance clock to signature expiration -> 403
    const savedClock = clockMs;
    clockMs = audioExp * 1000;
    assert.equal((await runtime.app.request(signedAudio)).status, 403);
    assert.equal((await runtime.app.request(mixUrlPayload.url)).status, 403);
    clockMs = savedClock;

    // 4. 7-day TTL cleanup: advance +7 days + 10 minutes
    // - `aliceEpExpire` (private, NOT favorited) -> DB row (incl. script_json), MP3, and mix-cache deleted!
    // - `aliceEpKeep` (private, favorited by owner Alice) -> completely preserved!
    // - `bobEp` (private, NOT favorited) -> deleted!
    // - 3 `public_curated` episodes -> completely preserved!
    const ttlFuture = new Date(clockMs + 7 * 86_400_000 + 10 * 60_000);
    const cleanupResult =
      await runtime.cleanupExpiredPrivateEpisodes(ttlFuture);
    assert.equal(
      cleanupResult.deletedIds.includes(aliceEpExpire.id),
      true,
    );
    assert.equal(cleanupResult.deletedIds.includes(bobEp.id), true);
    assert.equal(cleanupResult.deletedIds.includes(aliceEpKeep.id), false);

    // Verify deleted private episode has zero DB row, zero audio file, and zero mix-cache entries
    assert.equal(
      runtime.repository.getEpisodeRecord(aliceEpExpire.id),
      null,
    );
    assert.equal(
      await runtime.audioStore.stat(`${aliceEpExpire.id}.mp3`),
      null,
    );
    // Only aliceEpKeep's rain@40 and curatedId's rain@20 remain in mix cache (aliceEpExpire's rain@20 was purged!)
    assert.equal(runtime.mixer.getCacheStats().entryCount, 2);

    // Verify owner-favorited private episode (incl. segments & audio file) and curated episodes remain intact
    const keptRecord = runtime.repository.getEpisodeRecord(aliceEpKeep.id);
    assert.notEqual(keptRecord, null);
    assert.equal(keptRecord?.segments?.length, 1);
    assert.notEqual(
      await runtime.audioStore.stat(`${aliceEpKeep.id}.mp3`),
      null,
    );
    for (const spec of CURATED_EPISODE_SPECS) {
      const curatedRec = runtime.repository.getEpisodeRecord(spec.id);
      assert.equal(curatedRec?.visibility, "public_curated");
      assert.equal(curatedRec?.ownerId, null);
      assert.equal(curatedRec?.expiresAt, null);
    }
  } finally {
    await runtime.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runSeedCuratedCli fails fast when --live is requested without GEMINI_API_KEY and succeeds offline", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-seed-cli-"));
  try {
    const errLines: string[] = [];
    const liveWithoutKeyCode = await runSeedCuratedCli(
      ["--live", "--data-dir", tempDir],
      {
        env: {},
        stdout: () => undefined,
        stderr: (l) => errLines.push(l),
      },
    );
    assert.equal(liveWithoutKeyCode, 1);
    assert.equal(
      errLines.some((l) => l.includes("GEMINI_API_KEY")),
      true,
    );

    const outLines: string[] = [];
    const offlineCode = await runSeedCuratedCli(["--data-dir", tempDir], {
      env: {},
      stdout: (l) => outLines.push(l),
      stderr: (l) => errLines.push(l),
    });
    assert.equal(offlineCode, 0);
    assert.equal(
      outLines.some((l) => l.includes("seeded=3, skipped=0")),
      true,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
