// Claude Code in a terminal with Claudestrator in context: the bridge it reaches the engine through (an MCP server on
// the loopback), and what the session is told and given (its prompt, Claudestrator's agents as its subagents).
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

import { BridgeServer, engineOps, handleMessage, settledAt, TOOLS, type BridgeOps } from '../src/bridge';
import { bridgeMcpConfig, scenarioLines, terminalAgents, terminalArgs, terminalPrompt } from '../src/terminal';
import { approveProjectConfig, loadConfig } from '../src/config';
import { harness, workspace } from './helpers/e2e';
import type { Config } from '../src/types';
import type { Engine } from '../src/engine';
import { workspaceLayout } from '../src/state';

/** Operations that record what they were asked, and answer as a workspace with one task would. */
function fakeOps() {
  const asked: unknown[] = [];
  const ops: BridgeOps = {
    scenarios: async () => [{ id: 'deliver', label: 'Deliver', description: 'Plan → …', takesPr: false }],
    tasks: async () => [{ taskId: 'T-1', title: 'Cap bets', scenario: 'deliver', status: 'Approve the plan', state: 'waiting', updatedAt: '2026-11-18T10:00:00Z' }],
    task: async (taskId) => {
      if (taskId !== 'T-1') throw new Error(`there is no task ${taskId}`);
      return { taskId, title: 'Cap bets', scenario: 'deliver', status: 'Approve the plan', state: 'waiting', phase: 'stages', branch: null, prs: {}, costUsd: 0.1, taskDir: '/ws/.orch/tasks/T-1', steps: [], checkpoint: { id: 'approve-plan', options: ['approve', 'change', 'stop'], text: '## Summary', at: '2026-01-01T00:00:00.000Z' }, error: null, why: ['It waits for your answer: Approve the plan.'] };
    },
    start: async (args) => (asked.push(['start', args]), { taskId: 'T-2', created: true }),
    answer: async (args) => void asked.push(['answer', args]),
    stop: async (taskId) => void asked.push(['stop', taskId]),
    resume: async (taskId) => void asked.push(['resume', taskId]),
    wait: async (args) => (asked.push(['wait', args]), { matched: args.until.includes('checkpoint') ? 'checkpoint' : null, report: await ops.task(args.taskId) }),
  };
  return { ops, asked };
}

const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
const textOf = (reply: unknown): string => ((reply as { result: { content: { text: string }[] } }).result.content[0]!.text);

test('bridge: it speaks MCP: initialize, its tools, a call, a notification and a method it does not have', async () => {
  const { ops, asked } = fakeOps();
  assert.deepEqual(await handleMessage(ops, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code' } } }), {
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'claudestrator', version: '1' } },
  });
  assert.equal(await handleMessage(ops, { jsonrpc: '2.0', method: 'notifications/initialized' }), null, 'a notification gets no reply');
  const list = (await handleMessage(ops, { jsonrpc: '2.0', id: 2, method: 'tools/list' })) as { result: { tools: { name: string }[] } };
  assert.deepEqual(list.result.tools.map((t) => t.name), ['list_scenarios', 'list_tasks', 'task_status', 'start_task', 'answer_checkpoint', 'stop_task', 'resume_task', 'wait_task']);
  assert.deepEqual(await handleMessage(ops, { jsonrpc: '2.0', id: 3, method: 'resources/list' }), { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'no method resources/list' } });

  assert.match(textOf(await handleMessage(ops, call('task_status', { taskId: 'T-1' }))), /"options": \[\s*"approve",/);
  const started = JSON.parse(textOf(await handleMessage(ops, call('start_task', { text: ' Cap bets at 100 ', scenario: 'deliver' })))) as { taskId: string };
  assert.equal(started.taskId, 'T-2');
  await handleMessage(ops, call('answer_checkpoint', { taskId: 'T-1', option: 'approve', feedback: 'go' }));
  await handleMessage(ops, call('stop_task', { taskId: 'T-1' }));
  await handleMessage(ops, call('resume_task', { taskId: 'T-1' }));
  assert.deepEqual(asked, [
    ['start', { text: 'Cap bets at 100', scenario: 'deliver' }],
    ['answer', { taskId: 'T-1', option: 'approve', feedback: 'go' }],
    ['stop', 'T-1'],
    ['resume', 'T-1'],
  ]);

  // What goes wrong is the tool's error, for the session to read; nothing is asked of the engine.
  const bad = (await handleMessage(ops, call('start_task', { text: '', auto: 'yes' }))) as { result: { isError: boolean } };
  assert.equal(bad.result.isError, true);
  assert.match(textOf(await handleMessage(ops, call('task_status', { taskId: 'T-9' }))), /there is no task T-9/);
  assert.equal(asked.length, 4);
});

