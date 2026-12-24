// The window's engines: the current one, and one replaced (the workspace folder changed) while its task still runs.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import Module from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { Engine } from '../../core/src/engine';
import type { PermissionRequest } from '../../core/src/wire';
import { approveProjectConfig, pendingProjectApproval, projectConfigFile } from '../../core/src/config';
import { stateLayout, workspaceLayout } from '../../core/src/state';
import { workspaceKey } from '../../core/src/daemon/discovery';

// orchestrator.ts loads `vscode`; these methods never reach it.
/* eslint-disable @typescript-eslint/no-require-imports */
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
/** What orchestrator.ts gets as `vscode`: settings, read from `setting` (a test sets the ones it needs). */
let setting: Record<string, unknown> = {};
/** VS Code's event emitter, as far as the orchestrator uses it. */
class EventEmitter<T> {
  listeners: ((e: T) => void)[] = [];
  event = (fn: (e: T) => void) => (this.listeners.push(fn), { dispose: () => void (this.listeners = this.listeners.filter((l) => l !== fn)) });
  fire(e: T): void {
    for (const l of this.listeners) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}
/** A terminal a test sees opened: its name, what was typed into it. */
interface FakeTerminal {
  name: string;
  /** What it was created with: the process it runs, its folder and environment. */
  options: Record<string, unknown>;
  creationOptions?: Record<string, unknown>;
  sent: string[];
  shown: boolean;
  closed?: boolean;
}

/** Closes a fake terminal as VS Code does: it is no longer open, and the window hears so. */
function close(t: FakeTerminal): void {
  t.closed = true;
  for (const l of [...closeListeners]) l(t);
}
const terminals: FakeTerminal[] = [];
const closeListeners: ((t: FakeTerminal) => void)[] = [];
const configListeners: ((e: { affectsConfiguration(key: string): boolean }) => void)[] = [];
const watcher = { onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} };
const vscodeStub = {
  workspace: { getConfiguration: () => ({ get: (key: string) => setting[key] }), workspaceFolders: [] as { uri: { fsPath: string } }[], createFileSystemWatcher: () => watcher, onDidChangeConfiguration: (fn: (e: { affectsConfiguration(key: string): boolean }) => void) => (configListeners.push(fn), { dispose: () => void configListeners.splice(configListeners.indexOf(fn), 1) }) },
  window: {
    createTerminal: (options: { name: string }) => {
      const t: FakeTerminal & { show(): void; sendText(text: string): void } = { name: options.name, options, creationOptions: options, sent: [], shown: false, show: () => void (t.shown = true), sendText: (text: string) => void t.sent.push(text) };
      terminals.push(t);
      return t;
    },
    onDidCloseTerminal: (fn: (t: FakeTerminal) => void) => (closeListeners.push(fn), { dispose: () => void closeListeners.splice(closeListeners.indexOf(fn), 1) }),
    /** What is open in the window: the terminals a test made and has not closed. */
    get terminals() {
      return terminals.filter((t) => !t.closed);
    },
  },
  EventEmitter,
  /** Where a watcher looks and for what, as VS Code's keeps them. */
  RelativePattern: class {
    constructor(
      readonly baseUri: { fsPath: string },
      readonly pattern: string,
    ) {}
  },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  ThemeIcon: class {},
};
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
const { Orchestrator } = require('../src/orchestrator') as typeof import('../src/orchestrator');
const { McpService } = require('../src/mcp-service') as typeof import('../src/mcp-service');
const { Accounts } = require('../src/accounts') as typeof import('../src/accounts');
const { ClaudeTerminals } = require('../src/claude-terminals') as typeof import('../src/claude-terminals');
const { BackgroundLink } = require('../src/background-link') as typeof import('../src/background-link');
const { TerminalSessions } = require('../src/terminals') as typeof import('../src/terminals');
const { HookServer, TERMINAL_TOKEN_ENV } = require('../../core/src/hookserver') as typeof import('../../core/src/hookserver');
loader._load = load;

/** An engine as far as routing reads it: what runs in it and the questions it waits on. */
function engine(running: string[], waiting: PermissionRequest[]) {
  const answered: string[] = [];
  const stopped: string[] = [];
  const e = {
    running: new Set(running),
    pendingPermissions: () => waiting,
    permissionReply: ({ requestId }: { requestId: string }) => (waiting.some((w) => w.requestId === requestId) ? (answered.push(requestId), true) : false),
    stop: async (taskId: string) => void stopped.push(taskId),
  };
  return { e: e as unknown as Engine, answered, stopped };
}

interface LinkArgs {
  client?: unknown;
  fired?: { name: string; data: unknown }[];
  name?: string;
  root?: string | null;
}

/** The link to a background engine, over a connection that is only `client` (none: not connected), of a build named `name`. */
function backgroundLink({ client = null, fired = [], name = 'claudestrator', root = null }: LinkArgs) {
  const context = { extensionPath: '/app/engine', extension: { packageJSON: { name, version: '0.8.0' } }, secrets: { get: async () => undefined } } as unknown as import('vscode').ExtensionContext;
  const link = new BackgroundLink({ context, root: () => root, changed: () => {}, emit: (e) => void fired.push(e) });
  link.client = client as InstanceType<typeof BackgroundLink>['client'];
  return link;
}

test('orchestrator: a question of a replaced engine\'s agent is listed and answered, and its task is stopped there', async () => {
  const ask = (requestId: string, taskId: string) => ({ requestId, taskId, agent: 'developer', tool: 'Bash', input: {}, at: 0 }) as PermissionRequest;
  const current = engine(['NEW-1'], [ask('r-new', 'NEW-1')]);
  const old = engine(['OLD-1'], [ask('r-old', 'OLD-1')]);
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, { engine: current.e, retired: [old.e], background: backgroundLink({}) });

  assert.deepEqual(orch.pendingPermissions().map((p) => p.requestId), ['r-new', 'r-old']);
  assert.equal(await orch.permissionReply({ requestId: 'r-old', allow: true }), true);
  assert.deepEqual(old.answered, ['r-old'], 'the engine that asked answers it');
  assert.equal(await orch.permissionReply({ requestId: 'gone', allow: true }), false);
  assert.equal(orch.engineOf('OLD-1'), old.e);
  assert.equal(orch.engineOf('NEW-1'), current.e);
  await orch.engineOf('OLD-1')!.stop('OLD-1');
  assert.deepEqual(old.stopped, ['OLD-1']);
});

test('orchestrator: a machine is written down only once your machines are reached, as an open dashboard does', async () => {
  const orch = orchestratorFor('/nowhere');
  try {
    await assert.rejects(orch.saveMachine('studio', null), /reaches no other machine/);
    assert.equal(orch.machines, null);
    orch.reachMachines();
    await assert.rejects(orch.saveMachine('studio', null), /no machine named studio/, 'the list is read now');
    assert.ok(orch.machines);
  } finally {
    orch.dispose();
  }
});

