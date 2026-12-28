/**
 * Fail-closed GRID GraphQL client.
 * - Endpoints are chosen by persisted-query key and checked against GRID_ALLOWLIST before fetch.
 * - x-api-key header only; the key never appears in errors, cache keys or logs.
 * - redirect:'error', 8s AbortSignal timeout, 2 MiB streamed body cap, 15s TTL LRU (100 entries).
 */
import { GRID_ALLOWLIST } from '../../src/domain/constants.js';
import { PERSISTED_QUERIES, type PersistedQueryKey } from './queries.js';

export type GridErrorCode = 'GRID_TIMEOUT' | 'GRID_UPSTREAM' | 'GRID_TOO_LARGE' | 'GRID_NOT_CONFIGURED';

export type GridError = Readonly<{
  _tag: 'GridError';
  code: GridErrorCode;
  message: string;
  httpStatus: number;
}>;

export const gridError = (code: GridErrorCode, message: string): GridError => ({
  _tag: 'GridError',
  code,
  message,
  httpStatus: code === 'GRID_NOT_CONFIGURED' ? 503 : code === 'GRID_TIMEOUT' ? 504 : 502,
});

export const isGridError = (value: unknown): value is GridError =>
  typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === 'GridError';

export type GridResult<T> =
  | { readonly ok: true; readonly data: T; readonly cached: boolean; readonly endpoint: string }
  | { readonly ok: false; readonly error: GridError };

export type GridClientOptions = {
  readonly apiKey: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly cacheTtlMs?: number;
  readonly cacheMaxEntries?: number;
};

export type GridClient = {
  readonly configured: boolean;
  readonly runPersisted: (key: PersistedQueryKey, seriesId: string) => Promise<GridResult<unknown>>;
  readonly fetchSeriesState: (seriesId: string) => Promise<GridResult<unknown>>;
  readonly fetchCentralSeries: (seriesId: string) => Promise<GridResult<unknown>>;
};

export const GRID_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const GRID_CACHE_TTL_MS = 15_000;
export const GRID_CACHE_MAX_ENTRIES = 100;
const ALLOWED_URLS: ReadonlySet<string> = new Set(Object.values(GRID_ALLOWLIST));

type CacheEntry = { readonly expiresAt: number; readonly data: unknown };

type BodyRead = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: GridError };

async function readCappedBody(res: Response, maxBytes: number): Promise<BodyRead> {
  const tooLarge = gridError('GRID_TOO_LARGE', `GRID response exceeded ${maxBytes} bytes.`);
  const declared = Number.parseInt(res.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, error: tooLarge };
  }
  if (res.body === null) return { ok: true, text: '' };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, error: tooLarge };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
}

function isAbortLike(err: unknown): boolean {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** Never let upstream text echo the key back (defence in depth) and bound its length. */
function sanitize(text: string, apiKey: string): string {
  const bounded = text.slice(0, 200);
  return apiKey.length > 0 ? bounded.split(apiKey).join('[redacted]') : bounded;
}

export function createGridClient(options: GridClientOptions): GridClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxBytes = options.maxBytes ?? GRID_MAX_BODY_BYTES;
  const ttl = options.cacheTtlMs ?? GRID_CACHE_TTL_MS;
  const cacheMax = options.cacheMaxEntries ?? GRID_CACHE_MAX_ENTRIES;
  const cache = new Map<string, CacheEntry>();

  const cacheGet = (key: string): unknown => {
    const entry = cache.get(key);
    if (entry === undefined) return undefined;
    cache.delete(key);
    if (entry.expiresAt <= now()) return undefined;
    cache.set(key, entry); // refresh LRU position
    return entry.data;
  };
  const cacheSet = (key: string, data: unknown): void => {
    cache.delete(key);
    cache.set(key, { expiresAt: now() + ttl, data });
    while (cache.size > cacheMax) {
      const oldest = cache.keys().next();
      if (oldest.done === true) break;
      cache.delete(oldest.value);
    }
  };

  async function runPersisted(key: PersistedQueryKey, seriesId: string): Promise<GridResult<unknown>> {
    const apiKey = options.apiKey;
    if (apiKey === null || apiKey.length === 0) {
      return { ok: false, error: gridError('GRID_NOT_CONFIGURED', 'GRID_API_KEY is not configured on the server; live GRID is disabled.') };
    }
    const persisted = PERSISTED_QUERIES[key];
    const url: string = GRID_ALLOWLIST[persisted.endpoint];
    if (!ALLOWED_URLS.has(url)) {
      return { ok: false, error: gridError('GRID_UPSTREAM', 'Refusing to call a non-allowlisted GRID endpoint.') };
    }
    const cacheKey = `${persisted.name}:${seriesId}`;
    const hit = cacheGet(cacheKey);
    if (hit !== undefined) return { ok: true, data: hit, cached: true, endpoint: url };

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ query: persisted.query, variables: { id: seriesId } }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return isAbortLike(err)
        ? { ok: false, error: gridError('GRID_TIMEOUT', `GRID did not respond within ${timeoutMs} ms.`) }
        : { ok: false, error: gridError('GRID_UPSTREAM', 'Network error while contacting GRID.') };
    }

    let body: BodyRead;
    try {
      body = await readCappedBody(res, maxBytes);
    } catch (err) {
      return isAbortLike(err)
        ? { ok: false, error: gridError('GRID_TIMEOUT', `GRID did not finish responding within ${timeoutMs} ms.`) }
        : { ok: false, error: gridError('GRID_UPSTREAM', 'GRID response stream failed.') };
    }
    if (!body.ok) return body;

    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: gridError('GRID_UPSTREAM', `GRID rejected the server credentials (HTTP ${res.status}).`) };
    }
    if (!res.ok) {
      return { ok: false, error: gridError('GRID_UPSTREAM', `GRID responded with HTTP ${res.status}.`) };
    }

    let json: unknown;
    try {
      json = JSON.parse(body.text);
    } catch {
      return { ok: false, error: gridError('GRID_UPSTREAM', 'GRID returned a non-JSON body.') };
    }
    const errors = typeof json === 'object' && json !== null ? (json as { errors?: unknown }).errors : undefined;
    const data = typeof json === 'object' && json !== null ? (json as { data?: unknown }).data : undefined;
    if (Array.isArray(errors) && errors.length > 0 && (data === undefined || data === null)) {
      const first: unknown = errors[0];
      const msg = typeof first === 'object' && first !== null && typeof (first as { message?: unknown }).message === 'string'
        ? (first as { message: string }).message
        : 'unknown GraphQL error';
      return { ok: false, error: gridError('GRID_UPSTREAM', `GRID GraphQL error: ${sanitize(msg, apiKey)}`) };
    }
    cacheSet(cacheKey, json);
    return { ok: true, data: json, cached: false, endpoint: url };
  }

  return {
    configured: options.apiKey !== null && options.apiKey.length > 0,
    runPersisted,
    fetchSeriesState: (seriesId) => runPersisted('SERIES_STATE', seriesId),
    fetchCentralSeries: (seriesId) => runPersisted('CENTRAL_SERIES', seriesId),
  };
}