test('bridge: wait_task waits for where a task settles, by default anywhere, and says so when it timed out', async () => {
  const { ops, asked } = fakeOps();
  assert.ok(TOOLS.some((t) => t.name === 'wait_task'));
  const waited = JSON.parse(textOf(await handleMessage(ops, call('wait_task', { taskId: 'T-1' })))) as { matched: string; timedOut: boolean };
  assert.deepEqual([waited.matched, waited.timedOut], ['checkpoint', false]);
  assert.deepEqual(asked.at(-1), ['wait', { taskId: 'T-1', until: ['checkpoint', 'done', 'failed', 'stopped'], timeoutMs: 300000 }], 'any of them, five minutes');
  const late = JSON.parse(textOf(await handleMessage(ops, call('wait_task', { taskId: 'T-1', until: ['done'], timeoutSec: 30 })))) as { timedOut: boolean; note: string; report: { taskId: string } };
  assert.equal(late.timedOut, true);
  assert.match(late.note, /Not there after 30 s.*Call wait_task again/);
  assert.equal(late.report.taskId, 'T-1', 'with where it is');
  for (const bad of [{ until: [] }, { until: ['merged'] }, { until: 'done' }, { timeoutSec: 0 }, { timeoutSec: 601 }, { timeoutSec: 1.5 }]) {
    const r = (await handleMessage(ops, call('wait_task', { taskId: 'T-1', ...bad }))) as { result: { isError?: boolean } };
    assert.equal(r.result.isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(['waiting', 'done', 'failed', 'corrupt', 'stopped', 'interrupted', 'ready', 'running', 'elsewhere', 'queued'].map(settledAt), ['checkpoint', 'done', 'failed', 'failed', 'stopped', 'stopped', null, null, null, null], 'ready, running, elsewhere and queued may still move');
});

test('bridge: only a session with its token reaches it, over the loopback, and no page in a browser', async () => {
  const server = new BridgeServer(fakeOps().ops);
  const { url, token } = await server.listen();
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const post = (headers: Record<string, string>, body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const auth = { Authorization: `Bearer ${token}` };
    assert.equal((await post({})).status, 401, 'no token');
    assert.equal((await post({ Authorization: 'Bearer nope' })).status, 401, 'another token');
    assert.equal((await post({ Authorization: `Bearer ${'f'.repeat(token.length)}` })).status, 401, 'another token as long as it');
    assert.equal((await post({ ...auth, Origin: 'https://evil.example' })).status, 401, 'a page in a browser');
    const ok = await post(auth);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { result: { tools: unknown[] } }).result.tools.length, TOOLS.length);
    assert.equal((await post(auth, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await fetch(url, { headers: auth })).status, 405, 'no stream of its own');
    assert.equal((await server.listen()).url, url, 'one server, however many terminals');
  } finally {
    server.dispose();
  }
});

test('bridge: listened for twice at once it is one server; after a reload it listens where the terminals reach it, with their token', async (t) => {
  const first = new BridgeServer(fakeOps().ops);
  t.after(() => first.dispose());
  const [a, b] = await Promise.all([first.listen(), first.listen()]);
  assert.deepEqual(a, b, 'one server');
  const port = first.port()!;
  first.dispose();

  const again = new BridgeServer(fakeOps().ops);
  t.after(() => again.dispose());
  assert.deepEqual(await again.listen({ port, token: a.token }), a, 'the same address and token');
  const res = await fetch(a.url, { method: 'POST', headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(res.status, 200, "the old terminal's token is let in");

  const taken = new BridgeServer(fakeOps().ops);
  t.after(() => taken.dispose());
  const elsewhere = await taken.listen({ port, token: 'not hex' });
  assert.notEqual(taken.port(), port, 'the port is taken: another one');
  assert.match(elsewhere.token, /^[0-9a-f]{48}$/);
  assert.notEqual(elsewhere.token, 'not hex', 'a token that is not one of its own is not taken');
});

test('bridge: a wait ends when the session that asked hangs up, and when the bridge goes', async (t) => {
  const { ops } = fakeOps();
  const aborted: string[] = [];
  const waiting: string[] = [];
  const waits: BridgeOps = {
    ...ops,
    wait: ({ taskId, signal }) =>
      new Promise((_, reject) => {
        waiting.push(taskId);
        signal?.addEventListener('abort', () => (aborted.push(taskId), reject(new Error('the session that waited went away'))));
      }),
  };
  const server = new BridgeServer(waits);
  t.after(() => server.dispose());
  const { url, token } = await server.listen();
  const ask = (taskId: string, signal?: AbortSignal) => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(call('wait_task', { taskId, timeoutSec: 600 })), ...(signal && { signal }) });
  const until = async (what: () => boolean): Promise<void> => {
    for (const end = Date.now() + 5000; !what(); ) {
      if (Date.now() > end) throw new Error('waited in vain');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const hangUp = new AbortController();
  const first = ask('T-1', hangUp.signal).catch(() => 'hung up');
  await until(() => waiting.length === 1);
  hangUp.abort();
  assert.equal(await first, 'hung up');
  await until(() => aborted.length === 1);
  assert.deepEqual(aborted, ['T-1']);

  const second = ask('T-2').catch(() => 'closed');
  await until(() => waiting.length === 2);
  server.dispose();
  await until(() => aborted.length === 2);
  assert.deepEqual(aborted, ['T-1', 'T-2'], 'the bridge went: no wait is left behind');
  await second;
});

test('bridge: a session cannot answer what sends something out (a push, a review, a Jira comment): that is the user’s', async () => {
  const answered: { option: string; args?: { confirmed?: boolean } }[] = [];
  const at = (id: string, options: string[]) => ({ checkpoint: { id, options, at: 'A' } });
  let state = at('confirm-push', ['push', 'push-comment', 'local']);
  const engine = { svc: { state: async () => state }, answer: async (a: { option: string; args?: { confirmed?: boolean } }) => void answered.push(a) };
  const ops = engineOps(() => engine as unknown as Engine);
  await assert.rejects(ops.answer({ taskId: 'T-1', option: 'push' }), /sends this out.*the user answers it themselves/);
  await assert.rejects(ops.answer({ taskId: 'T-1', option: 'push-comment', at: 'A' }), /sends this out/);
  assert.equal(answered.length, 0, 'the engine was not asked');
  await ops.answer({ taskId: 'T-1', option: 'local' });
  await ops.answer({ taskId: 'T-1', option: 'push', confirmed: true });
  assert.deepEqual(answered.map((a) => a.option), ['local', 'push'], 'what keeps things here goes; a pushed one, with the person’s yes');
  // The engine refuses a publishing answer without `confirmed`, so the yes has to reach it, not stop at the bridge.
  assert.equal(answered[1]!.args?.confirmed, true, 'the yes goes on to the engine');
  assert.equal(answered[0]!.args?.confirmed, undefined, 'an answer that keeps things here carries none');
  state = at('post-review', ['post', 'close']);
  await assert.rejects(ops.answer({ taskId: 'T-1', option: 'post' }), /sends this out/);
  state = at('approve-plan', ['approve', 'approve-post', 'change']);
  await ops.answer({ taskId: 'T-1', option: 'approve' });
  await assert.rejects(ops.answer({ taskId: 'T-1', option: 'approve-post' }), /sends this out/);

  state = at('protected-changes', ['apply', 'retry', 'skip', 'stop']);
  await assert.rejects(ops.answer({ taskId: 'T-1', option: 'apply' }), /apply writes an agent's changes into the repos' settings, so the user answers it themselves/);
  await ops.answer({ taskId: 'T-1', option: 'skip' });
  await ops.answer({ taskId: 'T-1', option: 'apply', confirmed: true });
  assert.deepEqual(answered.splice(3).map((a) => [a.option, a.args?.confirmed]), [['skip', undefined], ['apply', true]]);
  state = at('approve-plan', ['approve', 'approve-post', 'change']);

  // The session's tool call never carries the person's yes.
  const fake: BridgeOps = { ...fakeOps().ops, answer: ops.answer };
  const r = (await handleMessage(fake, call('answer_checkpoint', { taskId: 'T-1', option: 'approve-post', confirmed: true }))) as { result: { isError?: boolean } };
  assert.equal(r.result.isError, true, 'even when it says confirmed');
  state = at('protected-changes', ['apply', 'skip']);
  const applied = (await handleMessage(fake, call('answer_checkpoint', { taskId: 'T-1', option: 'apply', confirmed: true }))) as { result: { isError?: boolean } };
  assert.equal(applied.result.isError, true, 'nor does it apply an agent’s changes to the settings');
  assert.equal(answered.length, 3, 'and nothing more reached the engine');
});

test('bridge: a session that hangs up in the middle of a request is no unhandled rejection', async () => {
  const server = new BridgeServer(fakeOps().ops);
  const { url, token } = await server.listen();
  const failures: unknown[] = [];
  const onRejection = (e: unknown): void => void failures.push(e);
  process.on('unhandledRejection', onRejection);
  try {
    const { port } = new URL(url);
    const socket = net.connect(Number(port), '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"jsonrpc"`);
    await new Promise((r) => setTimeout(r, 30));
    socket.destroy();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(failures, []);
    const ok = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    assert.equal(ok.status, 200, 'the server goes on');
  } finally {
    process.off('unhandledRejection', onRejection);
    server.dispose();
  }
});

test('bridge: a wait sees a task that another engine runs (the background one, another window) reach its question', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const here = await harness(ws, { FAKE_REPOS: 'api' });
  const there = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await there.engine.start({ text: 'Add the feature' });
    there.engine.launch(taskId);
    const r = await engineOps(() => here.engine).wait({ taskId, until: ['checkpoint'], timeoutMs: 30000 });
    assert.equal(r.matched, 'checkpoint', 'its appends are no event here: the wait looks again by itself');
    assert.equal(r.report.checkpoint!.id, 'approve-plan');
  } finally {
    here.hooks.dispose();
    there.hooks.dispose();
  }
});

test('bridge: the scenarios listed say which can review a pull request', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\nscenarios:\n  pr-look: { label: PR look, agents: [reviewer] }\n  build: { label: Build, agents: [reviewer, developer] }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const listed = Object.fromEntries((await engineOps(() => h.engine).scenarios()).map((s) => [s.id, s.takesPr]));
    assert.deepEqual([listed.deliver, listed.readiness, listed.audit, listed['pr-review'], listed['pr-look'], listed.build], [false, false, false, true, true, false], 'a developer after the reviewers, outside a Loop, changes code a PR review must not');
  } finally {
    h.hooks.dispose();
  }
});

