import { createHash, createHmac } from "node:crypto";

export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

export const MIN_SIGV4_PRESIGN_EXPIRES_SEC = 1;
export const MAX_SIGV4_PRESIGN_EXPIRES_SEC = 604_800; // 7 days (AWS S3/R2 SigV4 limit)

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function hmacSha256Hex(key: string | Buffer, data: string): string {
  return createHmac("sha256", key).update(data, "utf8").digest("hex");
}

/**
 * RFC 3986 percent-encoding required by AWS Signature Version 4:
 * leaves only `A-Z`, `a-z`, `0-9`, `-`, `_`, `.`, `~` unescaped and encodes all
 * other UTF-8 octets with uppercase `%XX`.
 */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function parseAsciiHexNibble(charCode: number): number {
  if (charCode >= 0x30 && charCode <= 0x39) {
    return charCode - 0x30;
  }
  if (charCode >= 0x41 && charCode <= 0x46) {
    return charCode - 0x41 + 10;
  }
  if (charCode >= 0x61 && charCode <= 0x66) {
    return charCode - 0x61 + 10;
  }
  return -1;
}

function isRfc3986UnreservedOctet(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  );
}

function formatNormalizedOctet(byte: number): string {
  if (isRfc3986UnreservedOctet(byte)) {
    return String.fromCharCode(byte);
  }
  return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
}

function normalizeCanonicalUriSegment(segment: string): string {
  if (segment.length === 0) {
    return "";
  }
  let out = "";
  let literalStart = 0;
  let i = 0;

  while (i < segment.length) {
    if (segment.charCodeAt(i) === 0x25 && i + 2 < segment.length) {
      const hi = parseAsciiHexNibble(segment.charCodeAt(i + 1));
      const lo = parseAsciiHexNibble(segment.charCodeAt(i + 2));
      if (hi !== -1 && lo !== -1) {
        if (i > literalStart) {
          const utf8Bytes = Buffer.from(segment.slice(literalStart, i), "utf8");
          for (let b = 0; b < utf8Bytes.length; b += 1) {
            out += formatNormalizedOctet(utf8Bytes[b]!);
          }
        }
        out += formatNormalizedOctet((hi << 4) | lo);
        i += 3;
        literalStart = i;
        continue;
      }
    }
    i += 1;
  }

  if (literalStart < segment.length) {
    const utf8Bytes = Buffer.from(segment.slice(literalStart), "utf8");
    for (let b = 0; b < utf8Bytes.length; b += 1) {
      out += formatNormalizedOctet(utf8Bytes[b]!);
    }
  }

  return out;
}

/**
 * S3 / Cloudflare R2 SigV4 canonical URI path encoding:
 * normalizes each `/` segment at the octet level (parsing `%[0-9A-Fa-f]{2}` directly
 * as raw octets and UTF-8 encoding remaining literal characters) per RFC 3986 while
 * preserving unreserved characters (`A-Za-z0-9-._~`) and `/` separators.
 */
export function encodeS3CanonicalUri(pathname: string): string {
  if (!pathname) {
    return "/";
  }
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return normalized.split("/").map(normalizeCanonicalUriSegment).join("/");
}

