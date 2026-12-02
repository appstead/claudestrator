// Another machine over a real OpenSSH client and server (`npm run test:live:ssh`; free: the agents are the fake Claude
// CLI). It starts an sshd of its own, as you, on a free port of 127.0.0.1, with throwaway keys and a HOME of its own, so
// nothing of yours is read or changed, and runs what vscode/test/machines.test.ts runs with a fake ssh: what only the
// real ones can say.
//   * `claudestrator daemon ensure --print` runs over ssh, in a session whose PATH is the bare non-interactive one, and
//     the engine it starts finds node through the interactive shell's (as nvm in a ~/.zshrc puts it) and outlives it;
//   * its socket is forwarded with `ssh -L` (StreamLocalBindUnlink, ExitOnForwardFailure), a task there is listed here at
//     its question and answered from here;
//   * a host ssh cannot resolve says so, and a forward that dies is seen, and the machine connects again on its own.
// Skipped where there is no sshd (no OpenSSH server installed).
import * as assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { Machines, realClock, sshProcess, type MachineView } from '../../../core/src/machines';
import { daemonPaths, prepareDirs, readInfo } from '../../../core/src/daemon/discovery';
import { installLauncher } from '../../src/cli-install';

const CLI = path.join(__dirname, '..', '..', 'daemon', 'cli.js');
const FAKE = path.join(__dirname, '..', '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd'].find((p) => fs.existsSync(p));
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

interface UntilArgs<T> {
  fn: () => T | null | undefined | false;
  what: () => string;
  ms?: number | undefined;
}

const until = async <T>({ fn, what, ms = 90000 }: UntilArgs<T>): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => (addr && typeof addr === 'object' ? resolve(addr.port) : reject(new Error('no port'))));
    });
  });

