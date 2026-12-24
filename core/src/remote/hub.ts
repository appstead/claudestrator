// One bot for every window: the process that polls the bot (remote.ts) is the hub, and every other process with the
// same token (another window, the background engine of another folder) joins it as a peer over a local socket. A peer
// brings its folder: its engine's events reach the hub's bot, and the hub asks the peer for what the bot and the
// phone's page do in that folder. Only this user's processes get in: the socket's token is in a file only they read.
// Each side proves it holds the token without sending it (an HMAC of the other's nonce): a process that took the
// hub's address (on Windows, the first to make the pipe is its server) learns nothing and is asked nothing.
import * as net from 'node:net';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { ensurePrivateDir, socketPath } from '../daemon/discovery';
import { lineReader } from '../daemon/protocol';
import { writeReplacing } from '../files';
import type { EngineEvent, Route } from '../wire';
import type { BotEngine, BotOps } from './bot';
import type { PageHandle } from './server';
import { isRecord } from '../narrow';

/** A folder Claudestrator works in, as the phone and the bot name it: an id made from its path, and its name. */
interface Workspace {
  id: string;
  name: string;
}

/** A page session's maker: one per phone that opens the folder. */
type PageOpener = (args: { post: (msg: unknown) => void; visible: () => boolean; route: Route | null }) => PageHandle;

/** The built page a process has: its folder, and its scripts in their order. */
interface PageFiles {
  dir: string;
  scripts: readonly string[];
}

/** What a folder offers the bot and the phone: its engine's operations, and page sessions (none without a page). */
interface WorkspaceProvider {
  workspace: Workspace;
  engine: BotEngine;
  page: PageOpener | null;
  /** The page of the same version as its engine: windows opened before and after an update run together. */
  files?: PageFiles | null;
}

/** A folder's id: the same for every process that has it open. */
const workspaceOf = (root: string): Workspace => ({ id: crypto.createHash('sha256').update(root).digest('hex').slice(0, 12), name: path.basename(root) || root });

/** The events the bot tells: the rest stays with the folder's own windows. */
const BOT_EVENTS: ReadonlySet<EngineEvent['name']> = new Set(['permission', 'permissionDone', 'checkpoint', 'finished', 'limits']);

const HUB_PROTOCOL = 2;
const CALL_MS = 60_000;

/** Where the hub of a bot listens, and the token a peer proves itself with. */
interface HubPaths {
  socket: string;
  token: string;
}

function hubPaths({ home, botKey, platform = process.platform, tmp = os.tmpdir() }: { home: string; botKey: string; platform?: NodeJS.Platform; tmp?: string }): HubPaths {
  const dir = path.join(home, '.claudestrator', 'telegram');
  const name = `hub-${botKey}`;
  return {
    socket: platform === 'win32' ? `\\\\.\\pipe\\claudestrator-${name}` : socketPath({ dir: path.join(dir, name), name, tmp }),
    token: path.join(dir, `${name}.token`),
  };
}

type BotMethod = keyof BotOps;
const BOT_METHODS: ReadonlySet<string> = new Set<BotMethod>(['scenarios', 'tasks', 'task', 'start', 'answer', 'stop', 'resume']);

/** A nonce of one connection: 32 random bytes, as hex. */
const NONCE = /^[0-9a-f]{64}$/;
const nonce = (): string => crypto.randomBytes(32).toString('hex');

/** What proves a side holds the token: its HMAC over who speaks and the connection's two nonces. */
const proofOf = ({ token, who, hub, peer }: { token: string; who: 'peer' | 'hub'; hub: string; peer: string }): string => crypto.createHmac('sha256', token).update(`claudestrator-hub ${who} ${hub} ${peer}`).digest('hex');

/** Whether `proof` is what the side `who` would have made: compared in constant time. */
const proves = (proof: string, expected: string): boolean => proof.length === expected.length && crypto.timingSafeEqual(Buffer.from(proof), Buffer.from(expected));

/** What a peer says. */
type FromPeer =
  | { t: 'hello'; proof: string; nonce: string; protocol: number; workspace: Workspace; page: boolean; files: PageFiles | null }
  | { t: 'event'; e: EngineEvent }
  | { t: 'res'; id: number; ok: true; value: unknown }
  | { t: 'res'; id: number; ok: false; error: string }
  | { t: 'post'; session: string; msg: unknown };

/** What the hub says. */
type FromHub =
  | { t: 'challenge'; nonce: string }
  | { t: 'welcome'; proof: string }
  | { t: 'req'; id: number; method: BotMethod | 'permissionReply'; params: unknown }
  | { t: 'open'; session: string; route: Route | null }
  | { t: 'message'; session: string; msg: unknown }
  | { t: 'shown'; session: string }
  | { t: 'dispose'; session: string };

