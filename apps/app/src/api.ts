import {
  BYOK_API_KEY_HEADER,
  isAmbientId,
  isAmbientTrackId,
  isAnyVoiceId,
  isAuthMeResponse,
  isCreateCustomVoiceResponse,
  isDurationTier,
  isEpisodeStatus,
  isEpisodeVisibility,
  isGainStep,
  isHealthResponse,
  isListCustomVoicesResponse,
  isMixUrlResponse,
  isPresetId,
  isPresetsResponse,
  isRegenerateSegmentResponse,
  isTriggerCue,
  isTriggerIntensity,
  validateCreateCustomVoiceRequest,
  validateCreateEpisodeRequest,
  validatePatchEpisodeRequest,
  validateRegenerateSegmentRequest,
  type AmbientTrackId,
  type AuthMeResponse,
  type CreateCustomVoiceRequest,
  type CreateCustomVoiceResponse,
  type CreateEpisodeRequest,
  type CustomVoiceSummary,
  type DurationTier,
  type EpisodeDetail,
  type EpisodeStatus,
  type EpisodeSummary,
  type HealthResponse,
  type ListCustomVoicesResponse,
  type ListEpisodesResponse,
  type MixEpisodeQuery,
  type MixUrlResponse,
  type PatchEpisodeRequest,
  type PresetsResponse,
  type RegenerateSegmentRequest,
  type RegenerateSegmentResponse,
  type ScriptSegment,
  type TriggerIntensity,
} from "@yoshiyoshi/shared";
import {
  BUILD_API_BASE_URL,
  DEV_LOOPBACK_AUDIO_HOSTS,
  IS_PRODUCTION_BUILD,
} from "./build-config";

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function resolveDefaultApiBaseUrl(
  buildBaseUrl: string = BUILD_API_BASE_URL,
): string {
  return trimTrailingSlash(buildBaseUrl.trim());
}

/**
 * Build-time default server address (`""` for same-origin Web packages,
 * `"https://..."` for cross-origin / native packages, or `http://127.0.0.1:8787` in dev).
 */
export const DEFAULT_API_BASE_URL: string = resolveDefaultApiBaseUrl();

export { IS_PRODUCTION_BUILD };

export function resolveRuntimeApiBaseUrl(): string {
  const runtimeOverride = (
    globalThis as { readonly __YOSHI_API_BASE_URL__?: unknown }
  ).__YOSHI_API_BASE_URL__;
  if (typeof runtimeOverride === "string") {
    return trimTrailingSlash(runtimeOverride.trim());
  }
  return DEFAULT_API_BASE_URL;
}

