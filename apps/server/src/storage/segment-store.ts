import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_SEGMENT_INDEX = 9999 as const;

export function assertSafeSegmentEpisodeId(episodeId: string): string {
  if (typeof episodeId !== "string" || !SAFE_EPISODE_ID_PATTERN.test(episodeId)) {
    throw new RangeError(`Unsafe episodeId for segment store: ${String(episodeId)}`);
  }
  return episodeId;
}

export function assertSafeSegmentIndex(segmentIndex: number): number {
  if (
    typeof segmentIndex !== "number" ||
    !Number.isInteger(segmentIndex) ||
    segmentIndex < 0 ||
    segmentIndex > MAX_SEGMENT_INDEX
  ) {
    throw new RangeError(
      `Invalid segmentIndex for segment store: ${String(segmentIndex)} (expected integer 0..${MAX_SEGMENT_INDEX})`,
    );
  }
  return segmentIndex;
}

export function formatSegmentFileName(segmentIndex: number): string {
  const safeIndex = assertSafeSegmentIndex(segmentIndex);
  return `seg-${String(safeIndex).padStart(3, "0")}.wav`;
}

function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Controlled local storage for pure QA-passed 24kHz mono segment WAV files:
 * `${baseDir}/<episodeId>/seg-000.wav`, `seg-001.wav`, ...
 *
 * Strictly validates `episodeId` and non-negative integer `segmentIndex`, rejects
 * path traversal and symlink escapes, and writes atomically via `.tmp` + `rename`.
 */
export class SegmentStore {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  resolveEpisodeDir(episodeId: string): string {
    const safeId = assertSafeSegmentEpisodeId(episodeId);
    const dirPath = path.resolve(this.baseDir, safeId);
    if (path.relative(this.baseDir, dirPath) !== safeId) {
      throw new RangeError(`Path traversal rejected for episodeId: ${safeId}`);
    }
    return dirPath;
  }

  resolveSegmentPath(episodeId: string, segmentIndex: number): string {
    const epDir = this.resolveEpisodeDir(episodeId);
    const fileName = formatSegmentFileName(segmentIndex);
    const filePath = path.resolve(epDir, fileName);
    if (path.relative(epDir, filePath) !== fileName) {
      throw new RangeError(
        `Path traversal rejected for segment ${segmentIndex} of ${episodeId}`,
      );
    }
    return filePath;
  }

  private async ensureBaseDirSafe(): Promise<string> {
    await mkdir(this.baseDir, { recursive: true });
    const st = await lstat(this.baseDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(
        `SegmentStore baseDir must be a real directory (not symlink): ${this.baseDir}`,
      );
    }
    return realpath(this.baseDir);
  }

  private async verifyEpisodeDirNotEscaped(
    episodeDir: string,
    realBaseDir: string,
  ): Promise<string> {
    const dirStat = await lstat(episodeDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(
        `Segment directory must not be a symbolic link: ${episodeDir}`,
      );
    }
    const realEpDir = await realpath(episodeDir);
    if (!isPathInsideDir(realBaseDir, realEpDir)) {
      throw new Error(
        `Symlink escape detected for segment directory: ${episodeDir}`,
      );
    }
    return realEpDir;
  }