const isWorkspace = (v: unknown): v is Workspace => isRecord(v) && typeof v.id === 'string' && /^[0-9a-f]{12}$/.test(v.id) && typeof v.name === 'string';

/** The page a peer says it has; null for none, as from a version that did not say. */
function pageFilesOf(v: unknown): PageFiles | null {
  if (!isRecord(v) || typeof v.dir !== 'string' || !path.isAbsolute(v.dir) || !Array.isArray(v.scripts)) return null;
  const scripts = v.scripts.filter((s): s is string => typeof s === 'string' && /^[\w-]+\.js$/.test(s));
  return scripts.length === v.scripts.length ? { dir: v.dir, scripts } : null;
}

/** A line from a peer, narrowed; null for anything else. */
function parseFromPeer(line: string): FromPeer | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  switch (v.t) {
    case 'hello':
      return typeof v.proof === 'string' && typeof v.nonce === 'string' && NONCE.test(v.nonce) && typeof v.protocol === 'number' && isWorkspace(v.workspace) && typeof v.page === 'boolean' ? { t: 'hello', proof: v.proof, nonce: v.nonce, protocol: v.protocol, workspace: { id: v.workspace.id, name: v.workspace.name }, page: v.page, files: pageFilesOf(v.files) } : null;
    case 'event':
      return isRecord(v.e) && typeof v.e.name === 'string' && BOT_EVENTS.has(v.e.name as EngineEvent['name']) ? { t: 'event', e: v.e as EngineEvent } : null;
    case 'res':
      if (typeof v.id !== 'number') return null;
      return v.ok === true ? { t: 'res', id: v.id, ok: true, value: v.value } : { t: 'res', id: v.id, ok: false, error: typeof v.error === 'string' ? v.error : 'failed' };
    case 'post':
      return typeof v.session === 'string' ? { t: 'post', session: v.session, msg: v.msg } : null;
    default:
      return null;
  }
}

/** A line from the hub, narrowed; null for anything else. */
function parseFromHub(line: string): FromHub | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  switch (v.t) {
    case 'challenge':
      return typeof v.nonce === 'string' && NONCE.test(v.nonce) ? { t: 'challenge', nonce: v.nonce } : null;
    case 'welcome':
      return typeof v.proof === 'string' ? { t: 'welcome', proof: v.proof } : null;
    case 'req':
      return typeof v.id === 'number' && typeof v.method === 'string' && (BOT_METHODS.has(v.method) || v.method === 'permissionReply') ? { t: 'req', id: v.id, method: v.method as BotMethod | 'permissionReply', params: v.params } : null;
    case 'open':
      return typeof v.session === 'string' ? { t: 'open', session: v.session, route: isRecord(v.route) && typeof v.route.name === 'string' ? (v.route as unknown as Route) : null } : null;
    case 'message':
    case 'shown':
    case 'dispose':
      return typeof v.session === 'string' ? ({ t: v.t, session: v.session, ...(v.t === 'message' && { msg: v.msg }) } as FromHub) : null;
    default:
      return null;
  }
}

const send = (socket: net.Socket, msg: FromPeer | FromHub): void => void (socket.writable && socket.write(`${JSON.stringify(msg)}\n`));

// ---------- the hub's side ----------

interface HubArgs {
  paths: HubPaths;
  /** A peer joined with its folder, or left (null). */
  onPeer: (peer: WorkspaceProvider, joined: boolean) => void;
  /** An event of a peer's folder, with the peer it came from (a folder may be open in two processes). */
  onEvent: (peer: WorkspaceProvider, e: EngineEvent) => void;
  log: (level: 'info' | 'warn', message: string) => void;
}

/** A peer as the hub sees it: its folder's provider, over its connection. */
class PeerLink {
  readonly provider: WorkspaceProvider;
  readonly #socket: net.Socket;
  #nextId = 1;
  readonly #pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  readonly #sessions = new Map<string, (msg: unknown) => void>();

