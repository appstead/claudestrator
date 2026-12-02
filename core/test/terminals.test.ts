// A Claude Code session in a terminal: what each hook event makes of its state, and what of a notification is read.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { needsYou, nextTermState, notificationKind, parseNotification, seenTerm, type TermEvent, type TermSession, type TermState } from '../src/terminals';

const session = (state: TermState, extra: Partial<TermSession> = {}): TermSession => ({ id: 's', kind: 'fix', title: 'Fix · CP-1', taskId: 'CP-1', state, since: 0, ...extra });
const ask: TermEvent = { event: 'Notification', kind: 'ask', message: 'Claude needs your permission to use Bash' };
const waiting: TermEvent = { event: 'Notification', kind: 'waiting', message: 'Claude is waiting for your input' };
const other: TermEvent = { event: 'Notification', kind: 'other', message: 'Signed in' };

test('terminals: each hook event moves a session the way the table says', () => {
  const rows: [TermState, TermEvent, TermState][] = [
    ['starting', { event: 'UserPromptSubmit' }, 'working'],
    ['starting', { event: 'SessionStart' }, 'starting'],
    ['working', { event: 'PostToolUse' }, 'working'],
    ['working', ask, 'blocked'],
    ['blocked', { event: 'PostToolUse' }, 'working'],
    ['blocked', { event: 'UserPromptSubmit' }, 'working'],
    ['working', { event: 'Stop' }, 'done'],
    ['done', waiting, 'done'],
    ['idle', waiting, 'idle'],
    ['blocked', waiting, 'idle'],
    ['working', other, 'working'],
    ['idle', { event: 'SessionStart' }, 'starting'],
    ['blocked', { event: 'SessionStart' }, 'blocked'],
    ['done', { event: 'UserPromptSubmit' }, 'working'],
    ['working', { event: 'SessionEnd' }, 'ended'],
    ['ended', { event: 'UserPromptSubmit' }, 'ended'],
  ];
  for (const [from, e, to] of rows) assert.equal(nextTermState({ s: session(from), e, now: 5 }).state, to, `${from} + ${e.event}${'kind' in e ? `(${e.kind})` : ''}`);
});

test('terminals: a question keeps its text while blocked, and the time moves only when the state does', () => {
  const blocked = nextTermState({ s: session('working', { since: 1 }), e: ask, now: 7 });
  assert.equal(blocked.note, 'Claude needs your permission to use Bash');
  assert.equal(blocked.since, 7);
  const working = nextTermState({ s: blocked, e: { event: 'PostToolUse' }, now: 9 });
  assert.equal(working.note, undefined, 'the question is answered');
  const same = session('working', { since: 3 });
  assert.equal(nextTermState({ s: same, e: { event: 'PostToolUse' }, now: 11 }), same, 'nothing changed: the same object, no refresh');
});

test('terminals: looking at a finished turn makes it idle; only a question or a new result needs you', () => {
  assert.equal(seenTerm(session('done'), 4).state, 'idle');
  const blocked = session('blocked');
  assert.equal(seenTerm(blocked, 4), blocked, 'a question stays one until it is answered');
  assert.deepEqual((['starting', 'working', 'blocked', 'done', 'idle', 'ended'] as TermState[]).filter((state) => needsYou({ state })), ['blocked', 'done']);
});

test('terminals: a notification is read by its type, else by its words, and its text is cut and cleaned', () => {
  assert.equal(notificationKind('permission_prompt', ''), 'ask');
  assert.equal(notificationKind('elicitation_dialog', ''), 'ask');
  assert.equal(notificationKind('agent_needs_input', ''), 'ask');
  assert.equal(notificationKind('idle_prompt', ''), 'waiting');
  assert.equal(notificationKind('auth_success', 'Claude needs your permission'), 'other', 'a type it names wins over the words');
  assert.equal(notificationKind(undefined, 'Claude needs your permission to use Bash'), 'ask', 'a Claude Code without the field');
  assert.equal(notificationKind(undefined, 'Claude is waiting for your input'), 'waiting');
  assert.equal(notificationKind(undefined, 'Hello'), 'other');

  assert.deepEqual(parseNotification({ hook_event_name: 'Notification', message: 'Claude needs\nyour permission\u0007', notification_type: 'permission_prompt' }), { event: 'Notification', kind: 'ask', message: 'Claude needs your permission' });
  const long = parseNotification({ message: 'x'.repeat(5000), notification_type: 'permission_prompt' });
  assert.ok(long && long.event === 'Notification' && long.message.length === 200 && long.message.endsWith('…'));
  for (const bad of [null, 'text', [], {}, { message: 3 }, { message: 'm', notification_type: 1 }]) assert.equal(parseNotification(bad), null, JSON.stringify(bad));
});