test('orchestrator: a message goes to the engine that runs the task: this one, a replaced one, else the background one', async () => {
  const sent: unknown[][] = [];
  const speaks = (name: string, running: string[]) => Object.assign(engine(running, []).e, { sendMessage: async (...a: unknown[]) => void sent.push([name, ...a]) });
  const background = backgroundLink({ client: { call: async (r: unknown) => void sent.push(['background', r]) } });
  const make = (link: typeof background) => Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, { engine: speaks('here', ['T-1']), retired: [speaks('old', ['T-2'])], background: link });
  const orch = make(background);
  await orch.sendMessage('T-1', { text: 'a' });
  await orch.sendMessage('T-2', { text: 'b' });
  await orch.sendMessage('T-3', { text: 'c', key: 'dev-1' });
  assert.deepEqual(sent, [['here', 'T-1', { text: 'a' }], ['old', 'T-2', { text: 'b' }], ['background', { method: 'message', params: { taskId: 'T-3', text: 'c', key: 'dev-1' } }]]);
  await make(backgroundLink({})).sendMessage('T-3', { text: 'd' });
  assert.deepEqual(sent.at(-1), ['here', 'T-3', { text: 'd' }], 'with no background engine this one answers what became of the task');
});

test("orchestrator: the background engine's agents' questions are listed with this window's, answered there, and gone when it goes", async () => {
  const ask = (requestId: string, taskId: string) => ({ requestId, taskId, agent: 'developer', tool: 'Write', input: {}, at: 0 }) as PermissionRequest;
  const here = engine(['T-1'], [ask('r-here', 'T-1')]);
  const calls: [string, unknown][] = [];
  const fired: { name: string; data: unknown }[] = [];
  const background = {
    call: async ({ method, params }: { method: string; params: unknown }) => {
      calls.push([method, params]);
      return method === 'permissionReply' ? true : null;
    },
  };
  const awake: unknown[][] = [];
  const link = backgroundLink({ client: background, fired });
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, {
    engine: here.e,
    retired: [],
    background: link,
    health: { keepAwake: { want: (...a: unknown[]) => void awake.push(['want', ...a]), drop: (...a: unknown[]) => void awake.push(['drop', ...a]) } },
    fire: () => {},
  });

  link.onPush(here.e, { type: 'permission', request: ask('r-bg', 'T-2') });
  assert.deepEqual(orch.pendingPermissions().map((p) => p.requestId), ['r-here', 'r-bg']);
  assert.deepEqual(fired.map((e) => e.name), ['permission'], 'shown as one of its own');
  assert.equal(await orch.permissionReply({ requestId: 'r-here', allow: true }), true);
  assert.deepEqual([here.answered, calls], [['r-here'], []], 'one asked here is answered here');
  assert.equal(await orch.permissionReply({ requestId: 'r-bg', allow: false, message: 'not that file' }), true, 'true once the engine confirmed it');
  assert.deepEqual(calls, [['permissionReply', { requestId: 'r-bg', allow: false, message: 'not that file' }]]);
  assert.deepEqual(orch.pendingPermissions().map((p) => p.requestId), ['r-here']);

  link.onPush(here.e, { type: 'permission', request: ask('r-bg2', 'T-2') });
  link.onPush(here.e, { type: 'log', level: 'error', message: 'Run failed: boom', taskId: 'T-2' });
  assert.deepEqual(fired[fired.length - 1], { name: 'log', data: { level: 'error', message: '[background] Run failed: boom', taskId: 'T-2' } });
  link.forgetQuestions();
  assert.deepEqual(orch.pendingPermissions().map((p) => p.requestId), ['r-here'], 'the engine went away');
  assert.ok(fired.some((e) => e.name === 'permissionDone' && e.data === 'r-bg2'));

  // Staying awake is asked of both: the task may run in either.
  calls.length = 0;
  orch.setAwake('T-2', { minutes: 60 });
  orch.setAwake('T-2', null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(awake, [['want', 'T-2', 60], ['drop', 'T-2']]);
  assert.deepEqual(calls, [['awake', { taskId: 'T-2', minutes: 60 }], ['awake', { taskId: 'T-2', minutes: 0 }]]);
});

test('orchestrator: an answer to the background engine is true only once it confirmed, false when it no longer waits, an error when it cannot be reached', async () => {
  const ask = (requestId: string) => ({ requestId, taskId: 'T-2', agent: 'developer', tool: 'Write', input: {}, at: 0 }) as PermissionRequest;
  let reply: boolean | Error = true;
  const timeouts: unknown[] = [];
  const fired: { name: string; data: unknown }[] = [];
  const background = {
    call: async ({ opts }: { opts?: { timeoutMs?: number | null } }) => {
      timeouts.push(opts?.timeoutMs);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  const link = backgroundLink({ client: background, fired });
  for (const id of ['r1', 'r2']) link.onPush(null as unknown as Engine, { type: 'permission', request: ask(id) });
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, { engine: null, retired: [], background: link, fire: () => {} });

  reply = new Error('the background engine did not answer permissionReply');
  await assert.rejects(orch.permissionReply({ requestId: 'r1', allow: true }), /did not reach the background engine: the background engine did not answer/);
  assert.deepEqual(orch.pendingPermissions().map((p) => p.requestId), ['r1', 'r2'], 'still listed: another try is possible');
  assert.ok(timeouts[0] !== null && typeof timeouts[0] === 'number', 'it waits for a bounded time');

  reply = false;
  assert.equal(await orch.permissionReply({ requestId: 'r1', allow: true }), false, 'the engine says it no longer waits');
  assert.deepEqual(orch.pendingPermissions().map((p) => p.requestId), ['r2']);
  assert.equal(await orch.permissionReply({ requestId: 'r1', allow: true }), false, 'unknown here: not asked again');
  assert.equal(timeouts.length, 2);

  reply = true;
  assert.equal(await orch.permissionReply({ requestId: 'r2', allow: true }), true);
  assert.deepEqual(orch.pendingPermissions(), []);
  assert.deepEqual(fired.filter((e) => e.name === 'permissionDone').map((e) => e.data), ['r1', 'r2']);
});

test('orchestrator: rebuilds of the engine run one after another, and a failed one does not stop the next', async () => {
  const log: string[] = [];
  let n = 0;
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, { rebuilding: Promise.resolve() });
  // What each rebuild does is its own business here; only their order is.
  (orch as unknown as { rebuildNow: () => Promise<void> }).rebuildNow = async () => {
    const i = ++n;
    log.push(`start ${i}`);
    await new Promise((r) => setTimeout(r, 20 - i * 5));
    log.push(`end ${i}`);
    if (i === 2) throw new Error('the folder went away');
  };
  const runs = [orch.rebuild(), orch.rebuild(), orch.rebuild()];
  const results = await Promise.allSettled(runs);
  assert.deepEqual(log, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3'], 'never two at once, even when a later one would finish first');
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
});

/** The MCP servers of a workspace and an account folder, as the window reads them. */
function mcpService({ root, account, dir }: { root: string; account: string; dir?: () => string }) {
  const none = (): never => {
    throw new Error('not used here');
  };
  return new McpService({ dir: dir ?? none, root: () => root, account: () => account, command: none, env: () => ({ CLAUDE_CONFIG_DIR: account }), changed: () => {}, emit: () => {}, untilEnded: () => {} });
}

test('orchestrator: an MCP check shows the configured servers once it starts, and two refreshes start one check', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-mcp-'));
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-acct-'));
  fs.writeFileSync(path.join(account, '.claude.json'), JSON.stringify({ mcpServers: { Grafana: { type: 'http', url: 'http://g' } } }));
  fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { sentry: { type: 'sse', url: 'https://s' } } }));
  let checks = 0;
  const service = mcpService({ root: ws, account });
  // The check itself runs `claude mcp list`; here it only counts.
  (service as unknown as { check: () => Promise<void> }).check = async () => void checks++;
  await Promise.all([service.refresh(), service.refresh()]);
  assert.deepEqual(service.state.servers.map((s) => s.name), ['Grafana', 'sentry']);
  assert.equal(service.state.checking, true);
  assert.equal(checks, 1);
});

