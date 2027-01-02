import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  EpisodeRepository,
  ZOMBIE_ERROR_CODE,
} from "./episode-repository.ts";

test("EpisodeRepository enables WAL mode on disk and persists full episode lifecycle", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-sqlite-test-"));
  const dbPath = path.join(tempDir, "episodes.sqlite");

  try {
    const repo = new EpisodeRepository(dbPath);
    try {
      assert.equal(repo.getJournalMode(), "wal");
      assert.equal(repo.healedZombieCount, 0);

      const created = repo.createEpisode({
        id: "ep_lifecycle_01",
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 1,
        playbackMode: "headphones",
        customHint: "おやすみ前",
      });

      assert.equal(created.status, "queued");
      assert.equal(repo.toEpisodeSummary(created).audioUrl, null);

      assert.equal(repo.markPlanning(created.id), true);
      assert.equal(repo.getEpisodeSummary(created.id)?.status, "planning");

      const segments = [
        {
          index: 0,
          text: "きょうもおつかれさまでした。<breath>",
          pauseAfterMs: 1200,
          panStart: 0,
          panEnd: -0.35,
        },
        {
          index: 1,
          text: "ゆっくりやすんでくださいね。",
          pauseAfterMs: 1800,
          panStart: -0.35,
          panEnd: 0,
        },
      ] as const;

      assert.equal(
        repo.markSynthesizing({
          id: created.id,
          title: "優しいおやすみ",
          segments,
        }),
        true,
      );
      assert.equal(repo.updateSynthesisProgress(created.id, 1, 2), true);

      const midDetail = repo.getEpisodeDetail(created.id);
      assert.ok(midDetail !== null);
      assert.equal(midDetail.status, "synthesizing");
      assert.equal(midDetail.title, "優しいおやすみ");
      assert.equal(midDetail.progressDone, 1);
      assert.equal(midDetail.progressTotal, 2);
      assert.deepEqual(midDetail.segments, segments);

      assert.equal(repo.markMastering(created.id), true);
      assert.equal(
        repo.markReady({
          id: created.id,
          audioKey: "ep_lifecycle_01.mp3",
          durationActualSec: 58.426,
        }),
        true,
      );

      const readySummary = repo.getEpisodeSummary(created.id);
      assert.ok(readySummary !== null);
      assert.equal(readySummary.status, "ready");
      assert.equal(readySummary.progressDone, 2);
      assert.equal(readySummary.durationActualSec, 58.43);
      assert.equal(readySummary.audioUrl, "/api/audio/ep_lifecycle_01");

      const listed = repo.listEpisodes();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.id, "ep_lifecycle_01");

      const deleted = repo.deleteEpisode(created.id);
      assert.equal(deleted?.id, "ep_lifecycle_01");
      assert.equal(repo.getEpisodeRecord(created.id), null);
    } finally {
      repo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("EpisodeRepository transactionally heals all non-terminal zombie tasks on startup", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-zombie-test-"));
  const dbPath = path.join(tempDir, "zombie.sqlite");

  try {
    // Seed initial database with terminal and non-terminal states (including 'planning' and legacy 'scripting')
    const repo1 = new EpisodeRepository(dbPath);
    repo1.createEpisode({
      id: "ep_queued",
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    repo1.createEpisode({
      id: "ep_planning",
      presetId: "sleep_breathing",
      voice: "Aoede",
      durationTargetMin: 3,
    });
    repo1.markPlanning("ep_planning");

    repo1.createEpisode({
      id: "ep_synthesizing",
      presetId: "rainy_night_talk",
      voice: "Despina",
      durationTargetMin: 3,
    });
    repo1.markSynthesizing({
      id: "ep_synthesizing",
      title: "雨の音",
      segments: [
        {
          index: 0,
          text: "こんばんは。",
          pauseAfterMs: 1000,
          panStart: 0,
          panEnd: 0,
        },
      ],
    });

    repo1.createEpisode({
      id: "ep_mastering",
      presetId: "goodnight_counting",
      voice: "Enceladus",
      durationTargetMin: 5,
    });
    repo1.markMastering("ep_mastering");

    repo1.createEpisode({
      id: "ep_ready_keep",
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    repo1.markReady({
      id: "ep_ready_keep",
      audioKey: "ep_ready_keep.mp3",
      durationActualSec: 61.2,
    });

    repo1.createEpisode({
      id: "ep_failed_keep",
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    repo1.markFailed("ep_failed_keep", "GEMINI_SAFETY_BLOCKED");

    repo1.createEpisode({
      id: "ep_legacy_scripting",
      presetId: "yoshiyoshi_comfort",
      voice: "Achernar",
      durationTargetMin: 1,
    });
    repo1.close();

    // Manually set one row to raw 'scripting' status to verify non-terminal catch-all healing
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare("UPDATE episodes SET status = 'scripting' WHERE id = ?")
      .run("ep_legacy_scripting");
    rawDb.close();

    // Re-open repository to simulate server restart
    const repo2 = new EpisodeRepository(dbPath);
    try {
      assert.equal(repo2.healedZombieCount, 5);

      for (const zombieId of [
        "ep_queued",
        "ep_planning",
        "ep_legacy_scripting",
        "ep_synthesizing",
        "ep_mastering",
      ]) {
        const rec = repo2.getEpisodeSummary(zombieId);
        assert.ok(rec !== null);
        assert.equal(rec.status, "failed");
        assert.equal(rec.errorCode, ZOMBIE_ERROR_CODE);
      }

      const readyKeep = repo2.getEpisodeSummary("ep_ready_keep");
      assert.equal(readyKeep?.status, "ready");
      assert.equal(readyKeep?.errorCode, null);

      const failedKeep = repo2.getEpisodeSummary("ep_failed_keep");
      assert.equal(failedKeep?.status, "failed");
      assert.equal(failedKeep?.errorCode, "GEMINI_SAFETY_BLOCKED");
    } finally {
      repo2.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("EpisodeRepository migrates legacy Phase 1 SQLite schema by adding owner_id and backfilling 'dev:local' only on private episodes", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "yoshi-p1-migrate-"));
  const dbPath = path.join(tempDir, "legacy-phase1.sqlite");

  try {
    // Construct an authentic Phase 1 `episodes` table lacking `owner_id` and `title_customized`
    const rawLegacyDb = new DatabaseSync(dbPath);
    rawLegacyDb.exec(`
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY,
        visibility TEXT NOT NULL DEFAULT 'private',
        title TEXT NOT NULL,
        preset_id TEXT NOT NULL,
        voice TEXT NOT NULL,
        playback_mode TEXT NOT NULL DEFAULT 'headphones',
        custom_hint TEXT,
        duration_target_min INTEGER NOT NULL,
        duration_actual_sec REAL,
        script_json TEXT,
        audio_key TEXT,
        status TEXT NOT NULL,
        progress_done INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
    `);
    const insertStmt = rawLegacyDb.prepare(`
      INSERT INTO episodes (
        id, visibility, title, preset_id, voice, playback_mode,
        duration_target_min, duration_actual_sec, audio_key, status,
        progress_done, progress_total, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, 'headphones', 3, 180.0, ?, 'ready', 4, 4, '2026-12-20T12:00:00.000Z', ?)
    `);
    insertStmt.run(
      "ep_legacy_priv_01",
      "private",
      "旧バージョンのマイ音声",
      "yoshiyoshi_comfort",
      "Achernar",
      "ep_legacy_priv_01.mp3",
      "2026-12-27T12:00:00.000Z",
    );
    insertStmt.run(
      "curated_legacy_01",
      "public_curated",
      "旧バージョンの厳選音声",
      "rainy_night_talk",
      "Despina",
      "curated_legacy_01.mp3",
      null,
    );
    rawLegacyDb.close();

    const migratedRepo = new EpisodeRepository(dbPath);
    try {
      const privRec = migratedRepo.getEpisodeRecord("ep_legacy_priv_01");
      assert.ok(privRec !== null);
      assert.equal(privRec.ownerId, "dev:local");
      assert.equal(privRec.visibility, "private");
      assert.equal(privRec.triggerIntensity, "off");

      const curatedRec = migratedRepo.getEpisodeRecord("curated_legacy_01");
      assert.ok(curatedRec !== null);
      assert.equal(curatedRec.ownerId, null);
      assert.equal(curatedRec.visibility, "public_curated");
      assert.equal(curatedRec.triggerIntensity, "off");

      // Newly created episode persists triggerIntensity and ScriptSegment.triggers cleanly
      const triggerEp = migratedRepo.createEpisode({
        id: "ep_with_triggers_01",
        ownerId: "dev:local",
        presetId: "yoshiyoshi_comfort",
        voice: "Achernar",
        durationTargetMin: 3,
        triggerIntensity: "subtle",
      });
      assert.equal(triggerEp.triggerIntensity, "subtle");
      migratedRepo.markSynthesizing({
        id: triggerEp.id,
        title: "トリガーテスト",
        segments: [
          {
            index: 0,
            text: "おやすみなさい。",
            pauseAfterMs: 1200,
            panStart: 0,
            panEnd: -0.4,
            triggers: [
              {
                triggerId: "ear_fluff",
                offsetMs: 400,
                panStart: -0.5,
                panEnd: -0.3,
                gainDb: -14,
              },
            ],
          },
        ],
      });
      const detail = migratedRepo.getEpisodeDetail(triggerEp.id);
      assert.equal(detail?.triggerIntensity, "subtle");
      assert.equal(detail?.segments?.[0]?.triggers?.length, 1);
      assert.equal(detail?.segments?.[0]?.triggers?.[0]?.triggerId, "ear_fluff");

      // Deserializing script_json caps cues per segment at MAX_TRIGGERS_PER_SEGMENT (2)
      migratedRepo.markSynthesizing({
        id: triggerEp.id,
        title: "トリガー上限テスト",
        segments: [
          {
            index: 0,
            text: "おやすみなさい。",
            pauseAfterMs: 1200,
            panStart: 0,
            panEnd: 0,
            triggers: [
              { triggerId: "soft_tapping", offsetMs: 100, panStart: -0.5, panEnd: -0.4, gainDb: -12 },
              { triggerId: "page_turn", offsetMs: 500, panStart: 0.4, panEnd: 0.5, gainDb: -12 },
              { triggerId: "brush_sweep", offsetMs: 900, panStart: 0, panEnd: 0, gainDb: -12 },
            ],
          },
        ],
      });
      const cappedDetail = migratedRepo.getEpisodeDetail(triggerEp.id);
      assert.equal(cappedDetail?.segments?.[0]?.triggers?.length, 2);
      assert.deepEqual(
        cappedDetail?.segments?.[0]?.triggers?.map((t) => t.triggerId),
        ["soft_tapping", "page_turn"],
      );

      const visibleToLocalDev =
        migratedRepo.listVisibleEpisodeRecords("dev:local");
      assert.deepEqual(
        visibleToLocalDev.map((r) => r.record.id).sort(),
        ["curated_legacy_01", "ep_legacy_priv_01", "ep_with_triggers_01"],
      );
    } finally {
      migratedRepo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