export function formatAmzTimestamps(now: Date): {
  readonly amzDate: string;
  readonly dateStamp: string;
} {
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Invalid Date provided to formatAmzTimestamps");
  }
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timePart = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timePart}Z`,
    dateStamp,
  };
}

export function buildCanonicalQueryString(
  params: ReadonlyArray<readonly [string, string]>,
): string {
  if (params.length === 0) {
    return "";
  }
  const encoded = params.map(
    ([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const,
  );
  encoded.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  return encoded.map(([k, v]) => `${k}=${v}`).join("&");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function deriveSigV4SigningKey(params: {
  readonly secretAccessKey: string;
  readonly dateStamp: string;
  readonly region: string;
  readonly service?: string;
}): Buffer {
  const service = params.service ?? "s3";
  const kDate = hmacSha256(
    `AWS4${params.secretAccessKey}`,
    params.dateStamp,
  );
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

export interface AwsSigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly service?: string;
  readonly sessionToken?: string;
}

export interface AwsSigV4HeaderSignInput {
  readonly method: "GET" | "HEAD" | "PUT" | "DELETE";
  readonly url: URL;
  readonly credentials: AwsSigV4Credentials;
  readonly now?: Date;
  readonly payloadHash?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface AwsSigV4SignedHeadersResult {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly amzDate: string;
  readonly credentialScope: string;
  readonly signedHeaders: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
}

export function signAwsSigV4Headers(
  input: AwsSigV4HeaderSignInput,
): AwsSigV4SignedHeadersResult {
  const service = input.credentials.service ?? "s3";
  const { amzDate, dateStamp } = formatAmzTimestamps(input.now ?? new Date());
  const payloadHash = input.payloadHash ?? EMPTY_PAYLOAD_SHA256;
  const credentialScope = `${dateStamp}/${input.credentials.region}/${service}/aws4_request`;

  const headerMap = new Map<string, string>();
  if (input.headers) {
    for (const [rawName, rawVal] of Object.entries(input.headers)) {
      headerMap.set(rawName.trim().toLowerCase(), normalizeHeaderValue(rawVal));
    }
  }
  headerMap.set("host", input.url.host);
  headerMap.set("x-amz-content-sha256", payloadHash);
  headerMap.set("x-amz-date", amzDate);
  const sessionToken = input.credentials.sessionToken?.trim();
  if (sessionToken) {
    headerMap.set("x-amz-security-token", normalizeHeaderValue(sessionToken));
  }

  const sortedNames = [...headerMap.keys()].sort();
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${headerMap.get(name)!}\n`)
    .join("");
  const signedHeaders = sortedNames.join(";");

  const queryEntries: Array<readonly [string, string]> = [];
  input.url.searchParams.forEach((value, key) => {
    queryEntries.push([key, value]);
  });
  const canonicalQuery = buildCanonicalQueryString(queryEntries);
  const canonicalUri = encodeS3CanonicalUri(input.url.pathname || "/");

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = deriveSigV4SigningKey({
    secretAccessKey: input.credentials.secretAccessKey,
    dateStamp,
    region: input.credentials.region,
    service,
  });
  const signature = hmacSha256Hex(signingKey, stringToSign);

  const outHeaders: Record<string, string> = {};
  for (const name of sortedNames) {
    if (name === "host") {
      // `fetch()` automatically sets the `Host` header from the target URL.
      continue;
    }
    outHeaders[name] = headerMap.get(name)!;
  }
  outHeaders.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const finalUrl = `${input.url.origin}${canonicalUri}${
    canonicalQuery.length > 0 ? `?${canonicalQuery}` : ""
  }`;

  return {
    url: finalUrl,
    headers: outHeaders,
    amzDate,
    credentialScope,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    signature,
  };
}

export interface AwsSigV4PresignInput {
  readonly method: "GET" | "HEAD";
  readonly url: URL;
  readonly credentials: AwsSigV4Credentials;
  readonly expiresSec: number;
  readonly now?: Date;
}

export interface AwsSigV4PresignedResult {
  readonly url: string;
  readonly amzDate: string;
  readonly expiresSec: number;
  readonly credentialScope: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
}

export function presignAwsSigV4Url(
  input: AwsSigV4PresignInput,
): AwsSigV4PresignedResult {
  if (
    !Number.isInteger(input.expiresSec) ||
    input.expiresSec < MIN_SIGV4_PRESIGN_EXPIRES_SEC ||
    input.expiresSec > MAX_SIGV4_PRESIGN_EXPIRES_SEC
  ) {
    throw new RangeError(
      `Invalid SigV4 presign expiresSec: ${String(input.expiresSec)} (expected integer in ${MIN_SIGV4_PRESIGN_EXPIRES_SEC}..${MAX_SIGV4_PRESIGN_EXPIRES_SEC})`,
    );
  }

  const service = input.credentials.service ?? "s3";
  const { amzDate, dateStamp } = formatAmzTimestamps(input.now ?? new Date());
  const credentialScope = `${dateStamp}/${input.credentials.region}/${service}/aws4_request`;

  const queryEntries: Array<readonly [string, string]> = [];
  input.url.searchParams.forEach((value, key) => {
    queryEntries.push([key, value]);
  });
  queryEntries.push(["X-Amz-Algorithm", "AWS4-HMAC-SHA256"]);
  queryEntries.push([
    "X-Amz-Credential",
    `${input.credentials.accessKeyId}/${credentialScope}`,
  ]);
  queryEntries.push(["X-Amz-Date", amzDate]);
  queryEntries.push(["X-Amz-Expires", String(input.expiresSec)]);
  const sessionToken = input.credentials.sessionToken?.trim();
  if (sessionToken) {
    queryEntries.push(["X-Amz-Security-Token", sessionToken]);
  }
  queryEntries.push(["X-Amz-SignedHeaders", "host"]);

  const canonicalQuery = buildCanonicalQueryString(queryEntries);
  const canonicalUri = encodeS3CanonicalUri(input.url.pathname || "/");
  const canonicalHeaders = `host:${input.url.host}\n`;
  const signedHeaders = "host";

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    UNSIGNED_PAYLOAD,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = deriveSigV4SigningKey({
    secretAccessKey: input.credentials.secretAccessKey,
    dateStamp,
    region: input.credentials.region,
    service,
  });
  const signature = hmacSha256Hex(signingKey, stringToSign);

  const presignedUrl =
    `${input.url.origin}${canonicalUri}?${canonicalQuery}` +
    `&X-Amz-Signature=${encodeRfc3986(signature)}`;

  return {
    url: presignedUrl,
    amzDate,
    expiresSec: input.expiresSec,
    credentialScope,
    canonicalRequest,
    stringToSign,
    signature,
  };
}