/** The window's accounts, over a store of its own and a found Claude Code (`claude`, unless named). */
function accountsOf({ globalState, claude = 'claude' }: { globalState: Map<string, unknown>; claude?: string }) {
  const memento = { get: (k: string) => globalState.get(k), update: async (k: string, v: unknown) => void globalState.set(k, v), keys: () => [...globalState.keys()] } as unknown as import('vscode').Memento;
  const health = { current: { claude: { ok: true }, git: {}, gh: {}, glab: {} }, claudeCommand: () => claude, ensureReady: async () => undefined };
  return new Accounts({ globalState: memento, health, changed: () => {}, switched: () => {}, emit: () => {}, untilEnded: () => {}, runAside: () => {} });
}

test('accounts: a new account gets the next free ~/.claude-<n>, is chosen and signed in to; a sign-in that does not finish puts the old one back', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-home-'));
  fs.mkdirSync(path.join(home, '.claude-2')); // taken: the next one is -3
  setting = { claudeConfigDir: '/accounts/before' };
  const chosen: (string | null | undefined)[] = [];
  let then: ((ok: boolean) => unknown) | undefined;
  const orch = Object.assign(accountsOf({ globalState: new Map() }), {
    set: async (dir?: string | null) => void chosen.push(dir),
    login: (fn?: (ok: boolean) => unknown) => void (then = fn),
  });
  try {
    const dir = await orch.add(home);
    assert.equal(dir, path.join(home, '.claude-3'));
    assert.ok(fs.statSync(dir).isDirectory());
    assert.deepEqual(chosen, [dir]);
    await then!(false);
    assert.deepEqual(chosen, [dir, '/accounts/before'], 'the account it had before');
    assert.equal(fs.existsSync(dir), false, 'the empty folder goes');

    const kept = await orch.add(home);
    await then!(true);
    assert.ok(fs.existsSync(kept), 'signed in: the account stays');
    assert.equal(chosen.at(-1), kept);

    Object.defineProperty(orch, 'signingIn', { get: () => true });
    await assert.rejects(orch.add(home), /sign-in is open already/);
  } finally {
    setting = {};
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('accounts: removing an account signs out in each of its folders, leaves them off the list and moves the agents to another', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-rm-'));
  // A `claude` that writes down where it signed out (its CLAUDE_CONFIG_DIR) and what it was asked.
  const log = path.join(dir, 'log');
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh\necho "\${CLAUDE_CONFIG_DIR:-default} $*" >> '${log}'\n`, { mode: 0o755 });
  const state = new Map<string, unknown>();
  const chosen: (string | null | undefined)[] = [];
  const home = path.join(os.homedir(), '.claude');
  const listed = [
    { dir: home, label: 'claude', email: 'me@x.dev', current: false, loggedIn: true },
    { dir: '/acc/.claude-work', label: 'work', email: 'me@x.dev', current: true, loggedIn: true },
    { dir: '/acc/.claude-b', label: 'b', email: 'b@x.dev', current: false, loggedIn: true },
  ];
  const orch = Object.assign(accountsOf({ globalState: state, claude }), {
    list: async () => listed,
    choice: () => ({ dir: '/acc/.claude-work', shownDir: '/acc/.claude-work', label: 'work', source: 'setting', sourceText: '' }),
    set: async (d?: string | null) => void chosen.push(d),
  });
  orch.auth.set(home, { loggedIn: true });
  try {
    await orch.remove([home, '/acc/.claude-work', '/not/an/account']);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['default auth logout', '/acc/.claude-work auth logout'], 'the default folder signs out without CLAUDE_CONFIG_DIR');
    assert.deepEqual(orch.removed(), [home, '/acc/.claude-work']);
    assert.deepEqual(chosen, ['/acc/.claude-b'], 'the agents ran under it: they move to the account left');
    assert.equal(orch.auth.has(home), false);
    await assert.rejects(orch.remove(['/not/an/account']), /No such Claude Code account/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Waits for `ok`, a few seconds at most. */
async function until(ok: () => boolean, what: string): Promise<void> {
  for (let t = 0; t < 5000; t += 25) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The tool this system keeps the computer awake with, as a script in a folder of its own: it writes its arguments and when it is stopped. */
function fakeAwakeTool() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-awake-bin-'));
  const log = path.join(bin, 'held.log');
  const name = process.platform === 'darwin' ? 'caffeinate' : 'systemd-inhibit';
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "$@" > "${log}"\ntrap 'echo stopped >> "${log}"; exit 0' TERM\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 });
  const read = (): string => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return { bin, log, name, read };
}

/** An orchestrator as the extension makes it, over a workspace folder of its own, with the machine check done. */
function orchestratorFor(PATH: string) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-awake-ws-'));
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: ws } }];
  const state = new Map<string, unknown>();
  const globalState = { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) };
  const orch = new Orchestrator({ subscriptions: [], globalState, workspaceState: globalState } as unknown as import('vscode').ExtensionContext);
  orch.health.current = { PATH, claude: { ok: false }, git: {}, gh: {}, glab: {} };
  return orch;
}

test("orchestrator: the engine keeps a new folder's tasks in the work directory, an old one's in its .orch until they move", async () => {
  const orch = orchestratorFor('/nowhere');
  try {
    const ws = vscodeStub.workspace.workspaceFolders[0]!.uri.fsPath;
    await orch.rebuild();
    const real = fs.realpathSync(ws);
    assert.equal(orch.engine!.layout.root, path.join(os.homedir(), '.claudestrator', 'projects', `${path.basename(real)}-${workspaceKey(real)}`));
    assert.ok(!fs.existsSync(path.join(ws, '.orch')));

    // Tasks in .orch: a rebuild finds them there; once they are gone (moved), the next one leaves .orch.
    fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'T-1'), { recursive: true });
    orch.root = null;
    await orch.rebuild();
    const legacy = orch.engine!;
    assert.equal(legacy.layout.root, path.join(ws, '.orch'));
    await orch.rebuild();
    assert.equal(orch.engine, legacy, 'nothing moved: the same engine');
    fs.rmSync(path.join(ws, '.orch', 'tasks'), { recursive: true });
    await orch.rebuild();
    assert.notEqual(orch.engine, legacy);
    assert.equal(orch.engine!.layout.legacy, false);
  } finally {
    orch.dispose();
  }
});

test('orchestrator: a task chosen to stay awake holds the computer with the tool on PATH while it runs, and lets go as it stops or finishes', { skip: process.platform === 'win32' && 'neither tool is on Windows' }, async () => {
  const tool = fakeAwakeTool();
  const orch = orchestratorFor(tool.bin);
  try {
    assert.equal((await orch.health.checkAwake()).path, path.join(tool.bin, tool.name), 'found on the PATH a terminal has');
    await orch.rebuild();
    const engine = orch.engine!;

    engine.running.add('T-1');
    orch.health.keepAwake.want('T-1', null);
    await until(() => tool.read() !== '', 'the tool to start');
    assert.match(tool.read(), tool.name === 'caffeinate' ? new RegExp(`^-i -m -s -w ${process.pid}\\n`) : new RegExp(`--pid=${process.pid} -f /dev/null\\n`), 'it ends with this process');
    assert.ok(orch.health.keepAwake.holding);

    // The engine says the task stopped running (it waits for you): the computer may sleep.
    engine.running.delete('T-1');
    engine.emit('changed', 'T-1');
    assert.equal(orch.health.keepAwake.holding, false);
    await until(() => /stopped/.test(tool.read()), 'the tool to be stopped');

    // It runs on after your answer: awake again, as long as it runs.
    fs.rmSync(tool.log);
    engine.running.add('T-1');
    engine.emit('changed', 'T-1');
    await until(() => tool.read() !== '', 'the tool to start again');

    // Finished: its choice is done with, though the engine has not let go of it yet.
    engine.emit('finished', { taskId: 'T-1', state: {} });
    assert.equal(orch.health.keepAwake.of('T-1'), null);
    assert.equal(orch.health.keepAwake.holding, false);
    await until(() => /stopped/.test(tool.read()), 'the tool to be stopped once it finished');
  } finally {
    orch.dispose();
  }
});

test('orchestrator: closing the window lets the computer sleep; a tool that does not start says so and holds nothing', { skip: process.platform === 'win32' && 'neither tool is on Windows' }, async () => {
  const tool = fakeAwakeTool();
  const orch = orchestratorFor(tool.bin);
  await orch.health.checkAwake();
  orch.engine = { isRunning: (id: string) => id === 'T-1' } as unknown as Engine;
  orch.health.keepAwake.want('T-1', 30);
  await until(() => tool.read() !== '', 'the tool to start');
  orch.dispose();
  await until(() => /stopped/.test(tool.read()), 'the tool to be stopped with the window');

  const broken = orchestratorFor(tool.bin);
  const said: { level: string; message: string }[] = [];
  broken.onEngine((e) => e.name === 'log' && void said.push(e.data));
  broken.health.awakeTool = { name: tool.name as 'caffeinate', path: path.join(tool.bin, 'gone'), install: null, about: 'x' };
  broken.engine = { isRunning: () => true } as unknown as Engine;
  broken.health.keepAwake.want('T-1', null);
  await until(() => said.length > 0, 'a warning');
  assert.match(said[0]!.message, new RegExp(`${tool.name} did not start, so the computer may sleep`));
  await until(() => !broken.health.keepAwake.holding, 'nothing held');
  broken.dispose();
});

test('orchestrator: the GitHub account changes in a terminal: a switch between two, a sign-in otherwise; the tools are checked after', () => {
  const orch = orchestratorFor('/nowhere');
  let checked = 0;
  orch.health.refresh = async () => (checked++, null as never);
  terminals.length = 0;
  orch.health.current = { claude: { ok: true }, git: {}, glab: {}, gh: { ok: true, several: true } };
  orch.health.ghAccount();
  orch.health.current = { claude: { ok: true }, git: {}, glab: {}, gh: { ok: false } };
  orch.health.ghAccount();
  assert.deepEqual(terminals.map((t) => t.sent), [['gh auth switch'], ['gh auth login']]);
  for (const fn of [...closeListeners]) fn(terminals[0]!);
  assert.equal(checked, 1);
  orch.dispose();
});

test('orchestrator: Install… types the command into a terminal for you to run, and looks for the tool again when it closes', async () => {
  const orch = orchestratorFor('/nowhere');
  orch.health.awakeTool = { name: 'systemd-inhibit', path: null, install: 'sudo apt-get install -y systemd', about: 'systemd-inhibit (part of systemd) is not installed' };
  let looked = 0;
  orch.health.checkAwake = async () => (looked++, orch.health.awakeTool!);
  terminals.length = 0;
  const listening = closeListeners.length;
  orch.health.installAwake();
  assert.deepEqual(terminals.map((t) => [t.name, t.sent, t.shown]), [['Install systemd-inhibit', ['sudo apt-get install -y systemd'], true]], 'typed, not run for you: it asks for your password');
  for (const fn of [...closeListeners]) fn({ name: 'another', options: {}, sent: [], shown: false });
  assert.equal(looked, 0, 'another terminal closing changes nothing');
  for (const fn of [...closeListeners]) fn(terminals[0]!);
  assert.equal(looked, 1);
  assert.equal(closeListeners.length, listening, 'it stops listening');

  orch.health.awakeTool = { name: 'caffeinate', path: '/usr/bin/caffeinate', install: null, about: 'caffeinate, built into macOS' };
  assert.throws(() => orch.health.installAwake(), /nothing to install/);
  orch.dispose();
});

test('orchestrator: the MCP servers an agent could be denied are the ones the last check listed and the ones the config files name', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-names-'));
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-names-acct-'));
  fs.writeFileSync(path.join(account, '.claude.json'), JSON.stringify({ mcpServers: { Grafana: { type: 'http', url: 'http://g' } } }));
  fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { sentry: { type: 'sse', url: 'https://s' } } }));
  const service = mcpService({ root: ws, account });
  service.state = { servers: [{ name: 'claude.ai Slack', scope: 'claude.ai', state: 'connected' }, { name: 'Grafana', scope: 'user', state: 'connected' }], checking: false, checkedAt: 'now', error: null };
  assert.deepEqual(await service.serverNames(), ['claude.ai Slack', 'Grafana', 'sentry'], 'each once');
});

test('claude terminals: Claude Code with Claudestrator opens in the workspace, told of it, with its agents, the bridge and the repos outside it', async () => {
  const { loadConfig } = require('../../core/src/config') as typeof import('../../core/src/config');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-term-')));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'api'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ext'));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'repos:\n  api: {}\n  ext: { path: ../ext }\n');
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-term-store-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-orch-term-home-'));
  // A repo outside the workspace counts once you approved it.
  await approveProjectConfig({ workspace: ws, home });
  terminals.length = 0;
  const hooks = new HookServer();
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const context = {
    globalStorageUri: { fsPath: storage },
    workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) },
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) },
  };
  const mcpDir = path.join(storage, 'mcp');
  const mcp = mcpService({ root: ws, account: home, dir: () => mcpDir });
  mcp.state = { servers: [{ name: 'Grafana', scope: 'user', state: 'connected' }], checking: false, checkedAt: 'now', error: null };
  const engine = { layout: workspaceLayout(ws), svc: { list: async () => [] } } as unknown as Engine;
  /** A window's Claude terminals, as the orchestrator makes them, over the sessions it reports to. */
  const claudeTerminals = (sessions: InstanceType<typeof TerminalSessions>) =>
    new ClaudeTerminals({
      sessions,
      workspaceState: context.workspaceState as unknown as import('vscode').Memento,
      secrets: context.secrets as unknown as import('vscode').SecretStorage,
      storage: () => storage,
      mcpDir: () => mcpDir,
      engine: () => engine,
      root: () => ws,
      config: async () => loadConfig({ workspace: ws, home }) as Promise<import('../src/orchestrator').ConfigResult>,
      health: { ensureReady: async () => {}, claudeCommand: () => '/opt/bin/claude' },
      accounts: { terminalEnv: (dir: string | null | undefined = '/home/me/.claude-work') => ({ PATH: process.env.PATH ?? null, CLAUDE_CONFIG_DIR: dir || null }) },
      mcp,
    });
  const orch = { terminals: new TerminalSessions(hooks, { get: () => undefined, set: async () => {} }) } as { terminals: InstanceType<typeof TerminalSessions>; claude: InstanceType<typeof ClaudeTerminals> };
  orch.claude = claudeTerminals(orch.terminals);
  try {
    await orch.claude.open();
    const [t] = terminals;
    assert.equal(t!.name, 'Claude · Claudestrator');
    assert.equal(t!.shown, true);
    const o = t!.options as { shellPath: string; shellArgs: string[]; cwd: string; env: Record<string, unknown> };
    assert.equal(o.shellPath, '/opt/bin/claude', 'Claude itself, no shell');
    assert.equal(o.cwd, ws);
    assert.equal(o.env.CLAUDE_CONFIG_DIR, '/home/me/.claude-work', "the agents' account");
    const arg = (flag: string) => o.shellArgs[o.shellArgs.indexOf(flag) + 1]!;
    assert.deepEqual(Object.keys((JSON.parse(arg('--settings')) as { hooks: object }).hooks), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'], 'the hooks that say what it does');
    assert.match(String(o.env[TERMINAL_TOKEN_ENV]), /^[0-9a-f]{48}$/);
    assert.deepEqual(orch.terminals.list().map((s) => [s.kind, s.title, s.state]), [['claude', 'Claude · Claudestrator', 'starting']]);
    assert.match(arg('--append-system-prompt'), /^# Claudestrator/);
    assert.ok(arg('--append-system-prompt').includes(`- api: ${path.join(ws, 'api')}`));
    const agents = JSON.parse(arg('--agents')) as Record<string, { tools?: string[] }>;
    assert.ok(agents.planner!.tools!.includes('mcp__Grafana'), 'the servers the account has, named for each agent that may use them');
    assert.deepEqual(o.shellArgs.slice(o.shellArgs.indexOf('--add-dir') + 1), [path.join(root, 'ext')], 'only the repo outside the workspace');

    const file = arg('--mcp-config');
    assert.equal(file, orch.claude.mcpFile(orch.claude.bridge!.port()!));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the token is only yours to read');
    const secretFiles = Orchestrator.prototype.secretFiles.call({ mcpDir: () => mcpDir } as unknown as InstanceType<typeof Orchestrator>);
    assert.ok(secretFiles.some((dir) => file.startsWith(dir + path.sep)), 'and no agent reads it');
    assert.ok(mcp.agentFile().startsWith(mcpDir + path.sep), "nor the agents' own");
    const server = (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers: { claudestrator: { url: string; headers: { Authorization: string } } } }).mcpServers.claudestrator;
    assert.equal(server.url, orch.claude.bridge!.url);
    const tools = await fetch(server.url, { method: 'POST', headers: { Authorization: server.headers.Authorization, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(tools.status, 200, 'the bridge answers the session with that token');

    await orch.claude.open();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.claudestrator.url, server.url, 'a second terminal reaches the same bridge');

    // The window reloads: its bridge goes, its terminals stay, and the new window listens where they reach it.
    orch.claude.dispose();
    const reloadedSessions = new TerminalSessions(new HookServer(), { get: () => undefined, set: async () => {} });
    try {
      let forgot: Promise<void> | null = null;
      const reloaded = claudeTerminals(reloadedSessions);
      const forget = reloaded.forget.bind(reloaded);
      reloaded.forget = () => (forgot = forget());
      await reloadedSessions.resume();
      await reloaded.resume();
      assert.equal(reloaded.bridge!.url, server.url);
      const again = await fetch(server.url, { method: 'POST', headers: { Authorization: server.headers.Authorization }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      assert.equal(again.status, 200, "the terminal's token from before the reload");
      for (const t of [...terminals]) close(t);
      assert.ok(forgot, 'the last Claude terminal closed');
      await forgot;
      assert.equal(state.get('claudestrator.terminalBridgePort'), undefined, 'the last Claude terminal closed: nothing kept');
      assert.equal(secrets.size, 0);
      assert.ok(!fs.existsSync(file), 'nor its config');
    } finally {
      reloadedSessions.dispose();
    }

    fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'repos: [oops]\n');
    await assert.rejects(() => orch.claude.open(), /The config has errors/);
    assert.equal(terminals.length, 2);
  } finally {
    orch.claude.dispose();
    orch.terminals.dispose();
    hooks.dispose();
  }
});

test('orchestrator: after a reload the terminals Claudestrator opened find a server on the port they post to', async (t) => {
  terminals.length = 0;
  const stored = new Map<string, unknown>();
  const memory = { get: () => stored.get('port'), set: async (port: number | undefined) => void stored.set('port', port) };
  const open = (sessions: InstanceType<typeof TerminalSessions>) => sessions.open({ kind: 'claude', title: 'Claude', command: '/opt/bin/claude', args: (settings) => ['--settings', settings], cwd: os.tmpdir(), env: {}, icon: 'x' });
  const before = new HookServer();
  const sessions = new TerminalSessions(before, memory);
  t.after(() => (sessions.dispose(), before.dispose()));
  await open(sessions);
  const settings = JSON.parse((terminals[0]!.options as { shellArgs: string[] }).shellArgs[1]!) as { hooks: { PostToolUse: { hooks: { url: string }[] }[] } };
  const url = settings.hooks.PostToolUse[0]!.hooks[0]!.url;
  assert.equal(stored.get('port'), before.port(), 'kept while its terminal is open');
  // The window reloads: its server goes, its terminal stays.
  sessions.dispose();
  before.dispose();

  const after = new HookServer();
  const reloaded = new TerminalSessions(after, memory);
  t.after(() => (reloaded.dispose(), after.dispose()));
  await reloaded.resume();
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${'0'.repeat(48)}` }, body: '{}' });
  assert.deepEqual([res.status, await res.text()], [200, '{}'], 'answered with nothing, not refused');
  await open(reloaded);
  await open(reloaded);
  assert.equal(stored.get('port'), after.port());
  close(terminals[1]!);
  assert.equal(stored.get('port'), after.port(), 'one of two closed: the other still posts there');
  close(terminals[2]!);
  assert.equal(stored.get('port'), after.port(), 'the one from before the reload still posts there');
  close(terminals[0]!);
  assert.equal(stored.get('port'), undefined, 'the last terminal closed: nothing to listen for');
  for (const port of [undefined, 'x', 0, 1.5, 70000]) {
    const fresh = new HookServer();
    try {
      await new TerminalSessions(fresh, { get: () => port, set: async () => {} }).resume();
      assert.equal(fresh.url, null, `a window with no terminal (${String(port)}) opens no port`);
    } finally {
      fresh.dispose();
    }
  }
});

