import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_PLAYBACK_MODE,
  PRESET_MAP,
  isDurationTier,
  isEpisodeStatus,
  isEpisodeVisibility,
  isPlaybackMode,
  isPresetId,
  isVoiceId,
  type DurationTier,
  type EpisodeDetail,
  type EpisodeStatus,
  type EpisodeSummary,
  type EpisodeVisibility,
  type PlaybackMode,
  type PresetId,
  type ScriptSegment,
  type VoiceId,
} from "@yoshiyoshi/shared";

export const ZOMBIE_ERROR_CODE = "SERVER_RESTARTED" as const;

export interface CreateEpisodeRecordInput {
  readonly id?: string;
  readonly visibility?: EpisodeVisibility;
  readonly title?: string;
  readonly presetId: PresetId;
  readonly voice: VoiceId;
  readonly playbackMode?: PlaybackMode;
  readonly customHint?: string;
  readonly durationTargetMin: DurationTier;
  readonly createdAt?: string;
  readonly expiresAt?: string | null;
}

export interface StoredEpisodeRecord {
  readonly id: string;
  readonly visibility: EpisodeVisibility;
  readonly title: string;
  readonly presetId: PresetId;
  readonly voice: VoiceId;
  readonly playbackMode: PlaybackMode;
  readonly customHint: string | null;
  readonly durationTargetMin: DurationTier;
  readonly durationActualSec: number | null;
  readonly segments: readonly ScriptSegment[] | null;
  readonly audioKey: string | null;
  readonly status: EpisodeStatus;
  readonly progressDone: number;
  readonly progressTotal: number;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

interface RawEpisodeRow {
  readonly id: string;
  readonly visibility: string;
  readonly title: string;
  readonly preset_id: string;
  readonly voice: string;
  readonly playback_mode: string;
  readonly custom_hint: string | null;
  readonly duration_target_min: number;
  readonly duration_actual_sec: number | null;
  readonly script_json: string | null;
  readonly audio_key: string | null;
  readonly status: string;
  readonly progress_done: number;
  readonly progress_total: number;
  readonly error_code: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

export function generateEpisodeId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString("hex");
  return `ep_${ts}_${rand}`;
}

function parseStoredSegments(rawJson: string | null): readonly ScriptSegment[] | null {
  if (!rawJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const out: ScriptSegment[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i];
      if (
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).text === "string" &&
        typeof (item as Record<string, unknown>).pauseAfterMs === "number" &&
        typeof (item as Record<string, unknown>).panStart === "number" &&
        typeof (item as Record<string, unknown>).panEnd === "number"
      ) {
        const rec = item as Record<string, unknown>;
        out.push({
          index: typeof rec.index === "number" ? rec.index : i,
          text: rec.text as string,
          pauseAfterMs: rec.pauseAfterMs as number,
          panStart: rec.panStart as number,
          panEnd: rec.panEnd as number,
        });
      }
    }
    return out;
  } catch {
    return null;
  }
}

export class EpisodeRepository {
  readonly dbPath: string;
  readonly healedZombieCount: number;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");

