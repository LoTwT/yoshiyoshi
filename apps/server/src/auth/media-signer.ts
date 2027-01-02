import { createHmac, timingSafeEqual } from "node:crypto";
import type { AmbientId, DurationTier, GainStep } from "@yoshiyoshi/shared";

export const MIN_SIGNING_SECRET_CHARS = 32;
export const MIN_MEDIA_SIGNATURE_TTL_SEC = 7200;
export const MAX_SLEEP_TIMER_SEC = 3600;
export const MEDIA_SIGNATURE_BUFFER_SEC = 600;

const EXP_QUERY_PATTERN = /^\d{1,12}$/;
const SHA256_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function computeMediaSignatureTtlSec(
  durationSec: number | null | undefined,
  fallbackDurationTargetMin: DurationTier = 3,
): number {
  const effectiveDurationSec =
    typeof durationSec === "number" &&
    Number.isFinite(durationSec) &&
    durationSec > 0
      ? durationSec
      : fallbackDurationTargetMin * 60;

  return Math.max(
    MIN_MEDIA_SIGNATURE_TTL_SEC,
    Math.ceil(effectiveDurationSec) +
      MAX_SLEEP_TIMER_SEC +
      MEDIA_SIGNATURE_BUFFER_SEC,
  );
}

export interface SignAudioUrlParams {
  readonly episodeId: string;
  readonly audioKey: string;
  readonly durationSec: number | null;
  readonly durationTargetMin?: DurationTier;
  readonly version?: string;
  readonly nowMs?: number;
  readonly ttlSecOverride?: number;
}

export interface VerifyAudioSignatureParams {
  readonly episodeId: string;
  readonly audioKey: string;
  readonly rawExp: string | undefined;
  readonly rawSig: string | undefined;
  readonly nowMs?: number;
}

export interface SignMixUrlParams {
  readonly episodeId: string;
  readonly audioKey: string;
  readonly ambient: AmbientId;
  readonly gainStep: GainStep;
  readonly download: 0 | 1;
  readonly durationSec: number | null;
  readonly durationTargetMin?: DurationTier;
  readonly version?: string;
  readonly nowMs?: number;
  readonly ttlSecOverride?: number;
}

export interface VerifyMixSignatureParams {
  readonly episodeId: string;
  readonly audioKey: string;
  readonly ambient: AmbientId;
  readonly gainStep: GainStep;
  readonly download: 0 | 1;
  readonly rawExp: string | undefined;
  readonly rawSig: string | undefined;
  readonly nowMs?: number;
}

export interface SignVoiceSampleUrlParams {
  readonly voiceId: string;
  readonly sampleAudioKey: string;
  readonly durationSec?: number | null;
  readonly nowMs?: number;
  readonly ttlSecOverride?: number;
}

export interface VerifyVoiceSampleSignatureParams {
  readonly voiceId: string;
  readonly sampleAudioKey: string;
  readonly rawExp: string | undefined;
  readonly rawSig: string | undefined;
  readonly nowMs?: number;
}

export interface SignedMediaUrlResult {
  readonly url: string;
  readonly exp: number;
  readonly expiresAt: string;
}

function buildAudioCanonicalPayload(
  episodeId: string,
  audioKey: string,
  exp: number,
): string {
  return JSON.stringify(["v1", "audio", episodeId, audioKey, exp]);
}

function buildMixCanonicalPayload(
  episodeId: string,
  audioKey: string,
  ambient: AmbientId,
  gainStep: GainStep,
  download: 0 | 1,
  exp: number,
): string {
  return JSON.stringify([
    "v1",
    "mix",
    episodeId,
    audioKey,
    ambient,
    gainStep,
    download,
    exp,
  ]);
}

function buildVoiceSampleCanonicalPayload(
  voiceId: string,
  sampleAudioKey: string,
  exp: number,
): string {
  return JSON.stringify(["v1", "voice_sample", voiceId, sampleAudioKey, exp]);
}

export class MediaUrlSigner {
  private readonly secretKey: Buffer;
  private readonly now: () => number;

  constructor(options: {
    readonly secret: string;
    readonly now?: () => number;
  }) {
    if (options.secret.length < MIN_SIGNING_SECRET_CHARS) {
      throw new RangeError(
        `MediaUrlSigner secret must be at least ${MIN_SIGNING_SECRET_CHARS} characters`,
      );
    }
    this.secretKey = Buffer.from(options.secret, "utf8");
    this.now = options.now ?? (() => Date.now());
  }

  private computeMac(canonicalPayload: string): Buffer {
    return createHmac("sha256", this.secretKey)
      .update(canonicalPayload, "utf8")
      .digest();
  }

