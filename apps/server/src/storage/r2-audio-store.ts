import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { isDesignedVoiceId } from "@yoshiyoshi/shared";
import {
  EMPTY_PAYLOAD_SHA256,
  MAX_SIGV4_PRESIGN_EXPIRES_SEC,
  encodeS3CanonicalUri,
  presignAwsSigV4Url,
  sha256Hex,
  signAwsSigV4Headers,
} from "./aws-sigv4.ts";
import type {
  AudioRedirectContext,
  AudioStore,
  DownloadedTempAudioFile,
  PutAudioFileOptions,
  StoredAudioFileInfo,
} from "./audio-store.ts";

export const DEFAULT_R2_REGION = "auto";
export const DEFAULT_R2_PRESIGN_TTL_SEC = 900; // 15 minutes per redirect hop
export const DEFAULT_R2_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB safety cap

const SAFE_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_AUDIO_KEY_PATTERN = /^[A-Za-z0-9_-]{1,192}\.mp3$/;
const SAFE_VOICE_SAMPLE_KEY_PATTERN =
  /^voices\/voice_[a-zA-Z0-9_-]{4,122}\/sample\.mp3$/;
const SAFE_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const SAFE_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const SAFE_KEY_PREFIX_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

export type R2AudioStoreErrorCode =
  | "INVALID_R2_CONFIG"
  | "R2_UPLOAD_FAILED"
  | "R2_HEAD_FAILED"
  | "R2_DELETE_FAILED"
  | "R2_DOWNLOAD_FAILED"
  | "R2_DOWNLOAD_TOO_LARGE"
  | "LOCAL_PATH_UNSUPPORTED";

export class R2AudioStoreError extends Error {
  readonly code: R2AudioStoreErrorCode;
  readonly status: number | null;

  constructor(options: {
    readonly code: R2AudioStoreErrorCode;
    readonly message: string;
    readonly status?: number | null;
    readonly cause?: unknown;
  }) {
    super(options.message, options.cause ? { cause: options.cause } : undefined);
    this.name = "R2AudioStoreError";
    this.code = options.code;
    this.status = options.status ?? null;
  }
}

export interface ResolvedR2Config {
  readonly bucket: string;
  readonly endpoint: string;
  readonly endpointOrigin: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly keyPrefix: string;
  readonly publicBaseUrl: string | null;
  readonly publicBaseOrigin: string | null;
  readonly presignTtlSec: number;
}

function parseCleanHttpsBaseUrl(
  rawValue: string,
  envVarName: string,
): { readonly baseUrl: string; readonly origin: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawValue);
  } catch {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message: `Invalid ${envVarName}: must be a valid HTTPS URL`,
    });
  }
  if (parsed.protocol !== "https:") {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message: `Invalid ${envVarName}: HTTPS protocol is required (got ${parsed.protocol})`,
    });
  }
  if (parsed.username || parsed.password) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message: `Invalid ${envVarName}: inline URL credentials are not permitted`,
    });
  }
  if (parsed.search || parsed.hash) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message: `Invalid ${envVarName}: query string and hash fragment are not permitted`,
    });
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return {
    baseUrl: `${parsed.origin}${trimmedPath}`,
    origin: parsed.origin,
  };
}

export function normalizeR2KeyPrefix(rawPrefix: string | undefined): string {
  const trimmed = rawPrefix?.trim() ?? "";
  if (trimmed.length === 0) {
    return "";
  }
  const stripped = trimmed.replace(/^\/+|\/+$/g, "");
  if (stripped.length === 0) {
    return "";
  }
  const segments = stripped.split("/");
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      !SAFE_KEY_PREFIX_SEGMENT_PATTERN.test(seg)
    ) {
      throw new R2AudioStoreError({
        code: "INVALID_R2_CONFIG",
        message: `Invalid R2_KEY_PREFIX: unsafe path segment in '${trimmed}'`,
      });
    }
  }
  return segments.join("/");
}