function parseHttpOriginCandidate(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimTrailingSlash(parsed.origin);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Extracts the real page HTTP(S) origin across standard browsers and NSH 0.10.1's
 * isolated `about:blank` realm iframe (where `location.origin === "null"`, while
 * `globalThis.origin` and `document.baseURI` carry the hosting site's origin).
 */
export function readBrowserHttpOrigin(): string | null {
  const g = globalThis as {
    readonly location?: {
      readonly origin?: unknown;
      readonly href?: unknown;
    };
    readonly origin?: unknown;
    readonly document?: {
      readonly baseURI?: unknown;
    };
  };

  const fromLocationOrigin = parseHttpOriginCandidate(g.location?.origin);
  if (fromLocationOrigin !== null) {
    return fromLocationOrigin;
  }

  const fromGlobalOrigin = parseHttpOriginCandidate(g.origin);
  if (fromGlobalOrigin !== null) {
    return fromGlobalOrigin;
  }

  const fromBaseUri = parseHttpOriginCandidate(g.document?.baseURI);
  if (fromBaseUri !== null) {
    return fromBaseUri;
  }

  return parseHttpOriginCandidate(g.location?.href);
}

/**
 * Converts a same-origin relative path (`/api/...`) into an explicit `http(s)://` URL
 * when `window.location.origin` is present so `openUrl()` satisfies `openUrl.schemes: ["https"]`.
 */
export function resolveExternalOpenUrl(url: string): string {
  const trimmed = url.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const browserOrigin = readBrowserHttpOrigin();
    if (browserOrigin !== null) {
      return `${browserOrigin}${trimmed}`;
    }
  }
  return trimmed;
}

const ALLOWED_DEV_AUDIO_HOSTS = new Set(DEV_LOOPBACK_AUDIO_HOSTS);

export const DURATION_WAIT_HINTS: Readonly<
  Record<DurationTier, { readonly shortJa: string; readonly detailJa: string }>
> = {
  1: {
    shortJa: "約15–30秒",
    detailJa: "1分枠 · 生成目安 約15〜30秒",
  },
  3: {
    shortJa: "約1–2分",
    detailJa: "3分枠 · 生成目安 約1〜2分",
  },
  5: {
    shortJa: "約2–3分",
    detailJa: "5分枠 · 生成目安 約2〜3分",
  },
  10: {
    shortJa: "約4–6分",
    detailJa: "10分枠 · 生成目安 約4〜6分",
  },
};

export type ApiClientErrorKind = "offline" | "http" | "contract" | "validation";

export class YoshiApiError extends Error {
  readonly kind: ApiClientErrorKind;
  readonly status: number | null;
  readonly code: string | null;

  constructor(options: {
    kind: ApiClientErrorKind;
    message: string;
    status?: number | null;
    code?: string | null;
  }) {
    super(options.message);
    this.name = "YoshiApiError";
    this.kind = options.kind;
    this.status = options.status ?? null;
    this.code = options.code ?? null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Resolves a relative server path (`/api/...`) or host-verified media URL
 * against `baseUrl` (supporting same-origin `baseUrl === ""`), explicitly
 * rejecting protocol-relative `//...` URLs.
 */
export function resolveServerMediaUrl(
  rawUrl: string,
  baseUrl: string = DEFAULT_API_BASE_URL,
): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//")) {
    return null;
  }
  const normalizedBase = trimTrailingSlash(baseUrl.trim());
  if (trimmed.startsWith("/")) {
    return `${normalizedBase}${trimmed}`;
  }
  const effectiveOrigin = normalizedBase || readBrowserHttpOrigin();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (effectiveOrigin) {
      const baseParsed = new URL(effectiveOrigin);
      if (parsed.origin === baseParsed.origin) {
        if (normalizedBase === "") {
          const relPath = parsed.pathname || "/";
          if (relPath.startsWith("//")) {
            return null;
          }
          return `${relPath}${parsed.search}`;
        }
        return parsed.toString();
      }
    }
    if (!IS_PRODUCTION_BUILD && ALLOWED_DEV_AUDIO_HOSTS.has(parsed.hostname)) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Accepts locked `EpisodeStatus` values from `@yoshiyoshi/shared`
 * (`queued | planning | synthesizing | mastering | ready | failed`) and
 * defensively normalizes `"scripting"` -> `"planning"` if returned by any mock/server.
 */
export function normalizeEpisodeStatus(value: unknown): EpisodeStatus | null {
  if (isEpisodeStatus(value)) {
    return value;
  }
  if (value === "scripting") {
    return "planning";
  }
  return null;
}

export function isScriptSegment(value: unknown): value is ScriptSegment {
  if (!isRecord(value)) return false;
  if (!isFiniteNumber(value.index) || value.index < 0) return false;
  if (typeof value.text !== "string") return false;
  if (!isFiniteNumber(value.pauseAfterMs) || value.pauseAfterMs < 0) return false;
  if (!isFiniteNumber(value.panStart)) return false;
  if (!isFiniteNumber(value.panEnd)) return false;
  if (
    value.triggers !== undefined &&
    (!Array.isArray(value.triggers) ||
      !value.triggers.every((cue) => isTriggerCue(cue)))
  ) {
    return false;
  }
  return true;
}

export function parseEpisodeSummary(value: unknown): EpisodeSummary | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id)) return null;
  if (!isEpisodeVisibility(value.visibility)) return null;
  if (typeof value.title !== "string") return null;
  if (!isPresetId(value.presetId)) return null;
  if (!isAnyVoiceId(value.voice)) return null;
  if (
    value.voiceDisplayName !== undefined &&
    !isNonEmptyString(value.voiceDisplayName)
  ) {
    return null;
  }
  if (!isDurationTier(value.durationTargetMin)) return null;
  if (
    value.durationActualSec !== null &&
    (!isFiniteNumber(value.durationActualSec) || value.durationActualSec < 0)
  ) {
    return null;
  }
  if (
    value.triggerIntensity !== undefined &&
    !isTriggerIntensity(value.triggerIntensity)
  ) {
    return null;
  }
  const status = normalizeEpisodeStatus(value.status);
  if (status === null) return null;
  if (!isFiniteNumber(value.progressDone) || value.progressDone < 0) return null;
  if (!isFiniteNumber(value.progressTotal) || value.progressTotal < 0) return null;
  if (value.errorCode !== null && typeof value.errorCode !== "string") return null;
  if (value.audioUrl !== null && typeof value.audioUrl !== "string") return null;
  if (value.isFavorite !== undefined && typeof value.isFavorite !== "boolean") {
    return null;
  }
  if (typeof value.createdAt !== "string") return null;
  if (value.expiresAt !== null && typeof value.expiresAt !== "string") return null;

  return {
    id: value.id.trim(),
    visibility: value.visibility,
    title: value.title.trim() || "おやすみのささやき",
    presetId: value.presetId,
    voice: value.voice,
    ...(isNonEmptyString(value.voiceDisplayName)
      ? { voiceDisplayName: value.voiceDisplayName.trim() }
      : {}),
    durationTargetMin: value.durationTargetMin,
    durationActualSec: value.durationActualSec,
    ...(value.triggerIntensity !== undefined
      ? { triggerIntensity: value.triggerIntensity }
      : {}),
    status,
    progressDone: value.progressDone,
    progressTotal: value.progressTotal,
    errorCode: value.errorCode,
    audioUrl: value.audioUrl,
    ...(value.isFavorite !== undefined ? { isFavorite: value.isFavorite } : {}),
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
  };
}

