import {
  GEMINI_V1BETA_BASE_URL,
  GeminiContractError,
  buildGeminiAuthHeaders,
  redactPotentialApiKeys,
} from "./contract.ts";
import {
  VOICE_DESIGN_LIMITS,
  buildCreateDesignedVoiceRequestBody,
  classifyVoiceDesignError,
  getVoiceEndpointUrl,
  getVoicesCollectionUrl,
  parseCreatedVoiceResponse,
  parseDeleteVoiceResponse,
  type ParsedDesignedVoice,
} from "./voice-design.ts";

export interface GeminiVoiceDesignClientOptions {
  readonly apiKey: string | (() => string);
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly createTimeoutMs?: number;
  readonly deleteTimeoutMs?: number;
}

export interface CreateDesignedVoiceCallInput {
  readonly displayName: string;
  readonly prompt: string;
  readonly signal?: AbortSignal;
}

export interface DeleteDesignedVoiceResult {
  readonly deleted: true;
  readonly alreadyGone: boolean;
}

export interface VoiceDesignClientLike {
  createVoice(input: CreateDesignedVoiceCallInput): Promise<ParsedDesignedVoice>;
  deleteVoice(
    voiceId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DeleteDesignedVoiceResult>;
}

function sanitizeContractError(
  error: GeminiContractError,
  apiKey: string,
): GeminiContractError {
  const safeMessage = redactPotentialApiKeys(error.message, apiKey);
  if (safeMessage === error.message) {
    return error;
  }
  return new GeminiContractError({
    code: error.code,
    message: safeMessage,
    retryable: error.retryable,
    refundQuota: error.refundQuota,
    httpStatus: error.httpStatus,
    retryAfterMs: error.retryAfterMs,
    upstreamStatus: error.upstreamStatus,
    finishReason: error.finishReason,
  });
}

/**
 * Offline-mockable HTTP client for Gemini `v1beta/voices` Voice Design endpoints:
 * - `createVoice`: `POST /v1beta/voices` with `60_000 ms` timeout, strict RIFF validation,
 *   automatic `7,716 B` `C2PA` stripping via `parseCreatedVoiceResponse()`, and API-key redaction.
 * - `deleteVoice`: `DELETE /v1beta/voices/{id}` treating `HTTP 404` as idempotent success
 *   while throwing on non-404 errors so callers avoid leaking Google's 200-voice quota.
 */
export class GeminiVoiceDesignClient implements VoiceDesignClientLike {
  private readonly resolveApiKey: () => string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly createTimeoutMs: number;
  private readonly deleteTimeoutMs: number;

  constructor(options: GeminiVoiceDesignClientOptions) {
    this.resolveApiKey =
      typeof options.apiKey === "function"
        ? options.apiKey
        : () => options.apiKey as string;
    this.baseUrl = (options.baseUrl ?? GEMINI_V1BETA_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.createTimeoutMs =
      options.createTimeoutMs ?? VOICE_DESIGN_LIMITS.createTimeoutMs;
    this.deleteTimeoutMs =
      options.deleteTimeoutMs ?? VOICE_DESIGN_LIMITS.deleteTimeoutMs;
  }

  private async runTimedFetch(params: {
    readonly url: string;
    readonly method: "POST" | "DELETE";
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly timeoutMs: number;
    readonly apiKey: string;
    readonly callerSignal?: AbortSignal;
  }): Promise<{ readonly status: number; readonly headers: Headers; readonly parsedBody: unknown }> {
    if (params.callerSignal?.aborted) {
      throw sanitizeContractError(
        classifyVoiceDesignError({
          cause:
            params.callerSignal.reason instanceof Error
              ? params.callerSignal.reason
              : new DOMException("Operation aborted", "AbortError"),
        }),
        params.apiKey,
      );
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(
        new DOMException(
          `Voice Design ${params.method} request timed out after ${params.timeoutMs}ms`,
          "TimeoutError",
        ),
      );
    }, params.timeoutMs);
    timer.unref?.();

    const onCallerAbort = (): void => {
      timeoutController.abort(params.callerSignal?.reason);
    };
    params.callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const response = await this.fetchFn(params.url, {
        method: params.method,
        headers: params.headers,
        ...(params.body !== undefined ? { body: params.body } : {}),
        signal: timeoutController.signal,
      });

      const rawText = await response.text();
      let parsedBody: unknown;
      if (rawText.trim().length === 0) {
        parsedBody = "";
      } else {
        try {
          parsedBody = JSON.parse(rawText) as unknown;
        } catch {
          parsedBody = {
            rawPreview: redactPotentialApiKeys(
              rawText.slice(0, 400),
              params.apiKey,
            ),
          };
        }
      }

      return {
        status: response.status,
        headers: response.headers,
        parsedBody,
      };
    } catch (rawError) {
      if (params.callerSignal?.aborted && !timedOut) {
        throw sanitizeContractError(
          classifyVoiceDesignError({
            cause:
              params.callerSignal.reason instanceof Error
                ? params.callerSignal.reason
                : rawError,
          }),
          params.apiKey,
        );
      }
      const classified =
        rawError instanceof GeminiContractError
          ? rawError
          : classifyVoiceDesignError({ cause: rawError });
      throw sanitizeContractError(classified, params.apiKey);
    } finally {
      clearTimeout(timer);
      params.callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async createVoice(
    input: CreateDesignedVoiceCallInput,
  ): Promise<ParsedDesignedVoice> {
    const requestBody = buildCreateDesignedVoiceRequestBody({
      displayName: input.displayName,
      prompt: input.prompt,
      store: true,
    });
    const apiKey = this.resolveApiKey();
    const headers = buildGeminiAuthHeaders(apiKey);
    const url = getVoicesCollectionUrl({ baseUrl: this.baseUrl });

    const { status, headers: responseHeaders, parsedBody } =
      await this.runTimedFetch({
        url,
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        timeoutMs: this.createTimeoutMs,
        apiKey,
        callerSignal: input.signal,
      });

    try {
      return parseCreatedVoiceResponse(parsedBody, {
        httpStatus: status,
        headers: responseHeaders,
      });
    } catch (error) {
      if (error instanceof GeminiContractError) {
        throw sanitizeContractError(error, apiKey);
      }
      throw sanitizeContractError(
        classifyVoiceDesignError({ cause: error }),
        apiKey,
      );
    }
  }

  async deleteVoice(
    voiceId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DeleteDesignedVoiceResult> {
    const url = getVoiceEndpointUrl(voiceId, this.baseUrl);
    const apiKey = this.resolveApiKey();
    const headers = buildGeminiAuthHeaders(apiKey);

    const { status, headers: responseHeaders, parsedBody } =
      await this.runTimedFetch({
        url,
        method: "DELETE",
        headers,
        timeoutMs: this.deleteTimeoutMs,
        apiKey,
        callerSignal: options?.signal,
      });

    // HTTP 404 means the voice has already expired or been deleted upstream -> idempotent success.
    if (status === 404) {
      return {
        deleted: true,
        alreadyGone: true,
      };
    }

    try {
      parseDeleteVoiceResponse(parsedBody, {
        httpStatus: status,
        headers: responseHeaders,
      });
      return {
        deleted: true,
        alreadyGone: false,
      };
    } catch (error) {
      if (error instanceof GeminiContractError) {
        throw sanitizeContractError(error, apiKey);
      }
      throw sanitizeContractError(
        classifyVoiceDesignError({ cause: error }),
        apiKey,
      );
    }
  }
}
