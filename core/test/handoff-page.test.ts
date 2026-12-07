// The task screen's handoff (page/task.ts): a stopped task offers to go to another machine, a task whose handoff is not
// settled says so, and the click asks the host. Run as the page runs it, on a `window` of its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { sent, taskScreen } from './helpers/task-page';

const machines = [
  { name: 'droplet', state: 'connected', error: null, retryAt: null, tasks: [] },
  { name: 'office', state: 'unreachable', error: 'no route', retryAt: null, tasks: [] },
];
const stopped = { status: { key: 'stopped', tone: 'muted', label: 'Stopped', group: 'stopped', resumable: true }, checkpointFull: null };

test('handoff page: a stopped task offers each machine, the one that cannot be reached greyed out', async () => {
  const { regions } = await taskScreen(stopped, { overview: { machines } });
  const header = regions['task-header']!;
  assert.match(header, /<button data-action="handoff" data-machine="droplet"><i data-icon="send"><\/i>Hand to droplet…<\/button>/);
  assert.match(header, /<button data-action="handoff" data-machine="office" disabled title="This machine is not reachable now">/);
});

test('handoff page: no machine, or a task that is not stopped, offers no handoff', async () => {
  assert.doesNotMatch((await taskScreen(stopped, { overview: { machines: null } })).regions['task-header']!, /data-action="handoff"/);
  assert.doesNotMatch((await taskScreen(stopped, { overview: { machines: [] } })).regions['task-header']!, /data-action="handoff"/);
  const running = { status: { key: 'running', tone: 'accent', label: 'Running', group: 'running', resumable: false } };
  assert.doesNotMatch((await taskScreen(running, { overview: { machines } })).regions['task-header']!, /data-action="handoff"/);
});

test('handoff page: a handoff not settled says which machine it waits for, and offers none other', async () => {
  const { regions } = await taskScreen({ ...stopped, handoffPending: 'droplet' }, { overview: { machines } });
  assert.match(regions['task-alerts']!, /This task was being handed to droplet, and the link dropped/);
  assert.doesNotMatch(regions['task-header']!, /data-action="handoff"/);
});

test('handoff page: the click asks the host to hand the task to that machine', async () => {
  const { view, calls } = await taskScreen(stopped, { overview: { machines } });
  await view.actions.handoff!({ dataset: { machine: 'droplet' }, closest: () => null });
  assert.deepEqual(sent(calls), [['handoffTask', { taskId: 'T-1', machine: 'droplet' }]]);
});
