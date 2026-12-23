// The dashboard for the phone: the same page (core/page) a window shows, served over HTTP on the loopback for the
// Telegram Mini App, which reaches it through a tunnel (tunnel.ts). The page signs in with what Telegram signed
// (`initData`, initdata.ts) and gets a session: its requests go up as `POST /rpc`, what it hears comes down as
// server-sent events. Only the person the bot is paired with gets a session, and a session asks only what the phone
// may (REMOTE_METHODS). A session is of one folder (hub.ts): the page signs in for the one it was opened at, and to
// switch folders signs in again.
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { REMOTE_METHODS } from '../requests';
import { PUBLISHING_ANSWERS, publishes } from '../protocol';
import type { Rpc } from '../wire';
import { checkInitData, MAX_AGE_S } from './initdata';
import type { PageFiles, Workspace, WorkspaceProvider } from './hub';
import { isRecord } from '../narrow';

/** A page session the host made for one phone: its requests in, and its end. */
interface PageHandle {
  onMessage(msg: unknown): void;
  /** The page is in view again: what changed meanwhile is told once. */
  shown(): void;
  dispose(): void;
}

interface PageServerArgs {
  /** This process's page: for a folder that has none of its own to show. */
  files: PageFiles;
  /** The folders open now, this process's first: a session is of one of those with a page. */
  workspaces: () => readonly WorkspaceProvider[];
  botToken: string;
  /** The Telegram user the bot is paired with, now; null: no one, so no one signs in, and a session of someone the
   * bot is no longer paired with (unpaired, paired anew) ends. */
  owner: () => Promise<number | null>;
  now?: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
}

/** What came while no stream listened (a phone in a tunnel drops it now and then), sent when one does: bounded. */
interface Backlog {
  items: string[];
  bytes: number;
}

interface Session {
  workspace: string;
  /** The Telegram user it is for. */
  userId: number;
  handle: PageHandle;
  /** When the page last asked or listened: one gone a while is ended. */
  lastSeen: number;
  streams: Set<http.ServerResponse>;
  missed: Backlog;
}

/** A session none asked from for this long is ended, a listening page or not. */
const SESSION_IDLE_MS = 2 * 60 * 60_000;
/** The requests that post on the task's Jira issue: they go only with the person's yes, which the page asks for (telegram.ts). */
const POSTS_OUT: ReadonlySet<string> = new Set<keyof Rpc>(['postReport', 'retryComment']);
/** One with no stream listening ends sooner. */
const IDLE_MS = 15 * 60_000;
const MAX_SESSIONS = 5;
const SWEEP_MS = 60_000;
const HEARTBEAT_MS = 25_000;
const MAX_MISSED = 500;
const MAX_MISSED_BYTES = 2 * 1024 * 1024;
/** A stream whose phone does not read (a tunnel that stalled) is closed past this much unsent: the page reconnects. */
const MAX_STREAM_BUFFER = 4 * 1024 * 1024;
const MAX_AUTH_BODY = 16 * 1024;
const MAX_RPC_BODY = 1024 * 1024;
/** The shim the Telegram page loads before the dashboard's scripts (core/page/telegram.ts). */
const SHIM = 'telegram.js';
const TELEGRAM_SCRIPT = 'https://telegram.org/js/telegram-web-app.js';
const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WS_ID = /^[0-9a-f]{12}$/;

const COMMON_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const CSP = [
  "default-src 'none'",
  `script-src 'self' ${new URL(TELEGRAM_SCRIPT).origin}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  'font-src data:',
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  // Telegram's web clients show a Mini App in a frame of theirs.
  'frame-ancestors https://web.telegram.org',
].join('; ');

/** The page the Mini App opens: the dashboard's scripts after Telegram's and the shim, nothing about you in it. */
function shell({ scripts, base }: { scripts: readonly string[]; base: string }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
  <link rel="stylesheet" href="${base}/app.css">
  <title>Claudestrator</title>
  <script src="${TELEGRAM_SCRIPT}"></script>
</head>
<body>
  <script src="${base}/${SHIM}"></script>
  <div id="app"><div class="boot"><div class="spinner"></div></div></div>
  <div id="toasts" aria-live="polite"></div>
  <div id="modal-root"></div>
${scripts.map((name) => `  <script src="${base}/${name}"></script>`).join('\n')}
</body>
</html>`;
}

