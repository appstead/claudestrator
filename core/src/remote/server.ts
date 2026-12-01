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
import type { Rpc } from '../wire';
import { checkInitData } from './initdata';
import type { Workspace, WorkspaceProvider } from './hub';

/** A page session the host made for one phone: its requests in, and its end. */
interface PageHandle {
  onMessage(msg: unknown): void;
  /** The page is in view again: what changed meanwhile is told once. */
  shown(): void;
  dispose(): void;
}

/** The built page this process serves: its folder, and its scripts in their order. */
interface PageFiles {
  dir: string;
  scripts: readonly string[];
}

interface PageServerArgs {
  files: PageFiles;
  /** The folders open now, this process's first: a session is of one of those with a page. */
  workspaces: () => readonly WorkspaceProvider[];
  botToken: string;
  /** The Telegram user the bot is paired with, now; null: no one, so no one signs in. */
  owner: () => Promise<number | null>;
  now?: () => number;
  log: (level: 'info' | 'warn', message: string) => void;
}

interface Session {
  workspace: string;
  handle: PageHandle;
  expiresAt: number;
  /** When the page last asked or listened: one gone a while is ended. */
  lastSeen: number;
  streams: Set<http.ServerResponse>;
  /** What came while no stream listened (a phone in a tunnel drops it now and then), sent when one does. */
  missed: string[];
}

