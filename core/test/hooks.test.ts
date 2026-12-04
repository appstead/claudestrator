// The guard's HTTP endpoint: only a live session's token gets an answer from its policy; anything else is denied.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

import { HookServer, TERMINAL_TOKEN_ENV, TOKEN_ENV } from '../src/hookserver';
import type { TermEvent } from '../src/terminals';
import { workspace, harness, runTask } from './helpers/e2e';
import type { ToolCall } from '../src/hookserver';

interface PostArgs {
  url: string;
  body: string;
  token?: string | undefined;
}

async function post({ url, body, token }: PostArgs): Promise<{ status: number; decision?: string; reason?: string }> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token !== undefined && { Authorization: `Bearer ${token}` }) }, body });
  if (res.status !== 200) return { status: res.status };
  const out = (await res.json()) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  return { status: res.status, decision: out.hookSpecificOutput.permissionDecision, reason: out.hookSpecificOutput.permissionDecisionReason };
}

test('hooks: a session is asked about its own tool calls, and only with its token', async () => {
  const server = new HookServer();
  await server.listen();
  try {
    assert.match(server.url!, /^http:\/\/127\.0\.0\.1:\d+\/pretooluse$/, 'loopback only');
    const calls: ToolCall[] = [];
    const a = server.register((call) => {
      calls.push(call);
      return call.tool === 'Read' ? { allow: true } : { allow: false, reason: 'not here' };
    });
    assert.deepEqual(Object.keys(a.env), [TOKEN_ENV]);
    const read = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/ws/a.ts' }, cwd: '/ws' });
    assert.deepEqual(await post({ url: server.url!, body: read, token: a.token }), { status: 200, decision: 'allow', reason: 'allowed by Claudestrator' });
    assert.deepEqual(calls, [{ tool: 'Read', input: { file_path: '/ws/a.ts' }, cwd: '/ws' }]);
    assert.equal((await post({ url: server.url!, body: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), token: a.token })).reason, 'not here');

    assert.equal((await post({ url: server.url!, body: read, token: 'f'.repeat(48) })).decision, 'deny', 'an unknown token');
    assert.equal((await post({ url: server.url!, body: read })).decision, 'deny', 'no token at all');
    assert.equal((await post({ url: server.url!, body: 'not json', token: a.token })).decision, 'deny', 'a malformed call');
    server.unregister(a.token);
    assert.match((await post({ url: server.url!, body: read, token: a.token })).reason!, /no longer active/, 'a session that ended');

    const broken = server.register(() => {
      throw new Error('boom');
    });
    const failed = await post({ url: server.url!, body: read, token: broken.token });
    assert.equal(failed.decision, 'deny', 'a failing policy denies');
    assert.match(failed.reason!, /Claudestrator error: boom/, 'and says why');
    assert.equal((await fetch(server.url!.replace('/pretooluse', '/other'), { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(server.url!)).status, 404, 'only POST');
  } finally {
    server.dispose();
  }
});

test('hooks: the settings send every tool call to the server with the token from the environment', async () => {
  const server = new HookServer();
  assert.throws(() => server.settings(), /not listening/);
  await server.listen();
  try {
    const [entry] = server.settings().PreToolUse;
    assert.equal(entry!.matcher, '*');
    assert.deepEqual(entry!.hooks[0], { type: 'http', url: server.url, headers: { Authorization: `Bearer $${TOKEN_ENV}` }, allowedEnvVars: [TOKEN_ENV], timeout: 900, onFailure: 'block' });
  } finally {
    server.dispose();
  }
});

interface SendArgs {
  event: string;
  body: string;
  token?: string | undefined;
}

test('hooks: a terminal session reports its state on its own path, with its own token, and decides nothing', async () => {
  const server = new HookServer();
  await server.listen();
  try {
    const events: TermEvent[] = [];
    const t = server.watch((e) => events.push(e));
    assert.deepEqual(Object.keys(t.env), [TERMINAL_TOKEN_ENV]);
    const settings = server.terminalSettings();
    assert.deepEqual(Object.keys(settings.hooks), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd']);
    const hook = settings.hooks.Notification![0]!.hooks[0]!;
    const url = (event: string): string => (hook.url as string).replace(/Notification$/, event);
    assert.deepEqual(hook, { type: 'http', url: url('Notification'), headers: { Authorization: `Bearer $${TERMINAL_TOKEN_ENV}` }, allowedEnvVars: [TERMINAL_TOKEN_ENV], timeout: 5 }, 'it never blocks a session');
    assert.deepEqual(settings.sandbox, { network: { allowedDomains: [server.host()] } });
    const send = async ({ event, body, token }: SendArgs): Promise<{ status: number; text: string }> => {
      const res = await fetch(url(event), { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token !== undefined && { Authorization: `Bearer ${token}` }) }, body });
      return { status: res.status, text: await res.text() };
    };

    assert.deepEqual(await send({ event: 'PostToolUse', body: JSON.stringify({ tool_name: 'Write', tool_input: { content: 'x'.repeat(100000) } }), token: t.token }), { status: 200, text: '{}' }, 'a tool call, its body unread');
    assert.deepEqual(await send({ event: 'Notification', body: JSON.stringify({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' }), token: t.token }), { status: 200, text: '{}' });
    assert.deepEqual(events, [{ event: 'PostToolUse' }, { event: 'Notification', kind: 'ask', message: 'Claude needs your permission to use Bash' }]);

    events.length = 0;
    const guard = server.register(() => ({ allow: true }));
    await send({ event: 'Stop', body: '{}', token: guard.token });
    await send({ event: 'Stop', body: '{}', token: 'f'.repeat(48) });
    await send({ event: 'Stop', body: '{}' });
    await send({ event: 'PreToolUse', body: '{}', token: t.token });
    await send({ event: 'Notification', body: 'not json', token: t.token });
    await send({ event: 'Notification', body: JSON.stringify({ message: 'x'.repeat(20000) }), token: t.token });
    assert.deepEqual(events, [], "the guard's token, none, an unknown event, a malformed or oversized notification: nothing");
    const asGuard = await fetch(server.url!, { method: 'POST', headers: { Authorization: `Bearer ${t.token}` }, body: JSON.stringify({ tool_name: 'Read', tool_input: {} }) });
    assert.match(await asGuard.text(), /"permissionDecision":"deny"/, "a terminal's token decides no tool call");

    server.unwatch(t.token);
    await send({ event: 'Stop', body: '{}', token: t.token });
    assert.deepEqual(events, [], 'a closed session no longer reports');
  } finally {
    server.dispose();
  }
});

test('hooks: the server listens on the port asked for while it is free, else on another', async () => {
  const [first, taken, again] = [new HookServer(), new HookServer(), new HookServer()];
  try {
    await first.listen();
    const port = first.port();
    await taken.listen(port);
    assert.notEqual(taken.port(), port, 'taken: one the system picks');
    first.dispose();
    await Promise.all([again.listen(port), again.listen(port)]);
    assert.equal(again.port(), port, 'free again: the same one, for the terminals that still post there; two calls at once, one server');
    await again.listen(1);
    assert.equal(again.port(), port, 'listening, it stays where it is');
  } finally {
    for (const s of [first, taken, again]) s.dispose();
  }
});

test('hooks: the token travels in a variable whose name does not read as a credential', () => {
  // Claude Code, with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB set (an agent outside the sandbox), interpolates no credential
  // into an HTTP hook header: CLAUDESTRATOR_HOOK_TOKEN arrived as a bare "Bearer" and every tool call was denied.
  // Claudestrator's own credentialVars is stricter (it counts SESSION) and keeps the variable from shell commands.
  for (const name of [TOKEN_ENV, TERMINAL_TOKEN_ENV]) assert.doesNotMatch(name, /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/);
});

test('hooks: a guard that cannot answer blocks the tool call', async () => {
  // A guard whose server is gone: what an agent sees when VS Code closed or the extension restarted.
  const gone = new HookServer();
  await gone.listen();
  const unreachable = gone.settings();
  gone.dispose();
  const failOpen = { PreToolUse: unreachable.PreToolUse.map((e) => ({ ...e, hooks: e.hooks.map(({ onFailure: _drop, ...h }) => h) })) };

  for (const [hooks, written] of [[unreachable, false], [failOpen, true]] as const) {
    const ws = workspace(['api'], 'repos:\n  api: {}\npipeline: [planner, developer]\n');
    const h = await harness(ws, { FAKE_REPOS: 'api' });
    h.engine.agentSettings = () => ({ hooks });
    try {
      const { taskId } = await h.engine.start({ text: 'Do a thing', auto: true });
      await runTask(h.engine, taskId);
      assert.equal(fs.existsSync(path.join(ws, 'api', 'feature.txt')), written, written ? 'without onFailure: block the call goes on unguarded' : 'with it, nothing is written');
    } finally {
      h.hooks.dispose();
    }
  }
});

test('hooks: a call without a live token is refused before its body is read', async () => {
  const server = new HookServer();
  await server.listen();
  try {
    // A body that never ends: answered all the same, and nothing of it is held.
    const { port } = new URL(server.url!);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(port), '127.0.0.1', () => {
        socket.write(`POST /pretooluse HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${'0'.repeat(48)}\r\nContent-Type: application/json\r\nContent-Length: 31000000\r\n\r\n{"tool_name":"Read",`);
      });
      let got = '';
      socket.on('data', (d) => {
        got += d;
        if (got.includes('\r\n\r\n') && got.includes('}}')) {
          socket.destroy();
          resolve(got);
        }
      });
      socket.on('error', reject);
      setTimeout(() => reject(new Error('no answer without the body')), 3000).unref();
    });
    assert.match(reply, /^HTTP\/1\.1 200/);
    assert.match(reply, /"permissionDecision":"deny"/);
    assert.match(reply, /no longer active/);
  } finally {
    server.dispose();
  }
});

test('hooks: the guard starts with the first agent, also after it was not listening', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  h.hooks.dispose(); // as at activation now: no port open
  assert.equal(h.hooks.url, null);
  try {
    const { taskId } = await h.engine.start({ text: 'Do a thing' });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'approve-plan', JSON.stringify(h.engine.lastError(taskId)));
    assert.match(h.hooks.url!, /^http:\/\/127\.0\.0\.1:\d+\/pretooluse$/);
  } finally {
    h.hooks.dispose();
  }
});

test('hooks: a tool call larger than the server reads is denied, even with the token of a session that allows all', async () => {
  const server = new HookServer({ maxBody: 1024 });
  await server.listen();
  try {
    const all = server.register(() => ({ allow: true }));
    const call = (content: string): string => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/ws/a.ts', content }, cwd: '/ws' });
    assert.equal((await post({ url: server.url!, body: call('x'), token: all.token })).decision, 'allow');
    const big = await post({ url: server.url!, body: call('x'.repeat(2048)), token: all.token });
    assert.deepEqual([big.decision, big.reason], ['deny', 'Claudestrator: the tool call is too large to check']);
  } finally {
    server.dispose();
  }
});