test('orchestrator: a terminal opened before anything listens takes the remembered port; a memory that cannot write costs nothing', async () => {
  terminals.length = 0;
  const probe = new HookServer();
  await probe.listen();
  const port = probe.port();
  probe.dispose();
  const hooks = new HookServer();
  const sessions = new TerminalSessions(hooks, { get: () => port, set: () => Promise.reject(new Error('disk full')) });
  try {
    await sessions.open({ kind: 'claude', title: 'Claude', command: '/opt/bin/claude', args: (settings) => ['--settings', settings], cwd: os.tmpdir(), env: {}, icon: 'x' });
    assert.equal(hooks.port(), port);
    assert.deepEqual(sessions.list().map((s) => s.state), ['starting'], 'opened all the same');
    for (const l of [...closeListeners]) l(terminals[0]!);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    sessions.dispose();
    hooks.dispose();
  }
});

test('orchestrator: after a reload the port stays while a terminal from before it is open, however many new ones close', async (t) => {
  terminals.length = 0;
  const stored = new Map<string, unknown>();
  const memory = { get: () => stored.get('port'), set: async (port: number | undefined) => void stored.set('port', port) };
  const open = (sessions: InstanceType<typeof TerminalSessions>, kind: 'claude' | 'fix' = 'claude') => sessions.open({ kind, title: kind, command: '/opt/bin/claude', args: (settings) => ['--settings', settings], cwd: os.tmpdir(), env: {}, icon: 'x' });
  const before = new HookServer();
  const sessions = new TerminalSessions(before, memory);
  t.after(() => (sessions.dispose(), before.dispose()));
  await open(sessions);
  await open(sessions, 'fix');
  const port = before.port();
  terminals.push({ name: 'a shell of yours', options: {}, creationOptions: { env: { CLAUDESTRATOR_TERMINAL: 'nonsense' } }, sent: [], shown: false });
  sessions.dispose();
  before.dispose();

  const after = new HookServer();
  const reloaded = new TerminalSessions(after, memory);
  t.after(() => (reloaded.dispose(), after.dispose()));
  const emptied: string[] = [];
  reloaded.onDidEmpty((kind) => void emptied.push(kind));
  await reloaded.resume();
  assert.equal(after.port(), port);
  assert.deepEqual(reloaded.list(), [], 'what they do is no longer heard: not listed');
  assert.equal(reloaded.alive('claude'), true, 'but open');
  await open(reloaded);
  close(terminals.at(-1)!);
  assert.equal(stored.get('port'), port, 'a new one closed: the old ones still post there');
  assert.equal(reloaded.alive('claude'), true);
  close(terminals[0]!);
  assert.deepEqual(emptied, ['claude'], 'the last Claude terminal closed');
  assert.equal(stored.get('port'), port, 'the Fix terminal is still open');
  close(terminals[1]!);
  assert.deepEqual(emptied, ['claude', 'fix']);
  assert.equal(stored.get('port'), undefined, 'none left: nothing to listen for');
});