/**
 * Fail-closed configuration resolver for `YOSHI_AUDIO_STORE=r2`.
 * Validates `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and
 * `R2_ENDPOINT` (or derives `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`).
 */
export function resolveR2ConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedR2Config {
  const bucket = env.R2_BUCKET?.trim() ?? "";
  if (!bucket) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message:
        "Refusing to start with YOSHI_AUDIO_STORE=r2: R2_BUCKET is required",
    });
  }
  if (!SAFE_BUCKET_NAME_PATTERN.test(bucket)) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message: `Invalid R2_BUCKET '${bucket}': expected lowercase S3/R2 bucket name`,
    });
  }

  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim() ?? "";
  if (!accessKeyId) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message:
        "Refusing to start with YOSHI_AUDIO_STORE=r2: R2_ACCESS_KEY_ID is required",
    });
  }

  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim() ?? "";
  if (!secretAccessKey) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message:
        "Refusing to start with YOSHI_AUDIO_STORE=r2: R2_SECRET_ACCESS_KEY is required",
    });
  }

  const rawEndpoint = env.R2_ENDPOINT?.trim() ?? "";
  const rawAccountId = env.R2_ACCOUNT_ID?.trim() ?? "";
  let endpointInfo: { readonly baseUrl: string; readonly origin: string };

  if (rawEndpoint.length > 0) {
    endpointInfo = parseCleanHttpsBaseUrl(rawEndpoint, "R2_ENDPOINT");
    if (endpointInfo.baseUrl !== endpointInfo.origin) {
      throw new R2AudioStoreError({
        code: "INVALID_R2_CONFIG",
        message:
          "Invalid R2_ENDPOINT: endpoint must not contain a bucket path prefix (configure R2_BUCKET separately)",
      });
    }
  } else if (rawAccountId.length > 0) {
    if (!SAFE_ACCOUNT_ID_PATTERN.test(rawAccountId)) {
      throw new R2AudioStoreError({
        code: "INVALID_R2_CONFIG",
        message: "Invalid R2_ACCOUNT_ID: expected alphanumeric account identifier",
      });
    }
    endpointInfo = parseCleanHttpsBaseUrl(
      `https://${rawAccountId}.r2.cloudflarestorage.com`,
      "R2_ACCOUNT_ID",
    );
  } else {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message:
        "Refusing to start with YOSHI_AUDIO_STORE=r2: either R2_ENDPOINT or R2_ACCOUNT_ID is required",
    });
  }

  const region = env.R2_REGION?.trim() || DEFAULT_R2_REGION;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(region)) {
    throw new R2AudioStoreError({
      code: "INVALID_R2_CONFIG",
      message: `Invalid R2_REGION: ${region}`,
    });
  }

  const keyPrefix = normalizeR2KeyPrefix(env.R2_KEY_PREFIX);

  const rawPublicBase = env.R2_PUBLIC_BASE_URL?.trim() ?? "";
  const publicInfo =
    rawPublicBase.length > 0
      ? parseCleanHttpsBaseUrl(rawPublicBase, "R2_PUBLIC_BASE_URL")
      : null;

  let presignTtlSec = DEFAULT_R2_PRESIGN_TTL_SEC;
  const rawPresignTtl = env.R2_PRESIGN_TTL_SEC?.trim();
  if (rawPresignTtl !== undefined && rawPresignTtl.length > 0) {
    const parsedTtl = Number(rawPresignTtl);
    if (
      !Number.isInteger(parsedTtl) ||
      parsedTtl < 60 ||
      parsedTtl > MAX_SIGV4_PRESIGN_EXPIRES_SEC
    ) {
      throw new R2AudioStoreError({
        code: "INVALID_R2_CONFIG",
        message: `Invalid R2_PRESIGN_TTL_SEC '${rawPresignTtl}': expected integer between 60 and ${MAX_SIGV4_PRESIGN_EXPIRES_SEC}`,
      });
    }
    presignTtlSec = parsedTtl;
  }

  return {
    bucket,
    endpoint: endpointInfo.baseUrl,
    endpointOrigin: endpointInfo.origin,
    region,
    accessKeyId,
    secretAccessKey,
    keyPrefix,
    publicBaseUrl: publicInfo?.baseUrl ?? null,
    publicBaseOrigin: publicInfo?.origin ?? null,
    presignTtlSec,
  };
}

