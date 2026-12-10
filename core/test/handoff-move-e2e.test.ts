// A task handed over in the middle of its work, end to end: two workspaces with the real engine each, the fake Claude CLI
// and real git. The developer is at work when the task leaves; it goes on at the other one, with what was not committed.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { importTask, settleImport } from '../src/handoff-import';
import { handOverTask, moveTask } from '../src/handoff-task';
import { taskRepos } from '../src/git';
import type { Engine } from '../src/engine';
import { git, harness, runTask, waitFor, workspace } from './helpers/e2e';

const CONFIG = 'pipeline: [planner, developer]\nrepos:\n  api: {}\n';

/** The other machine: the same repo cloned, with the same config. */
function other(src: string): string {
  const dst = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-dst-')));
  git(dst, 'clone', '-q', path.join(src, 'api'), 'api');
  fs.mkdirSync(path.join(dst, '.claudestrator'));
  fs.writeFileSync(path.join(dst, '.claudestrator', 'config.yaml'), CONFIG);
  return dst;
}

interface Args {
  taskId: string;
  from: Engine;
  to: Engine;
  claude?: boolean;
}

const move = async ({ taskId, from, to, claude = true }: Args) => {
  const here = { config: await to.config(), claude };
  return moveTask({
    taskId,
    engine: from,
    to: 'droplet',
    send: async () =>
      handOverTask({
        taskId, store: from.svc, config: await from.config(), layout: from.layout, workspace: from.workspace, machine: 'laptop', to: 'droplet',
        receiver: { send: (archive) => importTask({ archive, layout: to.layout, workspace: to.workspace, here }), settle: (a) => settleImport({ layout: to.layout, ...a }) },
      }),
    resumeThere: () => to.resume(taskId),
  });
};

/** Where the task works on `api`: its worktree, or the checkout. */
async function workDir(e: Engine, taskId: string): Promise<string> {
  const [repo] = taskRepos({ workspace: e.workspace, layout: e.layout, state: await e.svc.state(taskId), config: await e.config(), names: ['api'] });
  return repo!.dir;
}

test('handoff move, end to end: a question goes along and is asked there; a step at work is stopped and runs again there', async (t) => {
  const src = workspace(['api'], CONFIG);
  const dst = other(src);
  const a = await harness(src, { FAKE_HANG: 'developer' });
  const b = await harness(dst, { FAKE_HANG: 'developer' });
  t.after(async () => {
    await Promise.all([a.engine.stopAll(), b.engine.stopAll()]);
    a.hooks.dispose();
    b.hooks.dispose();
  });

  // At the plan's question.
  const asks = await a.engine.start({ text: 'Add a feature' });
  assert.equal((await runTask(a.engine, asks.taskId)).checkpoint?.id, 'approve-plan');
  assert.deepEqual(await move({ taskId: asks.taskId, from: a.engine, to: b.engine }), { goesOn: true, problem: null });
  const there = await b.engine.svc.state(asks.taskId);
  assert.deepEqual([there.status, there.checkpoint?.id], ['waiting', 'approve-plan']);
  assert.equal((await a.engine.svc.state(asks.taskId)).handedOff?.to, 'droplet');

  // Approved there, its developer at work: back to the first machine, which does not take it, and then does.
  await b.engine.answer({ taskId: asks.taskId, checkpointId: 'approve-plan', option: 'approve', args: {} });
  const atWork = async (e: Engine) => e.isRunning(asks.taskId) && (await e.svc.state(asks.taskId)).running.some((r) => r.agent === 'developer');
  await waitFor(() => atWork(b.engine));
  await assert.rejects(move({ taskId: asks.taskId, from: b.engine, to: a.engine, claude: false }), /Claude Code is not installed/);
  await waitFor(() => atWork(b.engine));
  fs.writeFileSync(path.join(await workDir(b.engine, asks.taskId), 'half.txt'), 'half done\n');
  assert.deepEqual(await move({ taskId: asks.taskId, from: b.engine, to: a.engine }), { goesOn: true, problem: null });
  // The developer's session there starts on the task's branch, with what was not committed. (Both engines' sessions are in
  // the log of the one set up last.)
  const dir = await workDir(a.engine, asks.taskId);
  await waitFor(() => (b.calls() as { cwd: string }[]).some((c) => c.cwd === dir));
  assert.equal(git(dir, 'branch', '--show-current'), 'feat/add-feature');
  assert.equal(git(dir, 'show', 'HEAD:half.txt'), 'half done');
  assert.equal(b.engine.isRunning(asks.taskId), false);
});