test('orchestrator: a window takes back its terminals before anything else of it starts', async () => {
  const calls: string[] = [];
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, {
    accounts: { remember: () => {}, follow: () => {} },
    terminals: { resume: async () => void calls.push('terminals') },
    claudeTerminals: { resume: async () => void calls.push('bridge') },
    reloadSecrets: async () => void calls.push('secrets'),
    rebuild: async () => void calls.push('engine'),
  });
  await orch.init();
  orch.configSub?.dispose();
  assert.deepEqual(calls, ['terminals', 'bridge', 'secrets', 'engine']);
});

test('orchestrator: a changed setting is heard in every host: the folder, the Claude Code path, the setting sources', async () => {
  const calls: string[] = [];
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, {
    accounts: { remember: () => {}, follow: () => {} },
    rebuild: async () => void calls.push('engine'),
    health: { refresh: async () => void calls.push('health'), refreshDefaults: async () => void calls.push('defaults') },
    telegram: { settingChanged: () => false },
    background: { settingChanged: () => {} },
    runAside: (p: Promise<unknown>) => void p,
  });
  orch.watchSettings();
  const change = (key: string) => {
    for (const l of [...configListeners]) l({ affectsConfiguration: (k: string) => k === key || key.startsWith(`${k}.`) });
  };
  try {
    change('claudestrator.workspaceFolder');
    change('claudestrator.claudePath');
    change('claudestrator.settingSources');
    assert.deepEqual(calls, ['engine', 'health', 'defaults']);
  } finally {
    orch.configSub?.dispose();
  }
});

