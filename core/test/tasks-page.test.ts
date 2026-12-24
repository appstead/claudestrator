// All tasks (page/tasks.ts) as the host's news reach it: a task's live line, and a list read again.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { pageViews } from './helpers/page-view';

const card = (taskId: string, group: string) => ({ taskId, title: `Task ${taskId}`, status: { group, key: group, label: group, tone: 'muted' }, live: null as unknown, repos: ['api'], createdAt: '2026-01-01', updatedAt: '2026-01-01', cost: 0, steps: [] });

test('all tasks: what a task does now is drawn as it comes; news of another or of something else changes nothing', async () => {
  const overview = { tasks: [card('T-1', 'running'), card('T-2', 'done')], pluginMenus: [], groups: [] };
  let reads = 0;
  let drawn = 0;
  const page = pageViews('tasks.js', {
    S: { overview, route: { name: 'tasks' }, ui: { tasksBy: 'none' } },
    shell: { SECTION_LOOK: {}, SETUP: [], actions: {}, loadOverview: async () => void reads++, patch: () => (drawn++, true) },
    dom: { document: { body: {}, documentElement: {}, addEventListener: () => {}, createElement: () => ({}) } },
  });
  const view = page.views.tasks!;
  await view.enter({ name: 'tasks' });
  assert.equal(reads, 1);
  const before = drawn;
  view.onPush!({ type: 'live', taskId: 'T-9', live: { text: 'x' } });
  view.onPush!({ type: 'changed' });
  assert.equal(drawn, before);
  view.onPush!({ type: 'live', taskId: 'T-1', live: { text: 'Running the tests' } });
  assert.deepEqual(overview.tasks[0]!.live, { text: 'Running the tests' });
  assert.ok(drawn > before, 'drawn again');
  await view.refresh!();
  assert.equal(reads, 2, 'the list is read again');
});
