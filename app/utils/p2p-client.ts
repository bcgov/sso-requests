import { randomInt } from 'node:crypto';
import createHttpError, { HttpError } from 'http-errors';
import { logger } from '@app/utils/logger';

const log = logger.child({ module: 'p2p-client' });

export const P2P_UNAVAILABLE_MESSAGE = 'P2P is temporarily unavailable. Please try again in a few minutes.';

const envNumber = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== '' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
};

// Read per call so a deployment can tune them without a rebuild.
const retryConfig = () => ({
  maxRetries: envNumber('P2P_MAX_RETRIES', 5),
  baseDelayMs: envNumber('P2P_RETRY_BASE_DELAY_MS', 500),
  maxDelayMs: envNumber('P2P_RETRY_MAX_DELAY_MS', 5_000),
  attemptTimeoutMs: envNumber('P2P_ATTEMPT_TIMEOUT_MS', 10_000),
  // Every P2P call runs inside a user's HTTP request, so the whole call, retries included, is bounded. A submit
  // makes up to four P2P calls in a row, and together they must finish well within the 180s route timeout.
  deadlineMs: envNumber('P2P_DEADLINE_MS', 20_000),
});

// Only an outage is retried: these statuses, a network error or a timeout. Every other status, any 4xx or a
// 500, fails at once, since sending it again would fail the same way.
const OUTAGE_STATUSES = new Set([502, 503, 504]);

/** The fields of an P2P `application/problem+json` error body worth logging. `requestId` traces it in P2P's logs. */
type P2pProblem = { title?: string; detail?: string; code?: string; requestId?: string };

/** A non-2xx response. Named `responseStatus` so it is never mistaken for this app's own HTTP status. */
export class P2pResponseError extends Error {
  constructor(
    readonly responseStatus: number,
    readonly retryAfterMs: number | undefined,
    phase: string,
    readonly problem?: P2pProblem,
  ) {
    super(`P2P ${phase} responded with ${responseStatus}`);
    this.name = 'P2pResponseError';
  }
}

const PROBLEM_FIELD_MAX_LENGTH = 500;

/** Reads the problem body P2P sends with an error. Anything unreadable is dropped: it is only ever logged. */
const readProblem = async (response: Response): Promise<P2pProblem | undefined> => {
  if (!response.headers.get('content-type')?.includes('json')) {
    await response.body?.cancel();
    return undefined;
  }
  try {
    const body = await response.json();
    const field = (value: unknown) =>
      typeof value === 'string' ? value.slice(0, PROBLEM_FIELD_MAX_LENGTH) : undefined;
    return {
      title: field(body?.title),
      detail: field(body?.detail),
      code: field(body?.code),
      requestId: field(body?.requestId),
    };
  } catch {
    return undefined;
  }
};

export const isP2pUnavailableError = (err: unknown): err is HttpError =>
  createHttpError.isHttpError(err) && err.message === P2P_UNAVAILABLE_MESSAGE;

/**
 * True for the 400 P2P returns from `allowed-services` when there is no access-request matching the given
 * status, e.g. no approved access for an integration that only has a pending one. P2P reports this as a "subsystem
 * not found" error rather than a 200 with an empty list, so callers treat it as "no access of that kind" instead
 * of a failure.
 */
export const isP2pSubsystemNotFoundError = (err: unknown): err is P2pResponseError =>
  err instanceof P2pResponseError &&
  err.responseStatus === 400 &&
  /subsystem.*not found/i.test(err.problem?.detail ?? '');

const parseRetryAfterMs = (header: string | null): number | undefined => {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};

/** Exponential backoff with full jitter, so pods that failed on the same outage don't retry in lockstep. */
const backoffDelayMs = (retry: number, { baseDelayMs, maxDelayMs }: ReturnType<typeof retryConfig>) =>
  randomInt(Math.max(1, Math.floor(Math.min(maxDelayMs, baseDelayMs * 2 ** retry))));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The code of a failed connection. Only undici's `fetch failed` counts: `fetch` throws other TypeErrors too, such as
 * for an invalid URL when `P2P_API` is not set, and those are misconfigurations, not outages.
 */
const networkErrorCode = (err: unknown): string | undefined => {
  if (!(err instanceof TypeError) || err.message !== 'fetch failed') return undefined;
  const cause = (err as TypeError & { cause?: any }).cause;
  return cause?.code ?? cause?.errors?.[0]?.code ?? 'UNKNOWN_NETWORK_ERROR';
};

type Failure = { outage: boolean; retryAfterMs?: number; detail: Record<string, unknown> };

const classify = (err: unknown): Failure => {
  if (err instanceof P2pResponseError) {
    return {
      outage: OUTAGE_STATUSES.has(err.responseStatus),
      retryAfterMs: err.retryAfterMs,
      detail: { responseStatus: err.responseStatus, ...(err.problem ? { problem: err.problem } : {}) },
    };
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return { outage: true, detail: { error: 'timeout' } };
  }
  const code = networkErrorCode(err);
  if (code) return { outage: true, detail: { code } };
  return { outage: false, detail: { err } };
};