test('orchestrator: before the host exits, the agents stop and the phone ends, both waited for', async () => {
  const done: string[] = [];
  const later = (what: string) => new Promise<void>((r) => setTimeout(() => (done.push(what), r()), 20));
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, {
    engine: { stopAll: (_: unknown, reason: string) => later(`agents: ${reason}`) },
    retired: [],
    telegram: { shutdown: () => later('phone') },
  });
  await orch.shutdown('VS Code closed the workspace');
  assert.deepEqual(done.sort(), ['agents: VS Code closed the workspace', 'phone']);
});

test("orchestrator: the terminals' port is kept in the window's workspace state", async () => {
  const probe = new HookServer();
  await probe.listen();
  const port = probe.port();
  probe.dispose();
  const state = new Map<string, unknown>([['claudestrator.terminalHookPort', port]]);
  const workspaceState = { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) };
  const orch = new Orchestrator({ subscriptions: [], globalState: { get: () => undefined, update: async () => {} }, workspaceState } as unknown as import('vscode').ExtensionContext);
  try {
    await orch.terminals.resume();
    assert.equal(orch.hooks.port(), port);
  } finally {
    orch.dispose();
  }
});

test("orchestrator: whose engine this is, by the extension's name; the desktop app's launcher names its directory", () => {
  const of = (name: string, root: string | null = '/Users/me/Claudestrator') => backgroundLink({ name, root });
  assert.deepEqual(['claudestrator', 'claudestrator-jetbrains', 'claudestrator-desktop', 'other'].map((n) => of(n).host()), ['vscode', 'jetbrains', 'desktop', null]);
  const desktop = of('claudestrator-desktop').cliLauncher()!;
  assert.deepEqual([desktop.host, desktop.workspace, desktop.script], ['desktop', '/Users/me/Claudestrator', path.join('/app/engine', 'dist', 'vscode', 'daemon', 'cli.js')]);
  assert.equal(of('claudestrator').cliLauncher()!.workspace, null, 'VS Code: the folder it is run in');
  assert.equal(of('other').cliLauncher(), null);
});