test('bridge: a task started from a terminal runs in the engine, stops at its plan, and goes on with the answer given', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  const ops = engineOps(() => h.engine);
  try {
    assert.ok((await ops.scenarios()).some((s) => s.id === 'deliver'));
    const { taskId, created } = await ops.start({ text: 'Add the feature' });
    assert.ok(created);
    // Right after the start the task is ready, not yet run: that is not where a wait for it ends.
    const first = await ops.wait({ taskId, until: ['checkpoint', 'done', 'failed', 'stopped'], timeoutMs: 60000 });
    assert.equal(first.matched, 'checkpoint');
    const waiting = first.report;
    assert.equal(waiting.checkpoint!.id, 'approve-plan');
    const again = Date.now();
    assert.equal((await ops.wait({ taskId, until: ['checkpoint'], timeoutMs: 60000 })).matched, 'checkpoint');
    assert.ok(Date.now() - again < 5000, 'there already: it returns at once');
    assert.deepEqual(await ops.wait({ taskId, until: ['done'], timeoutMs: 300 }).then((r) => r.matched), null, 'not there in time: null, with where it is');
    const gone = new AbortController();
    const cut = Date.now();
    setTimeout(() => gone.abort(), 50);
    await assert.rejects(ops.wait({ taskId, until: ['done'], timeoutMs: 60000, signal: gone.signal }), /went away/, 'the session that waited went away: no one to answer');
    assert.ok(Date.now() - cut < 5000, 'at once, not at the timeout');
    assert.ok(waiting.checkpoint!.options.includes('approve'));
    assert.match(waiting.checkpoint!.text, /## Summary/, "the plan, as the dashboard shows it");
    assert.equal(waiting.taskDir, path.join(ws, '.orch', 'tasks', taskId));
    const [line] = await ops.tasks();
    assert.deepEqual([line?.taskId, line?.branch, line?.repos], [taskId, waiting.branch, ['api']], 'with where its work is: a plugin shows the task on its branch');
    assert.equal(line!.issue, undefined, 'of no issue: it was described in words');
    assert.deepEqual(line!.steps!.map((s) => [s.kind, s.agent ?? null, s.status]).slice(0, 3), [['intake', null, 'done'], ['agent', 'planner', 'done'], ['human', null, 'waiting']], 'and its steps, which a plugin draws');
    const ticket = await h.engine.start({ text: 'PROJ-7' });
    assert.equal((await ops.tasks()).find((t) => t.taskId === ticket.taskId)?.issue, 'PROJ-7', 'one of an issue names it');
    await h.engine.svc.remove(ticket.taskId);
    assert.doesNotMatch(textOf(await handleMessage(ops, call('list_tasks'))), /"steps"/, 'a session asks for the steps of one task');

    await assert.rejects(() => ops.answer({ taskId, option: 'push' }), /push is not an answer to approve-plan; choose one of approve/);
    await ops.answer({ taskId, option: 'approve' });
    const after = await ops.wait({ taskId, until: ['checkpoint'], timeoutMs: 60000 });
    const next = after.report;
    assert.equal(next.checkpoint!.id, 'confirm-push', 'the next checkpoint, not the one answered');
    assert.ok(next.steps.some((x) => x.agent === 'developer' && x.repo === 'api'));
    await assert.rejects(ops.wait({ taskId: 'NOPE-1', until: ['done'], timeoutMs: 1000 }), /NOPE-1 was deleted/);
  } finally {
    await h.engine.stop((await ops.tasks())[0]?.taskId ?? '').catch(() => {});
    h.hooks.dispose();
  }
});

