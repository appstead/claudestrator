// A task handed over at whatever it is doing (moveTask): stopped here first, going on over there, or here again when the
// other machine does not take it. The engine is a fake that keeps the task's status and who runs it.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { moveTask, type MoveArgs } from '../src/handoff-task';
import type { SendResult } from '../src/handoff-send';
import type { TaskStatus } from '../src/types';

const TAKEN: SendResult = { status: 'handed_off', handoffId: 'a'.repeat(32), to: 'droplet' };

interface Scene {
  status: TaskStatus;
  /** It runs in this process, or in another one. */
  runs?: 'here' | 'elsewhere';
  /** Its run does not end when it is stopped. */
  hangs?: boolean;
  result?: SendResult | Error;
  there?: Error;
}

function move({ status, runs, hangs, result = TAKEN, there }: Scene) {
  const did: string[] = [];
  const now = { status, runs };
  const args: MoveArgs = {
    taskId: 'T-1',
    to: 'droplet',
    endMs: hangs ? 0 : 2000,
    engine: {
      svc: { state: async () => ({ status: now.status }), runsElsewhere: async () => (now.runs === 'elsewhere' ? 77 : null) },
      isRunning: () => now.runs === 'here',
      stop: async (_id, reason) => {
        did.push(`stop ${reason}`);
        now.status = 'stopped';
        // Another process reads of the stop in the log, and ends a moment later.
        if (!hangs) setTimeout(() => (now.runs = undefined), runs === 'elsewhere' ? 50 : 0);
      },
      settled: async () => {},
      resume: async () => void did.push('resume here'),
    },
    send: async () => {
      did.push(`send ${now.status}${now.runs ? ` while it runs ${now.runs}` : ''}`);
      if (result instanceof Error) throw result;
      return result;
    },
    resumeThere: async () => {
      did.push('resume there');
      if (there) throw there;
    },
  };
  return { did, moved: moveTask(args) };
}

test('handoff move: a task that runs, here or in another process, or waits for an answer is stopped, sent and goes on there', async () => {
  for (const scene of [{ status: 'active', runs: 'here' }, { status: 'active', runs: 'elsewhere' }, { status: 'waiting' }] as const) {
    const { did, moved } = move(scene);
    assert.deepEqual(await moved, { goesOn: true, problem: null });
    assert.deepEqual(did, ['stop to hand it to droplet', 'send stopped', 'resume there'], JSON.stringify(scene));
  }
});

test('handoff move: a task that did nothing (failed, interrupted, not started, stopped by you) arrives stopped', async () => {
  const idle = move({ status: 'active' });
  assert.deepEqual(await idle.moved, { goesOn: false, problem: null });
  assert.deepEqual(idle.did, ['stop to hand it to droplet', 'send stopped']);
  const stopped = move({ status: 'stopped' });
  assert.deepEqual(await stopped.moved, { goesOn: false, problem: null });
  assert.deepEqual(stopped.did, ['send stopped']);
});

test('handoff move: a task the other machine does not take goes on here; one stopped before stays stopped', async () => {
  const refused: SendResult = { status: 'refused', blocks: [{ code: 'claude_signed_out', message: 'Claude Code is not signed in' }] };
  const running = move({ status: 'active', runs: 'here', result: refused });
  await assert.rejects(running.moved, /not signed in/);
  assert.equal(running.did.at(-1), 'resume here');
  const broke = move({ status: 'waiting', result: new Error('no space left') });
  await assert.rejects(broke.moved, /no space left/);
  assert.equal(broke.did.at(-1), 'resume here');
  const stopped = move({ status: 'stopped', result: refused });
  await assert.rejects(stopped.moved, /not signed in/);
  assert.deepEqual(stopped.did, ['send stopped']);
});

test('handoff move: while it is not known whether the task arrived, it does not go on here', async () => {
  const { did, moved } = move({ status: 'active', runs: 'here', result: { status: 'pending', handoffId: 'a'.repeat(32), reason: 'reset' } });
  await assert.rejects(moved, /not known whether the task arrived/);
  assert.equal(did.at(-1), 'send stopped');
});

test('handoff move: a step that does not end is not sent; a finished task is not stopped; one that cannot be resumed there says why', async () => {
  const hangs = move({ status: 'active', runs: 'here', hangs: true });
  await assert.rejects(hangs.moved, /its step has not ended yet/);
  assert.deepEqual(hangs.did, ['stop to hand it to droplet']);
  const done = move({ status: 'done', result: { status: 'refused', blocks: [{ code: 'task_done', message: 'task T-1 is finished' }] } });
  await assert.rejects(done.moved, /is finished/);
  assert.deepEqual(done.did, ['send done']);
  assert.deepEqual(await move({ status: 'waiting', there: new Error('the link ended') }).moved, { goesOn: false, problem: 'the link ended' });
});