export function parseEpisodeDetail(value: unknown): EpisodeDetail | null {
  const candidate =
    isRecord(value) && isRecord(value.episode) ? value.episode : value;
  const summary = parseEpisodeSummary(candidate);
  if (!summary || !isRecord(candidate)) return null;

  let segments: readonly ScriptSegment[] | null = null;
  if (candidate.segments !== null && candidate.segments !== undefined) {
    if (
      !Array.isArray(candidate.segments) ||
      !candidate.segments.every((seg) => isScriptSegment(seg))
    ) {
      return null;
    }
    segments = candidate.segments;
  }

  if (
    candidate.canRegenerateSegments !== undefined &&
    typeof candidate.canRegenerateSegments !== "boolean"
  ) {
    return null;
  }

  return {
    ...summary,
    segments,
    ...(candidate.canRegenerateSegments !== undefined
      ? { canRegenerateSegments: candidate.canRegenerateSegments }
      : {}),
  };
}

export function parseCreateEpisodeResponse(
  value: unknown,
): EpisodeSummary | null {
  if (isRecord(value) && isRecord(value.episode)) {
    return parseEpisodeSummary(value.episode);
  }
  return parseEpisodeSummary(value);
}

export function parseListEpisodesResponse(
  value: unknown,
): ListEpisodesResponse | null {
  if (!isRecord(value) || !Array.isArray(value.episodes)) {
    return null;
  }
  const episodes: EpisodeSummary[] = [];
  for (let i = 0; i < value.episodes.length; i += 1) {
    const parsed = parseEpisodeSummary(value.episodes[i]);
    if (!parsed) {
      return null;
    }
    episodes.push(parsed);
  }
  return { episodes };
}

export function buildVoiceAudioUrl(
  episodeOrId: Pick<EpisodeSummary, "id" | "audioUrl"> | string,
  baseUrl: string = DEFAULT_API_BASE_URL,
): string {
  const normalizedBase = trimTrailingSlash(baseUrl);
  if (typeof episodeOrId === "string") {
    return `${normalizedBase}/api/audio/${encodeURIComponent(episodeOrId.trim())}`;
  }

  const rawAudioUrl = episodeOrId.audioUrl?.trim();
  if (rawAudioUrl) {
    const resolved = resolveServerMediaUrl(rawAudioUrl, normalizedBase);
    if (resolved !== null) {
      return resolved;
    }
  }

  return `${normalizedBase}/api/audio/${encodeURIComponent(episodeOrId.id.trim())}`;
}

