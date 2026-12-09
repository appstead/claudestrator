// A REST call to Atlassian or Bitbucket: sent with a timeout, tried again when that is safe, and how long it waits
// first. What each service's answers and refusals mean stays with its client (atlassian.ts, bitbucket.ts).

/** Attempts per request: the first one and two retries. */
const ATTEMPTS = 3;
/** Statuses that mean "try again later": the request was not handled. */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
/** A POST that may have reached the server is never sent twice (a comment would be posted twice): only these say it was not. */
const RETRY_STATUS_POST = new Set([429, 503]);

/** Seconds from a Retry-After header (seconds or an HTTP date), capped so a request never waits long. */
function retryAfterMs(header: string | null, fallbackMs: number): number {
  if (!header) return fallbackMs;
  const s = Number(header);
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 30000) : fallbackMs;
}

/** Text with every secret long enough to be one (a short one is a test's: hiding every "t" would garble it) as `***`. */
const redact = (text: string, secrets: readonly string[]): string => secrets.reduce((m, secret) => (secret.length >= 8 ? m.split(secret).join('***') : m), text);

/** Whether a request failed for its timeout rather than its connection. */
const timedOut = (e: unknown): boolean => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');

interface SendArgs {
  fetch: typeof globalThis.fetch;
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  timeoutMs: number;
  /** Stops it: no retry follows. */
  signal?: AbortSignal | undefined;
  /** Waits between attempts; tests pass one that does not wait. */
  sleep: (ms: number) => Promise<void>;
}

/**
 * One call with a timeout: its last answer, and the JSON of one that succeeded (read under the same timeout: a server
 * that stops mid-answer fails like any other; none for a 204). A GET is tried again after a network error, a timeout or
 * a "try later" status; a POST or PUT only after a status that says the server did not handle it (a comment would be
 * posted twice). What fails last is thrown as it came: the client says what it means.
 */
async function send({ fetch, url, method, headers, body, timeoutMs, signal, sleep }: SendArgs): Promise<{ res: Response; data: unknown }> {
  const retryable = method === 'GET' ? RETRY_STATUS : RETRY_STATUS_POST;
  for (let attempt = 1; ; attempt++) {
    const backoff = 1000 * 2 ** (attempt - 1);
    let res: Response;
    let data: unknown;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      res = await fetch(url, {
        method,
        headers: { ...headers, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.ok && res.status !== 204) data = await res.json();
    } catch (e) {
      if (!signal?.aborted && method === 'GET' && attempt < ATTEMPTS) {
        await sleep(backoff);
        continue;
      }
      throw e;
    }
    if (!res.ok && retryable.has(res.status) && attempt < ATTEMPTS) {
      await sleep(retryAfterMs(res.headers.get('retry-after'), backoff));
      continue;
    }
    return { res, data };
  }
}

export { redact, send, timedOut };