export interface R2HeadObjectInfo {
  readonly audioKey: string;
  readonly objectKey: string;
  readonly sizeBytes: number;
  readonly etag: string | null;
  readonly lastModifiedMs: number;
}

export interface R2AudioStoreOptions {
  readonly config: ResolvedR2Config;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly maxDownloadBytes?: number;
}

export class R2AudioStore implements AudioStore {
  readonly kind = "r2" as const;
  readonly config: ResolvedR2Config;
  readonly allowedMediaOrigins: readonly string[];

  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly maxDownloadBytes: number;

  constructor(options: R2AudioStoreOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.maxDownloadBytes =
      options.maxDownloadBytes ?? DEFAULT_R2_MAX_DOWNLOAD_BYTES;

    const origins = new Set<string>([this.config.endpointOrigin]);
    if (this.config.publicBaseOrigin) {
      origins.add(this.config.publicBaseOrigin);
    }
    this.allowedMediaOrigins = [...origins];
  }

  audioKeyForEpisode(episodeId: string): string {
    if (!SAFE_EPISODE_ID_PATTERN.test(episodeId)) {
      throw new RangeError(`Unsafe episodeId for audioKey: ${episodeId}`);
    }
    return `${episodeId}.mp3`;
  }

  audioKeyForVoiceSample(voiceId: string): string {
    if (!isDesignedVoiceId(voiceId)) {
      throw new RangeError(`Unsafe voiceId for sample audioKey: ${voiceId}`);
    }
    return `voices/${voiceId}/sample.mp3`;
  }

  private assertSafeAudioKey(audioKey: string): void {
    if (
      !SAFE_AUDIO_KEY_PATTERN.test(audioKey) &&
      !SAFE_VOICE_SAMPLE_KEY_PATTERN.test(audioKey)
    ) {
      throw new RangeError(`Unsafe audioKey: ${audioKey}`);
    }
  }

  objectKeyForAudioKey(audioKey: string): string {
    this.assertSafeAudioKey(audioKey);
    return this.config.keyPrefix.length > 0
      ? `${this.config.keyPrefix}/${audioKey}`
      : audioKey;
  }

  private buildObjectUrl(audioKey: string): {
    readonly objectKey: string;
    readonly url: URL;
  } {
    const objectKey = this.objectKeyForAudioKey(audioKey);
    const encodedPath = encodeS3CanonicalUri(
      `/${this.config.bucket}/${objectKey}`,
    );
    return {
      objectKey,
      url: new URL(`${this.config.endpointOrigin}${encodedPath}`),
    };
  }

  resolveFilePath(audioKey: string): string {
    this.assertSafeAudioKey(audioKey);
    throw new R2AudioStoreError({
      code: "LOCAL_PATH_UNSUPPORTED",
      message: `R2AudioStore does not expose a direct local filesystem path for ${audioKey}; use putFile() or downloadToTempFile()`,
    });
  }

  async ensureReady(): Promise<void> {
    // R2 bucket existence is managed externally; startup config is validated fail-closed.
  }