export function buildVoiceSampleAudioUrl(
  voice: Pick<CustomVoiceSummary, "id" | "sampleUrl">,
  baseUrl: string = DEFAULT_API_BASE_URL,
): string {
  const normalizedBase = trimTrailingSlash(baseUrl);
  const rawSampleUrl = voice.sampleUrl.trim();
  if (rawSampleUrl) {
    const resolved = resolveServerMediaUrl(rawSampleUrl, normalizedBase);
    if (resolved !== null) {
      return resolved;
    }
  }
  return `${normalizedBase}/api/voices/${encodeURIComponent(voice.id.trim())}/sample`;
}

export function buildAmbientAudioUrl(
  ambientId: AmbientTrackId,
  baseUrl: string = DEFAULT_API_BASE_URL,
): string {
  if (!isAmbientTrackId(ambientId)) {
    throw new RangeError(`Invalid ambient track id: ${String(ambientId)}`);
  }
  return `${trimTrailingSlash(baseUrl)}/api/ambient/${encodeURIComponent(ambientId)}`;
}

export function buildMixEpisodeUrl(
  episodeId: string,
  query: MixEpisodeQuery,
  baseUrl: string = DEFAULT_API_BASE_URL,
): string {
  const cleanId = episodeId.trim();
  if (!cleanId) {
    throw new RangeError("episodeId must not be empty");
  }
  if (!isAmbientId(query.ambient)) {
    throw new RangeError(`Invalid ambient id: ${String(query.ambient)}`);
  }
  if (!isGainStep(query.gainStep)) {
    throw new RangeError(`Invalid gainStep: ${String(query.gainStep)}`);
  }
  const downloadFlag = query.download === 1 ? 1 : 0;
  const params = new URLSearchParams({
    ambient: query.ambient,
    gainStep: String(query.gainStep),
    download: String(downloadFlag),
  });
  return `${trimTrailingSlash(baseUrl)}/api/episodes/${encodeURIComponent(cleanId)}/mix?${params.toString()}`;
}

function buildAuthHeaders(devToken?: string): Record<string, string> {
  const clean = devToken?.trim();
  if (!clean) return {};
  return {
    Authorization: `Bearer ${clean}`,
  };
}

function buildByokHeaders(byokApiKey?: string): Record<string, string> {
  const clean = byokApiKey?.trim();
  if (!clean) return {};
  return {
    [BYOK_API_KEY_HEADER]: clean,
  };
}

async function parseErrorResponse(response: Response): Promise<YoshiApiError> {
  let code: string | null = null;
  let message = `HTTP ${response.status}`;
  try {
    const payload: unknown = await response.json();
    if (isRecord(payload) && isRecord(payload.error)) {
      if (typeof payload.error.code === "string") {
        code = payload.error.code;
      }
      if (isNonEmptyString(payload.error.message)) {
        message = payload.error.message.trim();
      }
    }
  } catch {
    // Non-JSON error body; keep HTTP status fallback.
  }
  return new YoshiApiError({
    kind: "http",
    status: response.status,
    code,
    message,
  });
}

export interface YoshiApiClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly getDevToken?: () => string;
}