// The token is shared by every P2P call in this process. It is refreshed this long before it expires, so a
// call never starts with a token that expires on the way.
const TOKEN_EXPIRY_BUFFER_MS = 30_000;

type CachedToken = { key: string; value: string; expiresAt: number };
let cachedToken: CachedToken | undefined;
let tokenRequest: { key: string; promise: Promise<string> } | undefined;

// A token belongs to one token endpoint and client, so a change to either never reuses it.
const tokenCacheKey = () => `${process.env.P2P_TOKEN_URL || ''}|${process.env.P2P_CLIENT_ID || ''}`;

/** Drops the cached token. Exported for tests. */
export const clearP2pTokenCache = () => {
  cachedToken = undefined;
  tokenRequest = undefined;
};

const fetchToken = async (signal: AbortSignal): Promise<{ value: string; expiresInMs?: number }> => {
  const response = await fetch(process.env.P2P_TOKEN_URL || '', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.P2P_CLIENT_ID || '',
      client_secret: process.env.P2P_CLIENT_SECRET || '',
    }),
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new P2pResponseError(response.status, parseRetryAfterMs(response.headers.get('retry-after')), 'token');
  }
  const data = await response.json();
  if (!data?.access_token) throw new Error('P2P token response has no access_token');
  const expiresIn = Number(data.expires_in);
  return { value: data.access_token, expiresInMs: Number.isFinite(expiresIn) ? expiresIn * 1000 : undefined };
};

/**
 * Returns the cached token, or fetches one. Concurrent callers share one fetch. A token without `expires_in` is
 * not cached, since there is no telling when it stops working.
 */
const getToken = (signal: AbortSignal): Promise<string> => {
  const key = tokenCacheKey();
  if (cachedToken?.key === key && Date.now() < cachedToken.expiresAt) return Promise.resolve(cachedToken.value);
  if (tokenRequest?.key === key) return tokenRequest.promise;

  const promise: Promise<string> = fetchToken(signal)
    .then(({ value, expiresInMs }) => {
      if (expiresInMs) {
        const buffer = Math.min(TOKEN_EXPIRY_BUFFER_MS, expiresInMs / 2);
        cachedToken = { key, value, expiresAt: Date.now() + expiresInMs - buffer };
      }
      return value;
    })
    .finally(() => {
      if (tokenRequest?.promise === promise) tokenRequest = undefined;
    });
  tokenRequest = { key, promise };
  return promise;
};

const invalidateToken = (token: string) => {
  if (cachedToken?.value === token) cachedToken = undefined;
};

export type P2pRequestOptions = {
  method?: 'GET' | 'POST';
  body?: unknown;
  /** Names the call in logs. */
  operation: string;
};

/**
 * Calls the P2P API, retrying an outage (a 502, 503 or 504 response, a network error or a timeout) up to
 * `P2P_MAX_RETRIES` times within `P2P_DEADLINE_MS`. Any other failure, including every 4xx, fails at once. A 401
 * drops the cached token, so the next call fetches a fresh one.
 *
 * A 2xx response is final: P2P has acted on the request, so it is never sent again, even if its body can't be read.
 *
 * When the retries run out on an outage, throws a 422 carrying `P2P_UNAVAILABLE_MESSAGE`; any other failure is
 * rethrown as is.
 */
export const p2pRequest = async <T>(
  path: string,
  { method = 'GET', body, operation }: P2pRequestOptions,
): Promise<T> => {
  const response = await sendWithRetries(path, { method, body, operation });
  return (await response.json()) as T;
};

/** Sends the request until P2P answers with a 2xx, and returns that response unread. */
const sendWithRetries = async (path: string, { method = 'GET', body, operation }: P2pRequestOptions) => {
  const config = retryConfig();
  const deadline = Date.now() + config.deadlineMs;
  const url = `${process.env.P2P_API || ''}${path}`;

  for (let retry = 0; ; retry += 1) {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(config.attemptTimeoutMs, deadline - Date.now())));

    try {
      const token = await getToken(signal);
      const response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        if (response.status === 401) invalidateToken(token);
        throw new P2pResponseError(
          response.status,
          parseRetryAfterMs(response.headers.get('retry-after')),
          'API',
          await readProblem(response),
        );
      }
      return response;
    } catch (err) {
      const failure = classify(err);
      const delayMs = failure.retryAfterMs ?? backoffDelayMs(retry, config);
      const context = { operation, method, attempt: retry + 1, ...failure.detail };

      if (!failure.outage || retry >= config.maxRetries || Date.now() + delayMs >= deadline) {
        log.error(context, 'P2P call failed');
        if (failure.outage) throw new createHttpError.UnprocessableEntity(P2P_UNAVAILABLE_MESSAGE);
        throw err;
      }

      log.warn({ ...context, delayMs }, 'P2P call failed, retrying');
      await sleep(delayMs);
    }
  }
};