  async writeSegmentWav(
    episodeId: string,
    segmentIndex: number,
    wavBuffer: Buffer,
  ): Promise<string> {
    if (!Buffer.isBuffer(wavBuffer) || wavBuffer.byteLength < 44) {
      throw new RangeError(
        `Invalid WAV buffer for episode ${episodeId} segment ${segmentIndex}`,
      );
    }

    const realBaseDir = await this.ensureBaseDirSafe();
    const epDir = this.resolveEpisodeDir(episodeId);
    const existingEpStat = await lstat(epDir).catch(() => null);
    if (existingEpStat !== null) {
      if (existingEpStat.isSymbolicLink() || !existingEpStat.isDirectory()) {
        throw new Error(
          `Refusing to write into non-directory or symlink segment path: ${epDir}`,
        );
      }
    } else {
      await mkdir(epDir, { recursive: true });
    }

    const realEpDir = await this.verifyEpisodeDirNotEscaped(epDir, realBaseDir);
    const targetPath = this.resolveSegmentPath(episodeId, segmentIndex);
    const existingTarget = await lstat(targetPath).catch(() => null);
    if (existingTarget !== null && existingTarget.isSymbolicLink()) {
      throw new Error(
        `Refusing to overwrite symbolic link segment file: ${targetPath}`,
      );
    }

    const padded = String(assertSafeSegmentIndex(segmentIndex)).padStart(3, "0");
    const tempPath = path.join(epDir, `.seg-${padded}.${randomUUID()}.tmp`);
    if (!isPathInsideDir(realEpDir, path.resolve(realEpDir, path.basename(tempPath)))) {
      throw new Error(`Invalid temporary segment path: ${tempPath}`);
    }

    try {
      await writeFile(tempPath, wavBuffer);
      await rename(tempPath, targetPath);
      return targetPath;
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async readSegmentWav(
    episodeId: string,
    segmentIndex: number,
  ): Promise<Buffer> {
    const realBaseDir = await realpath(this.baseDir).catch(() => null);
    if (realBaseDir === null) {
      throw new Error(`SegmentStore baseDir does not exist: ${this.baseDir}`);
    }
    const baseStat = await lstat(this.baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new Error(`SegmentStore baseDir must not be a symlink: ${this.baseDir}`);
    }

    const epDir = this.resolveEpisodeDir(episodeId);
    const realEpDir = await this.verifyEpisodeDirNotEscaped(epDir, realBaseDir);
    const filePath = this.resolveSegmentPath(episodeId, segmentIndex);
    const fileStat = await lstat(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size < 44) {
      throw new Error(
        `Segment WAV is missing, empty, or a symbolic link: ${filePath}`,
      );
    }
    const realFilePath = await realpath(filePath);
    if (!isPathInsideDir(realEpDir, realFilePath)) {
      throw new Error(`Symlink escape detected for segment file: ${filePath}`);
    }
    return readFile(realFilePath);
  }

  async hasAllSegments(
    episodeId: string,
    segmentCount: number,
  ): Promise<boolean> {
    if (!Number.isInteger(segmentCount) || segmentCount <= 0) {
      return false;
    }
    let epDir: string;
    try {
      epDir = this.resolveEpisodeDir(episodeId);
    } catch {
      return false;
    }

    const baseStat = await lstat(this.baseDir).catch(() => null);
    if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return false;
    }
    const realBaseDir = await realpath(this.baseDir).catch(() => null);
    if (realBaseDir === null) {
      return false;
    }

    let realEpDir: string;
    try {
      realEpDir = await this.verifyEpisodeDirNotEscaped(epDir, realBaseDir);
    } catch {
      return false;
    }

    for (let i = 0; i < segmentCount; i += 1) {
      let filePath: string;
      try {
        filePath = this.resolveSegmentPath(episodeId, i);
      } catch {
        return false;
      }
      const st = await lstat(filePath).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size < 44) {
        return false;
      }
      const realFile = await realpath(filePath).catch(() => null);
      if (realFile === null || !isPathInsideDir(realEpDir, realFile)) {
        return false;
      }
    }
    return true;
  }

  async deleteEpisodeSegments(episodeId: string): Promise<boolean> {
    let epDir: string;
    try {
      epDir = this.resolveEpisodeDir(episodeId);
    } catch {
      return false;
    }

    const existing = await lstat(epDir).catch(() => null);
    if (existing === null) {
      return false;
    }
    if (existing.isSymbolicLink()) {
      // Unlink only the symlink itself without following it outside baseDir.
      await rm(epDir, { force: true });
      return true;
    }

    const realBaseDir = await realpath(this.baseDir).catch(() => null);
    const realEpDir = await realpath(epDir).catch(() => null);
    if (
      realBaseDir === null ||
      realEpDir === null ||
      !isPathInsideDir(realBaseDir, realEpDir)
    ) {
      return false;
    }

    await rm(epDir, { recursive: true, force: true });
    return true;
  }
}