  async putFile(
    audioKey: string,
    sourceFilePath: string,
    options?: PutAudioFileOptions,
  ): Promise<void> {
    const { objectKey, url } = this.buildObjectUrl(audioKey);
    const payload = await readFile(sourceFilePath);
    if (payload.byteLength <= 0) {
      throw new R2AudioStoreError({
        code: "R2_UPLOAD_FAILED",
        message: `Refusing to upload empty audio file for ${objectKey}`,
      });
    }

    const payloadHash = sha256Hex(payload);
    const contentType = options?.contentType ?? "audio/mpeg";
    const signed = signAwsSigV4Headers({
      method: "PUT",
      url,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        region: this.config.region,
      },
      now: new Date(this.now()),
      payloadHash,
      headers: {
        "content-type": contentType,
        "content-length": String(payload.byteLength),
      },
    });

    const response = await this.fetchImpl(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: payload,
      signal: options?.signal,
    });

    if (!response.ok) {
      throw new R2AudioStoreError({
        code: "R2_UPLOAD_FAILED",
        status: response.status,
        message: `R2 PUT failed for ${objectKey} with HTTP ${response.status}`,
      });
    }
  }

  async headObject(
    audioKey: string,
    signal?: AbortSignal,
  ): Promise<R2HeadObjectInfo | null> {
    const { objectKey, url } = this.buildObjectUrl(audioKey);
    const signed = signAwsSigV4Headers({
      method: "HEAD",
      url,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        region: this.config.region,
      },
      now: new Date(this.now()),
      payloadHash: EMPTY_PAYLOAD_SHA256,
    });

    const response = await this.fetchImpl(signed.url, {
      method: "HEAD",
      headers: signed.headers,
      signal,
    });

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new R2AudioStoreError({
        code: "R2_HEAD_FAILED",
        status: response.status,
        message: `R2 HEAD failed for ${objectKey} with HTTP ${response.status}`,
      });
    }

    const rawLength = response.headers.get("content-length");
    const parsedSize = rawLength !== null ? Number(rawLength) : NaN;
    const sizeBytes =
      Number.isFinite(parsedSize) && parsedSize > 0 ? Math.trunc(parsedSize) : 0;
    if (sizeBytes <= 0) {
      return null;
    }

    const rawLastMod = response.headers.get("last-modified");
    const parsedLastMod = rawLastMod ? Date.parse(rawLastMod) : NaN;
    const lastModifiedMs = Number.isFinite(parsedLastMod)
      ? parsedLastMod
      : this.now();

    return {
      audioKey,
      objectKey,
      sizeBytes,
      etag: response.headers.get("etag"),
      lastModifiedMs,
    };
  }

  async stat(audioKey: string): Promise<StoredAudioFileInfo | null> {
    const head = await this.headObject(audioKey);
    if (!head) {
      return null;
    }
    return {
      audioKey,
      filePath: `r2://${this.config.bucket}/${head.objectKey}`,
      sizeBytes: head.sizeBytes,
      mtimeMs: head.lastModifiedMs,
    };
  }

  async deleteObject(
    audioKey: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { objectKey, url } = this.buildObjectUrl(audioKey);
    const signed = signAwsSigV4Headers({
      method: "DELETE",
      url,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        region: this.config.region,
      },
      now: new Date(this.now()),
      payloadHash: EMPTY_PAYLOAD_SHA256,
    });

    const response = await this.fetchImpl(signed.url, {
      method: "DELETE",
      headers: signed.headers,
      signal,
    });

    if (response.status === 404) {
      return false;
    }
    if (!response.ok) {
      throw new R2AudioStoreError({
        code: "R2_DELETE_FAILED",
        status: response.status,
        message: `R2 DELETE failed for ${objectKey} with HTTP ${response.status}`,
      });
    }
    return true;
  }

  async delete(audioKey: string): Promise<boolean> {
    return this.deleteObject(audioKey);
  }

  presignUrl(
    audioKey: string,
    method: "GET" | "HEAD",
    expiresSec: number = this.config.presignTtlSec,
  ): string {
    const { url } = this.buildObjectUrl(audioKey);
    return presignAwsSigV4Url({
      method,
      url,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        region: this.config.region,
      },
      expiresSec,
      now: new Date(this.now()),
    }).url;
  }

  resolveRedirectUrl(
    audioKey: string,
    context: AudioRedirectContext,
  ): string {
    // Only `public_curated` episodes may ever redirect to an unsigned R2_PUBLIC_BASE_URL;
    // `private` episodes strictly use short-lived AWS SigV4 presigned URLs matching GET/HEAD.
    if (
      context.visibility === "public_curated" &&
      this.config.publicBaseUrl !== null
    ) {
      const objectKey = this.objectKeyForAudioKey(audioKey);
      const encodedRel = encodeS3CanonicalUri(`/${objectKey}`);
      return `${this.config.publicBaseUrl}${encodedRel}`;
    }
    return this.presignUrl(audioKey, context.method);
  }

  async downloadToTempFile(
    audioKey: string,
    tempDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedTempAudioFile | null> {
    const { objectKey, url } = this.buildObjectUrl(audioKey);
    const signed = signAwsSigV4Headers({
      method: "GET",
      url,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        region: this.config.region,
      },
      now: new Date(this.now()),
      payloadHash: EMPTY_PAYLOAD_SHA256,
    });

    const response = await this.fetchImpl(signed.url, {
      method: "GET",
      headers: signed.headers,
      signal,
    });

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new R2AudioStoreError({
        code: "R2_DOWNLOAD_FAILED",
        status: response.status,
        message: `R2 GET failed for ${objectKey} with HTTP ${response.status}`,
      });
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > this.maxDownloadBytes
    ) {
      throw new R2AudioStoreError({
        code: "R2_DOWNLOAD_TOO_LARGE",
        message: `R2 object ${objectKey} (${declaredLength} B) exceeds ${this.maxDownloadBytes} B download limit`,
      });
    }

    const resolvedTempDir = path.resolve(tempDir);
    await mkdir(resolvedTempDir, { recursive: true });
    const safeTempPrefix = audioKey
      .replace(/\.mp3$/, "")
      .replace(/[^A-Za-z0-9_-]/g, "-");
    const tempFilePath = path.join(
      resolvedTempDir,
      `.r2-${safeTempPrefix}-${randomUUID()}.mp3`,
    );

    try {
      if (!response.body) {
        throw new R2AudioStoreError({
          code: "R2_DOWNLOAD_FAILED",
          message: `R2 GET returned empty body stream for ${objectKey}`,
        });
      }

      const nodeReadable = Readable.fromWeb(
        response.body as unknown as NodeWebReadableStream<Uint8Array>,
      );
      let writtenBytes = 0;
      nodeReadable.on("data", (chunk: Buffer) => {
        writtenBytes += chunk.byteLength;
        if (writtenBytes > this.maxDownloadBytes) {
          nodeReadable.destroy(
            new R2AudioStoreError({
              code: "R2_DOWNLOAD_TOO_LARGE",
              message: `R2 stream for ${objectKey} exceeded ${this.maxDownloadBytes} B download limit`,
            }),
          );
        }
      });

      const fileOut = createWriteStream(tempFilePath, { flags: "wx" });
      await pipeline(nodeReadable, fileOut);

      const st = await stat(tempFilePath);
      if (!st.isFile() || st.size <= 0) {
        throw new R2AudioStoreError({
          code: "R2_DOWNLOAD_FAILED",
          message: `Downloaded R2 object ${objectKey} is empty`,
        });
      }

      let cleaned = false;
      return {
        filePath: tempFilePath,
        sizeBytes: st.size,
        cleanup: async () => {
          if (cleaned) return;
          cleaned = true;
          await rm(tempFilePath, { force: true }).catch(() => undefined);
        },
      };
    } catch (error) {
      await rm(tempFilePath, { force: true }).catch(() => undefined);
      if (error instanceof R2AudioStoreError) {
        throw error;
      }
      throw new R2AudioStoreError({
        code: "R2_DOWNLOAD_FAILED",
        message: `Failed downloading R2 object ${objectKey}: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    }
  }
}
