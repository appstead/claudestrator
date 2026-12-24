// What the plugins have for you, for Home, the rail and the phone: a plugin's backend answers
// `GET /claudestrator/news` with how much waits there and the first of it. A backend without that address has no news.
// Asked of the plugins whose program you allowed, at most once a minute, while a page is looking.
import type { BackendSpec } from './plugin-backends';
import type { PluginNews, PluginNewsItem } from './wire';

/** The items a plugin may show; the rest is behind its count. */
const MOST = 5;
const PAGE = /^[a-z][a-z0-9-]{0,63}$/;

const record = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
/** A line of text, on one line and no longer than a row holds. */
const line = (v: unknown, most: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, most) : '');

function newsItem(v: unknown): PluginNewsItem | null {
  const r = record(v);
  const title = line(r?.title, 200);
  if (!r || !title || typeof r.page !== 'string' || !PAGE.test(r.page)) return null;
  const text = line(r.text, 200);
  const action = line(r.action, 24);
  return { page: r.page, title, ...(text && { text }), ...(action && { action }), ...(typeof r.id === 'string' && r.id && r.id.length <= 300 && { id: r.id }) };
}

/** A backend's answer as news; null for one that says nothing (no title) or is no news at all. */
export function readNews(v: unknown): PluginNews | null {
  const r = record(v);
  const title = line(r?.title, 120);
  if (!r || !title) return null;
  const items = (Array.isArray(r.items) ? r.items : []).slice(0, MOST).flatMap((i) => newsItem(i) ?? []);
  const count = typeof r.count === 'number' && Number.isInteger(r.count) && r.count > 0 ? Math.min(r.count, 999) : 0;
  return { title, count, tone: r.tone === 'you' || r.tone === 'run' ? r.tone : 'plain', items };
}

export interface PluginNewsDeps {
  /** Asks a plugin's backend; null when it is not allowed to run or has no news. */
  ask: (spec: BackendSpec) => Promise<unknown>;
  /** Something changed: the page reads the overview again. */
  changed: () => void;
  now?: () => number;
}

/** How long an answer stands before the next look asks again. */
const FRESH_MS = 60_000;

/** The last news of each plugin, read again in the background when a page looks and it is a minute old. */
export class PluginNewsFeed {
  readonly #d: PluginNewsDeps;
  readonly #known = new Map<string, { at: number; news: PluginNews | null }>();
  readonly #asking = new Set<string>();

  constructor(deps: PluginNewsDeps) {
    this.#d = deps;
  }

  /** What is known now, by library file; what is old is asked for, and `changed` says when it differs. */
  of(specs: readonly BackendSpec[]): Record<string, PluginNews> {
    const now = (this.#d.now ?? Date.now)();
    for (const s of specs) if (now - (this.#known.get(s.file)?.at ?? -Infinity) >= FRESH_MS) void this.refresh(s);
    return Object.fromEntries(specs.flatMap((s) => {
      const news = this.#known.get(s.file)?.news;
      return news ? [[s.file, news]] : [];
    }));
  }

  /** Asks one plugin now: you did something in it. One that does not answer keeps no old news. */
  async refresh(spec: BackendSpec): Promise<void> {
    if (this.#asking.has(spec.file)) return;
    this.#asking.add(spec.file);
    try {
      const news = readNews(await this.#d.ask(spec).catch(() => null));
      const before = this.#known.get(spec.file)?.news ?? null;
      this.#known.set(spec.file, { at: (this.#d.now ?? Date.now)(), news });
      if (JSON.stringify(before) !== JSON.stringify(news)) this.#d.changed();
    } finally {
      this.#asking.delete(spec.file);
    }
  }
}
