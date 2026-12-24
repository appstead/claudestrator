// The background engine's own process logic, without a process: how it sets up the orchestrator it runs.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module from 'module';

import * as shim from '../../core/src/vscode-shim';
import { daemonPaths } from '../../core/src/daemon/discovery';

/* eslint-disable @typescript-eslint/no-require-imports */
// As main.ts does: the extension's code loads `vscode`, and gets the shim; what loads it is required after.
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request: string, ...rest: unknown[]) => (request === 'vscode' ? shim : load(request, ...rest));
const { BackgroundEngine } = require('../daemon/engine') as typeof import('../daemon/engine');
const { Orchestrator } = require('../src/orchestrator') as typeof import('../src/orchestrator');

test('background engine: a setup that failed is tried again on the next call, and what it opened goes', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-bg-engine-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'ws');
  fs.mkdirSync(workspace);
  const paths = daemonPaths({ home, workspace, host: 'vscode', version: '1.0.0' });
  fs.mkdirSync(paths.dir, { recursive: true });
  let inits = 0;
  t.mock.method(Orchestrator.prototype, 'init', async () => {
    if (++inits === 1) throw new Error('the config is being written');
  });
  const disposed = t.mock.method(Orchestrator.prototype, 'dispose', () => undefined);
  const sent: string[] = [];
  t.mock.method(Orchestrator.prototype, 'engineOf', () => ({ sendMessage: (taskId: string, { text }: { text: string }) => void sent.push(`${taskId}: ${text}`) }));
  const logged: string[] = [];
  const engine = new BackgroundEngine({ workspace, paths, host: 'vscode', version: '1.0.0', extensionDir: home, log: (_level, message) => void logged.push(message), notify: () => undefined, push: () => undefined, clients: () => 0, changed: () => undefined });

  await assert.rejects(engine.call('message', { taskId: 'T-1', text: 'hi' }), /the config is being written/);
  await new Promise((r) => setImmediate(r));
  assert.equal(disposed.mock.callCount(), 1, 'the orchestrator that did not start is let go of');
  await engine.call('message', { taskId: 'T-1', text: 'hi' });
  assert.deepEqual(sent, ['T-1: hi'], 'set up again, it runs');
  assert.ok(logged.some((m) => m.startsWith('the engine did not start')));
});

test('background engine: the settings a window sends are kept whole, private, the last one last', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-bg-settings-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'ws');
  fs.mkdirSync(workspace);
  const paths = daemonPaths({ home, workspace, host: 'vscode', version: '1.0.0' });
  fs.mkdirSync(paths.dir, { recursive: true });
  t.mock.method(Orchestrator.prototype, 'init', async () => undefined);
  t.mock.method(Orchestrator.prototype, 'reloadSecrets', async () => undefined);
  const engine = new BackgroundEngine({ workspace, paths, host: 'vscode', version: '1.0.0', extensionDir: home, log: () => undefined, notify: () => undefined, push: () => undefined, clients: () => 0, changed: () => undefined });
  const big = 'x'.repeat(4_000_000);
  // Read while it writes, as an engine that starts reads it: every read is a whole file.
  const seen: string[] = [];
  let writing = true;
  const reader = (async () => {
    while (writing) {
      const text = await fs.promises.readFile(paths.settings, 'utf8').catch(() => null);
      if (text !== null) seen.push(text.length < 2 || !text.endsWith('}') ? 'partial' : 'whole');
      await new Promise((r) => setImmediate(r));
    }
  })();
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => engine.call('settings', { settings: { 'claudestrator.claudePath': `/opt/claude-${i}`, 'claudestrator.claudeConfigDir': big }, secrets: { 'claudestrator.atlassianToken': 'secret' } }))
  );
  for (let i = 0; i < 200 && !(await fs.promises.readFile(paths.settings, 'utf8').catch(() => '')).includes('claude-11'); i++) await new Promise((r) => setTimeout(r, 20));
  writing = false;
  await reader;
  assert.ok(!seen.includes('partial'), `a read saw half a file (${seen.filter((x) => x === 'partial').length} of ${seen.length})`);
  const kept = JSON.parse(fs.readFileSync(paths.settings, 'utf8')) as Record<string, unknown>;
  assert.equal(kept['claudestrator.claudePath'], '/opt/claude-11', 'the last one');
  assert.equal(fs.statSync(paths.settings).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(paths.settings, 'utf8').includes('secret'), 'never a secret');
  assert.deepEqual(fs.readdirSync(paths.dir).filter((f) => f.endsWith('.tmp')), [], 'no write left half done');
});

