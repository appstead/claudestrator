// The background engine's process, started by a window with `claudestrator.background` on:
//   node main.js --workspace <folder> --host vscode|jetbrains --version <build> --extension-dir <dir>
// One per workspace folder, host and build. It holds its folder's lock, listens on its socket, says it is up in engine.json,
// and exits once it has had no task, no window and no Telegram bot for a while, or, drained, once its tasks are through.
import Module from 'module';
import * as fs from 'fs';
import * as os from 'os';

import * as shim from '../../core/src/vscode-shim';
import { daemonPaths, lockHolder, newToken, prepareDirs, removeInfo, takeLock, writeInfo } from '../../core/src/daemon/discovery';
import { shouldExit } from '../../core/src/daemon/lifecycle';
import { DAEMON_PROTOCOL } from '../../core/src/daemon/protocol';
import { DaemonServer } from './server';
import { EngineLog } from './log';
import { notify } from './notify';

// The extension's code loads `vscode`; here it gets the shim (bundled builds have it aliased already).
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request: string, ...rest: unknown[]) => (request === 'vscode' ? shim : load(request, ...rest));

/** How often it looks whether to exit. */
const TICK_MS = 15_000;
/** How long agents get to stop when the process is told to end. */
const STOP_GRACE_MS = 5000;

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i === -1 ? undefined : process.argv[i + 1];
  if (!v) {
    console.error(`missing --${name}`);
    process.exit(2);
  }
  return v;
}

async function main(): Promise<void> {
  const workspace = await fs.promises.realpath(arg('workspace'));
  const host = arg('host');
  if (host !== 'vscode' && host !== 'jetbrains') throw new Error(`--host ${host}: vscode or jetbrains`);
  const version = arg('version');
  const extensionDir = arg('extension-dir');
  const paths = daemonPaths({ home: os.homedir(), workspace, host, version });
  await prepareDirs(paths);
  // Opened first: a start that goes no further says why there, where a window's "did not start" points.
  const log = new EngineLog(paths.log);
  // Another window started this folder's engine a moment ago: that one serves.
  if (!(await takeLock(paths))) {
    log.write({ level: 'info', message: `not started (pid ${process.pid}): the engine of process ${(await lockHolder(paths)) ?? '?'} holds this folder` });
    await log.flushed();
    return;
  }
  log.write({ level: 'info', message: `started (pid ${process.pid}, build ${version}, Node ${process.versions.node})` });
  process.on('unhandledRejection', (e) => log.write({ level: 'error', message: `unhandled rejection: ${e instanceof Error ? e.stack || e.message : String(e)}` }));
  try {
    await serve({ workspace, host, version, extensionDir, paths, log });
  } catch (e) {
    // Started detached, its stderr goes nowhere: the log is where a window's "did not start" points.
    log.write({ level: 'error', message: `did not start: ${(e as Error).stack || (e as Error).message}` });
    await removeInfo(paths).catch(() => undefined);
    await log.flushed();
    process.exit(1);
  }
}

interface ServeArgs {
  workspace: string;
  host: 'vscode' | 'jetbrains';
  version: string;
  extensionDir: string;
  paths: ReturnType<typeof daemonPaths>;
  log: EngineLog;
}

async function serve({ workspace, host, version, extensionDir, paths, log }: ServeArgs): Promise<void> {
  // The extension's code is loaded only now, with `vscode` in place.
  const { BackgroundEngine } = await import('./engine');
  const token = await newToken(paths);
  let idleSince: number | null = Date.now();
  // eslint-disable-next-line prefer-const -- the engine pushes through the server made after it
  let server: DaemonServer;
  const engine = new BackgroundEngine({
    workspace,
    paths,
    host,
    version,
    extensionDir,
    log: (level, message, taskId) => log.write({ level, message, taskId }),
    notify,
    push: (msg) => server.push(msg),
    clients: () => server.clients,
    changed: () => check(),
  });
  server = new DaemonServer({ socket: paths.socket, token, version, target: engine, log: (level, message) => log.write({ level, message }) });
  await server.listen();
  await writeInfo(paths, { pid: process.pid, socket: paths.socket, protocol: DAEMON_PROTOCOL, version, startedAt: new Date().toISOString() });
  engine.startOwnBot(process.env);

  let exiting = false;
  const exit = async (why: string): Promise<void> => {
    if (exiting) return;
    exiting = true;
    log.write({ level: 'info', message: `exits: ${why}` });
    server.unlisten();
    await removeInfo(paths).catch(() => undefined);
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, STOP_GRACE_MS).unref());
    // Idle or drained, no task runs: stopping lets go of the bot and the phone's tunnel only.
    await Promise.race([engine.stop().catch(() => undefined), timeout]);
    await server.close().catch(() => undefined);
    await log.flushed();
    process.exit(0);
  };
  function check(): void {
    const running = engine.running().length;
    const bot = engine.botRuns();
    if (running > 0 || server.clients > 0 || bot) idleSince = null;
    else idleSince ??= Date.now();
    if (shouldExit({ running, clients: server.clients, bot, draining: engine.draining, idleSince, now: Date.now() })) void exit(engine.draining ? 'drained' : 'no task, no window and no bot for a while');
  }
  setInterval(check, TICK_MS);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void exit(`${signal}: its tasks stop, and resume from the same step`));
}

main().catch((e: Error) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