  constructor({ socket, workspace, page, files }: { socket: net.Socket; workspace: Workspace; page: boolean; files: PageFiles | null }) {
    this.#socket = socket;
    const call = (method: BotMethod | 'permissionReply', params: unknown): Promise<unknown> => this.#call(method, params);
    const ops: BotOps = {
      scenarios: () => call('scenarios', {}) as ReturnType<BotOps['scenarios']>,
      tasks: () => call('tasks', {}) as ReturnType<BotOps['tasks']>,
      task: (taskId) => call('task', { taskId }) as ReturnType<BotOps['task']>,
      start: (args) => call('start', args) as ReturnType<BotOps['start']>,
      answer: async (args) => void (await call('answer', args)),
      stop: async (taskId) => void (await call('stop', { taskId })),
      resume: async (taskId) => void (await call('resume', { taskId })),
    };
    this.provider = {
      workspace,
      files,
      // Whether the answer reached the peer's engine, and it was still waiting: what the bot tells the person.
      engine: { ops, permissionReply: async (requestId, allow) => (await call('permissionReply', { requestId, allow })) === true },
      page: page
        ? ({ post, route }) => {
            const session = crypto.randomBytes(12).toString('hex');
            this.#sessions.set(session, post);
            send(this.#socket, { t: 'open', session, route });
            return {
              onMessage: (msg) => send(this.#socket, { t: 'message', session, msg }),
              shown: () => send(this.#socket, { t: 'shown', session }),
              dispose: () => {
                this.#sessions.delete(session);
                send(this.#socket, { t: 'dispose', session });
              },
            };
          }
        : null,
    };
  }

  #call(method: BotMethod | 'permissionReply', params: unknown): Promise<unknown> {
    if (!this.#socket.writable) return Promise.reject(new Error(`${this.provider.workspace.name} is no longer open`));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${this.provider.workspace.name} did not answer`));
      }, CALL_MS);
      this.#pending.set(id, { resolve, reject, timer });
      send(this.#socket, { t: 'req', id, method, params });
    });
  }

  answered(msg: Extract<FromPeer, { t: 'res' }>): void {
    const p = this.#pending.get(msg.id);
    if (!p) return;
    this.#pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.value);
    else p.reject(new Error(msg.error));
  }

  posted(msg: Extract<FromPeer, { t: 'post' }>): void {
    this.#sessions.get(msg.session)?.(msg.msg);
  }

  /** The peer is gone: what waits on it fails. */
  closed(): void {
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`${this.provider.workspace.name} is no longer open`));
    }
    this.#pending.clear();
    this.#sessions.clear();
  }
}

class HubServer {
  readonly #a: HubArgs;
  #server: net.Server | null = null;
  readonly #sockets = new Set<net.Socket>();

  constructor(args: HubArgs) {
    this.#a = args;
  }

  /** Listens, and writes the token peers prove themselves with. */
  async listen(): Promise<void> {
    const { socket, token: tokenFile } = this.#a.paths;
    await fs.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    if (!socket.startsWith('\\\\.\\pipe')) {
      // The socket's folder may be in the shared temp folder: it must be yours, and no link, before a socket goes in it.
      await ensurePrivateDir(path.dirname(socket));
      await fs.rm(socket, { force: true });
    }
    const token = crypto.randomBytes(32).toString('hex');
    await writeReplacing(tokenFile, token, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((s) => this.#accept(s, token));
      server.once('error', reject);
      server.listen(socket, () => {
        this.#server = server;
        resolve();
      });
    });
    if (!socket.startsWith('\\\\.\\pipe')) await fs.chmod(socket, 0o600).catch(() => undefined);
  }

