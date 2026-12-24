// The background engine as a process of its own, on the fake Claude CLI: it says it is up, hears only a client with
// its token, runs a task it is handed to the task's first question and tells its windows, and exits once drained.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { Engine } from '../../core/src/engine';
import { ClaudeRunner } from '../../core/src/runner';
import { HookServer } from '../../core/src/hookserver';
import { daemonPaths, readInfo, readToken } from '../../core/src/daemon/discovery';
import { DAEMON_PROTOCOL, frame, lineReader, parseFromDaemon } from '../../core/src/daemon/protocol';
import { notifyCommand } from '../daemon/notify';
import type { FromDaemon, ToDaemon } from '../../core/src/daemon/protocol';
import { resolveLayout } from '../../core/src/state';

const MAIN = path.join(__dirname, '..', 'daemon', 'main.js');
const FAKE = path.join(__dirname, '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function workspace(): string {
  const ws = tmp('cs-daemon-ws-');
  const repo = path.join(ws, 'api');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# api\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');
  return ws;
}

const until = async <T>(fn: () => Promise<T | null | false> | T | null | false, ms = 30000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** A client on the engine's socket: what it was sent, in order, and a way to call. */
function connect(socket: string) {
  const got: FromDaemon[] = [];
  const c = net.connect(socket);
  let closed = false;
  c.on('close', () => (closed = true));
  c.on('error', () => undefined);
  c.on(
    'data',
    lineReader(
      (line) => {
        const r = parseFromDaemon(line);
        if (r.ok) got.push(r.msg);
      },
      () => undefined
    )
  );
  let id = 0;
  return {
    got,
    closed: () => closed,
    send: (msg: ToDaemon) => c.write(frame(msg)),
    async call(method: string, params: unknown = {}) {
      const n = ++id;
      c.write(`${JSON.stringify({ type: 'req', id: n, method, params })}\n`);
      // Longer than any `wait` the test asks the daemon for, so that its answer, not this, decides.
      return until(() => got.find((m): m is Extract<FromDaemon, { type: 'res' }> => m.type === 'res' && m.id === n) ?? null, 90000);
    },
    end: () => c.destroy(),
  };
}

test('daemon: a notification is a command with its text as arguments, where the platform has one', () => {
  const [cmd, args] = notifyCommand({ platform: 'darwin', title: 'T-1 needs you', body: 'say "hi"; rm -rf ~' })!;
  assert.equal(cmd, 'osascript');
  assert.deepEqual(args.slice(-2), ['T-1 needs you', 'say "hi"; rm -rf ~'], 'never inside the script');
  assert.deepEqual(notifyCommand({ platform: 'linux', title: 't', body: 'b' }), ['notify-send', ['--app-name=Claudestrator', '--', 't', 'b']]);
  assert.equal(notifyCommand({ platform: 'win32', title: 't', body: 'b' }), null);
});

test('daemon: an engine that finds the folder taken says so in its log, with the holder', { skip: process.platform === 'win32' && 'a named pipe; checked by hand' }, async () => {
  const home = tmp('cs-daemon-taken-');
  const ws = workspace();
  const version = `taken-${process.pid}`;
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  fs.mkdirSync(paths.dir, { recursive: true });
  // This process holds it, as an engine that started a moment ago.
  fs.writeFileSync(paths.lock, String(process.pid));
  const run = spawnSync(process.execPath, [MAIN, '--workspace', ws, '--host', 'vscode', '--version', version, '--extension-dir', path.join(__dirname, '..', '..', '..')], { env: { ...process.env, HOME: home }, timeout: 30000 });
  assert.equal(run.status, 0);
  assert.match(fs.readFileSync(paths.log, 'utf8'), new RegExp(`not started \\(pid \\d+\\): the engine of process ${process.pid} holds this folder`));
});

test('daemon: one that exits leaves the socket of the engine that took the folder after it', { skip: process.platform === 'win32' && 'a named pipe; checked by hand' }, async () => {
  const home = tmp('cs-daemon-next-');
  const ws = workspace();
  const version = `next-${process.pid}`;
  const child = spawn(process.execPath, [MAIN, '--workspace', ws, '--host', 'vscode', '--version', version, '--extension-dir', path.join(__dirname, '..', '..', '..')], { env: { ...process.env, HOME: home }, stdio: 'ignore' });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  const next = net.createServer();
  try {
    const info = await until(() => readInfo(paths), 20000);
    const window = connect(info.socket);
    window.send({ type: 'hello', token: (await readToken(paths))!, protocol: DAEMON_PROTOCOL, client: 'cli' });
    assert.ok((await window.call('tasks')).ok, 'its orchestrator runs: stopping it takes a moment');
    child.kill('SIGTERM');
    // No timer between the look and the listening: the old engine is still stopping then.
    const deadline = Date.now() + 20000;
    while (fs.existsSync(paths.lock)) assert.ok(Date.now() < deadline, 'it lets go of the folder');
    next.listen(paths.socket);
    assert.equal(await exited, 0);
    assert.ok(fs.existsSync(paths.socket), 'the next engine can be reached');
    window.end();
  } finally {
    next.close();
    child.kill('SIGKILL');
  }
});

test('daemon: it runs a task a window hands it to its first question, tells the window, and exits once drained', { skip: process.platform === 'win32' && 'a named pipe; checked by hand' }, async () => {
  const home = tmp('cs-daemon-home-');
  const state = tmp('cs-daemon-fake-');
  const ws = workspace();
  const version = `test-${process.pid}`;
  const env = { ...process.env, ...GIT_ENV, HOME: home, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api' };
  const child = spawn(process.execPath, [MAIN, '--workspace', ws, '--host', 'vscode', '--version', version, '--extension-dir', path.join(__dirname, '..', '..', '..')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  try {
    const info = await until(() => readInfo(paths), 20000).catch((e: Error) => assert.fail(`${e.message}: ${stderr}`));
    assert.equal(info.pid, child.pid);
    assert.equal(fs.statSync(paths.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(paths.socket).mode & 0o777, 0o600);
    const token = (await readToken(paths))!;

    const stranger = connect(info.socket);
    stranger.send({ type: 'hello', token: 'f'.repeat(64), protocol: DAEMON_PROTOCOL, client: 'vscode' });
    await until(() => stranger.closed());
    assert.deepEqual(stranger.got, [], 'cut off, told nothing');

    const window = connect(info.socket);
    window.send({ type: 'hello', token, protocol: DAEMON_PROTOCOL, client: 'vscode', host: { settings: { 'claudestrator.claudePath': FAKE, 'claudestrator.workspaceFolder': '/elsewhere' }, secrets: { 'claudestrator.atlassianToken': 'tok-S3CRET' } } });
    await until(() => window.got.find((m) => m.type === 'welcome'));
    const kept = JSON.parse(fs.readFileSync(paths.settings, 'utf8')) as Record<string, unknown>;
    assert.equal(kept['claudestrator.claudePath'], FAKE, 'its settings are kept');
    assert.equal(kept['claudestrator.workspaceFolder'], undefined, 'not the window’s folder');
    assert.doesNotMatch(fs.readFileSync(paths.settings, 'utf8'), /tok-S3CRET/, 'nor a secret');

    // The window starts the task; the engine runs it.
    const hooks = new HookServer();
    // As a window makes it: where its tasks are is where the background engine finds them.
    const here = new Engine({ workspace: ws, layout: await resolveLayout({ workspace: ws, home }), runner: new ClaudeRunner({ command: () => FAKE, flags: () => new Set<string>(), settingSources: () => null, env: () => ({}) }), hooks });
    const { taskId } = await here.start({ text: 'Plan the feature' });
    assert.deepEqual(await window.call('launch', { taskId }), { type: 'res', id: 1, ok: true, value: null });
    await until(() => window.got.find((m) => m.type === 'checkpoint' && m.taskId === taskId), 60000).catch((e: Error) => assert.fail(`${e.message}: ${fs.readFileSync(paths.log, 'utf8')}`));
    const s = await until(async () => {
      const st = await here.svc.state(taskId);
      return st.checkpoint ? st : null;
    });
    assert.equal(s.checkpoint!.id, 'approve-plan', JSON.stringify(s.checkpoint));
    // The question is told before the run lets go of its lease: under load the release comes a moment later.
    await until(async () => (await here.svc.runsElsewhere(taskId)) === null).catch(() => assert.fail('its run let go of the task at the question'));

    const bad = await window.call('launch', {});
    assert.deepEqual(bad.ok ? null : bad.error, { code: 'bad_request', message: 'launch: taskId is missing' });
    await until(async () => {
      const status = await window.call('status');
      return status.ok && (status.value as { running: string[] }).running.length === 0;
    }).catch(() => assert.fail('nothing runs once the task waits for its question'));

    // The bridge's operations, as the command line calls them.
    const started = await window.call('start', { text: 'Plan another feature' });
    assert.ok(started.ok, JSON.stringify(started));
    const second = (started.value as { taskId: string }).taskId;
    const waited = await window.call('wait', { taskId: second, until: ['checkpoint'], timeoutMs: 60000 });
    assert.ok(waited.ok && (waited.value as { matched: string; report: { checkpoint: { id: string } } }).report.checkpoint.id === 'approve-plan', JSON.stringify(waited));
    const listed = await window.call('tasks');
    assert.deepEqual(listed.ok && (listed.value as { taskId: string }[]).map((t) => t.taskId).sort(), [taskId, second].sort());
    const wrong = await window.call('answer', { taskId: second, option: 'push' });
    assert.match(wrong.ok ? '' : wrong.error.message, /push is not an answer to approve-plan/);

    await window.call('drain');
    assert.equal(await exited, 0, 'nothing runs: it exits at once');
    assert.equal(fs.existsSync(paths.info) || fs.existsSync(paths.token) || fs.existsSync(paths.socket), false, 'and leaves nothing that says it is up');
    assert.match(fs.readFileSync(paths.log, 'utf8'), /exits: drained/);
    hooks.dispose();
  } finally {
    child.kill('SIGKILL');
  }
});
