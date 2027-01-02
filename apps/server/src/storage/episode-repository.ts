import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_BYOK_CONCURRENCY,
  DEFAULT_DAILY_GLOBAL_MINUTES,
  DEFAULT_DAILY_USER_MINUTES,
  DEFAULT_MAX_PRIVATE_EPISODES_PER_USER,
  DEFAULT_PLAYBACK_MODE,
  DEFAULT_QUOTA_TIMEZONE,
  DEFAULT_TRIGGER_INTENSITY,
  MAX_TRIGGERS_PER_SEGMENT,
  PRESET_MAP,
  PRIVATE_EPISODE_TTL_DAYS,
  isAnyVoiceId,
  isDurationTier,
  isEpisodeStatus,
  isEpisodeVisibility,
  isPlaybackMode,
  isPresetId,
  isTriggerCue,
  isTriggerIntensity,
  type AnyVoiceId,
  type DurationTier,
  type EpisodeDetail,
  type EpisodeStatus,
  type EpisodeSummary,
  type EpisodeVisibility,
  type PlaybackMode,
  type PresetId,
  type QuotaSnapshot,
  type ScriptSegment,
  type TriggerCue,
  type TriggerIntensity,
} from "@yoshiyoshi/shared";

export const ZOMBIE_ERROR_CODE = "SERVER_RESTARTED" as const;
export const DEFAULT_USER_CONCURRENCY_LIMIT = 1 as const;
export const DEFAULT_GLOBAL_CONCURRENCY_LIMIT = 2 as const;

export type UsageLedgerStatus = "reserved" | "committed" | "refunded";

export interface InviteTokenRecord {
  readonly id: string;
  readonly label: string;
  readonly dailyMinutesLimit: number;
  readonly isAdmin: boolean;
  readonly disabled: boolean;
  readonly createdAt: string;
}

export interface UsageLedgerRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly dayBucket: string;
  readonly minutesCharged: number;
  readonly episodeId: string;
  readonly status: UsageLedgerStatus;
  readonly createdAt: string;
}

export interface CreateEpisodeRecordInput {
  readonly id?: string;
  readonly ownerId?: string | null;
  readonly visibility?: EpisodeVisibility;
  readonly title?: string;
  readonly presetId: PresetId;
  readonly voice: AnyVoiceId;
  readonly voiceDisplayName?: string | null;
  readonly playbackMode?: PlaybackMode;
  readonly triggerIntensity?: TriggerIntensity;
  readonly customHint?: string;
  readonly durationTargetMin: DurationTier;
  readonly createdAt?: string;
  readonly expiresAt?: string | null;
}

export interface StoredEpisodeRecord {
  readonly id: string;
  readonly ownerId: string | null;
  readonly visibility: EpisodeVisibility;
  readonly title: string;
  readonly presetId: PresetId;
  readonly voice: AnyVoiceId;
  readonly voiceDisplayName: string | null;
  readonly playbackMode: PlaybackMode;
  readonly triggerIntensity: TriggerIntensity;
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
  readonly updatedAt: string;
  readonly expiresAt: string | null;
}

export type SegmentRegenerationReservationFailureCode =
  | "INVITE_TOKEN_REVOKED"
  | "EPISODE_NOT_FOUND"
  | "CURATED_EPISODE_IMMUTABLE"
  | "FORBIDDEN"
  | "EPISODE_NOT_READY"
  | "DAILY_QUOTA_EXCEEDED"
  | "GLOBAL_DAILY_QUOTA_EXCEEDED";

export interface ReserveSegmentRegenerationQuotaInput {
  readonly episodeId: string;
  readonly ownerId: string;
  readonly inviteTokenId?: string | null;
  readonly dayBucket: string;
  readonly timezone?: string;
  readonly userDailyLimitMinutes?: number;
  readonly globalDailyLimitMinutes?: number;
  readonly now?: Date;
}

export type ReserveSegmentRegenerationQuotaResult =
  | {
      readonly ok: true;
      readonly ledgerId: string;
      readonly quota: QuotaSnapshot;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 404 | 409 | 429;
      readonly code: SegmentRegenerationReservationFailureCode;
      readonly message: string;
    };

export interface CommitRegeneratedEpisodeInput {
  readonly episodeId: string;
  readonly ownerId: string;
  readonly ledgerId: string | null;
  readonly inviteTokenId?: string | null;
  readonly previousAudioKey: string;
  readonly audioKey: string;
  readonly segments: readonly ScriptSegment[];
  readonly durationActualSec: number;
  readonly updatedAtMs?: number;
  readonly shouldAbort?: () => boolean;
  readonly now?: Date;
}

export type VerifyByokSegmentRegenerationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 404 | 409 | 429;
      readonly code:
        | "INVITE_TOKEN_REVOKED"
        | "EPISODE_NOT_FOUND"
        | "CURATED_EPISODE_IMMUTABLE"
        | "FORBIDDEN"
        | "EPISODE_NOT_READY"
        | "BYOK_USER_CONCURRENCY_LIMIT"
        | "BYOK_CONCURRENCY_LIMIT";
      readonly message: string;
    };

export type CommitRegeneratedEpisodeResult =
  | {
      readonly ok: true;
      readonly record: StoredEpisodeRecord;
      readonly audioVersion: string;
    }
  | {
      readonly ok: false;
      readonly reason: "ABORTED" | "NOT_FOUND" | "CONFLICT";
    };

export type QuotaReservationFailureCode =
  | "INVITE_TOKEN_REVOKED"
  | "PRIVATE_EPISODE_LIMIT_EXCEEDED"
  | "USER_CONCURRENCY_LIMIT"
  | "GLOBAL_CONCURRENCY_LIMIT"
  | "DAILY_QUOTA_EXCEEDED"
  | "GLOBAL_DAILY_QUOTA_EXCEEDED";

export interface ReserveQuotaAndCreateEpisodeInput {
  readonly ownerId: string;
  readonly inviteTokenId?: string | null;
  readonly dayBucket: string;
  readonly timezone?: string;
  readonly userDailyLimitMinutes?: number;
  readonly globalDailyLimitMinutes?: number;
  readonly userConcurrencyLimit?: number;
  readonly globalConcurrencyLimit?: number;
  readonly maxPrivateEpisodesPerUser?: number;
  readonly now?: Date;
  readonly episode: {
    readonly id?: string;
    readonly title?: string;
    readonly presetId: PresetId;
    readonly voice: AnyVoiceId;
    readonly voiceDisplayName?: string | null;
    readonly playbackMode?: PlaybackMode;
    readonly triggerIntensity?: TriggerIntensity;
    readonly customHint?: string;
    readonly durationTargetMin: DurationTier;
  };
}

export type ReserveQuotaAndCreateEpisodeResult =
  | {
      readonly ok: true;
      readonly record: StoredEpisodeRecord;
      readonly ledgerId: string;
      readonly quota: QuotaSnapshot;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 409 | 429;
      readonly code: QuotaReservationFailureCode;
      readonly message: string;
    };

export type ByokEpisodeCreationFailureCode =
  | "INVITE_TOKEN_REVOKED"
  | "PRIVATE_EPISODE_LIMIT_EXCEEDED"
  | "BYOK_USER_CONCURRENCY_LIMIT"
  | "BYOK_CONCURRENCY_LIMIT";

export interface CreateByokEpisodeInput {
  readonly ownerId: string;
  readonly inviteTokenId?: string | null;
  readonly maxPrivateEpisodesPerUser?: number;
  readonly byokUserConcurrencyLimit?: number;
  readonly byokConcurrencyLimit?: number;
  /** In-flight in-process BYOK operations (e.g. segment regenerations) counted alongside active DB BYOK episodes. */
  readonly extraUserByokActive?: number;
  readonly extraGlobalByokActive?: number;
  readonly now?: Date;
  readonly episode: {
    readonly id?: string;
    readonly title?: string;
    readonly presetId: PresetId;
    readonly voice: AnyVoiceId;
    readonly voiceDisplayName?: string | null;
    readonly playbackMode?: PlaybackMode;
    readonly triggerIntensity?: TriggerIntensity;
    readonly customHint?: string;
    readonly durationTargetMin: DurationTier;
  };
}