  /** Resolves once its socket and token are gone: only then may another process be the hub, with its own at the same paths. */
  async close(): Promise<void> {
    this.#server?.close();
    this.#server = null;
    for (const s of this.#sockets) s.destroy();
    await fs.rm(this.#a.paths.token, { force: true }).catch(() => undefined);
  }

  #accept(s: net.Socket, token: string): void {
    this.#sockets.add(s);
    let link: PeerLink | null = null;
    const hello = setTimeout(() => link || s.destroy(), 5000);
    const mine = nonce();
    const read = lineReader(
      (line) => {
        const msg = parseFromPeer(line);
        if (!msg) return;
        if (!link) {
          if (msg.t !== 'hello' || msg.protocol !== HUB_PROTOCOL || !proves(msg.proof, proofOf({ token, who: 'peer', hub: mine, peer: msg.nonce }))) return void s.destroy();
          clearTimeout(hello);
          link = new PeerLink({ socket: s, workspace: msg.workspace, page: msg.page, files: msg.files });
          send(s, { t: 'welcome', proof: proofOf({ token, who: 'hub', hub: mine, peer: msg.nonce }) });
          this.#a.onPeer(link.provider, true);
          return;
        }
        if (msg.t === 'event') this.#a.onEvent(link.provider, msg.e);
        else if (msg.t === 'res') link.answered(msg);
        else if (msg.t === 'post') link.posted(msg);
      },
      () => s.destroy()
    );
    s.on('data', read);
    s.on('error', () => undefined);
    send(s, { t: 'challenge', nonce: mine });
    s.on('close', () => {
      clearTimeout(hello);
      this.#sockets.delete(s);
      if (!link) return;
      link.closed();
      this.#a.onPeer(link.provider, false);
    });
  }
}

// ---------- a peer's side ----------

interface PeerArgs {
  paths: HubPaths;
  provider: WorkspaceProvider;
  log: (level: 'info' | 'warn', message: string) => void;
}

/**
 * This process's folder, joined to the hub: its events go up, the hub's requests and phone sessions come down and are
 * answered here. Resolves to the connection once welcomed; null when there is no hub to join.
 */
async function joinHub({ paths, provider, log }: PeerArgs): Promise<{ event(e: EngineEvent): void; close(): void; closed: Promise<void> } | null> {
  const token = (await fs.readFile(paths.token, 'utf8').catch(() => '')).trim();
  if (!token) return null;
  return new Promise((resolve) => {
    const s = net.connect(paths.socket);
    const sessions = new Map<string, PageHandle>();
    let welcomed = false;
    let done!: () => void;
    const closed = new Promise<void>((r) => (done = r));
    const timer = setTimeout(() => s.destroy(), 5000);
    const mine = nonce();
    let theirs: string | null = null;
    const handle = async (msg: FromHub): Promise<void> => {
      switch (msg.t) {
        case 'challenge':
        case 'welcome':
          return;
        case 'req': {
          try {
            const value = await answer({ provider, method: msg.method, params: msg.params });
            send(s, { t: 'res', id: msg.id, ok: true, value: value ?? null });
          } catch (e) {
            send(s, { t: 'res', id: msg.id, ok: false, error: (e as Error).message });
          }
          return;
        }
        case 'open': {
          if (!provider.page) return;
          const session = msg.session;
          sessions.set(session, provider.page({ post: (m) => send(s, { t: 'post', session, msg: m }), visible: () => true, route: msg.route }));
          return;
        }
        case 'message':
          return sessions.get(msg.session)?.onMessage(msg.msg);
        case 'shown':
          return sessions.get(msg.session)?.shown();
        case 'dispose':
          sessions.get(msg.session)?.dispose();
          sessions.delete(msg.session);
          return;
        default: {
          const unknown: never = msg;
          return unknown;
        }
      }
    };
    const read = lineReader(
      (line) => {
        const msg = parseFromHub(line);
        if (!msg) return;
        if (theirs === null) {
          if (msg.t !== 'challenge') return void s.destroy();
          theirs = msg.nonce;
          send(s, { t: 'hello', proof: proofOf({ token, who: 'peer', hub: theirs, peer: mine }), nonce: mine, protocol: HUB_PROTOCOL, workspace: provider.workspace, page: Boolean(provider.page), files: provider.files ?? null });
          return;
        }
        if (!welcomed) {
          // A hub that does not hold the token is no hub of this user's: it is told nothing more, and asked nothing.
          if (msg.t !== 'welcome' || !proves(msg.proof, proofOf({ token, who: 'hub', hub: theirs, peer: mine }))) return void s.destroy();
          welcomed = true;
          clearTimeout(timer);
          resolve({
            event: (e) => BOT_EVENTS.has(e.name) && send(s, { t: 'event', e }),
            close: () => s.destroy(),
            closed,
          });
          return;
        }
        handle(msg).catch((e: Error) => log('warn', `Telegram: ${e.message}`));
      },
      () => s.destroy()
    );
    s.on('data', read);
    s.on('error', () => undefined);
    s.on('close', () => {
      clearTimeout(timer);
      for (const h of sessions.values()) h.dispose();
      sessions.clear();
      done();
      if (!welcomed) resolve(null);
    });
  });
}

interface AnswerArgs {
  provider: WorkspaceProvider;
  method: BotMethod | 'permissionReply';
  params: unknown;
}

/** A request of the hub, done by this folder's engine. */
async function answer({ provider, method, params }: AnswerArgs): Promise<unknown> {
  const p = isRecord(params) ? params : {};
  const str = (k: string): string => {
    const v = p[k];
    if (typeof v !== 'string') throw new Error(`${method}: ${k} is missing`);
    return v;
  };
  const ops = provider.engine.ops;
  switch (method) {
    case 'scenarios':
      return ops.scenarios();
    case 'tasks':
      return ops.tasks();
    case 'task':
      return ops.task(str('taskId'));
    case 'start':
      return ops.start({ text: str('text'), ...(typeof p.scenario === 'string' && { scenario: p.scenario }) });
    case 'answer':
      return ops.answer({ taskId: str('taskId'), option: str('option'), ...(typeof p.at === 'string' && { at: p.at }), ...(typeof p.feedback === 'string' && { feedback: p.feedback }), ...(p.confirmed === true && { confirmed: true }) });
    case 'stop':
      return ops.stop(str('taskId'));
    case 'resume':
      return ops.resume(str('taskId'));
    case 'permissionReply':
      return provider.engine.permissionReply(str('requestId'), p.allow === true);
    default: {
      const unknown: never = method;
      throw new Error(`unknown request ${String(unknown)}`);
    }
  }
}

export type { Workspace, WorkspaceProvider, PageOpener, PageFiles, HubPaths };
export { HubServer, joinHub, hubPaths, workspaceOf, BOT_EVENTS };
