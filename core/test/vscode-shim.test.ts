// The `vscode` stand-in the JetBrains sidecar and the desktop app run the engine's host code on: what it asks of its
// host, and what it keeps itself (settings, the dashboard's messages).
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';

import * as shim from '../src/vscode-shim';

interface Call {
  method: string;
  params: unknown;
}

/** A host that records what it is asked and answers each request with `answer(method)`. */
function fakeHost(answer: (method: string) => unknown = () => null) {
  const calls: Call[] = [];
  const posts: unknown[] = [];
  let reveals = 0;
  shim.setHost({
    request: async <T>(method: string, params: unknown) => {
      calls.push({ method, params });
      return answer(method) as T;
    },
    post: (msg) => posts.push(msg),
    revealDashboard: () => void reveals++,
  });
  return { calls, posts, reveals: () => reveals };
}

test('a message with buttons asks the host, and returns the button picked', async () => {
  const h = fakeHost(() => 'Remove');
  const picked = await shim.window.showWarningMessage('Remove "api"?', { modal: true, detail: 'Only the config entry.' }, 'Remove');
  assert.equal(picked, 'Remove');
  assert.deepEqual(h.calls, [{ method: 'showMessage', params: { level: 'warning', message: 'Remove "api"?', modal: true, detail: 'Only the config entry.', items: ['Remove'] } }]);
});

test('the commands a host can do are asked of it; the others are left', async () => {
  const h = fakeHost();
  const file = shim.Uri.file('/ws/files/mockup.png');
  await shim.commands.executeCommand('vscode.open', file, { preview: true });
  await shim.commands.executeCommand('markdown.showPreviewToSide', file);
  await shim.commands.executeCommand('revealFileInOS', file);
  await shim.commands.executeCommand('setContext', 'a', 1);
  assert.deepEqual(h.calls, [
    { method: 'openFile', params: { path: '/ws/files/mockup.png', beside: true } },
    { method: 'openFile', params: { path: '/ws/files/mockup.png', preview: true, beside: true } },
    { method: 'reveal', params: { path: '/ws/files/mockup.png', inOS: true } },
  ]);
});

test('a setting written by the engine goes to the host, then reads back and tells the listeners', async () => {
  const h = fakeHost();
  shim.setSettings({ 'claudestrator.notifications': 'all' }, []);
  const seen: boolean[] = [];
  const sub = shim.workspace.onDidChangeConfiguration((e) => seen.push(e.affectsConfiguration('claudestrator.workspaceFolder')));
  await shim.workspace.getConfiguration('claudestrator').update('workspaceFolder', '/work/claudestrator');
  sub.dispose();
  assert.deepEqual(h.calls, [{ method: 'setSetting', params: { key: 'claudestrator.workspaceFolder', value: '/work/claudestrator' } }]);
  assert.equal(shim.workspace.getConfiguration('claudestrator').get('workspaceFolder'), '/work/claudestrator');
  assert.equal(shim.workspace.getConfiguration('claudestrator').get('notifications'), 'all', 'the other settings stay');
  assert.deepEqual(seen, [true]);
});

test('the dashboard: what the engine posts goes to the host, what the page sends reaches the panel until it closes', () => {
  const h = fakeHost();
  const panel = shim.window.createWebviewPanel() as { webview: { postMessage(m: unknown): Promise<boolean>; onDidReceiveMessage(fn: (m: unknown) => void): unknown }; onDidDispose(fn: () => void): unknown };
  assert.equal(h.reveals(), 1, 'a new panel is brought forward');
  const received: unknown[] = [];
  let disposed = false;
  panel.webview.onDidReceiveMessage((m) => received.push(m));
  panel.onDidDispose(() => (disposed = true));
  void panel.webview.postMessage({ type: 'changed' });
  shim.deliverPageMessage({ type: 'req', id: 1, method: 'boot' });
  shim.closeDashboard();
  shim.deliverPageMessage({ type: 'req', id: 2, method: 'boot' });
  assert.deepEqual(h.posts, [{ type: 'changed' }]);
  assert.deepEqual(received, [{ type: 'req', id: 1, method: 'boot' }]);
  assert.ok(disposed);
});

test('a panel made quietly (for a page already on screen) is not brought forward', () => {
  const h = fakeHost();
  shim.quietly(() => shim.window.createWebviewPanel());
  assert.equal(h.reveals(), 0);
});