test('orchestrator: what waits on a terminal ends once with its exit code, and with the orchestrator when it goes first', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const orch = orchestratorFor('/nowhere');
  const listening = closeListeners.length;
  const terminal = { exitStatus: undefined as { code: number } | undefined };
  const ended: (number | undefined)[] = [];
  orch.untilEnded(terminal as never, (code) => void ended.push(code));
  assert.equal(closeListeners.length, listening + 1);
  t.mock.timers.tick(1000);
  assert.equal(ended.length, 0, 'still running');
  terminal.exitStatus = { code: 3 };
  t.mock.timers.tick(1000);
  for (const fn of [...closeListeners]) fn(terminal as never);
  t.mock.timers.tick(5000);
  assert.equal(JSON.stringify(ended), '[3]', 'once, with the code the process ended with');
  assert.equal(closeListeners.length, listening, 'no listener is left');

  const open = { exitStatus: undefined as { code: number } | undefined };
  orch.untilEnded(open as never, (code) => void ended.push(code));
  const mine = closeListeners[closeListeners.length - 1]!;
  orch.dispose();
  open.exitStatus = { code: 0 };
  t.mock.timers.tick(5000);
  for (const fn of [...closeListeners]) fn(open as never);
  assert.equal(JSON.stringify(ended), '[3]', 'a disposed orchestrator hears of nothing');
  assert.ok(!closeListeners.includes(mine), 'neither poll nor listener outlives it');
});

test('orchestrator: a config change under a root that was left, or a disposal, does not refresh later', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handlers: (() => void)[] = [];
  const original = vscodeStub.workspace.createFileSystemWatcher;
  vscodeStub.workspace.createFileSystemWatcher = () => ({ onDidChange: (fn: () => void) => void handlers.push(fn), onDidCreate() {}, onDidDelete() {}, dispose() {} }) as unknown as typeof watcher;
  try {
    const orch = orchestratorFor('/nowhere');
    const refreshed: string[] = [];
    orch.onDidChangeConfig(() => void refreshed.push('config'));
    orch.health.refreshDefaults = async () => (refreshed.push('defaults'), null);
    orch.watch('/ws-a', workspaceLayout('/ws-a'));
    const configChanged = handlers[1]!;
    configChanged();
    t.mock.timers.tick(500);
    assert.deepEqual(refreshed, ['config', 'defaults'], 'a change is told once the burst is over');

    refreshed.length = 0;
    configChanged();
    orch.disposeWatchers();
    configChanged();
    t.mock.timers.tick(500);
    assert.deepEqual(refreshed, [], "the old root's change does not run for the new one");

    orch.watch('/ws-b', workspaceLayout('/ws-b'));
    orch.dispose();
    handlers[3]!();
    t.mock.timers.tick(500);
    assert.deepEqual(refreshed, [], 'nor after the orchestrator is gone');
  } finally {
    vscodeStub.workspace.createFileSystemWatcher = original;
  }
});

test("orchestrator: a task folder gone from .orch makes the window look again for where the tasks are; one gone from the work directory changes the list", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const made: { pattern: string; deleted: (() => void)[] }[] = [];
  const original = vscodeStub.workspace.createFileSystemWatcher;
  vscodeStub.workspace.createFileSystemWatcher = ((p: { pattern: string }) => {
    const w = { pattern: p.pattern, deleted: [] as (() => void)[] };
    made.push(w);
    return { onDidChange() {}, onDidCreate() {}, onDidDelete: (fn: () => void) => void w.deleted.push(fn), dispose() {} };
  }) as unknown as typeof original;
  const orch = orchestratorFor('/nowhere');
  const fire = (pattern: string) => made.filter((w) => w.pattern === pattern).forEach((w) => w.deleted.forEach((fn) => fn()));
  try {
    let rebuilt = 0;
    orch.rebuild = async () => void rebuilt++;
    let changed = 0;
    orch.onDidChange(() => void changed++);

    orch.watch('/ws-a', workspaceLayout('/ws-a'));
    fire('*/events.ndjson');
    t.mock.timers.tick(300);
    t.mock.timers.tick(120); // the list is told a moment later, in one go
    assert.deepEqual({ rebuilt, changed }, { rebuilt: 0, changed: 1 }, 'a log deleted (Delete task) only changes the list');
    fire('*');
    t.mock.timers.tick(300);
    t.mock.timers.tick(120);
    assert.deepEqual({ rebuilt, changed }, { rebuilt: 1, changed: 2 }, 'a folder gone whole: another window moved them, perhaps; this one follows');

    orch.disposeWatchers();
    made.length = 0;
    orch.watch('/ws-a', stateLayout({ root: '/home/.claudestrator/projects/ws-a-0123456789ab', legacy: false, workspace: '/ws-a' }));
    fire('*');
    t.mock.timers.tick(300);
    t.mock.timers.tick(120);
    assert.deepEqual({ rebuilt, changed }, { rebuilt: 1, changed: 3 }, "another window's Delete in the work directory changes the list, and only that");
  } finally {
    orch.dispose();
    vscodeStub.workspace.createFileSystemWatcher = original;
  }
});

