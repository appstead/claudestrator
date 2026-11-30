// The desktop app's engine on a socket, while the app runs: what a background engine answers (vscode/daemon/calls.ts),
// over the app's own Orchestrator, so `claudestrator` from a shell (and another machine's desktop, over ssh) reaches its
// tasks. Found like a background engine (engine.json, a token readable by you only), for the app's Claudestrator
// directory: when you choose another, it serves that one. It takes no window's settings and never drains: the app
// ends when you quit it.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import { daemonPaths, newToken, prepareDirs, removeInfo, takeLock, writeInfo, type DaemonPaths } from '../../../core/src/daemon/discovery';
import { DAEMON_PROTOCOL } from '../../../core/src/daemon/protocol';
import { DaemonServer } from '../../../vscode/daemon/server';
import { engineCalls, pushOf } from '../../../vscode/daemon/calls';
import type { Orchestrator } from '../../../vscode/src/orchestrator';

interface ServeArgs {
  orch: Orchestrator;
  version: string;
  home?: string;
  log: (level: 'info' | 'warn', message: string) => void;
}

interface Serving {
  root: string;
  paths: DaemonPaths;
  server: DaemonServer;
}

export interface EngineSocket {
  /** The directory it serves now, as the app has it; null while it serves none. */
  root(): string | null;
  /** Serves the app's directory as it is now (the next one, after you chose another). */
  sync(): Promise<void>;
  dispose(): Promise<void>;
}

export function serveEngine({ orch, version, home = os.homedir(), log }: ServeArgs): EngineSocket {
  let serving: Serving | null = null;
  let syncing: Promise<void> = Promise.resolve();
  const call = engineCalls({
    orchestrator: async () => orch,
    started: () => orch,
    version,
    clients: () => (serving ? serving.server.clients : 0),
    draining: () => false,
    drain: null,
    settings: null,
  });
  orch.onEngine((e) => {
    const msg = pushOf(e);
    if (msg && serving) serving.server.push(msg);
  });

  const stop = async (): Promise<void> => {
    const s = serving;
    serving = null;
    if (!s) return;
    await s.server.close().catch(() => undefined);
    await removeInfo(s.paths).catch(() => undefined);
  };

  const start = async (root: string): Promise<void> => {
    const real = await fs.realpath(root);
    const paths = daemonPaths({ home, workspace: real, host: 'desktop', version });
    await prepareDirs(paths);
    if (!(await takeLock(paths))) return log('warn', `another Claudestrator app serves ${real} to the command line already`);
    const token = await newToken(paths);
    const server = new DaemonServer({ socket: paths.socket, token, version, target: { hello: () => undefined, call }, log: (level, message) => log(level, message) });
    await server.listen();
    await writeInfo(paths, { pid: process.pid, socket: paths.socket, protocol: DAEMON_PROTOCOL, version, startedAt: new Date().toISOString() });
    serving = { root, paths, server };
  };

  const sync = (): Promise<void> => {
    const run = syncing.then(async () => {
      const root = orch.root;
      if (serving && serving.root === root) return;
      await stop();
      if (root) await start(root).catch((e: Error) => log('warn', `the command line cannot reach this app: ${e.message}`));
    });
    syncing = run.catch(() => undefined);
    return run;
  };

  return {
    root: () => (serving ? serving.root : null),
    sync,
    dispose: async () => {
      await syncing;
      await stop();
    },
  };
}