test('background engine: its bot runs only once the orchestrator runs one, and only while it polls or is about to', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-bg-bot-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'ws');
  fs.mkdirSync(workspace);
  const paths = daemonPaths({ home, workspace, host: 'vscode', version: '1.0.0' });
  fs.mkdirSync(paths.dir, { recursive: true });
  const init = t.mock.method(Orchestrator.prototype, 'init', async () => undefined);
  t.mock.method(Orchestrator.prototype, 'engineOf', () => ({ sendMessage: () => undefined }));
  const engine = new BackgroundEngine({ workspace, paths, host: 'vscode', version: '1.0.0', extensionDir: home, log: () => undefined, notify: () => undefined, push: () => undefined, clients: () => 0, changed: () => undefined });

  assert.equal(engine.botRuns(), false, 'no orchestrator yet');
  await engine.call('message', { taskId: 'T-1', text: 'hi' });
  const orch = init.mock.calls[0]?.this as InstanceType<typeof Orchestrator> | undefined;
  assert.ok(orch);
  assert.equal(engine.botRuns(), false, 'no token: no bot');
  const remote = { state: 'starting' };
  orch.telegram.remote = remote as NonNullable<typeof orch.telegram.remote>;
  assert.equal(engine.botRuns(), true, 'about to poll');
  remote.state = 'polling';
  assert.equal(engine.botRuns(), true);
  for (const gaveWay of ['conflict', 'rejected', 'stopped', 'elsewhere']) {
    remote.state = gaveWay;
    assert.equal(engine.botRuns(), false, `${gaveWay}: it polls no more, so it keeps the engine up no more`);
  }
});

test("background engine: a machine's own bot token starts the orchestrator at once, with no window and no call; none starts nothing", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-bg-own-bot-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'ws');
  fs.mkdirSync(workspace);
  const paths = daemonPaths({ home, workspace, host: 'vscode', version: '1.0.0' });
  fs.mkdirSync(paths.dir, { recursive: true });
  const init = t.mock.method(Orchestrator.prototype, 'init', async () => undefined);
  const make = () => new BackgroundEngine({ workspace, paths, host: 'vscode', version: '1.0.0', extensionDir: home, log: () => undefined, notify: () => undefined, push: () => undefined, clients: () => 0, changed: () => undefined });

  make().startOwnBot({ TELEGRAM_BOT_TOKEN: '  ' });
  make().startOwnBot({});
  make().startOwnBot({ TELEGRAM_BOT_TOKEN: '123:AAH' });
  // The orchestrator starts after the kept settings are read: waited for, as long as that takes.
  for (let i = 0; i < 200 && init.mock.callCount() === 0; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(init.mock.callCount(), 1, 'the one with a token, and none of those without');
});

test('background engine: stopping it shuts the orchestrator down, so the bot and the tunnel to the phone end with it', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-bg-stop-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'ws');
  fs.mkdirSync(workspace);
  const paths = daemonPaths({ home, workspace, host: 'vscode', version: '1.0.0' });
  fs.mkdirSync(paths.dir, { recursive: true });
  t.mock.method(Orchestrator.prototype, 'init', async () => undefined);
  t.mock.method(Orchestrator.prototype, 'engineOf', () => ({ sendMessage: () => undefined }));
  const order: string[] = [];
  t.mock.method(Orchestrator.prototype, 'shutdown', async (reason: string) => void order.push(`shutdown: ${reason}`));
  t.mock.method(Orchestrator.prototype, 'dispose', () => void order.push('dispose'));
  const engine = new BackgroundEngine({ workspace, paths, host: 'vscode', version: '1.0.0', extensionDir: home, log: () => undefined, notify: () => undefined, push: () => undefined, clients: () => 0, changed: () => undefined });

  await engine.stop();
  assert.deepEqual(order, [], 'nothing started, nothing to stop');
  await engine.call('message', { taskId: 'T-1', text: 'hi' });
  await engine.stop();
  assert.deepEqual(order, ['shutdown: the background engine stopped', 'dispose']);
});
