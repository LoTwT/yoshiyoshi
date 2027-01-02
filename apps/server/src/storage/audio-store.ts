import { copyFile, mkdir, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { isDesignedVoiceId, type EpisodeVisibility } from "@yoshiyoshi/shared";
import {
  R2AudioStore,
  R2AudioStoreError,
  resolveR2ConfigFromEnv,
  type R2AudioStoreErrorCode,
  type R2AudioStoreOptions,
  type R2HeadObjectInfo,
  type ResolvedR2Config,
} from "./r2-audio-store.ts";

export {
  R2AudioStore,
  R2AudioStoreError,
  resolveR2ConfigFromEnv,
  type R2AudioStoreErrorCode,
  type R2AudioStoreOptions,
  type R2HeadObjectInfo,
  type ResolvedR2Config,
};

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_AUDIO_KEY_PATTERN = /^[A-Za-z0-9_-]{1,192}\.mp3$/;
const SAFE_VERSION_TAG_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
export const SAFE_VOICE_SAMPLE_KEY_PATTERN =
  /^voices\/voice_[a-zA-Z0-9_-]{4,122}\/sample\.mp3$/;

export function audioKeyForEpisodeVersion(
  episodeId: string,
  versionTag: string,
): string {
  if (!SAFE_EPISODE_ID_PATTERN.test(episodeId)) {
    throw new RangeError(`Unsafe episodeId for versioned audioKey: ${episodeId}`);
  }
  if (!SAFE_VERSION_TAG_PATTERN.test(versionTag)) {
    throw new RangeError(`Unsafe versionTag for versioned audioKey: ${versionTag}`);
  }
  const key = `${episodeId}_v${versionTag}.mp3`;
  if (!SAFE_AUDIO_KEY_PATTERN.test(key)) {
    throw new RangeError(`Versioned audioKey exceeds safe bounds: ${key}`);
  }
  return key;
}

export function isSafeVoiceSampleAudioKey(audioKey: string): boolean {
  return SAFE_VOICE_SAMPLE_KEY_PATTERN.test(audioKey);
}

export function isSafeStoredAudioKey(audioKey: string): boolean {
  return (
    SAFE_AUDIO_KEY_PATTERN.test(audioKey) ||
    SAFE_VOICE_SAMPLE_KEY_PATTERN.test(audioKey)
  );
}

export function audioKeyForVoiceSample(voiceId: string): string {
  if (!isDesignedVoiceId(voiceId)) {
    throw new RangeError(`Unsafe voiceId for sample audioKey: ${voiceId}`);
  }
  return `voices/${voiceId}/sample.mp3`;
}

export type AudioStoreKind = "local" | "r2";

export interface StoredAudioFileInfo {
  readonly audioKey: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface PutAudioFileOptions {
  readonly contentType?: string;
  readonly signal?: AbortSignal;
}

export interface AudioRedirectContext {
  readonly method: "GET" | "HEAD";
  readonly visibility: EpisodeVisibility;
}

export interface DownloadedTempAudioFile {
  readonly filePath: string;
  readonly sizeBytes: number;
  cleanup(): Promise<void>;
}

export interface AudioStore {
  readonly kind?: AudioStoreKind;
  readonly allowedMediaOrigins?: readonly string[];
  audioKeyForEpisode(episodeId: string): string;
  audioKeyForVoiceSample?(voiceId: string): string;
  resolveFilePath(audioKey: string): string;
  ensureReady(): Promise<void>;
  putFile?(
    audioKey: string,
    sourceFilePath: string,
    options?: PutAudioFileOptions,
  ): Promise<void>;
  stat(audioKey: string): Promise<StoredAudioFileInfo | null>;
  delete(audioKey: string): Promise<boolean>;
  resolveRedirectUrl?(
    audioKey: string,
    context: AudioRedirectContext,
  ): string | null;
  downloadToTempFile?(
    audioKey: string,
    tempDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedTempAudioFile | null>;
}

export function resolveAudioStoreKind(
  rawValue: string | undefined,
): AudioStoreKind {
  const normalized = rawValue?.trim().toLowerCase() ?? "";
  if (normalized === "" || normalized === "local") {
    return "local";
  }
  if (normalized === "r2") {
    return "r2";
  }
  throw new Error(
    `Invalid YOSHI_AUDIO_STORE: ${String(rawValue)} (expected 'local' or 'r2')`,
  );
}

export function createAudioStore(options: {
  readonly kind: AudioStoreKind;
  readonly localDir: string;
  readonly r2?: ResolvedR2Config | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): AudioStore {
  if (options.kind === "r2") {
    if (!options.r2) {
      throw new Error(
        "R2 configuration is required when creating an R2AudioStore",
      );
    }
    return new R2AudioStore({
      config: options.r2,
      fetchImpl: options.fetchImpl,
      now: options.now,
    });
  }
  return new LocalAudioStore(options.localDir);
}

export class LocalAudioStore implements AudioStore {
  readonly kind = "local" as const;
  readonly allowedMediaOrigins: readonly string[] = [];
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  audioKeyForEpisode(episodeId: string): string {
    if (!SAFE_EPISODE_ID_PATTERN.test(episodeId)) {
      throw new RangeError(`Unsafe episodeId for audioKey: ${episodeId}`);
    }
    return `${episodeId}.mp3`;
  }

  audioKeyForVoiceSample(voiceId: string): string {
    return audioKeyForVoiceSample(voiceId);
  }

  resolveFilePath(audioKey: string): string {
    if (!isSafeStoredAudioKey(audioKey)) {
      throw new RangeError(`Unsafe audioKey: ${audioKey}`);
    }
    const fullPath = path.resolve(this.baseDir, audioKey);
    const expectedRelative = audioKey.split("/").join(path.sep);
    if (path.relative(this.baseDir, fullPath) !== expectedRelative) {
      throw new RangeError(`Path traversal rejected for audioKey: ${audioKey}`);
    }
    return fullPath;
  }

  async ensureReady(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true });
  }

  async putFile(audioKey: string, sourceFilePath: string): Promise<void> {
    const targetPath = this.resolveFilePath(audioKey);
    const resolvedSource = path.resolve(sourceFilePath);
    if (resolvedSource === targetPath) {
      const existing = await stat(targetPath);
      if (!existing.isFile() || existing.size <= 0) {
        throw new Error(`Stored audio file is empty: ${targetPath}`);
      }
      return;
    }

    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await rename(resolvedSource, targetPath);
    } catch {
      await copyFile(resolvedSource, targetPath);
      await rm(resolvedSource, { force: true }).catch(() => undefined);
    }
  }

  async stat(audioKey: string): Promise<StoredAudioFileInfo | null> {
    const filePath = this.resolveFilePath(audioKey);
    const st = await stat(filePath).catch(() => null);
    if (st === null || !st.isFile() || st.size <= 0) {
      return null;
    }
    return {
      audioKey,
      filePath,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
    };
  }

  async delete(audioKey: string): Promise<boolean> {
    const filePath = this.resolveFilePath(audioKey);
    const existing = await stat(filePath).catch(() => null);
    if (existing === null) {
      return false;
    }
    await rm(filePath, { force: true });
    if (isSafeVoiceSampleAudioKey(audioKey)) {
      await rmdir(path.dirname(filePath)).catch(() => undefined);
    }
    return true;
  }
}
