import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_LOCALE,
  DEFAULT_MAX_CUSTOM_VOICES_GLOBAL,
  DEFAULT_MAX_CUSTOM_VOICES_PER_USER,
  MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP,
  isDesignedVoiceId,
  type CustomVoiceLimits,
  type CustomVoiceSummary,
  type DesignedVoiceId,
} from "@yoshiyoshi/shared";
import { isSafeVoiceSampleAudioKey } from "./audio-store.ts";
import { EpisodeRepository } from "./episode-repository.ts";

export interface StoredCustomVoiceRecord {
  readonly id: DesignedVoiceId;
  readonly ownerId: string;
  readonly displayName: string;
  readonly prompt: string;
  readonly language: string;
  readonly sampleAudioKey: string;
  readonly sampleDurationSec: number | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface CommitCustomVoiceInput {
  readonly id: DesignedVoiceId;
  readonly displayName: string;
  readonly prompt: string;
  readonly language?: string;
  readonly sampleAudioKey: string;
  readonly sampleDurationSec?: number | null;
  readonly createdAt?: string;
  readonly expiresAt?: string | null;
}

export type VoiceQuotaReservationFailureCode =
  | "VOICE_LIMIT_EXCEEDED"
  | "VOICE_GLOBAL_LIMIT_EXCEEDED";

export interface VoiceCreationSlot {
  readonly ownerId: string;
  commit(input: CommitCustomVoiceInput): StoredCustomVoiceRecord;
  release(): void;
}

export type ReserveVoiceCreationSlotResult =
  | {
      readonly ok: true;
      readonly slot: VoiceCreationSlot;
    }
  | {
      readonly ok: false;
      readonly status: 429;
      readonly code: VoiceQuotaReservationFailureCode;
      readonly message: string;
    };

export interface VoiceRepositoryOptions {
  readonly maxPerUser?: number;
  readonly maxGlobal?: number;
}

interface RawCustomVoiceRow {
  readonly id: string;
  readonly owner_id: string;
  readonly display_name: string;
  readonly prompt: string;
  readonly language: string;
  readonly sample_audio_key: string;
  readonly sample_duration_sec: number | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

export function validateMaxVoicesConfig(
  maxPerUser: number,
  maxGlobal: number,
): void {
  if (
    !Number.isInteger(maxPerUser) ||
    maxPerUser < 1 ||
    maxPerUser > MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP
  ) {
    throw new RangeError(
      `Invalid YOSHI_MAX_VOICES_PER_USER: ${String(maxPerUser)} (expected integer 1..${MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP})`,
    );
  }
  if (
    !Number.isInteger(maxGlobal) ||
    maxGlobal < 1 ||
    maxGlobal > MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP
  ) {
    throw new RangeError(
      `Invalid YOSHI_MAX_VOICES_GLOBAL: ${String(maxGlobal)} (expected integer 1..${MAX_CUSTOM_VOICES_GLOBAL_HARD_CAP} to protect Google 200-voice project quota)`,
    );
  }
}

export class VoiceRepository {
  readonly maxPerUser: number;
  readonly maxGlobal: number;
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private closed = false;

  // Process-local atomic in-flight reservation counters preventing concurrent overselling
  // during the 25–35s upstream `POST /v1beta/voices` roundtrip.
  private readonly inFlightByOwner = new Map<string, number>();
  private inFlightGlobal = 0;