export type CreateByokEpisodeResult =
  | {
      readonly ok: true;
      readonly record: StoredEpisodeRecord;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 409 | 429;
      readonly code: ByokEpisodeCreationFailureCode;
      readonly message: string;
    };

export type PatchEpisodeOutcome =
  | {
      readonly ok: true;
      readonly record: StoredEpisodeRecord;
      readonly isFavorite: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "NOT_FOUND";
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly reason: "FORBIDDEN";
      readonly message: string;
    };

export interface UpsertCuratedEpisodeInput {
  readonly id: string;
  readonly title: string;
  readonly presetId: PresetId;
  readonly voice: AnyVoiceId;
  readonly playbackMode?: PlaybackMode;
  readonly triggerIntensity?: TriggerIntensity;
  readonly durationTargetMin: DurationTier;
  readonly durationActualSec: number;
  readonly segments: readonly ScriptSegment[];
  readonly audioKey: string;
  readonly createdAt?: string;
}

interface RawEpisodeRow {
  readonly id: string;
  readonly owner_id: string | null;
  readonly visibility: string;
  readonly title: string;
  readonly preset_id: string;
  readonly voice: string;
  readonly voice_display_name?: string | null;
  readonly playback_mode: string;
  readonly trigger_intensity?: string | null;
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
  readonly updated_at?: string | null;
  readonly expires_at: string | null;
  readonly is_favorite?: number;
}

interface RawInviteTokenRow {
  readonly id: string;
  readonly code_hash: string;
  readonly label: string;
  readonly daily_minutes_limit: number;
  readonly is_admin: number;
  readonly disabled: number;
  readonly created_at: string;
}

interface RawUsageLedgerRow {
  readonly id: string;
  readonly owner_id: string;
  readonly day_bucket: string;
  readonly minutes_charged: number;
  readonly episode_id: string;
  readonly status: string;
  readonly created_at: string;
}

export function generateEpisodeId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString("hex");
  return `ep_${ts}_${rand}`;
}

export function generateInviteTokenId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(5).toString("hex");
  return `inv_${ts}_${rand}`;
}

export function generateUsageLedgerId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(6).toString("hex");
  return `led_${ts}_${rand}`;
}

export function generateRegenerationLedgerId(episodeId: string): string {
  return `regen:${episodeId}:${randomUUID()}`;
}

/**
 * Generates a 192-bit (>= 128-bit) cryptographically random invite code.
 */
export function generateInviteCode(): string {
  return `yoshi_${randomBytes(24).toString("base64url")}`;
}

export function hashInviteCodeSha256(rawCode: string): string {
  return createHash("sha256").update(rawCode, "utf8").digest("hex");
}