export interface YoshiApiClient {
  readonly baseUrl: string;
  getHealth(signal?: AbortSignal): Promise<HealthResponse>;
  getPresets(signal?: AbortSignal): Promise<PresetsResponse>;
  getMe(options?: {
    readonly devToken?: string;
    readonly signal?: AbortSignal;
  }): Promise<AuthMeResponse>;
  listEpisodes(signal?: AbortSignal): Promise<ListEpisodesResponse>;
  createEpisode(
    input: CreateEpisodeRequest,
    options?: {
      readonly devToken?: string;
      readonly byokApiKey?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<EpisodeSummary>;
  getEpisode(id: string, signal?: AbortSignal): Promise<EpisodeDetail>;
  patchEpisode(
    id: string,
    input: PatchEpisodeRequest,
    options?: { readonly devToken?: string; readonly signal?: AbortSignal },
  ): Promise<EpisodeSummary>;
  getMixUrl(
    id: string,
    query: MixEpisodeQuery,
    options?: { readonly devToken?: string; readonly signal?: AbortSignal },
  ): Promise<MixUrlResponse>;
  deleteEpisode(
    id: string,
    options?: { readonly devToken?: string; readonly signal?: AbortSignal },
  ): Promise<void>;
  regenerateSegment(
    id: string,
    index: number,
    input: RegenerateSegmentRequest,
    options?: {
      readonly devToken?: string;
      readonly byokApiKey?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<RegenerateSegmentResponse>;
  listCustomVoices(options?: {
    readonly devToken?: string;
    readonly signal?: AbortSignal;
  }): Promise<ListCustomVoicesResponse>;
  createCustomVoice(
    input: CreateCustomVoiceRequest,
    options?: { readonly devToken?: string; readonly signal?: AbortSignal },
  ): Promise<CreateCustomVoiceResponse>;
  deleteCustomVoice(
    id: string,
    options?: { readonly devToken?: string; readonly signal?: AbortSignal },
  ): Promise<void>;
}

export function createApiClient(
  options: YoshiApiClientOptions = {},
): YoshiApiClient {
  const baseUrl = trimTrailingSlash(options.baseUrl ?? DEFAULT_API_BASE_URL);
  const fetchImpl = options.fetchImpl ?? fetch;

  const requestJson = async (
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, init);
    } catch (err) {
      throw new YoshiApiError({
        kind: "offline",
        message:
          err instanceof Error && err.message
            ? err.message
            : "サーバーに接続できませんでした",
      });
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    if (response.status === 204) {
      return null;
    }

    try {
      return await response.json();
    } catch {
      throw new YoshiApiError({
        kind: "contract",
        status: response.status,
        message: "サーバー応答の JSON 解析に失敗しました",
      });
    }
  };

  return {
    baseUrl,

    async getHealth(signal?: AbortSignal): Promise<HealthResponse> {
      const payload = await requestJson("/api/health", {
        method: "GET",
        ...(signal ? { signal } : {}),
      });
      if (!isHealthResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "ヘルスチェック応答が契約と一致しません",
        });
      }
      return payload;
    },

    async getPresets(signal?: AbortSignal): Promise<PresetsResponse> {
      const payload = await requestJson("/api/presets", {
        method: "GET",
        ...(signal ? { signal } : {}),
      });
      if (!isPresetsResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "プリセット応答が契約と一致しません",
        });
      }
      return payload;
    },