const SESSION_MS = 12 * 60 * 60_000;
const IDLE_MS = 15 * 60_000;
const SWEEP_MS = 60_000;
const HEARTBEAT_MS = 25_000;
const MAX_MISSED = 500;
const MAX_AUTH_BODY = 16 * 1024;
const MAX_RPC_BODY = 1024 * 1024;
/** The shim the Telegram page loads before the dashboard's scripts (core/page/telegram.ts). */
const SHIM = 'telegram.js';
const TELEGRAM_SCRIPT = 'https://telegram.org/js/telegram-web-app.js';
const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WS_ID = /^[0-9a-f]{12}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const COMMON_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const CSP = [
  "default-src 'none'",
  `script-src 'self' ${new URL(TELEGRAM_SCRIPT).origin}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  // Telegram's web clients show a Mini App in a frame of theirs.
  'frame-ancestors https://web.telegram.org',
].join('; ');

/** The page the Mini App opens: the dashboard's scripts after Telegram's and the shim, nothing about you in it. */
function shell(scripts: readonly string[]): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
  <link rel="stylesheet" href="/page/app.css">
  <title>Claudestrator</title>
  <script src="${TELEGRAM_SCRIPT}"></script>
</head>
<body>
  <script src="/page/${SHIM}"></script>
  <div id="app"><div class="boot"><div class="spinner"></div></div></div>
  <div id="toasts" aria-live="polite"></div>
  <div id="modal-root"></div>
${scripts.map((name) => `  <script src="/page/${name}"></script>`).join('\n')}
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

class PageServer {
  readonly #a: PageServerArgs;
  readonly #now: () => number;
  readonly #sessions = new Map<string, Session>();
  readonly #files: ReadonlySet<string>;
  #server: http.Server | null = null;
  #sweep: NodeJS.Timeout | undefined;
  #heartbeat: NodeJS.Timeout | undefined;

  constructor(args: PageServerArgs) {
    this.#a = args;
    this.#now = args.now ?? Date.now;
    this.#files = new Set([...args.files.scripts, SHIM, 'app.css', 'tab-icon-orchestra.svg']);
  }

  /** Listens on the loopback, on a port of the system's choosing: the one it got. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.#handle(req, res).catch((e: Error) => this.#fail(res, e)));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.#server = server;
        this.#sweep = setInterval(() => this.#sweepSessions(), SWEEP_MS);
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
    if (route === 'GET /') return void res.writeHead(200, { ...COMMON_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP }).end(shell(this.#a.files.scripts));
    if (req.method === 'GET' && url.pathname.startsWith('/page/')) return this.#file(res, url.pathname.slice('/page/'.length));
    if (route === 'POST /auth') return this.#auth(req, res);
    if (route === 'POST /rpc') return this.#rpc(req, res);
    if (route === 'GET /events') return this.#events(req, res, url.searchParams.get('s') ?? '');
    res.writeHead(404, COMMON_HEADERS).end();
  }

  async #file(res: http.ServerResponse, name: string): Promise<void> {
    if (!this.#files.has(name)) return void res.writeHead(404, COMMON_HEADERS).end();
    const type = TYPES[path.extname(name)];
    const body = type ? await fs.readFile(path.join(this.#a.files.dir, name)).catch(() => null) : null;
    if (!type || !body) return void res.writeHead(404, COMMON_HEADERS).end();
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': type, 'cache-control': 'no-cache' }).end(body);
  }

  async #auth(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = parseJson(await readBody(req, MAX_AUTH_BODY));
    const initData = isRecord(body) && typeof body.initData === 'string' ? body.initData : '';
    const launch = checkInitData({ initData, botToken: this.#a.botToken, now: this.#now() });
    const owner = await this.#a.owner();
    if (!launch || owner === null || launch.userId !== owner) {
      if (launch) this.#a.log('warn', `The phone's page: Telegram user ${launch.userId} tried to open it; the bot is not paired with them`);
      return void res.writeHead(403, { ...COMMON_HEADERS, 'content-type': 'application/json' }).end(JSON.stringify({ error: 'This bot is not paired with you: pair it in Claudestrator’s settings' }));
    }
    const task = isRecord(body) && typeof body.task === 'string' && TASK_ID.test(body.task) ? body.task : null;
    // The folder asked for, while it is open; else this process's.
    const open = this.#a.workspaces().filter((p): p is WorkspaceProvider & { page: NonNullable<WorkspaceProvider['page']> } => p.page !== null);
    const asked = isRecord(body) && typeof body.workspace === 'string' && WS_ID.test(body.workspace) ? body.workspace : null;
    const provider = open.find((p) => p.workspace.id === asked) ?? open[0];
    if (!provider) return void res.writeHead(503, { ...COMMON_HEADERS, 'content-type': 'application/json' }).end(JSON.stringify({ error: 'No folder is open in Claudestrator on the computer' }));
    const token = crypto.randomBytes(32).toString('hex');
    const now = this.#now();
    const streams = new Set<http.ServerResponse>();
    const missed: string[] = [];
    // A task of another folder is not this one's: the page starts at the start then.
    const route = task && (!asked || asked === provider.workspace.id) ? { name: 'task', taskId: task } : null;
    const handle = provider.page({ post: (msg) => this.#push({ streams, missed }, msg), visible: () => streams.size > 0, route });
    this.#sessions.set(token, { workspace: provider.workspace.id, handle, expiresAt: now + SESSION_MS, lastSeen: now, streams, missed });
    const workspaces: Workspace[] = open.map((p) => p.workspace);
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ token, workspace: provider.workspace.id, workspaces }));
  }

  /** The session of a token, while it lasts; it counts as seen. */
  #session(token: string): Session | null {
    const s = token ? this.#sessions.get(token) : undefined;
    if (!s) return null;
    if (s.expiresAt <= this.#now()) {
      this.#end(token);
      return null;
    }
    s.lastSeen = this.#now();
    return s;
  }

  async #rpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const header = req.headers['x-cs-session'];
    const s = this.#session(typeof header === 'string' ? header : '');
    if (!s) return void res.writeHead(401, COMMON_HEADERS).end();
    const msg = parseJson(await readBody(req, MAX_RPC_BODY));
    res.writeHead(204, COMMON_HEADERS).end();
    if (!isRecord(msg) || msg.type !== 'req' || typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    if (!REMOTE_METHODS.has(msg.method as keyof Rpc)) return this.#push(s, { type: 'res', id: msg.id, ok: false, error: 'Not from the phone: do this at the computer' });
    s.handle.onMessage(msg);
  }

  #events(req: http.IncomingMessage, res: http.ServerResponse, token: string): void {
    const s = this.#session(token);
    if (!s) return void res.writeHead(401, COMMON_HEADERS).end();
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    const wasHidden = s.streams.size === 0;
    s.streams.add(res);
    for (const data of s.missed.splice(0)) res.write(data);
    if (wasHidden) s.handle.shown();
    req.on('close', () => {
      s.streams.delete(res);
      s.lastSeen = this.#now();
    });
  }

  #push(s: Pick<Session, 'streams' | 'missed'>, msg: unknown): void {
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    if (!s.streams.size) {
      s.missed.push(data);
      if (s.missed.length > MAX_MISSED) s.missed.shift();
      return;
    }
    for (const res of s.streams) res.write(data);
  }

  /** A comment now and then keeps a quiet stream open through the tunnel. */
  #beat(): void {
    for (const s of this.#sessions.values()) for (const res of s.streams) res.write(': \n\n');
  }

  #sweepSessions(): void {
    const now = this.#now();
    for (const [token, s] of this.#sessions) if (s.expiresAt <= now || (!s.streams.size && now - s.lastSeen > IDLE_MS)) this.#end(token);
  }

  #end(token: string): void {
    const s = this.#sessions.get(token);
    if (!s) return;
    this.#sessions.delete(token);
    for (const res of s.streams) res.end();
    s.handle.dispose();
  }
}

export type { PageFiles, PageHandle, PageServerArgs };
export { PageServer, shell };