function parseStoredSegments(
  rawJson: string | null,
): readonly ScriptSegment[] | null {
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
        let triggers: TriggerCue[] | undefined;
        if (Array.isArray(rec.triggers)) {
          const validTriggers = rec.triggers
            .filter((c): c is TriggerCue => isTriggerCue(c))
            .slice(0, MAX_TRIGGERS_PER_SEGMENT);
          if (validTriggers.length > 0) {
            triggers = validTriggers;
          }
        }
        out.push({
          index: typeof rec.index === "number" ? rec.index : i,
          text: rec.text as string,
          pauseAfterMs: rec.pauseAfterMs as number,
          panStart: rec.panStart as number,
          panEnd: rec.panEnd as number,
          ...(triggers !== undefined ? { triggers } : {}),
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

  getDatabase(): DatabaseSync {
    return this.db;
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY,
        owner_id TEXT,
        visibility TEXT NOT NULL DEFAULT 'private',
        title TEXT NOT NULL,
        title_customized INTEGER NOT NULL DEFAULT 0,
        preset_id TEXT NOT NULL,
        voice TEXT NOT NULL,
        voice_display_name TEXT,
        playback_mode TEXT NOT NULL DEFAULT 'headphones',
        trigger_intensity TEXT NOT NULL DEFAULT 'off',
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
        updated_at TEXT,
        expires_at TEXT
      );
    `);

    // Backfill incremental PR4 columns on existing Phase 1 SQLite databases.
    const existingColumns = new Set(
      (
        this.db.prepare("PRAGMA table_info(episodes);").all() as Array<{
          readonly name?: string;
        }>
      )
        .map((col) => col.name)
        .filter((name): name is string => typeof name === "string"),
    );

    if (!existingColumns.has("owner_id")) {
      this.runImmediateTransaction(() => {
        this.db.exec("ALTER TABLE episodes ADD COLUMN owner_id TEXT;");
        this.db.exec(
          "UPDATE episodes SET owner_id = 'dev:local' WHERE visibility = 'private' AND owner_id IS NULL;",
        );
      });
    }
    if (!existingColumns.has("title_customized")) {
      this.db.exec(
        "ALTER TABLE episodes ADD COLUMN title_customized INTEGER NOT NULL DEFAULT 0;",
      );
    }
    if (!existingColumns.has("trigger_intensity")) {
      this.db.exec(
        "ALTER TABLE episodes ADD COLUMN trigger_intensity TEXT NOT NULL DEFAULT 'off';",
      );
    }
    if (!existingColumns.has("voice_display_name")) {
      this.db.exec(
        "ALTER TABLE episodes ADD COLUMN voice_display_name TEXT;",
      );
    }
    if (!existingColumns.has("updated_at")) {
      this.db.exec("ALTER TABLE episodes ADD COLUMN updated_at TEXT;");
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_episodes_created_at
        ON episodes(created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS idx_episodes_status
        ON episodes(status);

      CREATE INDEX IF NOT EXISTS idx_episodes_owner_visibility
        ON episodes(owner_id, visibility);

      CREATE INDEX IF NOT EXISTS idx_episodes_ttl
        ON episodes(visibility, expires_at);

      CREATE TABLE IF NOT EXISTS invite_tokens (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        daily_minutes_limit INTEGER NOT NULL DEFAULT 10,
        is_admin INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_invite_tokens_code_hash
        ON invite_tokens(code_hash);

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        day_bucket TEXT NOT NULL,
        minutes_charged INTEGER NOT NULL,
        episode_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'refunded')),
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_usage_ledger_owner_day
        ON usage_ledger(owner_id, day_bucket, status);

      CREATE INDEX IF NOT EXISTS idx_usage_ledger_day_status
        ON usage_ledger(day_bucket, status);

      CREATE TABLE IF NOT EXISTS favorites (
        owner_id TEXT NOT NULL,
        episode_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, episode_id),
        FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_favorites_episode_id
        ON favorites(episode_id);

      CREATE TABLE IF NOT EXISTS custom_voices (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'ja-JP',
        sample_audio_key TEXT NOT NULL,
        sample_duration_sec REAL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_custom_voices_owner_created
        ON custom_voices(owner_id, created_at DESC);
    `);
  }

  private runImmediateTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if SQLite already aborted the transaction.
      }
      throw error;
    }
  }

  /**
   * Startup / shutdown zombie self-healing: transactionally transitions any non-terminal
   * episode (`queued`, `planning`, legacy `scripting`, `synthesizing`, `mastering`) to
   * `failed` with `error_code = 'SERVER_RESTARTED'`, and refunds any `'reserved'`
   * `usage_ledger` entries belonging to non-ready episodes.
   */
  healZombieEpisodes(): number {
    return this.runImmediateTransaction(() => {
      const epResult = this.db
        .prepare(
          `
          UPDATE episodes
          SET status = 'failed',
              error_code = ?
          WHERE status NOT IN ('ready', 'failed')
        `,
        )
        .run(ZOMBIE_ERROR_CODE);

      this.db
        .prepare(
          `
          UPDATE usage_ledger
          SET status = 'refunded'
          WHERE status = 'reserved'
            AND NOT EXISTS (
              SELECT 1
              FROM episodes e
              WHERE e.id = usage_ledger.episode_id
                AND e.status = 'ready'
            )
        `,
        )
        .run();

      return Number(epResult.changes);
    });
  }

  getJournalMode(): string {
    const row = this.db
      .prepare("PRAGMA journal_mode;")
      .get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? "").toLowerCase();
  }

  // ==================== INVITE TOKENS ====================

  createInviteToken(input: {
    readonly id?: string;
    readonly rawCode?: string;
    readonly label: string;
    readonly dailyMinutesLimit?: number;
    readonly isAdmin?: boolean;
    readonly createdAt?: string;
  }): {
    readonly token: InviteTokenRecord;
    readonly plaintextCode: string;
  } {
    const trimmedLabel = input.label.trim();
    if (trimmedLabel.length === 0 || trimmedLabel.length > 120) {
      throw new RangeError("Invite token label must be 1..120 characters");
    }
    const dailyMinutesLimit =
      input.dailyMinutesLimit ?? DEFAULT_DAILY_USER_MINUTES;
    if (
      !Number.isInteger(dailyMinutesLimit) ||
      dailyMinutesLimit < 1 ||
      dailyMinutesLimit > 1440
    ) {
      throw new RangeError(
        `Invalid dailyMinutesLimit: ${String(dailyMinutesLimit)} (expected integer 1..1440)`,
      );
    }

    const id = input.id ?? generateInviteTokenId();
    const plaintextCode = input.rawCode?.trim() || generateInviteCode();
    if (Buffer.byteLength(plaintextCode, "utf8") < 16) {
      throw new RangeError("Invite token code must have at least 128-bit length");
    }
    const codeHash = hashInviteCodeSha256(plaintextCode);
    const isAdmin = Boolean(input.isAdmin);
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.db
      .prepare(
        `
        INSERT INTO invite_tokens (
          id,
          code_hash,
          label,
          daily_minutes_limit,
          is_admin,
          disabled,
          created_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?)
      `,
      )
      .run(
        id,
        codeHash,
        trimmedLabel,
        dailyMinutesLimit,
        isAdmin ? 1 : 0,
        createdAt,
      );

    return {
      token: {
        id,
        label: trimmedLabel,
        dailyMinutesLimit,
        isAdmin,
        disabled: false,
        createdAt,
      },
      plaintextCode,
    };
  }

  authenticateInviteCode(rawCode: string): InviteTokenRecord | null {
    const trimmed = rawCode.trim();
    if (trimmed.length === 0 || trimmed.length > 512) {
      return null;
    }

    const providedHashBuf = createHash("sha256")
      .update(trimmed, "utf8")
      .digest();
    const providedHashHex = providedHashBuf.toString("hex");

    const row = this.db
      .prepare("SELECT * FROM invite_tokens WHERE code_hash = ?")
      .get(providedHashHex) as unknown as RawInviteTokenRow | undefined;

    if (!row || row.disabled !== 0) {
      return null;
    }

    const storedHashBuf = Buffer.from(row.code_hash, "hex");
    if (
      storedHashBuf.byteLength !== providedHashBuf.byteLength ||
      !timingSafeEqual(storedHashBuf, providedHashBuf)
    ) {
      return null;
    }

    return this.mapInviteTokenRow(row);
  }

  listInviteTokens(): InviteTokenRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM invite_tokens ORDER BY created_at DESC, rowid DESC",
      )
      .all() as unknown as RawInviteTokenRow[];
    return rows.map((row) => this.mapInviteTokenRow(row));
  }

  revokeInviteToken(id: string): InviteTokenRecord | null {
    const cleanId = id.trim();
    if (!cleanId) {
      return null;
    }
    return this.runImmediateTransaction(() => {
      const res = this.db
        .prepare("UPDATE invite_tokens SET disabled = 1 WHERE id = ?")
        .run(cleanId);
      if (Number(res.changes) === 0) {
        return null;
      }
      const row = this.db
        .prepare("SELECT * FROM invite_tokens WHERE id = ?")
        .get(cleanId) as unknown as RawInviteTokenRow | undefined;
      return row ? this.mapInviteTokenRow(row) : null;
    });
  }

  private mapInviteTokenRow(row: RawInviteTokenRow): InviteTokenRecord {
    return {
      id: row.id,
      label: row.label,
      dailyMinutesLimit: row.daily_minutes_limit,
      isAdmin: row.is_admin !== 0,
      disabled: row.disabled !== 0,
      createdAt: row.created_at,
    };
  }

  // ==================== QUOTA & USAGE LEDGER ====================

  getQuotaSnapshot(params: {
    readonly ownerId: string;
    readonly dayBucket: string;
    readonly timezone?: string;
    readonly dailyLimitMinutes: number;
  }): QuotaSnapshot {
    const row = this.db
      .prepare(
        `
        SELECT COALESCE(SUM(minutes_charged), 0) AS used
        FROM usage_ledger
        WHERE owner_id = ?
          AND day_bucket = ?
          AND status IN ('reserved', 'committed')
      `,
      )
      .get(params.ownerId, params.dayBucket) as
      | { readonly used?: number }
      | undefined;

    const usedMinutes = Number(row?.used ?? 0);
    return {
      dayBucket: params.dayBucket,
      timezone: params.timezone ?? DEFAULT_QUOTA_TIMEZONE,
      dailyLimitMinutes: params.dailyLimitMinutes,
      usedMinutes,
      remainingMinutes: Math.max(0, params.dailyLimitMinutes - usedMinutes),
    };
  }

  getGlobalUsedMinutes(dayBucket: string): number {
    const row = this.db
      .prepare(
        `
        SELECT COALESCE(SUM(minutes_charged), 0) AS used
        FROM usage_ledger
        WHERE day_bucket = ?
          AND status IN ('reserved', 'committed')
      `,
      )
      .get(dayBucket) as { readonly used?: number } | undefined;
    return Number(row?.used ?? 0);
  }

  getUsageLedgerByEpisodeId(episodeId: string): UsageLedgerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM usage_ledger WHERE episode_id = ?")
      .get(episodeId) as unknown as RawUsageLedgerRow | undefined;
    return row ? this.mapUsageLedgerRow(row) : null;
  }

  getUsageLedgerById(id: string): UsageLedgerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM usage_ledger WHERE id = ?")
      .get(id) as unknown as RawUsageLedgerRow | undefined;
    return row ? this.mapUsageLedgerRow(row) : null;
  }

  listUsageLedgerForEpisode(episodeId: string): UsageLedgerRecord[] {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM usage_ledger
        WHERE episode_id = ? OR episode_id LIKE ?
        ORDER BY created_at ASC, rowid ASC
      `,
      )
      .all(episodeId, `regen:${episodeId}:%`) as unknown as RawUsageLedgerRow[];
    return rows.map((row) => this.mapUsageLedgerRow(row));
  }

  private mapUsageLedgerRow(row: RawUsageLedgerRow): UsageLedgerRecord {
    const status: UsageLedgerStatus =
      row.status === "committed" || row.status === "refunded"
        ? row.status
        : "reserved";
    return {
      id: row.id,
      ownerId: row.owner_id,
      dayBucket: row.day_bucket,
      minutesCharged: row.minutes_charged,
      episodeId: row.episode_id,
      status,
      createdAt: row.created_at,
    };
  }

  /**
   * Single `BEGIN IMMEDIATE` transaction atomically reserving 1 minute of quota
   * for single-segment regeneration under a unique ledger key `regen:<episodeId>:<uuid>`.
   */
  reserveSegmentRegenerationQuota(
    input: ReserveSegmentRegenerationQuotaInput,
  ): ReserveSegmentRegenerationQuotaResult {
    const now = input.now ?? new Date();
    const globalDailyLimitMinutes =
      input.globalDailyLimitMinutes ?? DEFAULT_DAILY_GLOBAL_MINUTES;
    const timezone = input.timezone ?? DEFAULT_QUOTA_TIMEZONE;

    return this.runImmediateTransaction(() => {
      let userDailyLimit =
        input.userDailyLimitMinutes ?? DEFAULT_DAILY_USER_MINUTES;

      if (input.inviteTokenId) {
        const invRow = this.db
          .prepare(
            "SELECT daily_minutes_limit, disabled FROM invite_tokens WHERE id = ?",
          )
          .get(input.inviteTokenId) as
          | { readonly daily_minutes_limit: number; readonly disabled: number }
          | undefined;
        if (!invRow || invRow.disabled !== 0) {
          return {
            ok: false,
            status: 401,
            code: "INVITE_TOKEN_REVOKED",
            message: "Invite token is invalid or has been revoked",
          } as const;
        }
        userDailyLimit = invRow.daily_minutes_limit;
      }

      const existing = this.getEpisodeRecord(input.episodeId);
      if (!existing) {
        return {
          ok: false,
          status: 404,
          code: "EPISODE_NOT_FOUND",
          message: `Episode not found: ${input.episodeId}`,
        } as const;
      }
      if (existing.visibility === "public_curated") {
        return {
          ok: false,
          status: 403,
          code: "CURATED_EPISODE_IMMUTABLE",
          message: "Public curated episodes cannot be edited or regenerated",
        } as const;
      }
      if (existing.ownerId !== input.ownerId) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN",
          message: "You do not have permission to edit this private episode",
        } as const;
      }
      if (existing.status !== "ready" || !existing.audioKey) {
        return {
          ok: false,
          status: 409,
          code: "EPISODE_NOT_READY",
          message: `Episode is not ready for segment regeneration (status=${existing.status})`,
        } as const;
      }

      const minutesToCharge = 1;

      const userUsedRow = this.db
        .prepare(
          `
          SELECT COALESCE(SUM(minutes_charged), 0) AS used
          FROM usage_ledger
          WHERE owner_id = ?
            AND day_bucket = ?
            AND status IN ('reserved', 'committed')
        `,
        )
        .get(input.ownerId, input.dayBucket) as
        | { readonly used?: number }
        | undefined;
      const userUsed = Number(userUsedRow?.used ?? 0);
      if (userUsed + minutesToCharge > userDailyLimit) {
        const remaining = Math.max(0, userDailyLimit - userUsed);
        return {
          ok: false,
          status: 429,
          code: "DAILY_QUOTA_EXCEEDED",
          message: `Daily quota exceeded for ${input.dayBucket}: requested ${minutesToCharge} min, remaining ${remaining}/${userDailyLimit} min`,
        } as const;
      }

      const globalUsedRow = this.db
        .prepare(
          `
          SELECT COALESCE(SUM(minutes_charged), 0) AS used
          FROM usage_ledger
          WHERE day_bucket = ?
            AND status IN ('reserved', 'committed')
        `,
        )
        .get(input.dayBucket) as { readonly used?: number } | undefined;
      const globalUsed = Number(globalUsedRow?.used ?? 0);
      if (globalUsed + minutesToCharge > globalDailyLimitMinutes) {
        return {
          ok: false,
          status: 429,
          code: "GLOBAL_DAILY_QUOTA_EXCEEDED",
          message: `Server daily generation budget reached for ${input.dayBucket} (limit: ${globalDailyLimitMinutes} min)`,
        } as const;
      }

      const ledgerId = generateRegenerationLedgerId(input.episodeId);
      const createdAtIso = now.toISOString();

      this.db
        .prepare(
          `
          INSERT INTO usage_ledger (
            id,
            owner_id,
            day_bucket,
            minutes_charged,
            episode_id,
            status,
            created_at
          ) VALUES (?, ?, ?, ?, ?, 'reserved', ?)
        `,
        )
        .run(
          ledgerId,
          input.ownerId,
          input.dayBucket,
          minutesToCharge,
          ledgerId,
          createdAtIso,
        );

      const nextUsed = userUsed + minutesToCharge;
      return {
        ok: true,
        ledgerId,
        quota: {
          dayBucket: input.dayBucket,
          timezone,
          dailyLimitMinutes: userDailyLimit,
          usedMinutes: nextUsed,
          remainingMinutes: Math.max(0, userDailyLimit - nextUsed),
        },
      } as const;
    });
  }

  refundUsageLedgerById(ledgerId: string): boolean {
    return this.runImmediateTransaction(() => {
      const res = this.db
        .prepare(
          `
          UPDATE usage_ledger
          SET status = 'refunded'
          WHERE id = ? AND status = 'reserved'
        `,
        )
        .run(ledgerId);
      return Number(res.changes) > 0;
    });
  }

  countPrivateEpisodesByOwner(ownerId: string): number {
    const row = this.db
      .prepare(
        `
        SELECT COUNT(*) AS cnt
        FROM episodes
        WHERE owner_id = ?
          AND visibility = 'private'
      `,
      )
      .get(ownerId) as { readonly cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  verifyByokSegmentRegenerationAccess(input: {
    readonly episodeId: string;
    readonly ownerId: string;
    readonly inviteTokenId?: string | null;
    readonly byokUserConcurrencyLimit?: number;
    readonly byokConcurrencyLimit?: number;
    readonly extraUserByokActive?: number;
    readonly extraGlobalByokActive?: number;
  }): VerifyByokSegmentRegenerationResult {
    const byokUserConcurrencyLimit =
      input.byokUserConcurrencyLimit ?? DEFAULT_USER_CONCURRENCY_LIMIT;
    const byokConcurrencyLimit =
      input.byokConcurrencyLimit ?? DEFAULT_BYOK_CONCURRENCY;
    const extraUserByokActive = Math.max(0, input.extraUserByokActive ?? 0);
    const extraGlobalByokActive = Math.max(0, input.extraGlobalByokActive ?? 0);

    return this.runImmediateTransaction(() => {
      if (input.inviteTokenId) {
        const invRow = this.db
          .prepare("SELECT disabled FROM invite_tokens WHERE id = ?")
          .get(input.inviteTokenId) as { readonly disabled: number } | undefined;
        if (!invRow || invRow.disabled !== 0) {
          return {
            ok: false,
            status: 401,
            code: "INVITE_TOKEN_REVOKED",
            message: "Invite token is invalid or has been revoked",
          } as const;
        }
      }

      const existing = this.getEpisodeRecord(input.episodeId);
      if (!existing) {
        return {
          ok: false,
          status: 404,
          code: "EPISODE_NOT_FOUND",
          message: `Episode not found: ${input.episodeId}`,
        } as const;
      }
      if (existing.visibility === "public_curated") {
        return {
          ok: false,
          status: 403,
          code: "CURATED_EPISODE_IMMUTABLE",
          message: "Public curated episodes cannot be edited or regenerated",
        } as const;
      }
      if (existing.ownerId !== input.ownerId) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN",
          message: "You do not have permission to edit this private episode",
        } as const;
      }
      if (existing.status !== "ready" || !existing.audioKey) {
        return {
          ok: false,
          status: 409,
          code: "EPISODE_NOT_READY",
          message: `Episode is not ready for segment regeneration (status=${existing.status})`,
        } as const;
      }

      const userByokActiveRow = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM episodes e
          WHERE e.owner_id = ?
            AND e.status NOT IN ('ready', 'failed')
            AND NOT EXISTS (
              SELECT 1
              FROM usage_ledger u
              WHERE u.episode_id = e.id
            )
        `,
        )
        .get(input.ownerId) as { readonly cnt?: number } | undefined;
      if (
        Number(userByokActiveRow?.cnt ?? 0) + extraUserByokActive >=
        byokUserConcurrencyLimit
      ) {
        return {
          ok: false,
          status: 429,
          code: "BYOK_USER_CONCURRENCY_LIMIT",
          message: `You already have an active BYOK task in progress (per-user BYOK concurrency limit: ${byokUserConcurrencyLimit})`,
        } as const;
      }

      const globalByokActiveRow = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM episodes e
          WHERE e.status NOT IN ('ready', 'failed')
            AND NOT EXISTS (
              SELECT 1
              FROM usage_ledger u
              WHERE u.episode_id = e.id
            )
        `,
        )
        .get() as { readonly cnt?: number } | undefined;
      if (
        Number(globalByokActiveRow?.cnt ?? 0) + extraGlobalByokActive >=
        byokConcurrencyLimit
      ) {
        return {
          ok: false,
          status: 429,
          code: "BYOK_CONCURRENCY_LIMIT",
          message: `BYOK generation pool is busy (concurrency limit: ${byokConcurrencyLimit})`,
        } as const;
      }

      return { ok: true } as const;
    });
  }

  commitRegeneratedEpisode(
    input: CommitRegeneratedEpisodeInput,
  ): CommitRegeneratedEpisodeResult {
    const fallbackNowMs = (input.now ?? new Date()).getTime();
    return this.runImmediateTransaction(() => {
      const refundLedgerIfPresent = (): void => {
        if (input.ledgerId !== null) {
          this.db
            .prepare(
              `
              UPDATE usage_ledger
              SET status = 'refunded'
              WHERE id = ? AND status = 'reserved'
            `,
            )
            .run(input.ledgerId);
        }
      };

      if (input.shouldAbort?.()) {
        refundLedgerIfPresent();
        return { ok: false, reason: "ABORTED" } as const;
      }

      if (input.inviteTokenId) {
        const invRow = this.db
          .prepare("SELECT disabled FROM invite_tokens WHERE id = ?")
          .get(input.inviteTokenId) as { readonly disabled: number } | undefined;
        if (!invRow || invRow.disabled !== 0) {
          refundLedgerIfPresent();
          return { ok: false, reason: "ABORTED" } as const;
        }
      }

      const existing = this.getEpisodeRecord(input.episodeId);
      if (
        !existing ||
        existing.visibility !== "private" ||
        existing.ownerId !== input.ownerId ||
        existing.status !== "ready"
      ) {
        refundLedgerIfPresent();
        return { ok: false, reason: "NOT_FOUND" } as const;
      }

      if (existing.audioKey !== input.previousAudioKey) {
        refundLedgerIfPresent();
        return { ok: false, reason: "CONFLICT" } as const;
      }

      const prevUpdatedMs = Date.parse(existing.updatedAt);
      const requestedUpdatedMs =
        typeof input.updatedAtMs === "number" &&
        Number.isFinite(input.updatedAtMs)
          ? input.updatedAtMs
          : fallbackNowMs;
      const nextUpdatedMs = Number.isFinite(prevUpdatedMs)
        ? Math.max(requestedUpdatedMs, prevUpdatedMs + 1)
        : requestedUpdatedMs;
      const nextUpdatedIso = new Date(nextUpdatedMs).toISOString();

      this.db
        .prepare(
          `
          UPDATE episodes
          SET audio_key = ?,
              script_json = ?,
              duration_actual_sec = ?,
              updated_at = ?
          WHERE id = ? AND status = 'ready' AND audio_key = ?
        `,
        )
        .run(
          input.audioKey,
          JSON.stringify(input.segments),
          Number(input.durationActualSec.toFixed(2)),
          nextUpdatedIso,
          input.episodeId,
          input.previousAudioKey,
        );

      if (input.ledgerId !== null) {
        this.db
          .prepare(
            `
            UPDATE usage_ledger
            SET status = 'committed'
            WHERE id = ? AND status = 'reserved'
          `,
          )
          .run(input.ledgerId);
      }

      const updated = this.getEpisodeRecord(input.episodeId);
      if (!updated) {
        throw new Error(
          `Failed to read back regenerated episode ${input.episodeId}`,
        );
      }

      return {
        ok: true,
        record: updated,
        audioVersion: String(nextUpdatedMs),
      } as const;
    });
  }

  /**
   * Single `BEGIN IMMEDIATE` transaction atomically enforcing:
   * 1. Active invite token status (if authenticated via invite token);
   * 2. Per-user private episode retention ceiling (`YOSHI_MAX_PRIVATE_EPISODES_PER_USER`, default 20);
   * 3. Per-user active hosted generation concurrency limit (default 1, isolated from BYOK);
   * 4. Global active hosted generation concurrency limit (default 2, isolated from BYOK);
   * 5. Per-user daily minutes quota (from `invite_tokens.daily_minutes_limit`, default 10);
   * 6. Global daily minutes circuit breaker (`YOSHI_DAILY_GLOBAL_MINUTES`, default 60);
   * and atomically writing `episodes` (`owner_id`, `visibility='private'`, `expires_at=now+7d`)
   * plus `usage_ledger` (`status='reserved'`).
   */
  reserveQuotaAndCreateEpisode(
    input: ReserveQuotaAndCreateEpisodeInput,
  ): ReserveQuotaAndCreateEpisodeResult {
    const now = input.now ?? new Date();
    const userConcurrencyLimit =
      input.userConcurrencyLimit ?? DEFAULT_USER_CONCURRENCY_LIMIT;
    const globalConcurrencyLimit =
      input.globalConcurrencyLimit ?? DEFAULT_GLOBAL_CONCURRENCY_LIMIT;
    const maxPrivateEpisodesPerUser =
      input.maxPrivateEpisodesPerUser ?? DEFAULT_MAX_PRIVATE_EPISODES_PER_USER;
    const globalDailyLimitMinutes =
      input.globalDailyLimitMinutes ?? DEFAULT_DAILY_GLOBAL_MINUTES;
    const timezone = input.timezone ?? DEFAULT_QUOTA_TIMEZONE;

    return this.runImmediateTransaction(() => {
      let userDailyLimit =
        input.userDailyLimitMinutes ?? DEFAULT_DAILY_USER_MINUTES;

      if (input.inviteTokenId) {
        const invRow = this.db
          .prepare(
            "SELECT daily_minutes_limit, disabled FROM invite_tokens WHERE id = ?",
          )
          .get(input.inviteTokenId) as
          | { readonly daily_minutes_limit: number; readonly disabled: number }
          | undefined;
        if (!invRow || invRow.disabled !== 0) {
          return {
            ok: false,
            status: 401,
            code: "INVITE_TOKEN_REVOKED",
            message: "Invite token is invalid or has been revoked",
          } as const;
        }
        userDailyLimit = invRow.daily_minutes_limit;
      }

      const privateCount = this.countPrivateEpisodesByOwner(input.ownerId);
      if (privateCount >= maxPrivateEpisodesPerUser) {
        return {
          ok: false,
          status: 409,
          code: "PRIVATE_EPISODE_LIMIT_EXCEEDED",
          message: `Private episode limit reached (${privateCount}/${maxPrivateEpisodesPerUser}); delete an existing private episode to create a new one`,
        } as const;
      }

      const userActiveRow = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM episodes e
          WHERE e.owner_id = ?
            AND e.status NOT IN ('ready', 'failed')
            AND EXISTS (
              SELECT 1
              FROM usage_ledger u
              WHERE u.episode_id = e.id
                AND u.status = 'reserved'
            )
        `,
        )
        .get(input.ownerId) as { readonly cnt?: number } | undefined;
      if (Number(userActiveRow?.cnt ?? 0) >= userConcurrencyLimit) {
        return {
          ok: false,
          status: 429,
          code: "USER_CONCURRENCY_LIMIT",
          message: `You already have an episode generating (per-user concurrency limit: ${userConcurrencyLimit})`,
        } as const;
      }

      const globalActiveRow = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM episodes e
          WHERE e.status NOT IN ('ready', 'failed')
            AND EXISTS (
              SELECT 1
              FROM usage_ledger u
              WHERE u.episode_id = e.id
                AND u.status = 'reserved'
            )
        `,
        )
        .get() as { readonly cnt?: number } | undefined;
      if (Number(globalActiveRow?.cnt ?? 0) >= globalConcurrencyLimit) {
        return {
          ok: false,
          status: 429,
          code: "GLOBAL_CONCURRENCY_LIMIT",
          message: `Server generation queue is busy (global concurrency limit: ${globalConcurrencyLimit})`,
        } as const;
      }

      const minutesToCharge = input.episode.durationTargetMin;

      const userUsedRow = this.db
        .prepare(
          `
          SELECT COALESCE(SUM(minutes_charged), 0) AS used
          FROM usage_ledger
          WHERE owner_id = ?
            AND day_bucket = ?
            AND status IN ('reserved', 'committed')
        `,
        )
        .get(input.ownerId, input.dayBucket) as
        | { readonly used?: number }
        | undefined;
      const userUsed = Number(userUsedRow?.used ?? 0);
      if (userUsed + minutesToCharge > userDailyLimit) {
        const remaining = Math.max(0, userDailyLimit - userUsed);
        return {
          ok: false,
          status: 429,
          code: "DAILY_QUOTA_EXCEEDED",
          message: `Daily quota exceeded for ${input.dayBucket}: requested ${minutesToCharge} min, remaining ${remaining}/${userDailyLimit} min`,
        } as const;
      }

      const globalUsedRow = this.db
        .prepare(
          `
          SELECT COALESCE(SUM(minutes_charged), 0) AS used
          FROM usage_ledger
          WHERE day_bucket = ?
            AND status IN ('reserved', 'committed')
        `,
        )
        .get(input.dayBucket) as { readonly used?: number } | undefined;
      const globalUsed = Number(globalUsedRow?.used ?? 0);
      if (globalUsed + minutesToCharge > globalDailyLimitMinutes) {
        return {
          ok: false,
          status: 429,
          code: "GLOBAL_DAILY_QUOTA_EXCEEDED",
          message: `Server daily generation budget reached for ${input.dayBucket} (limit: ${globalDailyLimitMinutes} min)`,
        } as const;
      }

      const episodeId = input.episode.id ?? generateEpisodeId();
      const ledgerId = generateUsageLedgerId();
      const preset = PRESET_MAP[input.episode.presetId];
      const title = input.episode.title?.trim() || preset.titleJa;
      const playbackMode: PlaybackMode =
        input.episode.playbackMode ?? DEFAULT_PLAYBACK_MODE;
      const triggerIntensity: TriggerIntensity =
        input.episode.triggerIntensity ?? DEFAULT_TRIGGER_INTENSITY;
      const customHint = input.episode.customHint?.trim() || null;
      const voiceDisplayName = input.episode.voiceDisplayName?.trim() || null;
      const createdAtIso = now.toISOString();
      const expiresAtIso = new Date(
        now.getTime() + PRIVATE_EPISODE_TTL_DAYS * 86_400_000,
      ).toISOString();

      this.db
        .prepare(
          `
          INSERT INTO episodes (
            id,
            owner_id,
            visibility,
            title,
            title_customized,
            preset_id,
            voice,
            voice_display_name,
            playback_mode,
            trigger_intensity,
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
          ) VALUES (?, ?, 'private', ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'queued', 0, 0, NULL, ?, ?)
        `,
        )
        .run(
          episodeId,
          input.ownerId,
          title,
          input.episode.presetId,
          input.episode.voice,
          voiceDisplayName,
          playbackMode,
          triggerIntensity,
          customHint,
          input.episode.durationTargetMin,
          createdAtIso,
          expiresAtIso,
        );

      this.db
        .prepare(
          `
          INSERT INTO usage_ledger (
            id,
            owner_id,
            day_bucket,
            minutes_charged,
            episode_id,
            status,
            created_at
          ) VALUES (?, ?, ?, ?, ?, 'reserved', ?)
        `,
        )
        .run(
          ledgerId,
          input.ownerId,
          input.dayBucket,
          minutesToCharge,
          episodeId,
          createdAtIso,
        );

      const record = this.getEpisodeRecord(episodeId);
      if (!record) {
        throw new Error(`Failed to read back reserved episode ${episodeId}`);
      }

      const nextUsed = userUsed + minutesToCharge;
      return {
        ok: true,
        record,
        ledgerId,
        quota: {
          dayBucket: input.dayBucket,
          timezone,
          dailyLimitMinutes: userDailyLimit,
          usedMinutes: nextUsed,
          remainingMinutes: Math.max(0, userDailyLimit - nextUsed),
        },
      } as const;
    });
  }

  /**
   * Single `BEGIN IMMEDIATE` transaction for authenticated BYOK episode creation:
   * - Skips hosted `usage_ledger` daily minutes quota and global fuse;
   * - Enforces active invite token status, per-user private episode retention cap,
   *   and isolated BYOK per-user / global active concurrency limits;
   * - Never writes any API key to SQLite.
   */
  createByokEpisode(input: CreateByokEpisodeInput): CreateByokEpisodeResult {
    const now = input.now ?? new Date();
    const maxPrivateEpisodesPerUser =
      input.maxPrivateEpisodesPerUser ?? DEFAULT_MAX_PRIVATE_EPISODES_PER_USER;
    const byokUserConcurrencyLimit =
      input.byokUserConcurrencyLimit ?? DEFAULT_USER_CONCURRENCY_LIMIT;
    const byokConcurrencyLimit =
      input.byokConcurrencyLimit ?? DEFAULT_BYOK_CONCURRENCY;
    const extraUserByokActive = Math.max(0, input.extraUserByokActive ?? 0);
    const extraGlobalByokActive = Math.max(0, input.extraGlobalByokActive ?? 0);

    return this.runImmediateTransaction(() => {
      if (input.inviteTokenId) {
        const invRow = this.db
          .prepare("SELECT disabled FROM invite_tokens WHERE id = ?")
          .get(input.inviteTokenId) as { readonly disabled: number } | undefined;
        if (!invRow || invRow.disabled !== 0) {
          return {
            ok: false,
            status: 401,
            code: "INVITE_TOKEN_REVOKED",
            message: "Invite token is invalid or has been revoked",
          } as const;
        }
      }

      const privateCount = this.countPrivateEpisodesByOwner(input.ownerId);
      if (privateCount >= maxPrivateEpisodesPerUser) {
        return {
          ok: false,
          status: 409,
          code: "PRIVATE_EPISODE_LIMIT_EXCEEDED",
          message: `Private episode limit reached (${privateCount}/${maxPrivateEpisodesPerUser}); delete an existing private episode to create a new one`,
        } as const;
      }

      const userByokActiveRow = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM episodes e
          WHERE e.owner_id = ?
            AND e.status NOT IN ('ready', 'failed')
            AND NOT EXISTS (
              SELECT 1
              FROM usage_ledger u
              WHERE u.episode_id = e.id
            )
        `,
        )
        .get(input.ownerId) as { readonly cnt?: number } | undefined;
      if (
        Number(userByokActiveRow?.cnt ?? 0) + extraUserByokActive >=
        byokUserConcurrencyLimit
      ) {
        return {
          ok: false,
          status: 429,
          code: "BYOK_USER_CONCURRENCY_LIMIT",
          message: `You already have a BYOK task in progress (per-user BYOK concurrency limit: ${byokUserConcurrencyLimit})`,
        } as const;
      }

      const globalByokActiveRow = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM episodes e
          WHERE e.status NOT IN ('ready', 'failed')
            AND NOT EXISTS (
              SELECT 1
              FROM usage_ledger u
              WHERE u.episode_id = e.id
            )
        `,
        )
        .get() as { readonly cnt?: number } | undefined;
      if (
        Number(globalByokActiveRow?.cnt ?? 0) + extraGlobalByokActive >=
        byokConcurrencyLimit
      ) {
        return {
          ok: false,
          status: 429,
          code: "BYOK_CONCURRENCY_LIMIT",
          message: `BYOK generation pool is busy (concurrency limit: ${byokConcurrencyLimit})`,
        } as const;
      }

      const episodeId = input.episode.id ?? generateEpisodeId();
      const preset = PRESET_MAP[input.episode.presetId];
      const title = input.episode.title?.trim() || preset.titleJa;
      const playbackMode: PlaybackMode =
        input.episode.playbackMode ?? DEFAULT_PLAYBACK_MODE;
      const triggerIntensity: TriggerIntensity =
        input.episode.triggerIntensity ?? DEFAULT_TRIGGER_INTENSITY;
      const customHint = input.episode.customHint?.trim() || null;
      const voiceDisplayName = input.episode.voiceDisplayName?.trim() || null;
      const createdAtIso = now.toISOString();
      const expiresAtIso = new Date(
        now.getTime() + PRIVATE_EPISODE_TTL_DAYS * 86_400_000,
      ).toISOString();

      this.db
        .prepare(
          `
          INSERT INTO episodes (
            id,
            owner_id,
            visibility,
            title,
            title_customized,
            preset_id,
            voice,
            voice_display_name,
            playback_mode,
            trigger_intensity,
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
          ) VALUES (?, ?, 'private', ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'queued', 0, 0, NULL, ?, ?)
        `,
        )
        .run(
          episodeId,
          input.ownerId,
          title,
          input.episode.presetId,
          input.episode.voice,
          voiceDisplayName,
          playbackMode,
          triggerIntensity,
          customHint,
          input.episode.durationTargetMin,
          createdAtIso,
          expiresAtIso,
        );

      const record = this.getEpisodeRecord(episodeId);
      if (!record) {
        throw new Error(`Failed to read back BYOK episode ${episodeId}`);
      }

      return {
        ok: true,
        record,
      } as const;
    });
  }

  // ==================== EPISODES & FAVORITES ====================

  createEpisode(input: CreateEpisodeRecordInput): StoredEpisodeRecord {
    const id = input.id ?? generateEpisodeId();
    const visibility: EpisodeVisibility = input.visibility ?? "private";
    const ownerId =
      visibility === "public_curated" ? null : (input.ownerId ?? null);
    const preset = PRESET_MAP[input.presetId];
    const title = input.title?.trim() || preset.titleJa;
    const playbackMode: PlaybackMode =
      input.playbackMode ?? DEFAULT_PLAYBACK_MODE;
    const triggerIntensity: TriggerIntensity =
      input.triggerIntensity ?? DEFAULT_TRIGGER_INTENSITY;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const expiresAt =
      visibility === "public_curated" ? null : (input.expiresAt ?? null);
    const customHint = input.customHint?.trim() || null;
    const voiceDisplayName = input.voiceDisplayName?.trim() || null;

    this.db
      .prepare(
        `
        INSERT INTO episodes (
          id,
          owner_id,
          visibility,
          title,
          title_customized,
          preset_id,
          voice,
          voice_display_name,
          playback_mode,
          trigger_intensity,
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
        ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'queued', 0, 0, NULL, ?, ?)
      `,
      )
      .run(
        id,
        ownerId,
        visibility,
        title,
        input.presetId,
        input.voice,
        voiceDisplayName,
        playbackMode,
        triggerIntensity,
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

  upsertCuratedEpisode(input: UpsertCuratedEpisodeInput): StoredEpisodeRecord {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const playbackMode: PlaybackMode =
      input.playbackMode ?? DEFAULT_PLAYBACK_MODE;
    const triggerIntensity: TriggerIntensity =
      input.triggerIntensity ?? DEFAULT_TRIGGER_INTENSITY;
    const durationRounded = Number(input.durationActualSec.toFixed(2));
    const scriptJson = JSON.stringify(input.segments);
    const segmentCount = input.segments.length;

    return this.runImmediateTransaction(() => {
      this.db
        .prepare(
          `
          INSERT INTO episodes (
            id,
            owner_id,
            visibility,
            title,
            title_customized,
            preset_id,
            voice,
            playback_mode,
            trigger_intensity,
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
          ) VALUES (
            ?, NULL, 'public_curated', ?, 1, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'ready', ?, ?, NULL, ?, NULL
          )
          ON CONFLICT(id) DO UPDATE SET
            owner_id = NULL,
            visibility = 'public_curated',
            title = excluded.title,
            title_customized = 1,
            preset_id = excluded.preset_id,
            voice = excluded.voice,
            playback_mode = excluded.playback_mode,
            trigger_intensity = excluded.trigger_intensity,
            custom_hint = NULL,
            duration_target_min = excluded.duration_target_min,
            duration_actual_sec = excluded.duration_actual_sec,
            script_json = excluded.script_json,
            audio_key = excluded.audio_key,
            status = 'ready',
            progress_done = excluded.progress_done,
            progress_total = excluded.progress_total,
            error_code = NULL,
            expires_at = NULL
        `,
        )
        .run(
          input.id,
          input.title.trim(),
          input.presetId,
          input.voice,
          playbackMode,
          triggerIntensity,
          input.durationTargetMin,
          durationRounded,
          scriptJson,
          input.audioKey,
          segmentCount,
          segmentCount,
          createdAt,
        );

      const record = this.getEpisodeRecord(input.id);
      if (!record) {
        throw new Error(`Failed to read back curated episode ${input.id}`);
      }
      return record;
    });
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

  listVisibleEpisodeRecords(
    ownerId: string | null,
  ): Array<{ readonly record: StoredEpisodeRecord; readonly isFavorite: boolean }> {
    if (ownerId === null) {
      const rows = this.db
        .prepare(
          `
          SELECT e.*, 0 AS is_favorite
          FROM episodes e
          WHERE e.visibility = 'public_curated'
          ORDER BY e.created_at DESC, e.rowid DESC
        `,
        )
        .all() as unknown as RawEpisodeRow[];
      return rows.map((row) => ({
        record: this.mapRowToRecord(row),
        isFavorite: false,
      }));
    }

    const rows = this.db
      .prepare(
        `
        SELECT e.*,
               CASE WHEN f.episode_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite
        FROM episodes e
        LEFT JOIN favorites f
          ON f.episode_id = e.id AND f.owner_id = ?
        WHERE e.visibility = 'public_curated'
           OR (e.visibility = 'private' AND e.owner_id = ?)
        ORDER BY e.created_at DESC, e.rowid DESC
      `,
      )
      .all(ownerId, ownerId) as unknown as RawEpisodeRow[];

    return rows.map((row) => ({
      record: this.mapRowToRecord(row),
      isFavorite: Boolean(row.is_favorite),
    }));
  }

  isEpisodeFavorited(ownerId: string | null, episodeId: string): boolean {
    if (!ownerId) {
      return false;
    }
    const row = this.db
      .prepare(
        "SELECT 1 AS present FROM favorites WHERE owner_id = ? AND episode_id = ?",
      )
      .get(ownerId, episodeId) as { readonly present?: number } | undefined;
    return row?.present === 1;
  }

  patchEpisode(params: {
    readonly id: string;
    readonly ownerId: string;
    readonly isFavorite?: boolean;
    readonly title?: string;
    readonly nowIso?: string;
  }): PatchEpisodeOutcome {
    const nowIso = params.nowIso ?? new Date().toISOString();

    return this.runImmediateTransaction(() => {
      const existing = this.getEpisodeRecord(params.id);
      if (!existing) {
        return {
          ok: false,
          reason: "NOT_FOUND",
          message: `Episode not found: ${params.id}`,
        } as const;
      }

      if (
        existing.visibility === "private" &&
        existing.ownerId !== params.ownerId
      ) {
        return {
          ok: false,
          reason: "FORBIDDEN",
          message: "Cannot modify another user's private episode",
        } as const;
      }

      if (
        existing.visibility === "public_curated" &&
        params.title !== undefined
      ) {
        return {
          ok: false,
          reason: "FORBIDDEN",
          message: "Public curated episodes cannot be renamed",
        } as const;
      }

      if (params.title !== undefined) {
        this.db
          .prepare(
            `
            UPDATE episodes
            SET title = ?,
                title_customized = 1
            WHERE id = ?
          `,
          )
          .run(params.title, params.id);
      }

      if (params.isFavorite !== undefined) {
        if (params.isFavorite) {
          this.db
            .prepare(
              `
              INSERT OR IGNORE INTO favorites (owner_id, episode_id, created_at)
              VALUES (?, ?, ?)
            `,
            )
            .run(params.ownerId, params.id, nowIso);
        } else {
          this.db
            .prepare(
              `
              DELETE FROM favorites
              WHERE owner_id = ? AND episode_id = ?
            `,
            )
            .run(params.ownerId, params.id);
        }
      }

      const updated = this.getEpisodeRecord(params.id);
      if (!updated) {
        throw new Error(`Failed to read back patched episode ${params.id}`);
      }
      const isFavorite = this.isEpisodeFavorited(params.ownerId, params.id);
      return {
        ok: true,
        record: updated,
        isFavorite,
      } as const;
    });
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
        SET title = CASE WHEN title_customized = 0 THEN ? ELSE title END,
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
    return this.runImmediateTransaction(() => {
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

      const changed = Number(res.changes) > 0;
      if (changed) {
        this.db
          .prepare(
            `
            UPDATE usage_ledger
            SET status = 'committed'
            WHERE episode_id = ? AND status = 'reserved'
          `,
          )
          .run(params.id);
      }
      return changed;
    });
  }

  markFailed(id: string, errorCode: string): boolean {
    return this.runImmediateTransaction(() => {
      const res = this.db
        .prepare(
          `
          UPDATE episodes
          SET status = 'failed',
              error_code = ?
          WHERE id = ? AND status != 'ready'
        `,
        )
        .run(errorCode, id);

      this.db
        .prepare(
          `
          UPDATE usage_ledger
          SET status = 'refunded'
          WHERE episode_id = ? AND status = 'reserved'
        `,
        )
        .run(id);

      return Number(res.changes) > 0;
    });
  }

  deleteEpisode(id: string): StoredEpisodeRecord | null {
    return this.runImmediateTransaction(() => {
      const existing = this.getEpisodeRecord(id);
      if (!existing) {
        return null;
      }
      this.db.prepare("DELETE FROM favorites WHERE episode_id = ?").run(id);
      this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id);
      return existing;
    });
  }

  /**
   * Lists private terminal episodes whose `expires_at <= now` and which are NOT
   * favorited by their `owner_id`.
   */
  listExpiredUnfavoritedPrivateCandidates(
    now: Date = new Date(),
  ): StoredEpisodeRecord[] {
    const nowMs = now.getTime();
    const rows = this.db
      .prepare(
        `
        SELECT e.*
        FROM episodes e
        WHERE e.visibility = 'private'
          AND e.status IN ('ready', 'failed')
          AND e.expires_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM favorites f
            WHERE f.episode_id = e.id
              AND (e.owner_id IS NULL OR f.owner_id = e.owner_id)
          )
      `,
      )
      .all() as unknown as RawEpisodeRow[];

    const out: StoredEpisodeRecord[] = [];
    for (const row of rows) {
      if (!row.expires_at) continue;
      const expMs = Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        out.push(this.mapRowToRecord(row));
      }
    }
    return out;
  }

  /**
   * Race-safe atomic TTL deletion: re-verifies inside `BEGIN IMMEDIATE` that the
   * episode is still `private`, terminal, expired (`expires_at <= now`), and NOT
   * favorited by `owner_id` before deleting the DB row (including `script_json`).
   */
  deleteExpiredUnfavoritedPrivateEpisode(
    id: string,
    now: Date = new Date(),
  ): StoredEpisodeRecord | null {
    const nowMs = now.getTime();
    return this.runImmediateTransaction(() => {
      const existing = this.getEpisodeRecord(id);
      if (
        !existing ||
        existing.visibility !== "private" ||
        (existing.status !== "ready" && existing.status !== "failed") ||
        !existing.expiresAt
      ) {
        return null;
      }
      const expMs = Date.parse(existing.expiresAt);
      if (!Number.isFinite(expMs) || expMs > nowMs) {
        return null;
      }

      const favRow = existing.ownerId
        ? (this.db
            .prepare(
              "SELECT 1 AS present FROM favorites WHERE episode_id = ? AND owner_id = ?",
            )
            .get(id, existing.ownerId) as { readonly present?: number } | undefined)
        : (this.db
            .prepare("SELECT 1 AS present FROM favorites WHERE episode_id = ? LIMIT 1")
            .get(id) as { readonly present?: number } | undefined);

      if (favRow?.present === 1) {
        return null;
      }

      this.db.prepare("DELETE FROM favorites WHERE episode_id = ?").run(id);
      this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id);
      return existing;
    });
  }

  toEpisodeSummary(
    record: StoredEpisodeRecord,
    options?: {
      readonly isFavorite?: boolean;
      readonly audioUrlOverride?: string | null;
    },
  ): EpisodeSummary {
    const defaultAudioUrl =
      record.status === "ready" && record.audioKey !== null
        ? `/api/audio/${record.id}`
        : null;
    return {
      id: record.id,
      visibility: record.visibility,
      title: record.title,
      presetId: record.presetId,
      voice: record.voice,
      ...(record.voiceDisplayName
        ? { voiceDisplayName: record.voiceDisplayName }
        : {}),
      durationTargetMin: record.durationTargetMin,
      durationActualSec: record.durationActualSec,
      triggerIntensity: record.triggerIntensity,
      status: record.status,
      progressDone: record.progressDone,
      progressTotal: record.progressTotal,
      errorCode: record.errorCode,
      audioUrl:
        options?.audioUrlOverride !== undefined
          ? options.audioUrlOverride
          : defaultAudioUrl,
      ...(options?.isFavorite !== undefined
        ? { isFavorite: options.isFavorite }
        : {}),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  toEpisodeDetail(
    record: StoredEpisodeRecord,
    options?: {
      readonly isFavorite?: boolean;
      readonly audioUrlOverride?: string | null;
      readonly canRegenerateSegments?: boolean;
    },
  ): EpisodeDetail {
    return {
      ...this.toEpisodeSummary(record, options),
      segments: record.segments,
      ...(options?.canRegenerateSegments !== undefined
        ? { canRegenerateSegments: options.canRegenerateSegments }
        : {}),
    };
  }

  private mapRowToRecord(row: RawEpisodeRow): StoredEpisodeRecord {
    const visibility: EpisodeVisibility = isEpisodeVisibility(row.visibility)
      ? row.visibility
      : "private";
    const presetId: PresetId = isPresetId(row.preset_id)
      ? row.preset_id
      : "yoshiyoshi_comfort";
    const voice: AnyVoiceId = isAnyVoiceId(row.voice) ? row.voice : "Achernar";
    const voiceDisplayName =
      typeof row.voice_display_name === "string" &&
      row.voice_display_name.trim().length > 0
        ? row.voice_display_name.trim()
        : null;
    const playbackMode: PlaybackMode = isPlaybackMode(row.playback_mode)
      ? row.playback_mode
      : DEFAULT_PLAYBACK_MODE;
    const triggerIntensity: TriggerIntensity = isTriggerIntensity(
      row.trigger_intensity,
    )
      ? row.trigger_intensity
      : DEFAULT_TRIGGER_INTENSITY;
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
      ownerId: row.owner_id ?? null,
      visibility,
      title: row.title,
      presetId,
      voice,
      voiceDisplayName,
      playbackMode,
      triggerIntensity,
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
      updatedAt:
        typeof row.updated_at === "string" && row.updated_at.trim().length > 0
          ? row.updated_at
          : row.created_at,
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