test('terminal: the session is told the repos, agents, scenarios and tasks, and given the agents as subagents', async () => {
  const ws = workspace(['api'], 'repos:\n  api: { role: the bets API }\nagents:\n  watcher: { extends: auditor, description: Reads the dashboards., model: haiku, mcp: true, mcpServers: [Grafana], tools: [Read, "WebFetch(domain:grafana.acme.com)", mcp__Grafana__get_dashboard_by_uid] }\n');
  await approveProjectConfig({ workspace: ws, home: path.join(ws, 'home') });
  const r = await loadConfig({ workspace: ws, home: path.join(ws, 'home') });
  assert.ok(r.ok);
  const config: Config = r.config;
  const prompt = terminalPrompt({ workspace: ws, tasksDir: workspaceLayout(ws).tasks, config, configFile: path.join(ws, '.claudestrator', 'config.yaml'), tasks: [{ taskId: 'T-1', title: 'Cap bets', scenario: 'deliver', status: 'Approve the plan', state: 'waiting', updatedAt: '2026-11-18' }] });
  assert.ok(prompt.includes(`- api: ${path.join(ws, 'api')} (base branch main; the bets API)`), prompt);
  assert.match(prompt, /- watcher \(audit, haiku[^)]*\): Reads the dashboards\./);
  assert.match(prompt, /- deliver: Deliver\. Plan → your approval/);
  assert.match(prompt, /start it with mcp__claudestrator__start_task/);
  assert.match(prompt, /- T-1: Cap bets \(deliver, Approve the plan, updated 2026-11-18\)/);
  assert.ok(prompt.includes(`${path.join(ws, '.orch', 'tasks')}/<task id>/: its event log (events.ndjson)`), 'the name the log has');

  const agents = terminalAgents(config, ['Grafana', 'Atlassian', 'claude.ai Slack']);
  const watcher = agents.watcher!;
  assert.deepEqual(watcher.tools, ['Read', 'WebFetch', 'mcp__Grafana'], 'its own servers only; a rule becomes its tool');
  assert.equal(watcher.model, 'haiku');
  assert.match(watcher.prompt, /subagent of a Claude Code session the user opened in a terminal/);
  assert.match(watcher.description, /^Reads the dashboards\. Claudestrator's watcher agent \(audit\)/);
  assert.deepEqual(agents.developer!.tools!.filter((t) => t.startsWith('mcp__')), [], 'an agent without MCP servers gets none');
  assert.deepEqual(agents.planner!.tools!.filter((t) => t.startsWith('mcp__')), ['mcp__Grafana', 'mcp__Atlassian', 'mcp__claude_ai_Slack'], 'one with every server gets each');

  assert.deepEqual(scenarioLines({ custom: {}, removedScenarios: ['audit'] }).map((s) => s.id), ['deliver', 'readiness'], 'a removed scenario is not offered');
  assert.deepEqual(bridgeMcpConfig({ url: 'http://127.0.0.1:1/mcp', token: 't' }), { mcpServers: { claudestrator: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer t' } } } });
  const args = terminalArgs({ prompt: 'P', agents: { a: { description: 'd', prompt: 'p' } }, mcpConfig: '/m.json', addDirs: ['/elsewhere'], settings: '{}' });
  assert.deepEqual(args, ['--append-system-prompt', 'P', '--agents', '{"a":{"description":"d","prompt":"p"}}', '--mcp-config', '/m.json', '--settings', '{}', '--add-dir', '/elsewhere']);
  fs.rmSync(ws, { recursive: true, force: true });
});
