// The task screen's handoff (page/task.ts): a task offers to go to another machine, a task whose handoff is not
// settled says so, and the click asks the host. Run as the page runs it, on a `window` of its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { sent, taskScreen } from './helpers/task-page';

const machines = [
  { name: 'droplet', state: 'connected', error: null, retryAt: null, tasks: [] },
  { name: 'office', state: 'unreachable', error: 'no route', retryAt: null, tasks: [] },
];
const stopped = { status: { key: 'stopped', tone: 'muted', label: 'Stopped', group: 'stopped', resumable: true }, checkpointFull: null };

const at = (key: string) => ({ status: { key, tone: 'muted', label: key, group: 'running', resumable: false } });

test('handoff page: a task offers the machine in its header, whatever it is doing; a finished or handed one does not', async () => {
  const one = { overview: { machines: machines.slice(0, 1) } };
  for (const key of ['running', 'elsewhere', 'waiting', 'stopped', 'failed', 'interrupted', 'ready']) {
    assert.match((await taskScreen(at(key), one)).regions['task-header']!, /<button class="btn" data-action="handoff" data-machine="droplet" title="[^"]+"><i data-icon="send"><\/i>Hand to droplet<\/button>/, key);
  }
  for (const key of ['done', 'handed', 'corrupt']) assert.doesNotMatch((await taskScreen(at(key), one)).regions['task-header']!, /data-action="handoff"/, key);
});

test('handoff page: several machines are in a menu, the one that cannot be reached greyed out; no machine, no button', async () => {
  const header = (await taskScreen(stopped, { overview: { machines } })).regions['task-header']!;
  assert.match(header, /Hand to…<\/button><div class="menu"><button data-action="handoff" data-machine="droplet"/);
  assert.match(header, /<button data-action="handoff" data-machine="office" disabled title="This machine is not reachable now">/);
  assert.doesNotMatch((await taskScreen(stopped, { overview: { machines: null } })).regions['task-header']!, /data-action="handoff"/);
  assert.doesNotMatch((await taskScreen(stopped, { overview: { machines: [] } })).regions['task-header']!, /data-action="handoff"/);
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

test('handoff page: while the task is on its way the header says so, with no word of a dropped link; after it, what came of it', async () => {
  const toasts: string[] = [];
  let answer = (_r: unknown): void => undefined;
  const asked: string[] = [];
  const shell = { toast: (text: string) => void toasts.push(text), attempt: (method: string) => (asked.push(method), new Promise((r) => (answer = r))), loadOverview: async () => {} };
  const { view, regions } = await taskScreen({ ...at('running'), handoffPending: 'droplet' }, { overview: { machines }, shell });
  const click = () => view.actions.handoff!({ dataset: { machine: 'droplet' }, closest: () => null }) as Promise<void>;
  const first = click();
  await new Promise((r) => setTimeout(r, 10));
  assert.match(regions['task-header']!, /<button class="btn" disabled><span class="spinner xs"><\/span>Handing to droplet…/);
  assert.doesNotMatch(regions['task-alerts']!, /link dropped/);
  await click();
  assert.deepEqual(asked, ['handoffTask'], 'a second click sends nothing');
  answer({ goesOn: true, problem: null });
  await first;
  assert.deepEqual(toasts, ['T-1 goes on at droplet']);
});
