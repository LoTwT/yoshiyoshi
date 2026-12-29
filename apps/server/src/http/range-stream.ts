import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

export type ByteRangeParseResult =
  | {
      readonly kind: "full";
    }
  | {
      readonly kind: "partial";
      readonly start: number;
      readonly end: number;
      readonly length: number;
    }
  | {
      readonly kind: "unsatisfiable";
    };

/**
 * Strictly parses an HTTP `Range` header (`bytes=...`) per RFC 9110 Section 14.1.2.
 * Supports single `start-end`, `start-`, and `-suffix` byte ranges; rejects malformed,
 * inverted, multi-range, non-`bytes` units, or out-of-bounds ranges as `unsatisfiable` (HTTP 416).
 */
export function parseHttpByteRange(
  rangeHeader: string | null | undefined,
  totalSize: number,
): ByteRangeParseResult {
  if (!rangeHeader || rangeHeader.trim().length === 0) {
    return { kind: "full" };
  }
  if (!Number.isInteger(totalSize) || totalSize <= 0) {
    return { kind: "unsatisfiable" };
  }

  const trimmed = rangeHeader.trim();
  const unitMatch = /^bytes=(.+)$/i.exec(trimmed);
  if (!unitMatch?.[1]) {
    return { kind: "unsatisfiable" };
  }

  const spec = unitMatch[1].trim();
  // Reject multi-part ranges to keep Content-Type strictly audio/mpeg (no multipart/byteranges)
  if (spec.includes(",")) {
    return { kind: "unsatisfiable" };
  }

  const explicitMatch = /^(\d+)-(\d+)$/.exec(spec);
  if (explicitMatch) {
    const start = Number(explicitMatch[1]);
    const end = Number(explicitMatch[2]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start > end ||
      start >= totalSize
    ) {
      return { kind: "unsatisfiable" };
    }
    const clampedEnd = Math.min(end, totalSize - 1);
    return {
      kind: "partial",
      start,
      end: clampedEnd,
      length: clampedEnd - start + 1,
    };
  }

  const openEndMatch = /^(\d+)-$/.exec(spec);
  if (openEndMatch) {
    const start = Number(openEndMatch[1]);
    if (!Number.isSafeInteger(start) || start >= totalSize) {
      return { kind: "unsatisfiable" };
    }
    const end = totalSize - 1;
    return {
      kind: "partial",
      start,
      end,
      length: end - start + 1,
    };
  }

  const suffixMatch = /^-(\d+)$/.exec(spec);
  if (suffixMatch) {
    const suffixLength = Number(suffixMatch[1]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, totalSize - suffixLength);
    const end = totalSize - 1;
    return {
      kind: "partial",
      start,
      end,
      length: end - start + 1,
    };
  }

  return { kind: "unsatisfiable" };
}

function inferAudioContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".m4a" || ext === ".mp4") {
    return "audio/mp4";
  }
  return "audio/mpeg";
}

