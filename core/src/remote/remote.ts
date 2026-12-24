// The bot of the processes that run Claudestrator: windows, background engines, the desktop app. Every one with the
// token starts one, and one of them polls: Telegram answers a second `getUpdates` of the same bot with 409. The lock is
// per token, in ~/.claudestrator/telegram/. The one that holds it is the hub (hub.ts): it polls, serves the dashboard
// for the phone (server.ts) through a tunnel (tunnel.ts), and every other process joins it with its folder, so the
// bot and the phone have every open folder. When the hub ends (its window closed), the others try for the lock at
// once: one of them is the hub then, and the rest join it.
import { promises as fs } from 'node:fs';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { takeLock } from '../daemon/discovery';
import { renew } from '../file-lock';
import type { EngineEvent, RemoteState } from '../wire';
import { TelegramBot } from './bot';
import { HubServer, hubPaths, joinHub, type HubPaths, type PageFiles, type WorkspaceProvider } from './hub';
import { PairingFile, pairedWith } from './pairing';
import { PageServer } from './server';
import { TelegramError, httpTelegram, parseMe, type TelegramApi } from './telegram';
import { Tunnel, type Spawn, type TunnelKind } from './tunnel';

interface RemoteArgs {
  token: string;
  home: string;
  /** This process's folder, as it is now; null with none open. */
  local: () => WorkspaceProvider | null;
  log: (level: 'info' | 'warn', message: string) => void;
  /** The built page, served while this process is the hub; null where the host has none: the bot alone, then. */
  files: PageFiles | null;
  /** The tunnel program to the phone (a string: why there is none, as the settings stand), and where a program is (null: not installed). */
  tunnel: TunnelKind | string;
  findTunnel: (command: string) => Promise<string | null>;
  api?: TelegramApi;
  spawnTunnel?: Spawn;
  /** How often one that is neither the hub nor joined to one looks again. */
  retryMs?: number;
}

const RETRY_MS = 30_000;
/** How soon a peer whose hub ended tries to be the hub: soon, but not all peers at once. */
const REJOIN_MS = 300;
/** How often the hub renews its lock: well within the minute after which a silent holder may have lost it (discovery.ts). */
const RENEW_MS = 20_000;
/** The locks this process holds: `takeLock` lets the same process take its own lock again. */
const held = new Set<string>();

/** While this process is the hub: its bot, the peers' folders by id (the first to join a folder is its), and the page. */
interface Hub {
  bot: TelegramBot;
  server: HubServer;
  peers: Map<string, WorkspaceProvider[]>;
  page: { server: PageServer; port: number; tunnel: Tunnel | null } | null;
}

class TelegramRemote {
  readonly #a: RemoteArgs;
  readonly #api: TelegramApi;
  readonly #lock: string;
  readonly #paths: HubPaths;
  #state: RemoteState = 'starting';
  #hub: Hub | null = null;
  /** While joined to another process's hub: how this folder's events reach it. */
  #peer: { event(e: EngineEvent): void; close(): void } | null = null;
  #timer: NodeJS.Timeout | undefined;
  #disposed = false;
  /** While this process is the hub: its run, which ends with the bot, the hub's servers and its lock. */
  #hubRun: Promise<void> | null = null;
  /** The bot, as Telegram named it; null until it answered. */
  me: { id: number; username: string } | null = null;
  /** The Mini App's address while this process serves it through its tunnel. */
  app: string | null = null;
  /** The tunnel to the phone as the settings have it now (a string: why there is none). */
  #tunnelKind: TunnelKind | string;

  constructor(args: RemoteArgs) {
    this.#a = args;
    this.#tunnelKind = args.tunnel;
    this.#api = args.api ?? httpTelegram(args.token);
    const id = crypto.createHash('sha256').update(args.token).digest('hex').slice(0, 16);
    this.#lock = path.join(args.home, '.claudestrator', 'telegram', `${id}.lock`);
    this.#paths = hubPaths({ home: args.home, botKey: id });
    void this.#attempt();
  }

