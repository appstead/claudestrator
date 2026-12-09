// Telegram's Bot API, as much of it as the bot uses: a POST of JSON per method, an answer of `{ ok, result }`. What it
// answers is untyped: an update is narrowed here, once, to what the bot reads of it, and everything else is dropped.
// The token is in the URL only, never in an error or a log line.

/** The one edge to Telegram: a method and its parameters, its `result` back. A test gives a fake. */
interface TelegramApi {
  call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** Telegram said no: its code (401 a token it does not know, 409 another process polls this bot, 429 too many). */
class TelegramError extends Error {
  readonly code: number;
  /** Seconds to wait before the next request, with a 429. */
  readonly retryAfter: number | null;
  constructor({ code, description, retryAfter }: { code: number; description: string; retryAfter: number | null }) {
    super(`Telegram: ${description} (${code})`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const BASE = 'https://api.telegram.org';

/** A bot token as @BotFather gives it: the bot's numeric id, a colon, its secret. */
const TOKEN = /^(\d{5,20}):[A-Za-z0-9_-]{30,64}$/;

/** The bot's id, read from its token; null for something that is no token. */
function botIdOf(token: string): number | null {
  const m = TOKEN.exec(token.trim());
  return m ? Number(m[1]) : null;
}

/** How long a call may take before it is given up, past the long poll it asks Telegram to hold (`getUpdates`). */
const CALL_TIMEOUT_MS = 30_000;

/**
 * The Bot API over `fetch`. A network failure says what failed, never the URL (which holds the token). A call that
 * hangs (a stalled connection) is given up after a while, so the bot's next ones are not held behind it.
 */
function httpTelegram(token: string, { fetch: fetchFn = fetch, timeoutMs = CALL_TIMEOUT_MS }: { fetch?: typeof fetch; timeoutMs?: number } = {}): TelegramApi {
  return {
    async call(method, params, signal) {
      const poll = typeof params.timeout === 'number' ? params.timeout * 1000 : 0;
      const timeout = AbortSignal.timeout(timeoutMs + poll);
      let res: Response;
      try {
        res = await fetchFn(`${BASE}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch (e) {
        if (signal?.aborted) throw e;
        if (timeout.aborted) throw new Error(`Telegram did not answer ${method} in ${Math.round((timeoutMs + poll) / 1000)} s`);
        const cause = (e as { cause?: { code?: unknown } }).cause;
        throw new Error(`Telegram is not reachable${cause && typeof cause.code === 'string' ? ` (${cause.code})` : ''}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new TelegramError({ code: res.status, description: 'an answer that is not JSON', retryAfter: null });
      }
      if (isRecord(body) && body.ok === true) return body.result;
      const description = isRecord(body) && typeof body.description === 'string' ? body.description : res.statusText || 'no reason given';
      const code = isRecord(body) && typeof body.error_code === 'number' ? body.error_code : res.status;
      const retry = isRecord(body) && isRecord(body.parameters) ? body.parameters.retry_after : null;
      throw new TelegramError({ code, description, retryAfter: typeof retry === 'number' ? retry : null });
    },
  };
}

/** Who sent an update: the bot reads only private chats, so the chat is the person's own. */
interface From {
  userId: number;
  chatId: number;
  name: string;
}

/** An update as the bot reads it. Anything else (a group, an edit, a sticker) is `other`: skipped, but counted. */
type Update = { updateId: number } & (
  | ({ kind: 'message'; messageId: number; text: string; replyTo: number | null } & From)
  | ({ kind: 'callback'; callbackId: string; messageId: number; data: string } & From)
  | { kind: 'other' }
);

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** The sender and chat of a message, if it is a person's private chat. */
function fromOf(message: unknown, user: unknown): From | null {
  if (!isRecord(message) || !isRecord(message.chat) || !isRecord(user)) return null;
  if (message.chat.type !== 'private' || user.is_bot === true) return null;
  const userId = int(user.id);
  const chatId = int(message.chat.id);
  if (userId === null || chatId === null) return null;
  const name = [user.first_name, user.last_name].filter((s): s is string => typeof s === 'string' && s !== '').join(' ') || (typeof user.username === 'string' ? user.username : String(userId));
  return { userId, chatId, name };
}

/** One update of `getUpdates`, narrowed; null when it has no `update_id` (then nothing after it can be trusted either). */
function parseUpdate(v: unknown): Update | null {
  if (!isRecord(v)) return null;
  const updateId = int(v.update_id);
  if (updateId === null) return null;
  const m = v.message;
  if (isRecord(m) && typeof m.text === 'string') {
    const from = fromOf(m, m.from);
    const messageId = int(m.message_id);
    if (from && messageId !== null) {
      const replyTo = isRecord(m.reply_to_message) ? int(m.reply_to_message.message_id) : null;
      return { updateId, kind: 'message', messageId, text: m.text, replyTo, ...from };
    }
  }
  const q = v.callback_query;
  if (isRecord(q) && typeof q.id === 'string' && typeof q.data === 'string' && isRecord(q.message)) {
    const from = fromOf(q.message, q.from);
    const messageId = int(q.message.message_id);
    if (from && messageId !== null) return { updateId, kind: 'callback', callbackId: q.id, messageId, data: q.data, ...from };
  }
  return { updateId, kind: 'other' };
}

/** The bot as `getMe` answers: its id and @username. */
function parseMe(v: unknown): { id: number; username: string } {
  const id = isRecord(v) ? int(v.id) : null;
  if (!isRecord(v) || id === null || typeof v.username !== 'string') throw new Error('Telegram answered getMe with something that is not a bot');
  return { id, username: v.username };
}

/** The `message_id` of a message the bot sent. */
function parseSent(v: unknown): number {
  const id = isRecord(v) ? int(v.message_id) : null;
  if (id === null) throw new Error('Telegram answered sendMessage without a message id');
  return id;
}

export type { TelegramApi, Update, From };
/**
 * The token the bot runs with: the one saved in the secret storage, else `TELEGRAM_BOT_TOKEN` of the environment, which is
 * how a machine nobody sits at (a droplet, see ~/.claudestrator/env) has it, with no window to hand it one.
 */
function botTokenFrom({ stored, env }: { stored: string | undefined; env: NodeJS.ProcessEnv }): string | undefined {
  return stored || env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
}

export { TelegramError, httpTelegram, botIdOf, botTokenFrom, parseUpdate, parseMe, parseSent };
