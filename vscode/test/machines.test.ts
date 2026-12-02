// Another machine, the whole way: ssh (a stand-in on the PATH that runs the command here and forwards a socket with a
// pipe) runs that machine's `claudestrator daemon ensure --print`, its engine runs a task on the fake Claude CLI, and
// the desktop's Machines lists the task at its question and answers it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Machines, realClock, sshProcess, type MachineView } from '../../core/src/machines';
import { daemonPaths, prepareDirs, readInfo } from '../../core/src/daemon/discovery';
import { installLauncher } from '../src/cli-install';

const CLI = path.join(__dirname, '..', 'daemon', 'cli.js');
const FAKE = path.join(__dirname, '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** ssh as OpenSSH is called: `-N -L local:remote` forwards with a pipe; otherwise the command after the host runs here. */
const FAKE_SSH = `#!${process.execPath}
const args = process.argv.slice(2);
const host = args[args.indexOf('--') + 1];
const command = args.slice(args.indexOf('--') + 2).join(' ');
if (host !== 'box') { console.error('ssh: Could not resolve hostname ' + host); process.exit(255); }
if (args.includes('-N')) {
  const [local, remote] = args[args.indexOf('-L') + 1].split(':');
  const net = require('net');
  net.createServer((c) => { const up = net.connect(remote); c.pipe(up).pipe(c); up.on('error', () => c.destroy()); c.on('error', () => up.destroy()); }).listen(local);
} else {
  require('child_process').spawn('sh', ['-c', command], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
}
`;

interface UntilArgs<T> {
  fn: () => T | null | undefined | false;
  what: string;
  ms?: number | undefined;
}

const until = async <T>({ fn, what, ms = 60000 }: UntilArgs<T>): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('machines: over ssh, another machine’s engine is started, its task listed at its question, and answered from here', { skip: process.platform === 'win32' && 'unix sockets and sh' }, async () => {
  const home = tmp('cs-mach-home-');
  const state = tmp('cs-mach-fake-');
  const bin = tmp('cs-mach-bin-');
  fs.writeFileSync(path.join(bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  const ws = tmp('cs-mach-ws-');
  const repo = path.join(ws, 'api');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# api\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');

  // "That machine": its claudestrator installed, and the settings a window there last gave its engine.
  const version = `mach-${process.pid}`;
  const { file: cli } = await installLauncher({ home, platform: process.platform, node: process.execPath, script: CLI, host: 'vscode', version, workspace: null });
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  await prepareDirs(paths);
  fs.writeFileSync(paths.settings, JSON.stringify({ 'claudestrator.claudePath': FAKE }));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  Object.assign(process.env, GIT_ENV, { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api' });
  delete process.env.CLAUDESTRATOR_AGENT;

  // Sockets want a short path (104 bytes on macOS), whatever TMPDIR the run has (a release's is long).
  const machines = new Machines({ ssh: sshProcess(), clock: realClock, socketDir: path.join(fs.mkdtempSync('/tmp/cs-m-'), 'm'), onChange: () => {} });
  const view = (name: string): MachineView | undefined => machines.list().find((m) => m.name === name);
  try {
    machines.set([
      { name: 'box', ssh: 'box', workspace: ws, cli },
      { name: 'away', ssh: 'away', workspace: '/x', cli },
    ]);
    await until({ fn: () => view('box')?.state === 'connected', what: `box to connect (${JSON.stringify(view('box'))})` });
    await until({ fn: () => view('away')?.state === 'unreachable', what: 'away to fail' });
    assert.equal(view('away')!.error, 'ssh: Could not resolve hostname away');

    // A task started there (its own dashboard, its command line) shows here at its question.
    execFileSync(process.execPath, [CLI, 'start', 'Plan the feature', '--workspace', ws], { env: { ...process.env, CLAUDESTRATOR_CLI_VERSION: version }, stdio: 'pipe' });
    const waiting = await until({ fn: () => view('box')!.tasks.find((t) => t.checkpoint && t.checkpoint.id === 'approve-plan'), what: 'the task at its plan' });
    assert.ok(waiting.checkpoint!.options.includes('approve'));
    assert.match(waiting.checkpoint!.text, /## Summary/, 'what it asks, to read here');

    await machines.answer({ machine: 'box', taskId: waiting.taskId, option: 'approve' });
    await until({ fn: () => view('box')!.tasks.find((t) => t.taskId === waiting.taskId && t.checkpoint && t.checkpoint.id === 'confirm-push'), what: 'the task at its push' });
  } finally {
    machines.dispose();
    const info = await readInfo(paths).catch(() => null);
    if (info) process.kill(info.pid, 'SIGKILL');
    Object.assign(process.env, saved);
  }
});
