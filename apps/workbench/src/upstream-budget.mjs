// Per-isolate guard around every upstream RPC/provider fetch (PLAN.md "Public RPC Expenditure
// Controls", REVIEW.astra.md finding 8). Returns a drop-in `fetch` replacement, so any handler
// that takes a `fetchImpl` (mint route, programs route, MCP tools) can share one budget.
//
// - identical in-flight requests (method + URL + string body) share one upstream call
// - at most `maxConcurrent` upstream calls at once; the rest fail fast
// - at most `maxCalls` upstream calls per rolling `windowMs`
// - failures (network error, 429, 5xx) are replayed for `negativeTtlMs` without a new call
// - nothing is ever retried, 429 included
// Errors never carry the request URL: it can hold an RPC API key.
import { readBodyLimited } from './body-limit.mjs';

export const RETRY_AFTER_SECONDS = 5;

export class UpstreamBudgetError extends Error {
  constructor(code, message, retryAfter = RETRY_AFTER_SECONDS) {
    super(message);
    this.name = 'UpstreamBudgetError';
    this.code = code; // 'UPSTREAM_CONCURRENCY_LIMIT' | 'UPSTREAM_BUDGET_EXHAUSTED' | 'UPSTREAM_UNAVAILABLE'
    this.httpStatus = 503;
    this.retryAfter = retryAfter;
  }
}

// Identity of a request for coalescing: method + normalised URL + headers + full body text.
// Returns null (no coalescing) when the body is not a string we can read without consuming it.
export function requestKey(input, init = {}) {
  const isRequest = typeof Request === 'function' && input instanceof Request;
  let url = isRequest ? input.url : String(input);
  try {
    url = new URL(url).href;
  } catch {
    // relative or odd URL: keep the text as given
  }
  const method = String(init.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
  let body = '';
  if (init.body != null) {
    if (typeof init.body !== 'string') return null;
    body = init.body;
  } else if (isRequest && input.body != null) {
    return null; // embedded Request body: reading it would consume the caller's stream
  }
  const headers = [...new Headers(init.headers ?? (isRequest ? input.headers : undefined))];
  return JSON.stringify([method, url, headers, body]);
}

export function createUpstreamBudget({
  fetchImpl = (...args) => globalThis.fetch(...args),
  maxConcurrent = 8,
  maxCalls = 60,
  windowMs = 60_000,
  negativeTtlMs = RETRY_AFTER_SECONDS * 1000,
  maxNegativeEntries = 512,
  maxNegativeBytes = 256 * 1024,
  maxResponseBytes = Infinity,
  now = Date.now,
} = {}) {
  const inflight = new Map(); // key -> Promise<snapshot>; bounded by maxConcurrent
  // key -> { until, status, retryAfter } | { until, error }. Insertion order == expiry order.
  const failures = new Map();
  let failureBytes = 0;
  const callTimes = [];
  let active = 0;

  const stats = { upstreamCalls: 0, coalesced: 0, negativeHits: 0, rejected: 0 };
  Object.defineProperty(stats, 'negativeEntries', { get: () => failures.size, enumerable: true });
  Object.defineProperty(stats, 'negativeBytes', { get: () => failureBytes, enumerable: true });

  function dropFailure(key) {
    if (failures.delete(key)) failureBytes -= key.length;
  }

  function pruneFailures() {
    const t = now();
    for (const [key, entry] of failures) {
      if (entry.until > t) break;
      dropFailure(key);
    }
  }

  function rememberFailure(key, entry) {
    if (key.length > maxNegativeBytes) return;
    dropFailure(key);
    failures.set(key, { until: now() + negativeTtlMs, ...entry });
    failureBytes += key.length;
    for (const oldest of failures.keys()) {
      if (failures.size <= maxNegativeEntries && failureBytes <= maxNegativeBytes) break;
      dropFailure(oldest);
    }
  }

  function replay(snapshot) {
    if (snapshot.error) throw new UpstreamBudgetError('UPSTREAM_UNAVAILABLE', 'Upstream request failed');
    const headers = snapshot.headers ?? (snapshot.retryAfter ? { 'retry-after': String(snapshot.retryAfter) } : {});
    const body = snapshot.body?.byteLength ? snapshot.body : null;
    return new Response(body, { status: snapshot.status, headers });
  }

  async function callUpstream(key, input, init) {
    const t = now();
    while (callTimes.length && callTimes[0] <= t - windowMs) callTimes.shift();
    if (callTimes.length >= maxCalls) {
      stats.rejected++;
      const wait = Math.ceil((callTimes[0] + windowMs - t) / 1000);
      throw new UpstreamBudgetError('UPSTREAM_BUDGET_EXHAUSTED', 'Upstream call budget exhausted', Math.max(1, wait));
    }
    if (active >= maxConcurrent) {
      stats.rejected++;
      throw new UpstreamBudgetError('UPSTREAM_CONCURRENCY_LIMIT', 'Too many concurrent upstream calls');
    }
    callTimes.push(t);
    active++;
    stats.upstreamCalls++;
    let snapshot;
    try {
      const res = await fetchImpl(input, init);
      if (maxResponseBytes === Infinity) {
        snapshot = { status: res.status, headers: [...res.headers], body: await res.arrayBuffer() };
      } else {
        const read = await readBodyLimited(res, maxResponseBytes);
        if (read.ok) {
          snapshot = { status: res.status, headers: [...res.headers], body: read.bytes };
        } else {
          if (res.body && !res.body.locked) void res.body.cancel().catch(() => {});
          snapshot = { status: 413 };
        }
      }
    } catch (err) {
      // Keep only the error class; the message may embed the URL.
      snapshot = { error: err?.name === 'AbortError' ? 'AbortError' : 'NetworkError' };
    } finally {
      active--;
    }
    if (key && snapshot.error) rememberFailure(key, { error: snapshot.error });
    else if (key && (snapshot.status === 429 || snapshot.status >= 500)) {
      const ra = Number(new Headers(snapshot.headers).get('retry-after'));
      const retryAfter = Number.isInteger(ra) && ra >= 1 && ra <= 60 ? ra : RETRY_AFTER_SECONDS;
      rememberFailure(key, { status: snapshot.status, retryAfter });
    }
    return snapshot;
  }

  async function budgetedFetch(input, init = {}) {
    pruneFailures();
    const key = requestKey(input, init);

    if (key) {
      const neg = failures.get(key);
      if (neg) {
        stats.negativeHits++;
        return replay(neg);
      }
      const shared = inflight.get(key);
      if (shared) {
        stats.coalesced++;
        return replay(await shared);
      }
    }

    const promise = callUpstream(key, input, init);
    if (key) {
      inflight.set(key, promise);
      promise.finally(() => inflight.delete(key)).catch(() => {});
    }
    return replay(await promise);
  }

  budgetedFetch.stats = stats;
  return budgetedFetch;
}