  constructor(
    source: EpisodeRepository | DatabaseSync | string,
    options: VoiceRepositoryOptions = {},
  ) {
    const maxPerUser =
      options.maxPerUser ?? DEFAULT_MAX_CUSTOM_VOICES_PER_USER;
    const maxGlobal = options.maxGlobal ?? DEFAULT_MAX_CUSTOM_VOICES_GLOBAL;
    validateMaxVoicesConfig(maxPerUser, maxGlobal);
    this.maxPerUser = maxPerUser;
    this.maxGlobal = maxGlobal;

    if (source instanceof EpisodeRepository) {
      this.db = source.getDatabase();
      this.ownsDb = false;
    } else if (typeof source === "string") {
      if (source !== ":memory:") {
        mkdirSync(path.dirname(path.resolve(source)), { recursive: true });
      }
      this.db = new DatabaseSync(source);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.ownsDb = true;
    } else {
      this.db = source;
      this.ownsDb = false;
    }

    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec(`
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
        // Ignore rollback errors if SQLite already aborted.
      }
      throw error;
    }
  }

  getInFlightCounts(ownerId: string): {
    readonly ownerInFlight: number;
    readonly globalInFlight: number;
  } {
    return {
      ownerInFlight: this.inFlightByOwner.get(ownerId) ?? 0,
      globalInFlight: this.inFlightGlobal,
    };
  }

  countByOwner(ownerId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM custom_voices WHERE owner_id = ?")
      .get(ownerId) as { readonly cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countAll(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM custom_voices")
      .get() as { readonly cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getLimitsForOwner(ownerId: string): CustomVoiceLimits {
    const used = this.countByOwner(ownerId);
    return {
      perUserMax: this.maxPerUser,
      used,
      remaining: Math.max(0, this.maxPerUser - used),
    };
  }

  listByOwner(ownerId: string): StoredCustomVoiceRecord[] {
    const rows = this.db
      .prepare(
        `
        SELECT *
        FROM custom_voices
        WHERE owner_id = ?
        ORDER BY created_at DESC, rowid DESC
      `,
      )
      .all(ownerId) as unknown as RawCustomVoiceRow[];
    return rows
      .map((row) => this.mapRow(row))
      .filter((record): record is StoredCustomVoiceRecord => record !== null);
  }

  getById(id: string): StoredCustomVoiceRecord | null {
    if (!isDesignedVoiceId(id)) {
      return null;
    }
    const row = this.db
      .prepare("SELECT * FROM custom_voices WHERE id = ?")
      .get(id) as unknown as RawCustomVoiceRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  getByIdForOwner(id: string, ownerId: string): StoredCustomVoiceRecord | null {
    if (!isDesignedVoiceId(id)) {
      return null;
    }
    const row = this.db
      .prepare("SELECT * FROM custom_voices WHERE id = ? AND owner_id = ?")
      .get(id, ownerId) as unknown as RawCustomVoiceRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  deleteByIdForOwner(
    id: string,
    ownerId: string,
  ): StoredCustomVoiceRecord | null {
    if (!isDesignedVoiceId(id)) {
      return null;
    }
    return this.runImmediateTransaction(() => {
      const existing = this.getByIdForOwner(id, ownerId);
      if (!existing) {
        return null;
      }
      this.db
        .prepare("DELETE FROM custom_voices WHERE id = ? AND owner_id = ?")
        .run(id, ownerId);
      return existing;
    });
  }

  /**
   * Atomically reserves both a per-user and global voice creation slot inside a
   * SQLite `BEGIN IMMEDIATE` transaction, accounting for both persisted rows and
   * currently in-flight upstream `POST /v1beta/voices` calls.
   */
  reserveCreationSlot(ownerId: string): ReserveVoiceCreationSlotResult {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) {
      throw new RangeError("ownerId must not be empty");
    }

    return this.runImmediateTransaction(() => {
      const persistedUserCount = this.countByOwner(cleanOwner);
      const userInFlight = this.inFlightByOwner.get(cleanOwner) ?? 0;
      if (persistedUserCount + userInFlight >= this.maxPerUser) {
        return {
          ok: false,
          status: 429,
          code: "VOICE_LIMIT_EXCEEDED",
          message: `Custom voice limit reached (${this.maxPerUser} voices per user); please delete an existing voice first`,
        } as const;
      }

      const persistedGlobalCount = this.countAll();
      if (persistedGlobalCount + this.inFlightGlobal >= this.maxGlobal) {
        return {
          ok: false,
          status: 429,
          code: "VOICE_GLOBAL_LIMIT_EXCEEDED",
          message: `Server custom voice capacity reached (global limit: ${this.maxGlobal})`,
        } as const;
      }

      this.inFlightByOwner.set(cleanOwner, userInFlight + 1);
      this.inFlightGlobal += 1;

      let settled = false;
      const decrementCountersOnce = (): void => {
        if (settled) return;
        settled = true;
        const currentUser = this.inFlightByOwner.get(cleanOwner) ?? 0;
        if (currentUser <= 1) {
          this.inFlightByOwner.delete(cleanOwner);
        } else {
          this.inFlightByOwner.set(cleanOwner, currentUser - 1);
        }
        this.inFlightGlobal = Math.max(0, this.inFlightGlobal - 1);
      };

      const slot: VoiceCreationSlot = {
        ownerId: cleanOwner,
        commit: (input: CommitCustomVoiceInput): StoredCustomVoiceRecord => {
          if (settled) {
            throw new Error("Voice creation slot has already been settled");
          }
          if (!isDesignedVoiceId(input.id)) {
            decrementCountersOnce();
            throw new RangeError(`Invalid designed voice ID: ${String(input.id)}`);
          }
          if (!isSafeVoiceSampleAudioKey(input.sampleAudioKey)) {
            decrementCountersOnce();
            throw new RangeError(
              `Unsafe voice sample audio key: ${String(input.sampleAudioKey)}`,
            );
          }

          const createdAt = input.createdAt ?? new Date().toISOString();
          const language = input.language?.trim() || DEFAULT_LOCALE;
          const sampleDurationSec =
            typeof input.sampleDurationSec === "number" &&
            Number.isFinite(input.sampleDurationSec) &&
            input.sampleDurationSec >= 0
              ? Number(input.sampleDurationSec.toFixed(2))
              : null;
          const expiresAt = input.expiresAt?.trim() || null;

          try {
            return this.runImmediateTransaction(() => {
              const otherUserInFlight = Math.max(
                0,
                (this.inFlightByOwner.get(cleanOwner) ?? 1) - 1,
              );
              const otherGlobalInFlight = Math.max(0, this.inFlightGlobal - 1);

              if (this.countByOwner(cleanOwner) + otherUserInFlight >= this.maxPerUser) {
                throw new Error(
                  `Per-user custom voice quota exceeded during commit (${this.maxPerUser})`,
                );
              }
              if (this.countAll() + otherGlobalInFlight >= this.maxGlobal) {
                throw new Error(
                  `Global custom voice quota exceeded during commit (${this.maxGlobal})`,
                );
              }

              this.db
                .prepare(
                  `
                  INSERT INTO custom_voices (
                    id,
                    owner_id,
                    display_name,
                    prompt,
                    language,
                    sample_audio_key,
                    sample_duration_sec,
                    created_at,
                    expires_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `,
                )
                .run(
                  input.id,
                  cleanOwner,
                  input.displayName.trim(),
                  input.prompt.trim(),
                  language,
                  input.sampleAudioKey,
                  sampleDurationSec,
                  createdAt,
                  expiresAt,
                );

              const inserted = this.getByIdForOwner(input.id, cleanOwner);
              if (!inserted) {
                throw new Error(
                  `Failed to read back inserted custom voice ${input.id}`,
                );
              }
              return inserted;
            });
          } finally {
            decrementCountersOnce();
          }
        },
        release: (): void => {
          decrementCountersOnce();
        },
      };

      return {
        ok: true,
        slot,
      } as const;
    });
  }

  toCustomVoiceSummary(
    record: StoredCustomVoiceRecord,
    sampleUrl: string,
  ): CustomVoiceSummary {
    return {
      id: record.id,
      displayName: record.displayName,
      prompt: record.prompt,
      language: record.language,
      sampleUrl,
      ...(record.sampleDurationSec !== null
        ? { sampleDurationSec: record.sampleDurationSec }
        : {}),
      createdAt: record.createdAt,
      ...(record.expiresAt !== null ? { expiresAt: record.expiresAt } : {}),
    };
  }

  private mapRow(row: RawCustomVoiceRow): StoredCustomVoiceRecord | null {
    if (!isDesignedVoiceId(row.id)) {
      return null;
    }
    return {
      id: row.id,
      ownerId: row.owner_id,
      displayName: row.display_name,
      prompt: row.prompt,
      language: row.language || DEFAULT_LOCALE,
      sampleAudioKey: row.sample_audio_key,
      sampleDurationSec:
        typeof row.sample_duration_sec === "number" &&
        Number.isFinite(row.sample_duration_sec)
          ? row.sample_duration_sec
          : null,
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? null,
    };
  }

  close(): void {
    if (this.closed || !this.ownsDb) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}
