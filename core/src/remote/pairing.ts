// Who the bot answers: one person, paired once. The settings page makes a code (any process, any window), the person
// sends it to the bot as `/start <code>`, and the process that polls the bot reads the code from the same file. The
// file is the user's (0600) in ~/.claudestrator: whom the bot is paired with is personal, so not in a project's config.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { sameToken } from '../daemon/discovery';
import { writeReplacing } from '../files';
import { isRecord } from '../narrow';
import type { PhoneNews } from '../wire';

/** How long a code may be sent. */
const CODE_TTL_MS = 10 * 60_000;
const CODE_DIGITS = 6;

/** The person the bot answers, for the bot whose id this is (a new token of another bot pairs anew). */
interface Paired {
  botId: number;
  userId: number;
  chatId: number;
  name: string;
}

/** A code made in the settings, not yet sent. Wrong attempts are counted by the bot, which ends it after a few. */
interface PendingCode {
  botId: number;
  code: string;
  expiresAt: number;
}

interface PairingState {
  paired: Paired | null;
  pending: PendingCode | null;
  /** What the bot writes about by itself, once you chose; missing: DEFAULT_NEWS. Kept when the phone is paired anew. */
  news?: PhoneNews[];
}

/** What the bot can write about by itself, and what it does until you choose. */
const PHONE_NEWS: readonly PhoneNews[] = ['needsYou', 'finished', 'permission', 'limit'];
const DEFAULT_NEWS: readonly PhoneNews[] = ['needsYou', 'finished', 'permission'];
const newsOf = (state: PairingState): readonly PhoneNews[] => state.news ?? DEFAULT_NEWS;

const EMPTY: PairingState = { paired: null, pending: null };
const int = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function parsePairing(v: unknown): PairingState {
  if (!isRecord(v)) return EMPTY;
  const p = v.paired;
  const c = v.pending;
  const news = v.news;
  return {
    paired: isRecord(p) && int(p.botId) && int(p.userId) && int(p.chatId) && typeof p.name === 'string' ? { botId: p.botId, userId: p.userId, chatId: p.chatId, name: p.name } : null,
    pending: isRecord(c) && int(c.botId) && typeof c.code === 'string' && int(c.expiresAt) ? { botId: c.botId, code: c.code, expiresAt: c.expiresAt } : null,
    ...(Array.isArray(news) && { news: PHONE_NEWS.filter((n) => news.includes(n)) }),
  };
}

/** The pairing file: read whole, written whole (a temporary file of its own name renamed over it). */
class PairingFile {
  readonly file: string;
  constructor(home: string) {
    this.file = path.join(home, '.claudestrator', 'telegram.json');
  }

  async read(): Promise<PairingState> {
    const text = await fs.readFile(this.file, 'utf8').catch(() => null);
    if (text === null) return EMPTY;
    try {
      return parsePairing(JSON.parse(text));
    } catch {
      return EMPTY;
    }
  }

  async write(state: PairingState): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writeReplacing(this.file, JSON.stringify(state), { mode: 0o600 });
  }
}

/** A new code for this bot. The settings write it with no one paired: pairing again replaces whom the bot answers. */
function newCode({ botId, now }: { botId: number; now: number }): PendingCode {
  const code = String(crypto.randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, '0');
  return { botId, code, expiresAt: now + CODE_TTL_MS };
}

/** The person this bot answers, or null: not paired, or paired with another bot. */
function pairedWith(state: PairingState, botId: number): Paired | null {
  return state.paired && state.paired.botId === botId ? state.paired : null;
}

interface ClaimArgs {
  state: PairingState;
  botId: number;
  /** What was sent after `/start`. */
  code: string;
  userId: number;
  chatId: number;
  name: string;
  now: number;
}

/**
 * A `/start <code>`: the next state, and whether it paired. Only a code of this bot, in time, pairs, and only while no
 * one is paired. A wrong code leaves the pending one as it is (a stranger's junk must not cancel the owner's pairing);
 * the bot ends it after too many wrong ones from one person. One too late is gone.
 */
function claim({ state, botId, code, userId, chatId, name, now }: ClaimArgs): { state: PairingState; paired: boolean } {
  const p = state.pending;
  if (!p || p.botId !== botId || pairedWith(state, botId)) return { state, paired: false };
  if (p.expiresAt <= now) return { state: { ...state, pending: null }, paired: false };
  if (!sameToken(code, p.code)) return { state, paired: false };
  return { state: { ...state, paired: { botId, userId, chatId, name }, pending: null }, paired: true };
}

export type { Paired, PendingCode, PairingState };
export { PairingFile, PHONE_NEWS, newsOf, newCode, pairedWith, claim, parsePairing, CODE_TTL_MS };
