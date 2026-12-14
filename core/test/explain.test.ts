// Why a task is where it is: each status gives its reason, and what would hold a Resume back is said once.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { explain, QUIET_NOTE_MS, type ExplainInput, type Holds } from '../src/explain';

const holds = (h: Partial<Holds> = {}): Holds => ({ quietMs: null, stallMs: 20 * 60000, usedUp: null, busy: null, budget: null, ...h });
const input = (key: string, extra: Partial<ExplainInput> = {}): ExplainInput => ({ status: { key, label: key }, error: null, elsewhere: null, asking: 0, started: true, holds: holds(), ...extra });
const codes = (i: ExplainInput) => explain(i).map((r) => r.code);
const texts = (i: ExplainInput) => explain(i).map((r) => r.text);

test('explain: a finished task has nothing to explain; every other status gives its reason first', () => {
  assert.deepEqual(explain(input('done')), []);
  assert.deepEqual(codes(input('running')), ['running']);
  assert.deepEqual(codes(input('elsewhere', { elsewhere: { pid: 4242, background: false } })), ['elsewhere']);
  assert.match(texts(input('elsewhere', { elsewhere: { pid: 4242, background: false } }))[0]!, /another window \(process 4242\)/);
  assert.match(texts(input('elsewhere', { elsewhere: { pid: 4242, background: true } }))[0]!, /^The background engine runs it \(process 4242\), also with no window open/);
  assert.deepEqual(texts(input('waiting', { status: { key: 'waiting', label: 'Approve the plan' } })), ['It waits for your answer: Approve the plan.']);
  assert.deepEqual(codes(input('interrupted')), ['interrupted']);
  assert.deepEqual(codes(input('corrupt')), ['corrupt']);
  assert.match(texts(input('ready', { started: false }))[0]!, /has not started: Start reads its ticket first/);
  assert.match(texts(input('ready'))[0]!, /Nothing runs it now/);
});

test('explain: a running task says when an agent asks you, or has been quiet long enough to look hung', () => {
  assert.deepEqual(texts(input('running', { asking: 2 })), ['An agent waits for your permission (2 questions, below).']);
  assert.deepEqual(codes(input('running', { holds: holds({ quietMs: QUIET_NOTE_MS - 1 }) })), ['running'], 'a long tool call is normal');
  assert.deepEqual(texts(input('running', { holds: holds({ quietMs: 7 * 60000 }) })), ['Its agent has shown no sign of work for 7 min. Without one for 20 min it is stopped (a hung tool, MCP server or network?).']);
  assert.deepEqual(codes(input('running', { asking: 1, holds: holds({ quietMs: 9 * 60000 }) })), ['permission'], 'a question waiting is why it is quiet');
  assert.deepEqual(codes(input('running', { holds: holds({ usedUp: 'the 5-hour limit is used up', busy: 'T-2 is running' }) })), ['running'], 'what holds a Resume back does not hold a run');
});

test('explain: a stopped or failed task says why, and what a Resume now would run into, once', () => {
  assert.deepEqual(texts(input('stopped', { status: { key: 'stopped', label: 'Stopped' }, stopReason: 'stopped by you' })), ['Stopped: stopped by you. Resume goes on from the same step.']);
  const budget = { limit: 25, spent: 25.4 };
  assert.deepEqual(codes(input('stopped', { stopReason: 'budget of $25 spent', holds: holds({ budget }) })), ['budget'], 'the budget, said once');
  assert.match(texts(input('stopped', { stopReason: 'budget of $25 spent', holds: holds({ budget }) }))[0]!, /spent \$25\.40 of its budget of \$25\.00/);
  assert.deepEqual(codes(input('stopped', { stopReason: 'stopped by you', holds: holds({ budget }) })), ['stopped', 'budget'], 'spent, though stopped for another reason');
  assert.deepEqual(codes(input('stopped', { holds: holds({ budget: { limit: 25, spent: 3 } }) })), ['stopped'], 'a budget with room says nothing');

  const usedUp = "the account's 5-hour limit is used up until 18:00; resume the task then";
  assert.deepEqual(texts(input('failed', { error: { code: 'limit_reached', message: `developer did not start: ${usedUp}` }, holds: holds({ usedUp }) })), [`No agent could start: developer did not start: ${usedUp}.`], 'the limit, said once');
  assert.deepEqual(codes(input('failed', { error: { code: 'wrong_branch', message: 'api is on main\nmore' }, holds: holds({ usedUp, busy: 'T-2 is running and branch mode shares your checkouts' }) })), ['failed', 'usage_limit', 'busy']);
  assert.deepEqual(texts(input('failed', { error: { code: 'wrong_branch', message: 'api is on main\nmore' } }))[0], 'The run failed: api is on main.', 'its first line');
  assert.deepEqual(codes(input('failed', { error: { code: 'busy', message: 'T-2 is running' }, holds: holds({ busy: 'T-2 is running' }) })), ['busy']);
  assert.deepEqual(codes(input('ready', { holds: holds({ busy: 'T-2, T-3 are running, as many tasks as limits.parallelTasks (2) allows' }) })), ['ready', 'busy']);
  assert.deepEqual(codes(input('stopped', { holds: null })), ['stopped'], 'without the engine’s holds, only the status');
  assert.deepEqual(texts(input('ready', { holds: holds({ busy: 'T-2 is running' }) }))[1], 'A Resume now would wait in the queue: T-2 is running.');
});

test('explain: a queued task says what it waits for, and that it starts by itself', () => {
  const queued = 'T-2 is running and branch mode shares your checkouts\nmore';
  assert.deepEqual(explain(input('queued', { queued, holds: null })), [{ code: 'queued', text: 'It waits in the queue and starts by itself once nothing holds it back: T-2 is running and branch mode shares your checkouts.' }]);
  assert.deepEqual(codes(input('queued', { queued, holds: holds({ busy: 'T-2 is running' }) })), ['queued'], 'not resumable: what would hold a Resume is not said again');
});