test('the dashboard is in view until the host says it is not; the engine hears each change once, and the next one opened starts in view', () => {
  fakeHost();
  const open = () => shim.window.createWebviewPanel() as { visible: boolean; onDidChangeViewState(fn: (e: { webviewPanel: { visible: boolean } }) => void): void };
  const panel = open();
  const heard: boolean[] = [];
  panel.onDidChangeViewState((e) => heard.push(e.webviewPanel.visible));
  assert.equal(panel.visible, true);
  shim.dashboardShown(true);
  shim.dashboardShown(false);
  shim.dashboardShown(false);
  assert.equal(panel.visible, false);
  shim.dashboardShown(true);
  assert.deepEqual(heard, [false, true]);
  shim.dashboardShown(false);
  shim.closeDashboard();
  assert.equal(open().visible, true);
});

test('a status bar message shows on the page, as a toast', () => {
  const h = fakeHost();
  shim.window.setStatusBarMessage('report.md links images on the web: opened as text');
  assert.deepEqual(h.posts, [{ type: 'toast', kind: 'info', text: 'report.md links images on the web: opened as text' }]);
});

test('a terminal: opened through the host, closed when the host says its process ended', async () => {
  const h = fakeHost();
  const closed: (number | undefined)[] = [];
  const sub = shim.window.onDidCloseTerminal((t) => closed.push(t.exitStatus?.code));
  const t = shim.window.createTerminal({ name: 'Claude sign-in', shellPath: '/usr/local/bin/claude', shellArgs: ['auth', 'login'], cwd: '/home/me', env: { CLAUDE_CONFIG_DIR: null } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.calls[0], { method: 'terminalOpen', params: { id: t.id, name: 'Claude sign-in', cwd: '/home/me', env: { CLAUDE_CONFIG_DIR: null }, command: ['/usr/local/bin/claude', 'auth', 'login'] } });
  assert.deepEqual(t.creationOptions.env, { CLAUDE_CONFIG_DIR: null }, 'what it was opened with');
  assert.ok(shim.window.terminals.includes(t), 'listed while open');
  shim.terminalClosed(t.id, 0);
  assert.ok(!shim.window.terminals.includes(t), 'not once closed');
  shim.terminalClosed(t.id, 1); // told twice: heard once
  sub.dispose();
  assert.deepEqual(closed, [0]);
});

test('a terminal the host could not start is a closed one, and you are told why', async () => {
  const h = fakeHost((method) => {
    if (method === 'terminalOpen') throw new Error('no such file: claude');
    return null;
  });
  const closed: shim.Terminal[] = [];
  const sub = shim.window.onDidCloseTerminal((t) => closed.push(t));
  const t = shim.window.createTerminal({ name: 'Claude sign-in', shellPath: 'claude' });
  assert.equal(t.exitStatus, undefined, 'not known yet');
  await new Promise((r) => setImmediate(r));
  sub.dispose();
  assert.deepEqual(closed, [t]);
  assert.deepEqual(t.exitStatus, { code: undefined });
  assert.ok(!shim.window.terminals.includes(t));
  assert.deepEqual(h.calls.at(-1), { method: 'showMessage', params: { level: 'error', message: 'The terminal "Claude sign-in" did not open: no such file: claude', modal: false, detail: undefined, items: [] } });
});

test("a terminal's id starts where the host says: past those of an engine before this one, whose terminals the IDE still has", () => {
  fakeHost();
  shim.startTerminalIdsAt(200001);
  const a = shim.window.createTerminal({ name: 'a' });
  const b = shim.window.createTerminal({ name: 'b' });
  assert.deepEqual([a.id, b.id], [200001, 200002]);
});

test('the extension context keeps global state in a file, and secrets with the host', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-'));
  try {
    const h = fakeHost((method) => (method === 'secret' ? 'token-1' : null));
    const ctx = await shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1.2.3', host: 'jetbrains' });
    await ctx.globalState.update('limits', { pct: 31 });
    assert.deepEqual((await shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1.2.3', host: 'jetbrains' })).globalState.get('limits'), { pct: 31 });
    await ctx.workspaceState.update('port', 4321);
    assert.equal((await shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1.2.3', host: 'jetbrains' })).workspaceState.get('port'), 4321, "one window per process: the workspace's state is kept with the global one");
    assert.equal(await ctx.secrets.get('claudestrator.atlassian.token'), 'token-1');
    assert.deepEqual(h.calls, [{ method: 'secret', params: { op: 'get', key: 'claudestrator.atlassian.token' } }]);
    assert.equal(ctx.extension.packageJSON.version, '1.2.3');
    assert.equal(ctx.extension.packageJSON.name, 'claudestrator-jetbrains');
    shim.setSettings({ 'claudestrator.askPermissions': true, 'claudestrator.background': true }, []);
    assert.deepEqual(Object.keys(ctx.extension.packageJSON.contributes.configuration.properties), ['claudestrator.askPermissions', 'claudestrator.background'], 'the settings it has now stand for those VS Code declares');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('global state: updates at once are written one after another, whole, and the last one wins', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-'));
  try {
    const ctx = await shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1', host: 'jetbrains' });
    const big = 'x'.repeat(200_000);
    await Promise.all([ctx.globalState.update('a', big), ctx.globalState.update('b', 1), ctx.globalState.update('a', 'last'), ctx.globalState.update('c', big)]);
    const file = path.join(dir, 'global-state.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 'last', b: 1, c: big }, 'valid JSON with every update');
    assert.deepEqual(fs.readdirSync(dir), ['global-state.json'], 'no half-written file is left beside it');

    // A write that fails rejects once, and the next one still goes through.
    const blocked = await shim.createContext({ storageDir: path.join(dir, 'x'), extensionDir: '/app', version: '1', host: 'jetbrains' });
    fs.rmSync(path.join(dir, 'x'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, 'x'), 'a file where the folder was');
    await assert.rejects(blocked.globalState.update('k', 1));
    fs.rmSync(path.join(dir, 'x'));
    await blocked.globalState.update('k', 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'x', 'global-state.json'), 'utf8')), { k: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('context: on exit what the engine registered is let go, one that throws or not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-'));
  try {
    const ctx = await shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1', host: 'jetbrains' });
    const gone: string[] = [];
    ctx.subscriptions.push({ dispose: () => void gone.push('a') }, { dispose: () => { throw new Error('x'); } }, { dispose: () => void gone.push('c') });
    shim.disposeContext(ctx);
    shim.disposeContext(ctx);
    assert.deepEqual(gone, ['a', 'c'], 'each once');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('global state: two writers of one file (two IDE projects) each keep their own keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-'));
  try {
    const [a, b] = await Promise.all([1, 2].map(() => shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1', host: 'jetbrains' })));
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a! : b!).globalState.update(`k${i}`, i)));
    const kept = JSON.parse(fs.readFileSync(path.join(dir, 'global-state.json'), 'utf8')) as Record<string, number>;
    assert.deepEqual(Object.keys(kept).sort(), Array.from({ length: 10 }, (_, i) => `k${i}`).sort());
    assert.deepEqual(fs.readdirSync(dir), ['global-state.json'], 'nor a lock left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file watcher: a task's folder renamed away (Move) is a folder deleted, never its log; a log deleted is one", async () => {
  const tasks = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shim-watch-')));
  for (const id of ['T-1', 'T-2']) {
    fs.mkdirSync(path.join(tasks, id));
    fs.writeFileSync(path.join(tasks, id, 'events.ndjson'), '{}\n');
  }
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shim-moved-')));
  const folders = shim.workspace.createFileSystemWatcher(new shim.RelativePattern(shim.Uri.file(tasks), '*'));
  const logs = shim.workspace.createFileSystemWatcher(new shim.RelativePattern(shim.Uri.file(tasks), '*/events.ndjson'));
  const seen: string[] = [];
  folders.onDidDelete((u) => void seen.push(`folder ${path.basename(u.fsPath)}`));
  logs.onDidDelete((u) => void seen.push(`log ${path.basename(path.dirname(u.fsPath))}`));
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 400));
  try {
    await settle();
    fs.renameSync(path.join(tasks, 'T-1'), path.join(elsewhere, 'T-1'));
    await settle();
    assert.deepEqual(seen, ['folder T-1'], 'what a Move does: the folder, which the window follows');
    fs.rmSync(path.join(tasks, 'T-2', 'events.ndjson'));
    await settle();
    assert.ok(seen.includes('log T-2'), JSON.stringify(seen));
  } finally {
    folders.dispose();
    logs.dispose();
  }
});

test('global state: a key whose write failed is written with the next update, not lost to the file read then', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-'));
  try {
    const file = path.join(dir, 'global-state.json');
    fs.writeFileSync(file, JSON.stringify({ a: 1 }));
    const ctx = await shim.createContext({ storageDir: dir, extensionDir: '/app', version: '1', host: 'jetbrains' });
    fs.chmodSync(dir, 0o500); // the file reads, but nothing new is written beside it: a full disk, say
    await assert.rejects(ctx.globalState.update('k', 1));
    fs.chmodSync(dir, 0o700);
    await ctx.globalState.update('j', 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1, k: 1, j: 2 });
    assert.equal(ctx.globalState.get('k'), 1);
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a listener's error stays in that listener: the others still hear the event, as in VS Code", async (t) => {
  const errors: unknown[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => void errors.push(args));
  const emitter = new shim.EventEmitter<number>();
  const heard: number[] = [];
  emitter.event(() => {
    throw new Error('first');
  });
  emitter.event(async () => {
    throw new Error('second');
  });
  emitter.event((n) => void heard.push(n));
  emitter.fire(7);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(heard, [7]);
  assert.equal(errors.length, 2, 'both logged');
});

test("the global state of several projects is one, kept by each without losing the others' keys; their own stays their own", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-global-'));
  try {
    const shared = path.join(dir, 'global');
    const projectA = path.join(dir, 'a');
    fs.mkdirSync(projectA);
    fs.writeFileSync(path.join(projectA, 'global-state.json'), JSON.stringify({ hiddenAccounts: ['work'] }));
    const open = (storageDir: string) => shim.createContext({ storageDir, globalStorageDir: shared, extensionDir: '/app', version: '1', host: 'jetbrains' });
    const a = await open(projectA);
    const b = await open(path.join(dir, 'b'));
    assert.deepEqual(a.globalState.get('hiddenAccounts'), ['work'], 'the first time, it starts from what the project kept');
    await a.globalState.update('limits', { pct: 31 });
    await b.globalState.update('seen', 3);
    await a.workspaceState.update('port', 4321);
    const later = await open(path.join(dir, 'c'));
    assert.deepEqual([later.globalState.get('limits'), later.globalState.get('seen'), later.globalState.get('hiddenAccounts')], [{ pct: 31 }, 3, ['work']], 'both kept');
    assert.equal(later.workspaceState.get('port'), undefined, "a project's own state is not another's");
    assert.equal((await open(projectA)).workspaceState.get('port'), 4321);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file watcher: a single file, or a pattern of one segment, is watched in its folder alone, not in the tree under it", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shim-one-')));
  fs.mkdirSync(path.join(root, 'projects', 'x', 'worktrees', 'a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config.yaml'), 'a: 1\n');
  const recursive = new Map<string, boolean>();
  // The module itself: this file's `fs` only reads through to it, and the shim's too.
  const real = createRequire(__filename)('fs') as typeof fs;
  const watch = real.watch;
  t.mock.method(real, 'watch', (dir: string, options: fs.WatchOptionsWithStringEncoding, listener: fs.WatchListener<string>) => {
    recursive.set(path.relative(root, dir) || '.', options.recursive === true);
    return watch(dir, options, listener);
  });
  const single = shim.workspace.createFileSystemWatcher(new shim.RelativePattern(shim.Uri.file(root), 'config.yaml'));
  const seen: string[] = [];
  single.onDidChange((u) => void seen.push(path.relative(root, u.fsPath)));
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 400));
  const watched = async (): Promise<void> => {
    for (const deadline = Date.now() + 5000; !recursive.size; ) {
      if (Date.now() > deadline) throw new Error('never watched');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  try {
    await watched();
    assert.deepEqual([...recursive], [['.', false]], 'the folder of the file, alone');
    for (const [glob, deep] of [['*', false], ['*/events.ndjson', true], ['projects/**', true]] as const) {
      recursive.clear();
      const w = shim.workspace.createFileSystemWatcher(new shim.RelativePattern(shim.Uri.file(root), glob));
      await watched();
      w.dispose();
      assert.deepEqual([...recursive.values()], [deep], glob);
    }
    await settle();
    fs.writeFileSync(path.join(root, 'projects', 'x', 'worktrees', 'a', 'f.txt'), 'x');
    fs.writeFileSync(path.join(root, 'config.yaml'), 'a: 2\n');
    await settle();
    assert.deepEqual([...new Set(seen)], ['config.yaml'], 'a change of the file is heard; one in the tree under it is not');
  } finally {
    single.dispose();
  }
});

test('a file watcher: a folder that is not there yet is watched once it appears, and not after its watcher is gone', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-shim-late-')));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const later = shim.workspace.createFileSystemWatcher(new shim.RelativePattern(shim.Uri.file(root), 'tasks/*'));
  const gone = shim.workspace.createFileSystemWatcher(new shim.RelativePattern(shim.Uri.file(root), 'gone/*'));
  const seen: string[] = [];
  later.onDidChange((u) => void seen.push(path.relative(root, u.fsPath)));
  gone.onDidChange((u) => void seen.push(path.relative(root, u.fsPath)));
  const tick = async (): Promise<void> => {
    t.mock.timers.tick(2000);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  try {
    gone.dispose();
    fs.mkdirSync(path.join(root, 'tasks'));
    fs.mkdirSync(path.join(root, 'gone'));
    await tick();
    t.mock.timers.reset();
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(path.join(root, 'tasks', 'T-1'), '');
    fs.writeFileSync(path.join(root, 'gone', 'T-1'), '');
    for (const deadline = Date.now() + 5000; !seen.length && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([...new Set(seen)], [path.join('tasks', 'T-1')]);
  } finally {
    later.dispose();
  }
});
