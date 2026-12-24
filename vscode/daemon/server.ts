// The background engine's socket: a client is heard once its hello carries the engine's token. One of this protocol
// may call every method; one of another protocol (a newer build that takes over) may only ask for the status and drain.
import * as fs from 'fs';
import * as net from 'net';

import { sameToken } from '../../core/src/daemon/discovery';
import { DAEMON_PROTOCOL, frame, lineReader, parseToDaemon } from '../../core/src/daemon/protocol';
import type { DaemonCalls, DaemonMethod, DaemonRequest, FromDaemon, Hello } from '../../core/src/daemon/protocol';

/** What the server does a client's bidding with. */
export interface DaemonTarget {
  /** A hello of this protocol: the window's settings and secrets. */
  hello(h: Hello): void;
  call<M extends DaemonMethod>(method: M, params: DaemonCalls[M]['params']): Promise<DaemonCalls[M]['value']>;
}

interface ServerOptions {
  socket: string;
  token: string;
  version: string;
  target: DaemonTarget;
  /** The number of clients heard changed. */
  onClients?: ((n: number) => void) | undefined;
  log: (level: 'info' | 'warn', message: string) => void;
}

/** How long a connection may stay without a right hello. */
const HELLO_MS = 5000;
/** What a client of another protocol may still ask. */
const ANY_PROTOCOL: readonly DaemonMethod[] = ['status', 'drain'];

interface Client {
  socket: net.Socket;
  /** Its protocol is this one's: everything is open to it, and pushes go to it. */
  same: boolean;
}

interface AnswerArgs {
  client: Client;
  req: DaemonRequest;
  send: (msg: FromDaemon) => void;
}

export class DaemonServer {
  readonly #opts: ServerOptions;
  readonly #server: net.Server;
  readonly #clients = new Set<Client>();

  constructor(opts: ServerOptions) {
    this.#opts = opts;
    this.#server = net.createServer((socket) => this.#accept(socket));
  }

  /** Listens on the socket (a stale one is replaced: the caller holds the folder's lock), readable by you only. */
  async listen(): Promise<void> {
    const { socket } = this.#opts;
    if (process.platform !== 'win32') await fs.promises.rm(socket, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(socket, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    if (process.platform !== 'win32') await fs.promises.chmod(socket, 0o600);
  }

  /** Clients of this protocol heard now. */
  get clients(): number {
    return [...this.#clients].filter((c) => c.same).length;
  }

  /** A push for every client of this protocol. */
  push(msg: FromDaemon): void {
    for (const c of this.#clients) if (c.same) c.socket.write(frame(msg));
  }

  /**
   * Takes no new connection, and its socket goes; the clients there stay. Before the folder's lock goes: closing removes
   * whatever is at the socket's path then, also the socket of an engine that took the folder meanwhile.
   */
  unlisten(): void {
    this.#server.close();
  }

  async close(): Promise<void> {
    for (const c of this.#clients) c.socket.destroy();
    this.#clients.clear();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #changed(): void {
    this.#opts.onClients?.(this.clients);
  }

  #accept(socket: net.Socket): void {
    let client: Client | null = null;
    const send = (msg: FromDaemon): void => void socket.write(frame(msg));
    const end = (why: string): void => {
      this.#opts.log('warn', `a client was cut off: ${why}`);
      socket.destroy();
    };
    const timer = setTimeout(() => end('no hello in time'), HELLO_MS);
    socket.on('close', () => {
      clearTimeout(timer);
      if (client && this.#clients.delete(client)) this.#changed();
    });
    socket.on('error', () => undefined);
    socket.on(
      'data',
      lineReader(
        (line) => {
          const r = parseToDaemon(line);
          if (!client) {
            // Nothing is said to one that does not prove itself, not even why.
            if (!r.ok || r.msg.type !== 'hello' || !sameToken(r.msg.token, this.#opts.token)) return end(r.ok ? 'not a hello with the right token' : r.error);
            clearTimeout(timer);
            const same = r.msg.protocol === DAEMON_PROTOCOL;
            client = { socket, same };
            this.#clients.add(client);
            if (same) this.#opts.target.hello(r.msg);
            send({ type: 'welcome', pid: process.pid, version: this.#opts.version, protocol: DAEMON_PROTOCOL });
            this.#changed();
            return;
          }
          if (!r.ok) {
            // A request it cannot read is answered when its id can be found, so the caller does not wait for ever.
            const id = /"id"\s*:\s*(\d+)/.exec(line);
            if (id) send({ type: 'res', id: Number(id[1]), ok: false, error: { code: 'bad_request', message: r.error } });
            return;
          }
          if (r.msg.type === 'hello') return send({ type: 'res', id: 0, ok: false, error: { code: 'bad_request', message: 'hello again' } });
          void this.#answer({ client, req: r.msg, send });
        },
        () => end('a line too long')
      )
    );
  }

  async #answer({ client, req, send }: AnswerArgs): Promise<void> {
    if (!client.same && !ANY_PROTOCOL.includes(req.method)) {
      send({ type: 'res', id: req.id, ok: false, error: { code: 'protocol_mismatch', message: `this engine speaks protocol ${DAEMON_PROTOCOL}: it only reports its status and drains` } });
      return;
    }
    try {
      // Each request's params were narrowed for its method by the parser.
      const value = await this.#opts.target.call(req.method, req.params as never);
      send({ type: 'res', id: req.id, ok: true, value });
    } catch (e) {
      const err = e as Error & { code?: unknown };
      send({ type: 'res', id: req.id, ok: false, error: { code: typeof err.code === 'string' ? err.code : 'failed', message: err.message || String(e) } });
    }
  }
}