class BodyTooLarge extends Error {}

async function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

interface WriteArgs {
  s: Pick<Session, 'streams'>;
  res: http.ServerResponse;
  data: string;
}

class PageServer {
  readonly #a: PageServerArgs;
  readonly #now: () => number;
  readonly #sessions = new Map<string, Session>();
  /** The launches that signed in, by their signature, until they are too old to be good anyway. */
  readonly #launches = new Map<string, number>();
  #server: http.Server | null = null;
  #sweep: NodeJS.Timeout | undefined;
  #heartbeat: NodeJS.Timeout | undefined;

  constructor(args: PageServerArgs) {
    this.#a = args;
    this.#now = args.now ?? Date.now;
  }

  /** Listens on the loopback, on a port of the system's choosing: the one it got. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.#handle(req, res).catch((e: Error) => this.#fail(res, e)));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.#server = server;
        this.#sweep = setInterval(() => void this.#sweepSessions().catch((e: Error) => this.#a.log('warn', `The phone's page: ${e.message}`)), SWEEP_MS);
        this.#heartbeat = setInterval(() => this.#beat(), HEARTBEAT_MS);
        this.#sweep.unref?.();
        this.#heartbeat.unref?.();
        resolve((server.address() as { port: number }).port);
      });
    });
  }

  /** Ends every session and stops listening. */
  close(): void {
    clearInterval(this.#sweep);
    clearInterval(this.#heartbeat);
    for (const token of [...this.#sessions.keys()]) this.#end(token);
    this.#server?.close();
    this.#server?.closeAllConnections?.();
    this.#server = null;
  }

  /** How many phones have a session (tests). */
  get sessions(): number {
    return this.#sessions.size;
  }

  /** A folder was closed: its phones' sessions end, and their pages sign in again (to another folder). */
  endWorkspace(id: string): void {
    for (const [token, s] of this.#sessions) if (s.workspace === id) this.#end(token);
  }

  #fail(res: http.ServerResponse, e: Error): void {
    if (e instanceof BodyTooLarge) return void (res.headersSent || res.writeHead(413, COMMON_HEADERS).end());
    this.#a.log('warn', `The phone's page: ${e.message}`);
    if (!res.headersSent) res.writeHead(500, COMMON_HEADERS).end();
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /') {
      const id = this.#folder(url.searchParams.get('ws'))?.workspace.id;
      const { scripts } = await this.#filesOf(id);
      return void res.writeHead(200, { ...COMMON_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP }).end(shell({ scripts, base: id ? `/page/${id}` : '/page' }));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/page/')) return this.#file(res, url.pathname.slice('/page/'.length));
    if (route === 'POST /auth') return this.#auth(req, res);
    if (route === 'POST /rpc') return this.#rpc(req, res);
    if (route === 'GET /events') return this.#events(req, res);
    res.writeHead(404, COMMON_HEADERS).end();
  }

  /** The folders the phone can open: those with a page. */
  #open(): (WorkspaceProvider & { page: NonNullable<WorkspaceProvider['page']> })[] {
    return this.#a.workspaces().filter((p): p is WorkspaceProvider & { page: NonNullable<WorkspaceProvider['page']> } => p.page !== null);
  }

  /** The folder asked for, while it is open; else this process's. */
  #folder(asked: unknown) {
    const open = this.#open();
    return open.find((p) => p.workspace.id === asked) ?? open[0];
  }

  /**
   * The page of a folder: its own process's, as another version's page may not know what its engine says. This
   * process's when the folder names none, or an update has removed it.
   */
  async #filesOf(id: string | undefined): Promise<PageFiles> {
    const files = this.#open().find((p) => p.workspace.id === id)?.files;
    const there = files && (await fs.access(path.join(files.dir, 'app.css')).then(() => true, () => false));
    return there ? files : this.#a.files;
  }

  /** A file of the page: `<folder>/<name>`, or `<name>` with no folder open. */
  async #file(res: http.ServerResponse, asked: string): Promise<void> {
    const [name = '', id] = asked.split('/', 2).reverse();
    const { dir, scripts } = await this.#filesOf(id);
    if (asked.split('/').length > 2 || ![...scripts, SHIM, 'app.css', 'tab-icon-orchestra.svg'].includes(name)) return void res.writeHead(404, COMMON_HEADERS).end();
    const type = TYPES[path.extname(name)];
    const body = type ? await fs.readFile(path.join(dir, name)).catch(() => null) : null;
    if (!type || !body) return void res.writeHead(404, COMMON_HEADERS).end();
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': type, 'cache-control': 'no-cache' }).end(body);
  }