function buildAudioEtag(sizeBytes: number, mtimeMs: number): string {
  return `"${sizeBytes.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

function isIfRangeSatisfied(
  ifRangeHeader: string | null | undefined,
  etag: string,
  mtimeMs: number,
): boolean {
  if (!ifRangeHeader || ifRangeHeader.trim().length === 0) {
    return true;
  }
  const trimmed = ifRangeHeader.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("W/")) {
    return trimmed === etag;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) {
    return false;
  }
  const fileSecMs = Math.floor(mtimeMs / 1_000) * 1_000;
  return fileSecMs <= parsedDate;
}

function createFileSliceStream(
  filePath: string,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  return Readable.toWeb(
    createReadStream(filePath, { start, end }),
  ) as ReadableStream<Uint8Array>;
}

export interface ServeAudioHeadMetadataOptions {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly rangeHeader?: string | null;
  readonly ifRangeHeader?: string | null;
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly contentDisposition?: string;
}

export function serveAudioHeadFromMetadata(
  options: ServeAudioHeadMetadataOptions,
): Response {
  const totalSize = options.sizeBytes;
  const etag = buildAudioEtag(totalSize, options.mtimeMs);
  const contentType = options.contentType ?? "audio/mpeg";

  const headers = new Headers();
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Type", contentType);
  headers.set("ETag", etag);
  headers.set("Last-Modified", new Date(options.mtimeMs).toUTCString());
  if (options.cacheControl) {
    headers.set("Cache-Control", options.cacheControl);
  }
  if (options.contentDisposition) {
    headers.set("Content-Disposition", options.contentDisposition);
  }

  const effectiveRangeHeader = isIfRangeSatisfied(
    options.ifRangeHeader,
    etag,
    options.mtimeMs,
  )
    ? options.rangeHeader
    : null;

  const parsedRange = parseHttpByteRange(effectiveRangeHeader, totalSize);

  if (parsedRange.kind === "unsatisfiable") {
    const errHeaders = new Headers();
    errHeaders.set("Accept-Ranges", "bytes");
    errHeaders.set("Content-Range", `bytes */${totalSize}`);
    errHeaders.set("Content-Length", "0");
    return new Response(null, {
      status: 416,
      headers: errHeaders,
    });
  }

  if (parsedRange.kind === "partial") {
    headers.set(
      "Content-Range",
      `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
    );
    headers.set("Content-Length", String(parsedRange.length));
    return new Response(null, {
      status: 206,
      headers,
    });
  }

  headers.set("Content-Length", String(totalSize));
  return new Response(null, {
    status: 200,
    headers,
  });
}

export interface ServeAudioRangeOptions {
  readonly method: string;
  readonly filePath: string;
  readonly rangeHeader?: string | null;
  readonly ifRangeHeader?: string | null;
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly contentDisposition?: string;
}

export async function serveAudioFileWithRange(
  options: ServeAudioRangeOptions,
): Promise<Response | null> {
  const st = await stat(options.filePath).catch(() => null);
  if (st === null || !st.isFile() || st.size <= 0) {
    return null;
  }

  const totalSize = st.size;
  const etag = buildAudioEtag(totalSize, st.mtimeMs);
  const contentType =
    options.contentType ?? inferAudioContentType(options.filePath);
  const isHead = options.method.toUpperCase() === "HEAD";

  const headers = new Headers();
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Type", contentType);
  headers.set("ETag", etag);
  headers.set("Last-Modified", new Date(st.mtimeMs).toUTCString());
  if (options.cacheControl) {
    headers.set("Cache-Control", options.cacheControl);
  }
  if (options.contentDisposition) {
    headers.set("Content-Disposition", options.contentDisposition);
  }

  const effectiveRangeHeader = isIfRangeSatisfied(
    options.ifRangeHeader,
    etag,
    st.mtimeMs,
  )
    ? options.rangeHeader
    : null;

  const parsedRange = parseHttpByteRange(effectiveRangeHeader, totalSize);

  if (parsedRange.kind === "unsatisfiable") {
    const errHeaders = new Headers();
    errHeaders.set("Accept-Ranges", "bytes");
    errHeaders.set("Content-Range", `bytes */${totalSize}`);
    errHeaders.set("Content-Length", "0");
    return new Response(null, {
      status: 416,
      headers: errHeaders,
    });
  }

  if (parsedRange.kind === "partial") {
    headers.set(
      "Content-Range",
      `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
    );
    headers.set("Content-Length", String(parsedRange.length));
    if (isHead) {
      return new Response(null, {
        status: 206,
        headers,
      });
    }
    const bodyStream = createFileSliceStream(
      options.filePath,
      parsedRange.start,
      parsedRange.end,
    );
    return new Response(bodyStream, {
      status: 206,
      headers,
    });
  }

  headers.set("Content-Length", String(totalSize));
  if (isHead) {
    return new Response(null, {
      status: 200,
      headers,
    });
  }
  const bodyStream = createFileSliceStream(
    options.filePath,
    0,
    totalSize - 1,
  );
  return new Response(bodyStream, {
    status: 200,
    headers,
  });
}
