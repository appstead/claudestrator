// When the background engine exits.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { IDLE_GRACE_MS, shouldExit } from '../src/daemon/lifecycle';

test('daemon lifecycle: it exits after a while with no task and no window, or at once when it drains and its tasks are through', () => {
  const now = 1_000_000_000;
  const rows: [string, Parameters<typeof shouldExit>[0], boolean][] = [
    ['a task runs', { running: 1, clients: 0, draining: false, idleSince: null, now }, false],
    ['a task runs, draining', { running: 1, clients: 0, draining: true, idleSince: null, now }, false],
    ['drained', { running: 0, clients: 2, draining: true, idleSince: null, now }, true],
    ['a window is connected', { running: 0, clients: 1, draining: false, idleSince: now - IDLE_GRACE_MS * 2, now }, false],
    ['idle a moment', { running: 0, clients: 0, draining: false, idleSince: now - 1000, now }, false],
    ['idle the whole grace', { running: 0, clients: 0, draining: false, idleSince: now - IDLE_GRACE_MS, now }, true],
    ['a shorter grace', { running: 0, clients: 0, draining: false, idleSince: now - 1000, now, graceMs: 500 }, true],
  ];
  for (const [what, args, exits] of rows) assert.equal(shouldExit(args), exits, what);
});
