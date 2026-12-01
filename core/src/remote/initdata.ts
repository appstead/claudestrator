// Who opened the Mini App: Telegram hands the page `initData` (a query string it signed with a key made from the bot's
// token), and the page sends it here. Only a signature that checks, fresh, names the person; everything in it is
// untrusted until then. https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
import * as crypto from 'node:crypto';

/** How old a launch may be: Telegram signs it when the Mini App opens; a page reopened later gets a fresh one. */
const MAX_AGE_S = 15 * 60;

interface Launch {
  userId: number;
  /** When Telegram signed it, in seconds. */
  authDate: number;
  /** Its signature: a launch is good for one sign-in, and the server remembers this until it is too old. */
  hash: string;
}

/** The signature `initData` must carry for this bot: HMAC-SHA256 of its fields, keyed with HMAC("WebAppData", token). */
function signInitData(fields: ReadonlyMap<string, string>, botToken: string): string {
  const check = [...fields].filter(([k]) => k !== 'hash').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  return crypto.createHmac('sha256', secret).update(check).digest('hex');
}

/** The person a launch is from, when Telegram signed it for this bot within MAX_AGE_S; null otherwise. */
function checkInitData({ initData, botToken, now }: { initData: string; botToken: string; now: number }): Launch | null {
  if (!initData || initData.length > 8192) return null;
  const fields = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(initData)) {
    if (fields.has(k)) return null;
    fields.set(k, v);
  }
  const hash = fields.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  const expected = signInitData(fields, botToken);
  if (!crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expected, 'hex'))) return null;
  const authDate = Number(fields.get('auth_date'));
  if (!Number.isInteger(authDate) || authDate * 1000 > now + 60_000 || now - authDate * 1000 > MAX_AGE_S * 1000) return null;
  let user: unknown;
  try {
    user = JSON.parse(fields.get('user') ?? '');
  } catch {
    return null;
  }
  const id = typeof user === 'object' && user !== null ? (user as Record<string, unknown>).id : null;
  if (typeof id !== 'number' || !Number.isInteger(id)) return null;
  return { userId: id, authDate, hash };
}

export type { Launch };
export { checkInitData, signInitData, MAX_AGE_S };
