// The background engine's protocol: each line narrowed, the first one a hello with a token, nothing past 1 MB.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { MAX_LINE, lineReader, parseFromDaemon, parseToDaemon } from '../src/daemon/protocol';

const req = (method: string, params: unknown) => JSON.stringify({ type: 'req', id: 1, method, params });

test('daemon protocol: a hello needs its token, protocol and client; secrets are text only', () => {
  const host = { settings: { 'claudestrator.sound': 'all' }, secrets: { 'claudestrator.atlassianToken': 's' } };
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: 't0k', protocol: 1, client: 'vscode', host })), { ok: true, msg: { type: 'hello', token: 't0k', protocol: 1, client: 'vscode', host } });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: 't0k', protocol: 1, client: 'cli' })), { ok: true, msg: { type: 'hello', token: 't0k', protocol: 1, client: 'cli' } }, 'one that only asks brings no settings');
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: 'x', protocol: 1, client: 'cli', host: { secrets: {} } })), { ok: false, error: 'hello has host settings that are not an object' });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', protocol: 1, client: 'vscode' })), { ok: false, error: 'hello has no token' });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: '', protocol: 1, client: 'vscode' })), { ok: false, error: 'hello has no token' });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: 'x', client: 'vscode' })), { ok: false, error: 'hello has no protocol' });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: 'x', protocol: 1, client: 'emacs' })), { ok: false, error: 'hello names no known client' });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'hello', token: 'x', protocol: 1, client: 'cli', host: { settings: {}, secrets: { a: 1 } } })), { ok: false, error: 'hello has secrets that are not text' });
});

test('daemon protocol: garbage, an unknown method and wrong params are refused with why', () => {
  assert.deepEqual(parseToDaemon('{nope'), { ok: false, error: 'not JSON' });
  assert.deepEqual(parseToDaemon('[1]'), { ok: false, error: 'not an object' });
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'shout' })), { ok: false, error: 'unknown message type shout' });
  assert.deepEqual(parseToDaemon(req('rm', {})), { ok: false, error: 'unknown method rm' });
  assert.deepEqual(parseToDaemon(req('toString', {})), { ok: false, error: 'unknown method toString' }, 'not a method of every object');
  assert.deepEqual(parseToDaemon(JSON.stringify({ type: 'req', method: 'status', params: {} })), { ok: false, error: 'a request has no id' });
  assert.deepEqual(parseToDaemon(req('launch', {})), { ok: false, error: 'launch: taskId is missing' });
  assert.deepEqual(parseToDaemon(req('permissionReply', { requestId: 'r', allow: 'yes' })), { ok: false, error: 'permissionReply: allow is not true or false' });
  assert.deepEqual(parseToDaemon(req('awake', { taskId: 'T-1', minutes: -5 })), { ok: false, error: 'awake: minutes is not a number of minutes or null' });
  assert.deepEqual(parseToDaemon(req('launch', { taskId: 'T-1', extra: 1 })), { ok: true, msg: { type: 'req', id: 1, method: 'launch', params: { taskId: 'T-1' } } }, 'only what the method takes');
  assert.deepEqual(parseToDaemon(req('permissionReply', { requestId: 'r', allow: false, message: 'no' })), { ok: true, msg: { type: 'req', id: 1, method: 'permissionReply', params: { requestId: 'r', allow: false, message: 'no' } } });
  assert.deepEqual(parseToDaemon(req('message', { taskId: 'T-1', text: 'hi', key: '0006-api' })), { ok: true, msg: { type: 'req', id: 1, method: 'message', params: { taskId: 'T-1', text: 'hi', key: '0006-api' } } }, 'to one agent');
  assert.deepEqual(parseToDaemon(req('message', { taskId: 'T-1', text: 'hi' })), { ok: true, msg: { type: 'req', id: 1, method: 'message', params: { taskId: 'T-1', text: 'hi' } } }, 'to all of them');
  assert.equal(parseToDaemon(req('message', { taskId: 'T-1', text: 'hi', key: 5 })).ok, false);
  assert.equal(parseToDaemon(`"${'x'.repeat(MAX_LINE)}"`).ok, false, 'too long to read');
  assert.deepEqual(parseToDaemon(req('start', { text: 'Fix the login --repos api', scenario: 'hotfix', auto: true })), { ok: true, msg: { type: 'req', id: 1, method: 'start', params: { text: 'Fix the login --repos api', scenario: 'hotfix' } } }, 'no auto: a plan waits for your approval');
  assert.deepEqual(parseToDaemon(req('start', { text: 'https://github.com/acme/api/pull/12', once: true })), { ok: true, msg: { type: 'req', id: 1, method: 'start', params: { text: 'https://github.com/acme/api/pull/12', once: true } } });
  assert.deepEqual(parseToDaemon(req('start', { text: 'x', once: 'yes' })), { ok: false, error: 'start: once is not true or false' });
  assert.deepEqual(parseToDaemon(req('wait', { taskId: 'T-1', until: ['checkpoint', 'done'], timeoutMs: null })), { ok: true, msg: { type: 'req', id: 1, method: 'wait', params: { taskId: 'T-1', until: ['checkpoint', 'done'], timeoutMs: null } } });
  assert.deepEqual(parseToDaemon(req('wait', { taskId: 'T-1', until: ['merged'], timeoutMs: 5 })), { ok: false, error: 'wait: until is not a list of checkpoint, done, failed, stopped' });
  assert.deepEqual(parseToDaemon(req('answer', { taskId: 'T-1' })), { ok: false, error: 'answer: option is missing' });
  const yes = { taskId: 'T-1', option: 'push', at: '2026-12-01T10:00:00.000Z', confirmed: true };
  assert.deepEqual(parseToDaemon(req('answer', yes)), { ok: true, msg: { type: 'req', id: 1, method: 'answer', params: yes } }, 'the person’s yes, and the question it is for');
  assert.deepEqual(parseToDaemon(req('answer', { taskId: 'T-1', option: 'push', confirmed: false })), { ok: true, msg: { type: 'req', id: 1, method: 'answer', params: { taskId: 'T-1', option: 'push' } } });
  assert.deepEqual(parseToDaemon(req('answer', { taskId: 'T-1', option: 'push', confirmed: 'yes' })), { ok: false, error: 'answer: confirmed is not true or false' });
  assert.deepEqual(parseToDaemon(req('offer', { taskId: 'T-1', to: 'laptop', goesOn: true })), { ok: true, msg: { type: 'req', id: 1, method: 'offer', params: { taskId: 'T-1', to: 'laptop' } } });
  assert.deepEqual(parseToDaemon(req('offer', { taskId: 'T-1' })), { ok: false, error: 'offer: to is missing' });
});