  /** Polling (the hub), joined to another process's hub (`elsewhere`), or why neither. */
  get state(): RemoteState {
    return this.#state;
  }

  /** The folders the bot and the phone have: this process's first, then the peers'. */
  workspaces(): WorkspaceProvider[] {
    const local = this.#a.local();
    const all = local ? [local] : [];
    for (const [id, list] of this.#hub?.peers ?? []) if (list[0] && id !== local?.workspace.id) all.push(list[0]);
    return all;
  }

  onEvent(e: EngineEvent): void {
    if (this.#peer) return this.#peer.event(e);
    const local = this.#a.local();
    if (this.#hub && local) this.#hub.bot.onEvent(local.workspace, e);
  }

  /** This process opened another folder: as a peer it joins the hub again with it. */
  workspaceChanged(): void {
    this.#peer?.close();
  }

  /** Another tunnel (the settings changed): the bot and the page server go on, only the way to them changes. */
  setTunnel(kind: TunnelKind | string): void {
    this.#tunnelKind = kind;
    if (this.#hub?.page) this.#openTunnel(this.#hub.bot, this.#hub.page);
  }

  /**
   * Ends it before the process exits: the tunnel program at once, as a host that exits waits for no child of its own,
   * then the bot, the hub's servers and its lock, so another window can be the hub.
   */
  async shutdown(): Promise<void> {
    this.#hub?.page?.tunnel?.dispose();
    this.dispose();
    await this.#hubRun?.catch(() => undefined);
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#timer);
    this.#peer?.close();
    if (this.#hub) this.#hub.bot.stop();
    else this.#state = 'stopped';
  }

  #later(ms = this.#a.retryMs ?? RETRY_MS): void {
    if (this.#disposed) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#attempt(), ms);
    this.#timer.unref?.();
  }

  /** `#start`, whose failure (a lock that cannot be taken, a folder that cannot be made) is told and tried again. */
  async #attempt(): Promise<void> {
    try {
      await this.#start();
    } catch (e) {
      this.#a.log('warn', `Telegram: ${(e as Error).message}; trying again`);
      this.#later();
    }
  }

  async #start(): Promise<void> {
    if (this.#disposed || this.#hub || this.#peer) return;
    if (!this.me) {
      try {
        this.me = parseMe(await this.#api.call('getMe', {}));
      } catch (e) {
        if (e instanceof TelegramError && (e.code === 401 || e.code === 404)) {
          this.#state = 'rejected';
          this.#a.log('warn', 'Telegram does not know this bot token: make a new one with @BotFather and save it in the settings');
          return;
        }
        if (this.#state === 'starting') this.#a.log('warn', `Telegram: ${(e as Error).message}; trying again`);
        return this.#later();
      }
    }
    const mine = !held.has(this.#lock) && (await this.#take());
    if (this.#disposed) return mine ? this.#release() : undefined;
    if (mine) {
      const run = this.#beHub(this.me.id);
      this.#hubRun = run;
      return run;
    }
    this.#state = 'elsewhere';
    await this.#join();
  }

  /** Joins the hub with this process's folder; when the hub ends, tries for the lock again. */
  async #join(): Promise<void> {
    const local = this.#a.local();
    const peer = local ? await joinHub({ paths: this.#paths, provider: local, log: this.#a.log }).catch(() => null) : null;
    if (!peer) return this.#later();
    if (this.#disposed) return peer.close();
    this.#peer = peer;
    void peer.closed.then(() => {
      if (this.#peer !== peer) return;
      this.#peer = null;
      this.#later(REJOIN_MS + Math.floor(Math.random() * 700));
    });
  }

  async #beHub(botId: number): Promise<void> {
    held.add(this.#lock);
    const stopRenewing = renew({ file: this.#lock, text: String(process.pid), everyMs: RENEW_MS });
    this.#state = 'polling';
    const pairing = new PairingFile(this.#a.home);
    const peers = new Map<string, WorkspaceProvider[]>();
    const bot = new TelegramBot({ api: this.#api, botId, workspaces: () => this.workspaces(), pairing, log: this.#a.log });
    const server = new HubServer({
      paths: this.#paths,
      log: this.#a.log,
      onPeer: (p, joined) => {
        const id = p.workspace.id;
        const list = (peers.get(id) ?? []).filter((x) => x !== p);
        if (joined) list.push(p);
        if (list.length) peers.set(id, list);
        else peers.delete(id);
        // The folder's sessions were the leaver's: they sign in again.
        if (!joined) hub.page?.server.endWorkspace(id);
      },
      // A folder open in two processes (a window and its background engine) is told by the first only.
      onEvent: (p, e) => {
        if (peers.get(p.workspace.id)?.[0] === p && p.workspace.id !== this.#a.local()?.workspace.id) bot.onEvent(p.workspace, e);
      },
    });
    const hub: Hub = { bot, server, peers, page: null };
    this.#hub = hub;
    try {
      await server.listen();
    } catch (e) {
      this.#a.log('warn', `Telegram: other windows cannot join this one (${(e as Error).message}); the bot has this folder only`);
    }
    hub.page = await this.#servePage(bot, async () => pairedWith(await pairing.read(), botId)?.userId ?? null);
    const end = await bot.run();
    // The hub's socket and token first: the next hub puts its own there once it has the lock.
    await server.close();
    stopRenewing();
    await this.#release();
    hub.page?.tunnel?.dispose();
    hub.page?.server.close();
    this.#hub = null;
    this.app = null;
    this.#state = end;
  }

  /** The dashboard for the phone, while this process is the hub: its server on the loopback, and the tunnel to it. */
  async #servePage(bot: TelegramBot, owner: () => Promise<number | null>): Promise<Hub['page']> {
    if (!this.#a.files) return null;
    const server = new PageServer({ files: this.#a.files, workspaces: () => this.workspaces(), botToken: this.#a.token, owner, log: this.#a.log });
    let port: number;
    try {
      port = await server.listen();
    } catch (e) {
      this.#a.log('warn', `The dashboard for your phone did not start: ${(e as Error).message}`);
      return null;
    }
    const page = { server, port, tunnel: null };
    this.#openTunnel(bot, page);
    return page;
  }

  /** The tunnel of the settings to the page server, in place of the one there was. */
  #openTunnel(bot: TelegramBot, page: NonNullable<Hub['page']>): void {
    page.tunnel?.dispose();
    page.tunnel = null;
    if (this.app) {
      this.app = null;
      bot.setApp(null);
    }
    const kind = this.#tunnelKind;
    if (typeof kind === 'string') return this.#a.log('warn', `The dashboard is not reachable from your phone: ${kind}`);
    page.tunnel = new Tunnel({
      kind,
      port: page.port,
      find: this.#a.findTunnel,
      log: this.#a.log,
      ...(this.#a.spawnTunnel && { spawn: this.#a.spawnTunnel }),
      onUrl: (url) => {
        if (page.tunnel?.kind !== kind) return;
        this.app = url;
        bot.setApp(url);
      },
    });
  }

  async #take(): Promise<boolean> {
    await fs.mkdir(path.dirname(this.#lock), { recursive: true, mode: 0o700 });
    return takeLock({ lock: this.#lock, hub: this.#paths.socket });
  }

  /** Lets go of the lock, if it is still this process's. */
  async #release(): Promise<void> {
    held.delete(this.#lock);
    const holder = await fs.readFile(this.#lock, 'utf8').catch(() => '');
    if (holder === String(process.pid)) await fs.rm(this.#lock, { force: true });
  }
}

export type { RemoteArgs };
export { TelegramRemote };