  async #auth(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = parseJson(await readBody(req, MAX_AUTH_BODY));
    const reply = (status: number, error: string) => void res.writeHead(status, { ...COMMON_HEADERS, 'content-type': 'application/json' }).end(JSON.stringify({ error }));
    const initData = isRecord(body) && typeof body.initData === 'string' ? body.initData : '';
    const before = isRecord(body) && typeof body.session === 'string' ? body.session : '';
    // Who it is: the page's own session while it holds (switching folders, a reload), else what Telegram signed, once.
    const previous = before ? await this.#session(before) : null;
    let userId: number;
    if (previous) userId = previous.userId;
    else {
      const launch = checkInitData({ initData, botToken: this.#a.botToken, now: this.#now() });
      if (!launch) return reply(403, 'This page’s sign-in is out of date: close it and open it again from the bot');
      if (this.#launches.has(launch.hash)) return reply(403, 'This page’s sign-in was used already: close it and open it again from the bot');
      userId = launch.userId;
      this.#launches.set(launch.hash, this.#now() + MAX_AGE_S * 1000);
    }
    const owner = await this.#a.owner();
    if (owner === null || userId !== owner) {
      this.#a.log('warn', `The phone's page: Telegram user ${userId} tried to open it; the bot is not paired with them`);
      return reply(403, 'This bot is not paired with you: pair it in Claudestrator’s settings');
    }
    const task = isRecord(body) && typeof body.task === 'string' && TASK_ID.test(body.task) ? body.task : null;
    const asked = isRecord(body) && typeof body.workspace === 'string' && WS_ID.test(body.workspace) ? body.workspace : null;
    const provider = this.#folder(asked);
    if (!provider) return reply(503, 'No folder is open in Claudestrator on the computer');
    if (previous) this.#end(before);
    // The most phones at once: the one that signed in longest ago makes room.
    while (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#end(oldest);
    }
    const token = crypto.randomBytes(32).toString('hex');
    const streams = new Set<http.ServerResponse>();
    const missed: Backlog = { items: [], bytes: 0 };
    // A task of another folder is not this one's: the page starts at the start then.
    const route = task && (!asked || asked === provider.workspace.id) ? { name: 'task', taskId: task } : null;
    const handle = provider.page({ post: (msg) => this.#push({ streams, missed }, msg), visible: () => streams.size > 0, route });
    this.#sessions.set(token, { workspace: provider.workspace.id, userId, handle, lastSeen: this.#now(), streams, missed });
    const workspaces: Workspace[] = this.#open().map((p) => p.workspace);
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ token, workspace: provider.workspace.id, workspaces, publishing: PUBLISHING_ANSWERS, methods: [...REMOTE_METHODS] }));
  }

  /** The session of a token, while it lasts and the bot is still paired with its person; it counts as seen. */
  async #session(token: string): Promise<Session | null> {
    const s = token ? this.#sessions.get(token) : undefined;
    if (!s) return null;
    if (this.#now() - s.lastSeen > SESSION_IDLE_MS) {
      this.#end(token);
      return null;
    }
    // Unpaired or paired anew (in this process or another): the page signed in for someone the bot no longer answers.
    if ((await this.#a.owner()) !== s.userId) {
      this.#end(token);
      return null;
    }
    if (this.#sessions.get(token) !== s) return null;
    s.lastSeen = this.#now();
    return s;
  }

  async #rpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const header = req.headers['x-cs-session'];
    const s = await this.#session(typeof header === 'string' ? header : '');
    if (!s) return void res.writeHead(401, COMMON_HEADERS).end();
    const msg = parseJson(await readBody(req, MAX_RPC_BODY));
    res.writeHead(204, COMMON_HEADERS).end();
    if (!isRecord(msg) || msg.type !== 'req' || typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    if (!REMOTE_METHODS.has(msg.method as keyof Rpc)) return this.#push(s, { type: 'res', id: msg.id, ok: false, error: 'Not from the phone: do this at the computer' });
    // What sends something out (a push, a review, a Jira comment) goes only with the person's yes, which the page asks
    // for in Telegram's own dialog (telegram.ts) and says in `confirmed`.
    const p = isRecord(msg.params) ? msg.params : {};
    if (msg.method === 'answer' && typeof p.checkpointId === 'string' && typeof p.option === 'string' && publishes(p.checkpointId, p.option) && p.confirmed !== true) {
      return this.#push(s, { type: 'res', id: msg.id, ok: false, error: `${p.option} sends this out: confirm it first` });
    }
    // A report or a comment posted on the Jira issue is sent out too.
    if (POSTS_OUT.has(msg.method) && p.confirmed !== true) return this.#push(s, { type: 'res', id: msg.id, ok: false, error: 'This posts on the Jira issue: confirm it first' });
    // Deleting cannot be undone: the computer asks in a modal, which the phone has not.
    if (msg.method === 'deleteTask' && p.confirmed !== true) return this.#push(s, { type: 'res', id: msg.id, ok: false, error: 'Deleting a task cannot be undone: confirm it first' });
    s.handle.onMessage(msg);
  }

  /** The stream of a session: its token comes in a header, never in the address (which tunnels and proxies log). */
  async #events(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const header = req.headers['x-cs-session'];
    const s = await this.#session(typeof header === 'string' ? header : '');
    if (!s) return void res.writeHead(401, COMMON_HEADERS).end();
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    const wasHidden = s.streams.size === 0;
    s.streams.add(res);
    const backlog = s.missed.items.splice(0);
    s.missed.bytes = 0;
    for (const data of backlog) this.#write({ s, res, data });
    if (wasHidden) s.handle.shown();
    req.on('close', () => {
      s.streams.delete(res);
      s.lastSeen = this.#now();
    });
  }

  /** Writes to one stream; one that is not read (the phone's tunnel stalled) is closed rather than held in memory. */
  #write({ s, res, data }: WriteArgs): void {
    if (res.writableLength > MAX_STREAM_BUFFER) {
      s.streams.delete(res);
      res.destroy();
      return;
    }
    res.write(data);
  }