test("orchestrator: a write that finds its task's folder gone makes the window look again for where the tasks are", async () => {
  const orch = orchestratorFor('/nowhere');
  try {
    const ws = vscodeStub.workspace.workspaceFolders[0]!.uri.fsPath;
    fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'T-1'), { recursive: true });
    await orch.rebuild();
    const legacy = orch.engine!;
    assert.equal(legacy.layout.legacy, true);
    // Another window moved them, and no watcher said so.
    fs.rmSync(path.join(ws, '.orch'), { recursive: true });
    legacy.emit('gone', 'T-1');
    await new Promise((r) => setImmediate(r));
    await orch.rebuilding;
    assert.notEqual(orch.engine, legacy);
    assert.equal(orch.engine!.layout.legacy, false);
  } finally {
    orch.dispose();
  }
});

test('orchestrator: a change to your own config makes the window look again for where the tasks are (workDir), once for a burst', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watched: { base: string; pattern: string; changed: (() => void)[] }[] = [];
  const original = vscodeStub.workspace.createFileSystemWatcher;
  vscodeStub.workspace.createFileSystemWatcher = ((p: { baseUri: { fsPath: string }; pattern: string }) => {
    const w = { base: p.baseUri.fsPath, pattern: p.pattern, changed: [] as (() => void)[] };
    watched.push(w);
    return { onDidChange: (fn: () => void) => void w.changed.push(fn), onDidCreate() {}, onDidDelete() {}, dispose() {} };
  }) as unknown as typeof original;
  const orch = orchestratorFor('/nowhere');
  try {
    let rebuilt = 0;
    orch.rebuild = async () => void rebuilt++;
    orch.watch('/ws-a', stateLayout({ root: '/home/.claudestrator/projects/ws-a-0123456789ab', legacy: false, workspace: '/ws-a' }));
    assert.deepEqual([watched[0]!.base, watched[0]!.pattern], ['/home/.claudestrator/projects/ws-a-0123456789ab/tasks', '*/events.ndjson'], "the task logs from the tasks folder: none of the worktrees beside it is watched");
    const user = watched.find((w) => w.pattern === 'config.yaml' && w.base === path.join(os.homedir(), '.claudestrator'));
    assert.ok(user, JSON.stringify(watched.map((w) => [w.base, w.pattern])));
    user.changed.forEach((fn) => fn());
    user.changed.forEach((fn) => fn());
    t.mock.timers.tick(200);
    assert.equal(rebuilt, 1);
    orch.disposeWatchers();
    user.changed.forEach((fn) => fn());
    t.mock.timers.tick(200);
    assert.equal(rebuilt, 1, 'a watcher left behind follows nothing');
  } finally {
    orch.dispose();
    vscodeStub.workspace.createFileSystemWatcher = original;
  }
});

/** A project's config with four agents out of the sandbox and six checks in each of three repos: 26 settings to approve. */
function bigConfig(): string {
  const agents = ['preparer', 'runner', 'analyst', 'reporter'].map((name) => `  ${name}: { description: ${name}, sandbox: false, writable: [~/runs] }`);
  const checks = ['lint', 'typecheck', 'cycles', 'unit', 'integration', 'build'].map((name) => `      - { name: ${name}, cmd: npm run ${name} }`);
  const repos = ['backend', 'backoffice', 'client'].map((repo) => `  ${repo}:\n    gates:\n${checks.join('\n')}`);
  return `agents:\n${agents.join('\n')}\nrepos:\n${repos.join('\n')}\n`;
}

test("orchestrator: the window that asks to apply a project's config says it in a few lines, asks once, and applies it only on Approve", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-ws-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-home-'));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(projectConfigFile(ws), bigConfig());
  const e = { pendingConfigApproval: () => pendingProjectApproval({ workspace: ws, home }), approveConfig: () => approveProjectConfig({ workspace: ws, home }) } as unknown as Engine;
  const changed = new EventEmitter<void>();
  let configChanged = 0;
  changed.event(() => void configChanged++);
  const orch = Object.assign(Object.create(Orchestrator.prototype) as InstanceType<typeof Orchestrator>, { engine: e, root: ws, _onDidChangeConfig: changed, fire: () => {} });
  // What the window was asked in this window: a private field the constructor makes.
  Object.defineProperty(orch, 'askedApproval', { value: new Set<string>() });
  const asked: { message: string; detail: string }[] = [];
  let answer: string | undefined;
  const window = vscodeStub.window as typeof vscodeStub.window & { showWarningMessage?: unknown };
  window.showWarningMessage = async (message: string, options: { modal: boolean; detail: string }) => (asked.push({ message, detail: options.detail }), answer);
  try {
    // Dismissed: nothing is applied, and the same config is not put to you again in this window.
    await orch.askConfigApproval(e);
    assert.equal(asked.length, 1);
    const lines = asked[0]!.detail.split('\n\n')[0]!.split('\n');
    assert.deepEqual(lines, [
      "• runs the commands of the preparer, runner, analyst and reporter agents outside the sandbox: on any host and any file you can write, which the guard alone does not hold back from a command that hides what it does (node -e, python -c)",
      '• lets the preparer, runner, analyst and reporter agents write ~/runs besides their repos',
      ...['backend', 'backoffice', 'client'].map((repo) => `• runs 6 checks of ${repo}: npm run lint, npm run typecheck, npm run cycles, npm run unit, npm run integration, npm run build`),
    ], '26 settings in 5 lines, each command still said');
    assert.equal((await pendingProjectApproval({ workspace: ws, home })).length, 5, 'not approved');
    await orch.askConfigApproval(e);
    assert.equal(asked.length, 1, 'asked once');

    // The config brings another check: that is asked again, and Approve applies all of it.
    fs.appendFileSync(projectConfigFile(ws), '      - { name: deploy, cmd: ./deploy.sh }\n');
    answer = 'Approve';
    await orch.askConfigApproval(e);
    assert.equal(asked.length, 2);
    assert.match(asked[1]!.detail, /• runs 7 checks of client: .*, \.\/deploy\.sh\n/);
    assert.deepEqual(await pendingProjectApproval({ workspace: ws, home }), []);
    assert.equal(configChanged, 1, 'the dashboard reads the config again');
    await orch.askConfigApproval(e);
    assert.equal(asked.length, 2, 'nothing waits: no window');
  } finally {
    delete window.showWarningMessage;
  }
});