  private verifyPayloadSignature(
    buildPayload: (exp: number) => string,
    rawExp: string | undefined,
    rawSig: string | undefined,
    nowMs: number,
  ): boolean {
    if (
      typeof rawExp !== "string" ||
      typeof rawSig !== "string" ||
      !EXP_QUERY_PATTERN.test(rawExp) ||
      !SHA256_BASE64URL_PATTERN.test(rawSig)
    ) {
      return false;
    }

    const exp = Number(rawExp);
    if (!Number.isSafeInteger(exp) || exp <= 0) {
      return false;
    }

    const providedMac = Buffer.from(rawSig, "base64url");
    if (
      providedMac.byteLength !== 32 ||
      providedMac.toString("base64url") !== rawSig
    ) {
      return false;
    }

    const expectedMac = this.computeMac(buildPayload(exp));
    const macValid = timingSafeEqual(providedMac, expectedMac);
    const nowSec = Math.floor(nowMs / 1000);
    return macValid && nowSec < exp;
  }

  signAudioUrl(params: SignAudioUrlParams): SignedMediaUrlResult {
    const nowMs = params.nowMs ?? this.now();
    const ttlSec =
      params.ttlSecOverride ??
      computeMediaSignatureTtlSec(
        params.durationSec,
        params.durationTargetMin ?? 3,
      );
    const exp = Math.floor(nowMs / 1000) + ttlSec;
    const payload = buildAudioCanonicalPayload(
      params.episodeId,
      params.audioKey,
      exp,
    );
    const sig = this.computeMac(payload).toString("base64url");
    const query = new URLSearchParams({
      exp: String(exp),
      sig,
    });
    if (params.version && params.version.trim().length > 0) {
      query.set("v", params.version.trim());
    }
    return {
      url: `/api/audio/${encodeURIComponent(params.episodeId)}?${query.toString()}`,
      exp,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyAudioSignature(params: VerifyAudioSignatureParams): boolean {
    const nowMs = params.nowMs ?? this.now();
    return this.verifyPayloadSignature(
      (exp) =>
        buildAudioCanonicalPayload(params.episodeId, params.audioKey, exp),
      params.rawExp,
      params.rawSig,
      nowMs,
    );
  }

  signMixUrl(params: SignMixUrlParams): SignedMediaUrlResult {
    const nowMs = params.nowMs ?? this.now();
    const ttlSec =
      params.ttlSecOverride ??
      computeMediaSignatureTtlSec(
        params.durationSec,
        params.durationTargetMin ?? 3,
      );
    const exp = Math.floor(nowMs / 1000) + ttlSec;
    const payload = buildMixCanonicalPayload(
      params.episodeId,
      params.audioKey,
      params.ambient,
      params.gainStep,
      params.download,
      exp,
    );
    const sig = this.computeMac(payload).toString("base64url");
    const query = new URLSearchParams({
      ambient: params.ambient,
      gainStep: String(params.gainStep),
      download: String(params.download),
      exp: String(exp),
      sig,
    });
    if (params.version && params.version.trim().length > 0) {
      query.set("v", params.version.trim());
    }
    return {
      url: `/api/episodes/${encodeURIComponent(params.episodeId)}/mix?${query.toString()}`,
      exp,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyMixSignature(params: VerifyMixSignatureParams): boolean {
    const nowMs = params.nowMs ?? this.now();
    return this.verifyPayloadSignature(
      (exp) =>
        buildMixCanonicalPayload(
          params.episodeId,
          params.audioKey,
          params.ambient,
          params.gainStep,
          params.download,
          exp,
        ),
      params.rawExp,
      params.rawSig,
      nowMs,
    );
  }

  signVoiceSampleUrl(params: SignVoiceSampleUrlParams): SignedMediaUrlResult {
    const nowMs = params.nowMs ?? this.now();
    const ttlSec =
      params.ttlSecOverride ??
      computeMediaSignatureTtlSec(params.durationSec, 1);
    const exp = Math.floor(nowMs / 1000) + ttlSec;
    const payload = buildVoiceSampleCanonicalPayload(
      params.voiceId,
      params.sampleAudioKey,
      exp,
    );
    const sig = this.computeMac(payload).toString("base64url");
    const query = new URLSearchParams({
      exp: String(exp),
      sig,
    });
    return {
      url: `/api/voices/${encodeURIComponent(params.voiceId)}/sample?${query.toString()}`,
      exp,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyVoiceSampleSignature(
    params: VerifyVoiceSampleSignatureParams,
  ): boolean {
    const nowMs = params.nowMs ?? this.now();
    return this.verifyPayloadSignature(
      (exp) =>
        buildVoiceSampleCanonicalPayload(
          params.voiceId,
          params.sampleAudioKey,
          exp,
        ),
      params.rawExp,
      params.rawSig,
      nowMs,
    );
  }
}
