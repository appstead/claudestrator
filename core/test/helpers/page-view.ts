// A screen of the page (page/<file>.ts), run as the page runs it: the compiled script on a `window` of its own, with
// the shell (window.CS) reduced to what records what the screen draws and asks.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface PageView {
  enter(route: object): Promise<void>;
  refresh?(): Promise<void>;
  onPush?(msg: unknown): void;
  actions?: Record<string, (el: unknown) => unknown>;
  changes?: Record<string, (el: unknown) => unknown>;
}

interface PageOptions {
  /** `S.overview`, `S.route`, `S.ui`. */
  S: { overview: unknown; route?: object; ui?: object };
  /** What the host answers, by request. */
  answers?: Record<string, unknown>;
  /** Helpers of the shell the test draws or records with; one not given draws nothing. */
  shell?: Record<string, unknown>;
  /** What the browser or a host puts on `window`. */
  globals?: Record<string, unknown>;
  /** What the script reads of the document, when it does more than hold its regions. */
  dom?: Record<string, unknown>;
}

/** Runs `file` and gives its views, what each region was drawn with, and what was asked of the host (as plain data). */
function pageViews(file: string, { S, answers = {}, shell = {}, globals = {}, dom = {} }: PageOptions) {
  const regions: Record<string, string> = {};
  const asked: [string, unknown][] = [];
  const went: unknown[] = [];
  const plain = (v: unknown): unknown => (v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as unknown));
  const view = { innerHTML: '' };
  const views: Record<string, PageView> = {};
  const ask = async (method: string, params?: unknown): Promise<unknown> => {
    asked.push([method, plain(params)]);
    return method in answers ? answers[method] : null;
  };
  const known: Record<string, unknown> = {
    // The same object the test holds: it moves the page by setting `route`.
    S: Object.assign(S, { route: S.route ?? { name: 'home' }, ui: S.ui ?? {} }),
    views,
    esc,
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    plural: (n: number, word: string) => `${n} ${n === 1 ? word : `${word}s`}`,
    tilde: (dir: string) => dir,
    patch: (region: string, html: string) => ((regions[region] = html), true),
    $: (sel: string) => (sel === '#view' ? view : null),
    call: ask,
    attempt: ask,
    go: async (route: unknown) => void went.push(plain(route)),
    onScreen: () => true,
    loadOverview: async () => undefined,
    ...shell,
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : () => '') });
  class MutationObserver { observe() {} disconnect() {} }
  const window: Record<string, unknown> = { CS, ...globals };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'page', file), 'utf8'), { window, document: { body: {}, documentElement: {} }, MutationObserver, setTimeout, clearTimeout, console, URL, ...dom });
  return { regions, asked, went, views, view, window, CS: known };
}

export { pageViews };