    this.initializeSchema();
    this.healedZombieCount = this.healZombieEpisodes();
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS episodes (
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

      CREATE INDEX IF NOT EXISTS idx_episodes_created_at
        ON episodes(created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS idx_episodes_status
        ON episodes(status);
    `);
  }

  /**
   * Startup zombie self-healing: transactionally transitions any non-terminal episode
   * (`queued`, `planning`, legacy `scripting`, `synthesizing`, `mastering`) to `failed`
   * with `error_code = 'SERVER_RESTARTED'`.
   */
  healZombieEpisodes(): number {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const stmt = this.db.prepare(`
        UPDATE episodes
        SET status = 'failed',
            error_code = ?
        WHERE status NOT IN ('ready', 'failed')
      `);
      const result = stmt.run(ZOMBIE_ERROR_CODE);
      this.db.exec("COMMIT;");
      return Number(result.changes);
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback error if transaction was already aborted.
      }
      throw error;
    }
  }

  getJournalMode(): string {
    const row = this.db
      .prepare("PRAGMA journal_mode;")
      .get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? "").toLowerCase();
  }

  createEpisode(input: CreateEpisodeRecordInput): StoredEpisodeRecord {
    const id = input.id ?? generateEpisodeId();
    const visibility: EpisodeVisibility = input.visibility ?? "private";
    const preset = PRESET_MAP[input.presetId];
    const title = input.title?.trim() || preset.titleJa;
    const playbackMode: PlaybackMode =
      input.playbackMode ?? DEFAULT_PLAYBACK_MODE;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const expiresAt = input.expiresAt ?? null;
    const customHint = input.customHint?.trim() || null;

    this.db
      .prepare(
        `
        INSERT INTO episodes (
          id,
          visibility,
          title,
          preset_id,
          voice,
          playback_mode,
          custom_hint,
          duration_target_min,
          duration_actual_sec,
          script_json,
          audio_key,
          status,
          progress_done,
          progress_total,
          error_code,
          created_at,
          expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'queued', 0, 0, NULL, ?, ?)
      `,
      )
      .run(
        id,
        visibility,
        title,
        input.presetId,
        input.voice,
        playbackMode,
        customHint,
        input.durationTargetMin,
        createdAt,
        expiresAt,
      );

    const record = this.getEpisodeRecord(id);
    if (!record) {
      throw new Error(`Failed to read back newly created episode ${id}`);
    }
    return record;
  }

  getEpisodeRecord(id: string): StoredEpisodeRecord | null {
    const row = this.db
      .prepare("SELECT * FROM episodes WHERE id = ?")
      .get(id) as unknown as RawEpisodeRow | undefined;
    if (!row) {
      return null;
    }
    return this.mapRowToRecord(row);
  }

  getEpisodeSummary(id: string): EpisodeSummary | null {
    const record = this.getEpisodeRecord(id);
    return record ? this.toEpisodeSummary(record) : null;
  }

  getEpisodeDetail(id: string): EpisodeDetail | null {
    const record = this.getEpisodeRecord(id);
    return record ? this.toEpisodeDetail(record) : null;
  }

  listEpisodes(): EpisodeSummary[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM episodes ORDER BY created_at DESC, rowid DESC",
      )
      .all() as unknown as RawEpisodeRow[];
    return rows.map((row) => this.toEpisodeSummary(this.mapRowToRecord(row)));
  }

  markPlanning(id: string): boolean {
    const res = this.db
      .prepare(
        `
        UPDATE episodes
        SET status = 'planning',
            error_code = NULL
        WHERE id = ? AND status NOT IN ('ready', 'failed')
      `,
      )
      .run(id);
    return Number(res.changes) > 0;
  }

  markSynthesizing(params: {
    readonly id: string;
    readonly title: string;
    readonly segments: readonly ScriptSegment[];
  }): boolean {
    const res = this.db
      .prepare(
        `
        UPDATE episodes
        SET title = ?,
            script_json = ?,
            status = 'synthesizing',
            progress_done = 0,
            progress_total = ?,
            error_code = NULL
        WHERE id = ? AND status NOT IN ('ready', 'failed')
      `,
      )
      .run(
        params.title,
        JSON.stringify(params.segments),
        params.segments.length,
        params.id,
      );
    return Number(res.changes) > 0;
  }

  updateSynthesisProgress(
    id: string,
    progressDone: number,
    progressTotal: number,
  ): boolean {
    const res = this.db
      .prepare(
        `
        UPDATE episodes
        SET progress_done = ?,
            progress_total = ?
        WHERE id = ? AND status = 'synthesizing'
      `,
      )
      .run(progressDone, progressTotal, id);
    return Number(res.changes) > 0;
  }

  markMastering(id: string): boolean {
    const res = this.db
      .prepare(
        `
        UPDATE episodes
        SET status = 'mastering'
        WHERE id = ? AND status NOT IN ('ready', 'failed')
      `,
      )
      .run(id);
    return Number(res.changes) > 0;
  }

  markReady(params: {
    readonly id: string;
    readonly audioKey: string;
    readonly durationActualSec: number;
  }): boolean {
    const res = this.db
      .prepare(
        `
        UPDATE episodes
        SET status = 'ready',
            audio_key = ?,
            duration_actual_sec = ?,
            progress_done = progress_total,
            error_code = NULL
        WHERE id = ? AND status NOT IN ('ready', 'failed')
      `,
      )
      .run(
        params.audioKey,
        Number(params.durationActualSec.toFixed(2)),
        params.id,
      );
    return Number(res.changes) > 0;
  }

  markFailed(id: string, errorCode: string): boolean {
    const res = this.db
      .prepare(
        `
        UPDATE episodes
        SET status = 'failed',
            error_code = ?
        WHERE id = ?
      `,
      )
      .run(errorCode, id);
    return Number(res.changes) > 0;
  }

  deleteEpisode(id: string): StoredEpisodeRecord | null {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.getEpisodeRecord(id);
      if (!existing) {
        this.db.exec("COMMIT;");
        return null;
      }
      this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id);
      this.db.exec("COMMIT;");
      return existing;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  toEpisodeSummary(record: StoredEpisodeRecord): EpisodeSummary {
    return {
      id: record.id,
      visibility: record.visibility,
      title: record.title,
      presetId: record.presetId,
      voice: record.voice,
      durationTargetMin: record.durationTargetMin,
      durationActualSec: record.durationActualSec,
      status: record.status,
      progressDone: record.progressDone,
      progressTotal: record.progressTotal,
      errorCode: record.errorCode,
      audioUrl:
        record.status === "ready" && record.audioKey !== null
          ? `/api/audio/${record.id}`
          : null,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  toEpisodeDetail(record: StoredEpisodeRecord): EpisodeDetail {
    return {
      ...this.toEpisodeSummary(record),
      segments: record.segments,
    };
  }

  private mapRowToRecord(row: RawEpisodeRow): StoredEpisodeRecord {
    const visibility: EpisodeVisibility = isEpisodeVisibility(row.visibility)
      ? row.visibility
      : "private";
    const presetId: PresetId = isPresetId(row.preset_id)
      ? row.preset_id
      : "yoshiyoshi_comfort";
    const voice: VoiceId = isVoiceId(row.voice) ? row.voice : "Achernar";
    const playbackMode: PlaybackMode = isPlaybackMode(row.playback_mode)
      ? row.playback_mode
      : DEFAULT_PLAYBACK_MODE;
    const durationTargetMin: DurationTier = isDurationTier(
      row.duration_target_min,
    )
      ? row.duration_target_min
      : 3;
    const status: EpisodeStatus = isEpisodeStatus(row.status)
      ? row.status
      : "failed";

    return {
      id: row.id,
      visibility,
      title: row.title,
      presetId,
      voice,
      playbackMode,
      customHint: row.custom_hint,
      durationTargetMin,
      durationActualSec: row.duration_actual_sec,
      segments: parseStoredSegments(row.script_json),
      audioKey: row.audio_key,
      status,
      progressDone: row.progress_done,
      progressTotal: row.progress_total,
      errorCode: row.error_code,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}
