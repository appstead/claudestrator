// What the running agents do now: live lines per task and per member of a parallel group, and their sessions' traces.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { LiveTracker } from '../src/live';
import type { Live } from '../src/wire';

test('live: a step keeps its clock while its phase changes, and a new step starts it again', () => {
  const told: (Live | null)[] = [];
  const t = new LiveTracker((_, live) => told.push(live));
  t.set('T-1', { phase: 'agent', key: 'k1', text: 'working' });
  const since = t.get('T-1')!.since;
  t.set('T-1', { phase: 'gates', key: 'k1', text: 'checks' });
  assert.equal(t.get('T-1')!.since, since, 'the same step');
  t.set('T-1', null);
  assert.equal(t.get('T-1'), null);
  assert.equal(told.length, 3, 'each change is told');
});

test("live: members of a group show together, and one's line is its own", () => {
  const t = new LiveTracker(() => {});
  t.setMember({ taskId: 'T-1', member: 'reviewer', live: { phase: 'agent', text: 'a' } });
  t.setMember({ taskId: 'T-1', member: 'security', live: { phase: 'agent', text: 'b' } });
  assert.equal(t.get('T-1')!.text, 'a · b');
  assert.ok(t.hasMember('T-1', 'security'));
  assert.equal(t.member('T-1', 'reviewer')!.text, 'a');
  t.setMember({ taskId: 'T-1', member: 'reviewer', live: null });
  assert.equal(t.get('T-1')!.text, 'b');
  assert.equal(t.hasMember('T-1', 'reviewer'), false);
});
