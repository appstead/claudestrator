// One connection to a background engine: hello with its token, then calls answered by id, and its pushes. A window's
// client (vscode/src/daemon-client.ts) and the desktop's machines (machines.ts, over ssh) both talk through it.
import * as net from 'net';

import { DAEMON_PROTOCOL, frame, lineReader, parseFromDaemon } from './protocol';
import type { DaemonCalls, DaemonClientKind, DaemonMethod, FromDaemon, HostSettings, Secrets } from './protocol';

/** How long the engine gets to welcome a hello, and by default to answer a call. */
export const ANSWER_MS = 30_000;

export interface Connection {
  pid: number;
  version: string;
  protocol: number;
  /** Calls the engine; `timeoutMs` null waits for its answer as long as it takes (a wait). */
  call<M extends DaemonMethod>(method: M, params: DaemonCalls[M]['params'], opts?: { timeoutMs?: number | null }): Promise<DaemonCalls[M]['value']>;
  /** Once the connection is gone (closed here, or by the engine): calls still waiting fail. */
  onClose(fn: () => void): void;
  close(): void;
}

interface OpenArgs {
  socket: string;
  token: string;
  client: DaemonClientKind;
  /** A window's settings and secrets, which the engine takes; none for a client that only asks. */
  host?: { settings: HostSettings; secrets: Secrets } | undefined;
  /** What the engine pushes besides its answers. */
  onPush?: ((msg: FromDaemon) => void) | undefined;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout | undefined;
}

interface ConnArgs {
  pid: number;
  version: string;
  protocol: number;
}

/** Connects, says hello, and resolves once welcomed; a wrong token or a deaf engine is an error with its code. */
export function openConnection({ socket, token, client, host, onPush }: OpenArgs): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const s = net.connect(socket);
    const pending = new Map<number, Pending>();
    const closers: (() => void)[] = [];
    let nextId = 1;
    /** The socket closed: what is asked now fails at once. */
    let closed = false;
    let welcomed = false;
    const timer = setTimeout(() => {
      s.destroy();
      reject(fail('no_answer', 'the background engine did not answer'));
    }, ANSWER_MS);
    s.on('error', (e) => {
      clearTimeout(timer);
      if (!welcomed) reject(fail('unreachable', `the background engine cannot be reached: ${e.message}`));
    });
    s.on('close', () => {
      closed = true;
      clearTimeout(timer);
      if (!welcomed) return reject(fail('refused', 'the background engine closed the connection (its token changed?)'));
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(fail('closed', 'the background engine went away'));
      }
      pending.clear();
      for (const fn of closers) fn();
    });
    const conn = ({ pid, version, protocol }: ConnArgs): Connection => ({
      pid,
      version,
      protocol,
      call(method, params, { timeoutMs = ANSWER_MS } = {}) {
        // Nothing answers on a connection that is gone: one with no timeout would wait forever.
        if (closed) return Promise.reject(fail('closed', 'the background engine went away'));
        const id = nextId++;
        return new Promise((res, rej) => {
          const t =
            timeoutMs === null
              ? undefined
              : setTimeout(() => {
                  pending.delete(id);
                  rej(fail('no_answer', `the background engine did not answer ${method}`));
                }, timeoutMs);
          pending.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer: t });
          s.write(frame({ type: 'req', id, method, params } as never));
        });
      },
      onClose: (fn) => void (closed ? fn() : closers.push(fn)),
      close: () => void s.destroy(),
    });
    s.on(
      'data',
      lineReader(
        (line) => {
          const r = parseFromDaemon(line);
          if (!r.ok) return;
          const msg = r.msg;
          if (!welcomed) {
            if (msg.type !== 'welcome') return;
            welcomed = true;
            clearTimeout(timer);
            return resolve(conn({ pid: msg.pid, version: msg.version, protocol: msg.protocol }));
          }
          if (msg.type !== 'res') return onPush?.(msg);
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.value);
          else p.reject(fail(msg.error.code, msg.error.message));
        },
        () => s.destroy()
      )
    );
    s.write(frame({ type: 'hello', token, protocol: DAEMON_PROTOCOL, client, ...(host && { host }) }));
  });
}