  #push(s: Pick<Session, 'streams' | 'missed'>, msg: unknown): void {
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    if (!s.streams.size) {
      s.missed.items.push(data);
      s.missed.bytes += data.length;
      while (s.missed.items.length > MAX_MISSED || s.missed.bytes > MAX_MISSED_BYTES) s.missed.bytes -= s.missed.items.shift()?.length ?? s.missed.bytes;
      return;
    }
    for (const res of [...s.streams]) this.#write({ s, res, data });
  }

  /** A comment now and then keeps a quiet stream open through the tunnel. */
  #beat(): void {
    for (const s of this.#sessions.values()) for (const res of [...s.streams]) this.#write({ s, res, data: ': \n\n' });
  }

  /** Ends the sessions gone idle, and those of someone the bot is no longer paired with: a page that only listens
   * asks nothing that would end it. */
  async #sweepSessions(): Promise<void> {
    const now = this.#now();
    for (const [token, s] of this.#sessions) if (now - s.lastSeen > SESSION_IDLE_MS || (!s.streams.size && now - s.lastSeen > IDLE_MS)) this.#end(token);
    for (const [hash, until] of this.#launches) if (until <= now) this.#launches.delete(hash);
    if (!this.#sessions.size) return;
    const owner = await this.#a.owner();
    for (const [token, s] of this.#sessions) if (s.userId !== owner) this.#end(token);
  }

  #end(token: string): void {
    const s = this.#sessions.get(token);
    if (!s) return;
    this.#sessions.delete(token);
    for (const res of s.streams) res.end();
    s.handle.dispose();
  }
}

export type { PageHandle, PageServerArgs };
export { PageServer, shell };