    async getMe(reqOptions?: {
      readonly devToken?: string;
      readonly signal?: AbortSignal;
    }): Promise<AuthMeResponse> {
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      const payload = await requestJson("/api/me", {
        method: "GET",
        ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
        ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
      });
      if (!isAuthMeResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "認証・利用枠情報の形式が不正です",
        });
      }
      return payload;
    },

    async listEpisodes(signal?: AbortSignal): Promise<ListEpisodesResponse> {
      const token = options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      const payload = await requestJson("/api/episodes", {
        method: "GET",
        ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
        ...(signal ? { signal } : {}),
      });
      const parsed = parseListEpisodesResponse(payload);
      if (!parsed) {
        throw new YoshiApiError({
          kind: "contract",
          message: "エピソード一覧の形式が不正です",
        });
      }
      return parsed;
    },

    async createEpisode(
      input: CreateEpisodeRequest,
      reqOptions?: {
        readonly devToken?: string;
        readonly byokApiKey?: string;
        readonly signal?: AbortSignal;
      },
    ): Promise<EpisodeSummary> {
      const validated = validateCreateEpisodeRequest(input);
      if (!validated.ok) {
        throw new YoshiApiError({
          kind: "validation",
          message: validated.error,
        });
      }
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const payload = await requestJson("/api/episodes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...buildAuthHeaders(token),
          ...buildByokHeaders(reqOptions?.byokApiKey),
        },
        body: JSON.stringify(validated.value),
        ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
      });
      const parsed = parseCreateEpisodeResponse(payload);
      if (!parsed) {
        throw new YoshiApiError({
          kind: "contract",
          message: "エピソード作成応答の形式が不正です",
        });
      }
      return parsed;
    },

    async getEpisode(id: string, signal?: AbortSignal): Promise<EpisodeDetail> {
      const cleanId = id.trim();
      if (!cleanId) {
        throw new YoshiApiError({
          kind: "validation",
          message: "episodeId is required",
        });
      }
      const token = options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      const payload = await requestJson(
        `/api/episodes/${encodeURIComponent(cleanId)}`,
        {
          method: "GET",
          ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
          ...(signal ? { signal } : {}),
        },
      );
      const parsed = parseEpisodeDetail(payload);
      if (!parsed) {
        throw new YoshiApiError({
          kind: "contract",
          message: "エピソード詳細の形式が不正です",
        });
      }
      return parsed;
    },

    async patchEpisode(
      id: string,
      input: PatchEpisodeRequest,
      reqOptions?: { readonly devToken?: string; readonly signal?: AbortSignal },
    ): Promise<EpisodeSummary> {
      const cleanId = id.trim();
      if (!cleanId) {
        throw new YoshiApiError({
          kind: "validation",
          message: "episodeId is required",
        });
      }
      const validated = validatePatchEpisodeRequest(input);
      if (!validated.ok) {
        throw new YoshiApiError({
          kind: "validation",
          message: validated.error,
        });
      }
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const payload = await requestJson(
        `/api/episodes/${encodeURIComponent(cleanId)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...buildAuthHeaders(token),
          },
          body: JSON.stringify(validated.value),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
      );
      const parsed = parseCreateEpisodeResponse(payload);
      if (!parsed) {
        throw new YoshiApiError({
          kind: "contract",
          message: "エピソード更新応答の形式が不正です",
        });
      }
      return parsed;
    },

    async getMixUrl(
      id: string,
      query: MixEpisodeQuery,
      reqOptions?: { readonly devToken?: string; readonly signal?: AbortSignal },
    ): Promise<MixUrlResponse> {
      const cleanId = id.trim();
      if (!cleanId) {
        throw new YoshiApiError({
          kind: "validation",
          message: "episodeId is required",
        });
      }
      if (!isAmbientId(query.ambient)) {
        throw new YoshiApiError({
          kind: "validation",
          message: `Invalid ambient id: ${String(query.ambient)}`,
        });
      }
      if (!isGainStep(query.gainStep)) {
        throw new YoshiApiError({
          kind: "validation",
          message: `Invalid gainStep: ${String(query.gainStep)}`,
        });
      }
      const downloadFlag = query.download === 1 ? 1 : 0;
      const params = new URLSearchParams({
        ambient: query.ambient,
        gainStep: String(query.gainStep),
        download: String(downloadFlag),
      });
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      const payload = await requestJson(
        `/api/episodes/${encodeURIComponent(cleanId)}/mix-url?${params.toString()}`,
        {
          method: "GET",
          ...(Object.keys(authHeaders).length > 0
            ? { headers: authHeaders }
            : {}),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
      );
      if (!isMixUrlResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "署名付き混音URL応答の形式が不正です",
        });
      }
      return payload;
    },

    async deleteEpisode(
      id: string,
      reqOptions?: { readonly devToken?: string; readonly signal?: AbortSignal },
    ): Promise<void> {
      const cleanId = id.trim();
      if (!cleanId) {
        throw new YoshiApiError({
          kind: "validation",
          message: "episodeId is required",
        });
      }
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      let response: Response;
      try {
        response = await fetchImpl(
          `${baseUrl}/api/episodes/${encodeURIComponent(cleanId)}`,
          {
            method: "DELETE",
            ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
            ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          },
        );
      } catch (err) {
        throw new YoshiApiError({
          kind: "offline",
          message:
            err instanceof Error && err.message
              ? err.message
              : "サーバーに接続できませんでした",
        });
      }

      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
    },

    async regenerateSegment(
      id: string,
      index: number,
      input: RegenerateSegmentRequest,
      reqOptions?: {
        readonly devToken?: string;
        readonly byokApiKey?: string;
        readonly signal?: AbortSignal;
      },
    ): Promise<RegenerateSegmentResponse> {
      const cleanId = id.trim();
      if (!cleanId) {
        throw new YoshiApiError({
          kind: "validation",
          message: "episodeId is required",
        });
      }
      if (!Number.isInteger(index) || index < 0) {
        throw new YoshiApiError({
          kind: "validation",
          message: "segment index must be a non-negative integer",
        });
      }
      const validated = validateRegenerateSegmentRequest(input);
      if (!validated.ok) {
        throw new YoshiApiError({
          kind: "validation",
          message: validated.error,
        });
      }
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const payload = await requestJson(
        `/api/episodes/${encodeURIComponent(cleanId)}/segments/${index}/regenerate`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...buildAuthHeaders(token),
            ...buildByokHeaders(reqOptions?.byokApiKey),
          },
          body: JSON.stringify(validated.value),
          ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
        },
      );
      if (!isRegenerateSegmentResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "セグメント再生成応答の形式が不正です",
        });
      }
      const parsedEpisode = parseEpisodeDetail(payload.episode);
      if (!parsedEpisode) {
        throw new YoshiApiError({
          kind: "contract",
          message: "セグメント再生成後のエピソード詳細が不正です",
        });
      }
      return {
        episode: parsedEpisode,
        regeneratedIndex: payload.regeneratedIndex,
        audioVersion: payload.audioVersion,
      };
    },

    async listCustomVoices(reqOptions?: {
      readonly devToken?: string;
      readonly signal?: AbortSignal;
    }): Promise<ListCustomVoicesResponse> {
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      const payload = await requestJson("/api/voices", {
        method: "GET",
        ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
        ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
      });
      if (!isListCustomVoicesResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "カスタムボイス一覧の形式が不正です",
        });
      }
      return payload;
    },

    async createCustomVoice(
      input: CreateCustomVoiceRequest,
      reqOptions?: { readonly devToken?: string; readonly signal?: AbortSignal },
    ): Promise<CreateCustomVoiceResponse> {
      const validated = validateCreateCustomVoiceRequest(input);
      if (!validated.ok) {
        throw new YoshiApiError({
          kind: "validation",
          message: validated.error,
        });
      }
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const payload = await requestJson("/api/voices", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...buildAuthHeaders(token),
        },
        body: JSON.stringify(validated.value),
        ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
      });
      if (!isCreateCustomVoiceResponse(payload)) {
        throw new YoshiApiError({
          kind: "contract",
          message: "カスタムボイス作成応答の形式が不正です",
        });
      }
      return payload;
    },

    async deleteCustomVoice(
      id: string,
      reqOptions?: { readonly devToken?: string; readonly signal?: AbortSignal },
    ): Promise<void> {
      const cleanId = id.trim();
      if (!cleanId) {
        throw new YoshiApiError({
          kind: "validation",
          message: "voiceId is required",
        });
      }
      const token = reqOptions?.devToken ?? options.getDevToken?.();
      const authHeaders = buildAuthHeaders(token);
      let response: Response;
      try {
        response = await fetchImpl(
          `${baseUrl}/api/voices/${encodeURIComponent(cleanId)}`,
          {
            method: "DELETE",
            ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
            ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          },
        );
      } catch (err) {
        throw new YoshiApiError({
          kind: "offline",
          message:
            err instanceof Error && err.message
              ? err.message
              : "サーバーに接続できませんでした",
        });
      }

      if (!response.ok) {
        throw await parseErrorResponse(response);
      }
    },
  };
}

export function formatEpisodeStageLabel(
  episode: Pick<EpisodeSummary, "status" | "progressDone" | "progressTotal">,
): string {
  switch (episode.status) {
    case "queued":
      return "待機中 (queued)";
    case "planning":
      return "台本作成中 (scripting)";
    case "synthesizing": {
      if (episode.progressTotal > 0) {
        const done = Math.min(
          episode.progressTotal,
          Math.max(0, episode.progressDone),
        );
        return `音声合成中 (${done}/${episode.progressTotal})`;
      }
      return "音声合成中 (synthesizing)";
    }
    case "mastering":
      return "立体音響・整音中 (mastering)";
    case "ready":
      return "再生可能 (ready)";
    case "failed":
      return "生成失敗 (failed)";
  }
}

export function formatTriggerIntensityOptionJa(
  intensity: TriggerIntensity,
): string {
  switch (intensity) {
    case "off":
      return "なし (off)";
    case "subtle":
      return "ほのか (subtle)";
    case "medium":
      return "ふつう (medium)";
  }
}

export function formatTriggerIntensityBadgeJa(
  intensity: TriggerIntensity | undefined,
): string | null {
  switch (intensity) {
    case "subtle":
      return "トリガー: ほのか";
    case "medium":
      return "トリガー: ふつう";
    default:
      return null;
  }
}

export function formatSegmentPanLabelJa(
  panStart: number,
  panEnd: number,
): string {
  const avg = (panStart + panEnd) / 2;
  const rounded = Math.round(avg * 100) / 100;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  const dir = normalized < -0.15 ? "左" : normalized > 0.15 ? "右" : "中央";
  const sign = normalized > 0 ? "+" : "";
  return `${dir} (${sign}${normalized.toFixed(2)})`;
}

export function formatSegmentPauseSecJa(pauseAfterMs: number): string {
  return `${(pauseAfterMs / 1000).toFixed(1)}秒`;
}