/** An sshd of this run's own: as you, on 127.0.0.1:<port>, letting in only its throwaway key, HOME its own folder. */
async function startSshd(dir: string): Promise<{ proc: ChildProcess; bin: string; home: string }> {
  const keygen = (file: string): void => void execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, file)]);
  keygen('host_key');
  keygen('client_key');
  fs.copyFileSync(path.join(dir, 'client_key.pub'), path.join(dir, 'authorized_keys'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  // What a real ~/.zshrc or ~/.bashrc does with nvm: node on the interactive shell's PATH only.
  const rc = `export PATH="${path.dirname(process.execPath)}:$PATH"\n`;
  for (const f of ['.zshrc', '.bashrc']) fs.writeFileSync(path.join(home, f), rc);
  const port = await freePort();
  fs.writeFileSync(
    path.join(dir, 'sshd_config'),
    [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${dir}/host_key`, `PidFile ${dir}/sshd.pid`, `AuthorizedKeysFile ${dir}/authorized_keys`, 'PubkeyAuthentication yes', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'UsePAM no', 'StrictModes no', 'AllowStreamLocalForwarding yes', `SetEnv HOME=${home}`, 'AcceptEnv FAKE_* GIT_AUTHOR_* GIT_COMMITTER_*', ''].join('\n')
  );
  fs.writeFileSync(
    path.join(dir, 'ssh_config'),
    ['Host box', '  HostName 127.0.0.1', `  Port ${port}`, `  User "${os.userInfo().username}"`, `  IdentityFile ${dir}/client_key`, '  IdentitiesOnly yes', `  UserKnownHostsFile ${dir}/known_hosts`, '  StrictHostKeyChecking accept-new', '  SendEnv FAKE_* GIT_AUTHOR_* GIT_COMMITTER_*', ''].join('\n')
  );
  // ssh as Machines calls it, from PATH, reading this run's config instead of ~/.ssh/config.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const ssh = spawnSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nexec '${ssh}' -F '${dir}/ssh_config' "$@"\n`, { mode: 0o755 });
  const proc = spawn(SSHD!, ['-D', '-e', '-f', path.join(dir, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  proc.stderr!.on('data', (d) => (log += d));
  const listening = await until({ fn: () => /Server listening/.test(log) || proc.exitCode !== null, what: () => `sshd to listen:\n${log}`, ms: 15000 });
  if (proc.exitCode !== null || !listening) throw new Error(`sshd did not start:\n${log}`);
  return { proc, bin, home };
}

interface CheckArgs {
  name: string;
  ok: boolean;
  detail?: string | undefined;
}

async function main(): Promise<void> {
  if (!SSHD) {
    console.log('skipped: no sshd here (install the OpenSSH server to run it)');
    return;
  }
  fs.chmodSync(FAKE, 0o755);
  const dir = tmp('cs-live-ssh-');
  const { proc: sshd, bin, home } = await startSshd(dir);
  const state = tmp('cs-live-ssh-fake-');
  const ws = tmp('cs-live-ssh-ws-');
  const repo = path.join(ws, 'api');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# api\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');

  // "That machine": its claudestrator installed in the HOME its sshd gives a session, and the settings a window there
  // last gave its engine. Its fake Claude's FAKE_* reach it over ssh (SendEnv / AcceptEnv).
  const version = `live-ssh-${process.pid}`;
  const { file: cli } = await installLauncher({ home, platform: process.platform, node: process.execPath, script: CLI, host: 'vscode', version, workspace: null });
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  await prepareDirs(paths);
  fs.writeFileSync(paths.settings, JSON.stringify({ 'claudestrator.claudePath': FAKE }));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  Object.assign(process.env, GIT_ENV, { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api' });
  delete process.env.CLAUDESTRATOR_AGENT;

  const machines = new Machines({ ssh: sshProcess(), clock: realClock, socketDir: path.join(fs.mkdtempSync('/tmp/cs-ls-'), 'm'), onChange: () => {} });
  const view = (name: string): MachineView | undefined => machines.list().find((m) => m.name === name);
  const results: [string, boolean, string][] = [];
  const check = ({ name, ok, detail = '' }: CheckArgs): void => void results.push([name, ok, detail]);
  try {
    const bare = execFileSync(path.join(bin, 'ssh'), ['-o', 'BatchMode=yes', 'box', 'command -v node || echo none'], { encoding: 'utf8' }).trim();
    check({ name: "node is not on the ssh session's own PATH (it comes from the shell's rc, as nvm's)", ok: bare === 'none', detail: bare });

    machines.set([
      { name: 'box', ssh: 'box', workspace: ws, cli },
      { name: 'away', ssh: 'away', workspace: '/x', cli },
    ]);
    await until({ fn: () => view('box')?.state === 'connected', what: () => `box to connect (${JSON.stringify(view('box'))})` });
    check({ name: 'the engine is started over ssh, and its socket forwarded', ok: true });
    await until({ fn: () => view('away')?.state === 'unreachable', what: () => 'away to fail' });
    check({ name: 'a host ssh cannot resolve says so', ok: /Could not resolve hostname away/.test(view('away')!.error ?? ''), detail: view('away')!.error ?? '' });

    const info = await readInfo(paths);
    check({ name: 'the engine outlives the ssh session that started it', ok: Boolean(info && process.kill(info.pid, 0)), detail: info ? `process ${info.pid}` : 'no engine.json' });

    execFileSync(process.execPath, [CLI, 'start', 'Plan the feature', '--workspace', ws], { env: { ...process.env, CLAUDESTRATOR_CLI_VERSION: version }, stdio: 'pipe' });
    const waiting = await until({ fn: () => view('box')!.tasks.find((t) => t.checkpoint && t.checkpoint.id === 'approve-plan'), what: () => `the task at its plan (${JSON.stringify(view('box'))})` });
    check({ name: 'a task there is listed here at its question, with what it asks', ok: /## Summary/.test(waiting.checkpoint!.text), detail: waiting.taskId });
    await machines.answer({ machine: 'box', taskId: waiting.taskId, option: 'approve' });
    await until({ fn: () => view('box')!.tasks.find((t) => t.taskId === waiting.taskId && t.checkpoint && t.checkpoint.id === 'confirm-push'), what: () => 'the task at its push' });
    check({ name: 'answered from here, it goes on there', ok: true });

    // The forward dies (a dropped network, sshd restarted): seen, then connected again on its own.
    const forwards = spawnSync('pgrep', ['-f', `${dir}/ssh_config .*-N`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    assert.ok(forwards.length, 'the forward is an ssh process of its own');
    for (const pid of forwards) process.kill(Number(pid), 'SIGKILL');
    await until({ fn: () => view('box')?.state !== 'connected', what: () => 'box to be seen as gone', ms: 30000 });
    check({ name: 'a dropped link is seen, and says the connection closed', ok: /connection to its engine closed|ssh link ended/.test(view('box')!.error ?? ''), detail: view('box')!.error ?? '' });
    await until({ fn: () => view('box')?.state === 'connected', what: () => `box to come back (${JSON.stringify(view('box'))})`, ms: 120000 });
    check({ name: 'it connects again on its own, its task still there', ok: Boolean(view('box')!.tasks.find((t) => t.taskId === waiting.taskId)) });
  } finally {
    machines.dispose();
    const info = await readInfo(paths).catch(() => null);
    if (info) {
      try {
        process.kill(info.pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    sshd.kill();
    Object.assign(process.env, saved);
  }
  for (const [name, ok, detail] of results) console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` (${detail})` : ''}`);
  if (results.some(([, ok]) => !ok)) process.exitCode = 1;
}

main()
  .catch((e: Error) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
