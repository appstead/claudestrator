// Windows that hand their tasks to the background engine (`claudestrator.background`), on the fake Claude CLI: a task
// goes on after the window that started it is gone, another window answers it, hears its agent's question and stops
// it; a newer build's window drains the old engine and starts its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Engine } from '../../core/src/engine';
import { ClaudeRunner } from '../../core/src/runner';
import { HookServer } from '../../core/src/hookserver';
import { alive, daemonPaths, readInfo } from '../../core/src/daemon/discovery';
import * as view from '../../core/src/view';
import { DaemonClient } from '../src/daemon-client';
import type { FromDaemon } from '../../core/src/daemon/protocol';
import { workspaceLayout } from '../../core/src/state';

const MAIN = path.join(__dirname, '..', 'daemon', 'main.js');
const FAKE = path.join(__dirname, '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

interface UntilArgs<T> {
  fn: () => Promise<T | null | false | undefined> | T | null | false | undefined;
  what: string;
  ms?: number | undefined;
}

const until = async <T>({ fn, what, ms = 60000 }: UntilArgs<T>): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

function workspace(): string {
  const ws = tmp('cs-bg-ws-');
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

test('background: tasks outlive the window that started them; another window answers, hears and stops them; a newer build drains the old engine', { skip: process.platform === 'win32' && 'named pipes; checked by hand' }, async () => {
  const home = tmp('cs-bg-home-');
  const state = tmp('cs-bg-fake-');
  const ws = workspace();
  // The engines are started from this process: they get its environment, as one started from VS Code gets the window's.
  Object.assign(process.env, GIT_ENV, { HOME: home, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api' });
  const hooks = new HookServer();
  const clients: DaemonClient[] = [];

  function window(version: string) {
    const engine = new Engine({ workspace: ws, layout: workspaceLayout(ws), runner: new ClaudeRunner({ command: () => FAKE, flags: () => new Set<string>(), settingSources: () => null, env: () => ({}) }), hooks });
    const pushes: FromDaemon[] = [];
    const fellBack: string[] = [];
    const client = new DaemonClient({
      root: ws,
      home,
      version,
      main: MAIN,
      extensionDir: path.join(__dirname, '..', '..', '..'),
      host: 'vscode',
      snapshot: async () => ({ settings: { 'claudestrator.claudePath': FAKE, 'claudestrator.askPermissions': true, 'claudestrator.background': true }, secrets: {} }),
      onPush: (m) => pushes.push(m),
      onPid: (pid) => (engine.backgroundPid = pid),
      log: () => undefined,
      fallback: (id) => fellBack.push(id),
    });
    engine.launcher = client;
    clients.push(client);
    const pushed = <T extends FromDaemon['type']>(type: T, taskId: string) => until({ fn: () => pushes.find((m): m is Extract<FromDaemon, { type: T }> => m.type === type && 'taskId' in m && m.taskId === taskId), what: `${type} of ${taskId}` });
    const asked = (taskId: string) => until({ fn: () => pushes.find((m): m is Extract<FromDaemon, { type: 'permission' }> => m.type === 'permission' && m.request.taskId === taskId), what: `a question of ${taskId}` });
    return { engine, client, pushes, fellBack, pushed, asked };
  }
  const v1 = daemonPaths({ home, workspace: ws, host: 'vscode', version: '1.0.0' });
  const v2 = daemonPaths({ home, workspace: ws, host: 'vscode', version: '2.0.0' });

  try {
    // Window A starts a task and closes; the engine runs it to the plan.
    const a = window('1.0.0');
    const { taskId } = await a.engine.start({ text: 'Plan the feature' });
    a.engine.launch(taskId);
    await a.pushed('checkpoint', taskId);
    const old = (await readInfo(v1))!;
    assert.ok(old, 'the engine is up');
    a.client.dispose();
    assert.equal((await a.engine.svc.state(taskId)).checkpoint!.id, 'approve-plan');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(a.engine.backgroundPid, old.pid, 'a client let go of says nothing more: what it would clear is its successor’s');

    // A client let go of while it connects: the connection it opens is closed, and nothing is said.
    const late = window('1.0.0');
    const connecting = late.client.call({ method: 'permissions', params: {} });
    late.client.dispose();
    await assert.rejects(connecting, /no longer uses the background engine/);
    assert.equal(late.engine.backgroundPid, null, 'it never said it was connected');

    // Window B approves the plan; the engine goes on, and its agent's question reaches B, which answers it.
    const b = window('1.0.0');
    await b.engine.answer({ taskId, checkpointId: 'approve-plan', option: 'approve' });
    const q = await b.asked(taskId);
    assert.equal(b.engine.backgroundPid, old.pid);
    const shown = await view.detail(b.engine, taskId);
    assert.deepEqual([shown.status.label, shown.inBackground], ['Running in the background', true], 'B shows where it runs');
    assert.equal(await b.client.call({ method: 'permissionReply', params: { requestId: 'never-asked', allow: true } }), false, 'an unknown question is not confirmed');
    assert.equal(await b.client.call({ method: 'permissionReply', params: { requestId: q.request.requestId, allow: true } }), true, 'a waiting one is, once the engine has the answer');
    await b.pushed('checkpoint', taskId);
    assert.equal((await b.engine.svc.state(taskId)).checkpoint!.id, 'confirm-push');

    // A Stop in B stops the agent the engine runs, and its question goes away.
    const second = await b.engine.start({ text: 'Another small thing', auto: true });
    b.engine.launch(second.taskId);
    const q2 = await b.asked(second.taskId);
    await b.engine.stop(second.taskId);
    await until({ fn: () => b.pushes.some((m) => m.type === 'permissionDone' && m.requestId === q2.request.requestId), what: 'the question to go' });
    await until({ fn: async () => (await b.engine.svc.runsElsewhere(second.taskId)) === null, what: 'the run to end' });
    assert.equal((await b.engine.svc.state(second.taskId)).status, 'stopped');
    assert.deepEqual([...a.fellBack, ...b.fellBack], [], 'nothing ran in a window');

    // A window of a newer build drains the old engine, which has nothing left to run, and starts its own.
    const c = window('2.0.0');
    const third = await c.engine.start({ text: 'Plan the next feature' });
    c.engine.launch(third.taskId);
    await c.pushed('checkpoint', third.taskId);
    const next = (await readInfo(v2))!;
    assert.notEqual(next.pid, old.pid);
    await until({ fn: () => !alive(old.pid), what: 'the old engine to exit' });
    assert.match(fs.readFileSync(v1.log, 'utf8'), /exits: drained/);

    await c.client.call({ method: 'drain', params: {} });
    await until({ fn: () => !alive(next.pid), what: 'the new engine to exit' });
  } finally {
    for (const c of clients) c.dispose();
    hooks.dispose();
    for (const p of [v1, v2]) {
      const info = await readInfo(p).catch(() => null);
      if (info) process.kill(info.pid, 'SIGKILL');
    }
  }
});