test("daemon protocol: the engine's pushes are narrowed for the window; a response's value is the caller's to narrow", () => {
  const request = { requestId: 'r1', taskId: 'T-1', agent: 'developer', tool: 'Bash', input: { command: 'ls' }, at: 5 };
  assert.deepEqual(parseFromDaemon(JSON.stringify({ type: 'permission', request })), { ok: true, msg: { type: 'permission', request } });
  assert.equal(parseFromDaemon(JSON.stringify({ type: 'permission', request: { taskId: 'T-1' } })).ok, false);
  assert.deepEqual(parseFromDaemon(JSON.stringify({ type: 'res', id: 3, ok: false })), { ok: true, msg: { type: 'res', id: 3, ok: false, error: { code: 'failed', message: 'the request failed' } } });
  assert.deepEqual(parseFromDaemon(JSON.stringify({ type: 'log', level: 'warn', message: 'm', taskId: 'T-1' })), { ok: true, msg: { type: 'log', level: 'warn', message: 'm', taskId: 'T-1' } });
  assert.equal(parseFromDaemon(JSON.stringify({ type: 'log', level: 'debug', message: 'm' })).ok, false);
  assert.deepEqual(parseFromDaemon(JSON.stringify({ type: 'checkpoint', taskId: 'T-1' })), { ok: true, msg: { type: 'checkpoint', taskId: 'T-1' } });
  assert.deepEqual(parseFromDaemon(JSON.stringify({ type: 'finished' })), { ok: false, error: 'a finished push without its taskId' });
});

test('daemon protocol: lines are split as they arrive; one past the limit ends the reading once', () => {
  const lines: string[] = [];
  let over = 0;
  const read = lineReader((l) => lines.push(l), () => over++);
  read('{"a":1}\n{"b"');
  read(':2}\r\n\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  read('x'.repeat(MAX_LINE + 1));
  read('\n{"c":3}\n');
  assert.equal(over, 1);
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'], 'nothing after it');
});
