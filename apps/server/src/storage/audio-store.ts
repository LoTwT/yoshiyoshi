import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_AUDIO_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}\.mp3$/;

export interface StoredAudioFileInfo {
  readonly audioKey: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface AudioStore {
  audioKeyForEpisode(episodeId: string): string;
  resolveFilePath(audioKey: string): string;
  ensureReady(): Promise<void>;
  stat(audioKey: string): Promise<StoredAudioFileInfo | null>;
  delete(audioKey: string): Promise<boolean>;
}

export class LocalAudioStore implements AudioStore {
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

  resolveFilePath(audioKey: string): string {
    if (!SAFE_AUDIO_KEY_PATTERN.test(audioKey)) {
      throw new RangeError(`Unsafe audioKey: ${audioKey}`);
    }
    const fullPath = path.join(this.baseDir, audioKey);
    if (path.dirname(fullPath) !== this.baseDir) {
      throw new RangeError(`Path traversal rejected for audioKey: ${audioKey}`);
    }
    return fullPath;
  }

  async ensureReady(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true });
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
    return true;
  }
}
