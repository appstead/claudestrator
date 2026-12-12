// Move: a project's tasks, worktrees and config snapshots from its workspace's `.orch` into the work directory, git
// told where each worktree went; across disks, after an interruption, and never under a running task.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

import { legacyState, moveLegacyState } from '../src/state-move';
import { projectLayout, resolveLayout, workspaceLayout } from '../src/state';
import { TaskService } from '../src/store';
import { git, harness, workspace } from './helpers/e2e';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** A workspace whose `.orch` holds two tasks, a worktree of one of them, its last task, snapshots and logs. */
function legacyWorkspace(): { ws: string; home: string } {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const home = tmp('cs-move-home-');
  const orch = path.join(ws, '.orch');
  for (const id of ['T-1', 'T-2']) {
    fs.mkdirSync(path.join(orch, 'tasks', id, 'plan'), { recursive: true });
    fs.writeFileSync(path.join(orch, 'tasks', id, 'events.ndjson'), `{"type":"task_created","taskId":"${id}"}\n`);
    fs.writeFileSync(path.join(orch, 'tasks', id, 'plan', 'planner.md'), `# plan of ${id}\n`);
  }
  git(path.join(ws, 'api'), 'worktree', 'add', '-q', '-b', 'feat/x', path.join(orch, 'worktrees', 'T-1', 'api'));
  fs.writeFileSync(path.join(orch, 'worktrees', 'T-1', 'api', 'wip.txt'), 'not committed yet');
  fs.writeFileSync(path.join(orch, 'current'), 'T-2\n');
  fs.mkdirSync(path.join(orch, 'config-snapshots'));
  fs.writeFileSync(path.join(orch, 'config-snapshots', 'config-20260101T000000000Z.yaml'), 'baseBranch: main\n');
  fs.mkdirSync(path.join(orch, 'gates'));
  fs.writeFileSync(path.join(orch, 'gates', 'api.lint.log'), 'ok\n');
  fs.writeFileSync(path.join(orch, '.gitignore'), '*\n');
  return { ws, home };
}

test('move: the tasks, worktrees, snapshots and last task go to the work directory, git follows the worktree, .orch goes', async () => {
  const { ws, home } = legacyWorkspace();
  assert.deepEqual(await legacyState(ws), { tasks: ['T-1', 'T-2'], worktrees: ['T-1/api'], snapshots: ['config-20260101T000000000Z.yaml'] });
  assert.equal((await resolveLayout({ workspace: ws, home })).legacy, true);

  const r = await moveLegacyState({ workspace: ws, home });
  const layout = await projectLayout({ workspace: ws, home });
  assert.deepEqual({ tasks: r.tasks, worktrees: r.worktrees, unrepaired: r.unrepaired, root: r.layout.root }, { tasks: 2, worktrees: 1, unrepaired: [], root: layout.root });
  assert.equal(fs.readFileSync(path.join(layout.tasks, 'T-1', 'plan', 'planner.md'), 'utf8'), '# plan of T-1\n');
  assert.ok(fs.existsSync(path.join(layout.tasks, 'T-2', 'events.ndjson')));
  assert.equal(fs.readFileSync(layout.current, 'utf8'), 'T-2\n');
  assert.equal(fs.readFileSync(path.join(layout.snapshots, 'config-20260101T000000000Z.yaml'), 'utf8'), 'baseBranch: main\n');
  assert.ok(fs.existsSync(layout.own), 'project.json');

  const tree = layout.worktree('T-1', 'api');
  assert.equal(fs.readFileSync(path.join(tree, 'wip.txt'), 'utf8'), 'not committed yet', 'uncommitted work moves with it');
  assert.equal(git(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x');
  assert.match(git(tree, 'status', '--porcelain'), /wip\.txt/);
  const listed = git(path.join(ws, 'api'), 'worktree', 'list', '--porcelain');
  assert.ok(listed.includes(`worktree ${tree}`), listed);
  assert.ok(!listed.includes('.orch'), 'the repo knows the new place, not the old');

  assert.ok(!fs.existsSync(path.join(ws, '.orch')), '.orch is gone, logs and .gitignore with it');
  assert.equal((await resolveLayout({ workspace: ws, home })).legacy, false, 'the project is in the work directory now');

  const again = await moveLegacyState({ workspace: ws, home });
  assert.deepEqual({ tasks: again.tasks, worktrees: again.worktrees }, { tasks: 0, worktrees: 0 }, 'run again, it finds nothing to move');
  assert.ok(fs.existsSync(path.join(layout.tasks, 'T-1')));
});

test('move: across disks a folder is copied beside its place first, then renamed in, and the source removed', async (t) => {
  const { ws, home } = legacyWorkspace();
  const rename = fs.promises.rename;
  const seen: string[] = [];
  // Only the moves out of .orch cross a disk; renaming the copy into its place does not.
  t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(`${path.sep}.orch${path.sep}`)) {
      seen.push(path.basename(String(to)));
      throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    }
    return rename(from, to);
  });
  const r = await moveLegacyState({ workspace: ws, home });
  assert.deepEqual(seen.sort(), ['T-1', 'T-2', 'api']);
  assert.deepEqual(r.unrepaired, []);
  assert.ok(fs.existsSync(path.join(r.layout.tasks, 'T-1', 'events.ndjson')));
  assert.equal(git(r.layout.worktree('T-1', 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x');
  assert.ok(!fs.existsSync(path.join(r.layout.root, '.moving')), 'no copy left half way');
  assert.ok(!fs.existsSync(path.join(ws, '.orch')));
});

test('move: an interrupted Move is finished by the next: a copy already whole stays, a source left over goes', async () => {
  const { ws, home } = legacyWorkspace();
  const layout = await projectLayout({ workspace: ws, home });
  // As a Move stopped after copying T-1 whole and before removing it, with a half copy of T-2 left aside.
  fs.mkdirSync(layout.tasks, { recursive: true });
  fs.cpSync(path.join(ws, '.orch', 'tasks', 'T-1'), path.join(layout.tasks, 'T-1'), { recursive: true });
  fs.mkdirSync(path.join(layout.root, '.moving', 'tasks', 'T-2'), { recursive: true });
  fs.writeFileSync(path.join(layout.root, '.moving', 'tasks', 'T-1.done'), ''); // the mark a whole copy has until its source is gone
  fs.writeFileSync(path.join(layout.root, '.moving', 'tasks', 'T-2', 'half'), '');

  const r = await moveLegacyState({ workspace: ws, home });
  assert.equal(r.tasks, 2);
  assert.deepEqual(fs.readdirSync(layout.tasks).sort(), ['T-1', 'T-2']);
  assert.ok(!fs.existsSync(path.join(layout.tasks, 'T-2', 'half')), 'not the half copy');
  assert.ok(!fs.existsSync(path.join(layout.root, '.moving')));
  assert.ok(!fs.existsSync(path.join(ws, '.orch')));
});

test('move: a task the work directory has already, which no Move put there, stays in .orch with its worktree and its uncommitted work', async () => {
  const { ws, home } = legacyWorkspace();
  const layout = await projectLayout({ workspace: ws, home });
  // A task of the same id, made in the work directory (a Jira key started again by a host that kept to .orch, or the other way).
  fs.mkdirSync(path.join(layout.tasks, 'T-1'), { recursive: true });
  fs.writeFileSync(path.join(layout.tasks, 'T-1', 'events.ndjson'), 'the work directory\'s own\n');

  const r = await moveLegacyState({ workspace: ws, home });
  assert.deepEqual({ tasks: r.tasks, worktrees: r.worktrees }, { tasks: 1, worktrees: 0 }, 'T-2 moved; T-1 and its worktree did not');
  assert.equal(r.kept.length, 1);
  assert.match(r.kept[0]!, /^T-1 is in the work directory already, and no Move put it there/);
  assert.equal(fs.readFileSync(path.join(ws, '.orch', 'tasks', 'T-1', 'events.ndjson'), 'utf8'), '{"type":"task_created","taskId":"T-1"}\n', '.orch\'s T-1 as it was');
  assert.equal(fs.readFileSync(path.join(ws, '.orch', 'worktrees', 'T-1', 'api', 'wip.txt'), 'utf8'), 'not committed yet', 'its uncommitted work too');
  assert.equal(fs.readFileSync(path.join(layout.tasks, 'T-1', 'events.ndjson'), 'utf8'), "the work directory's own\n");
  assert.ok(fs.existsSync(path.join(layout.tasks, 'T-2', 'events.ndjson')));

  // A worktree of that name there, not the task's folder: the task stays too, with all its worktrees.
  const two = legacyWorkspace();
  const l2 = await projectLayout({ workspace: two.ws, home: two.home });
  fs.mkdirSync(l2.worktree('T-1', 'api'), { recursive: true });
  const r2 = await moveLegacyState({ workspace: two.ws, home: two.home });
  assert.deepEqual(r2.kept.map((k) => k.split(' ')[0]), ['T-1/api', 'T-1:']);
  assert.ok(fs.existsSync(path.join(two.ws, '.orch', 'tasks', 'T-1', 'events.ndjson')));
  assert.equal(fs.readFileSync(path.join(two.ws, '.orch', 'worktrees', 'T-1', 'api', 'wip.txt'), 'utf8'), 'not committed yet');
});

test('move: a worktree git cannot be told of still moves, and Move says which and why', async () => {
  const { ws, home } = legacyWorkspace();
  // Its repo is gone: the worktree's .git names a folder that is not there.
  fs.rmSync(path.join(ws, 'api'), { recursive: true, force: true });
  const r = await moveLegacyState({ workspace: ws, home });
  assert.equal(r.worktrees, 1);
  assert.equal(r.unrepaired.length, 1);
  assert.match(r.unrepaired[0]!, /^T-1\/api: \S/, 'the worktree, and what git said');
  assert.equal(fs.readFileSync(path.join(r.layout.worktree('T-1', 'api'), 'wip.txt'), 'utf8'), 'not committed yet');
  assert.ok(!fs.existsSync(path.join(ws, '.orch')));
});

test('move: what Move does not know stays in .orch, and so does .orch', async () => {
  const { ws, home } = legacyWorkspace();
  fs.writeFileSync(path.join(ws, '.orch', 'notes.txt'), 'mine');
  await moveLegacyState({ workspace: ws, home });
  assert.deepEqual(fs.readdirSync(path.join(ws, '.orch')).sort(), ['.gitignore', 'notes.txt']);
  assert.equal((await resolveLayout({ workspace: ws, home })).legacy, false, 'with no task in it, .orch no longer holds the project');
});

test("move: a task of the same id that comes into the work directory while Move takes the lease stays, its lease and lock with it", async (t) => {
  const { ws, home } = legacyWorkspace();
  const layout = await projectLayout({ workspace: ws, home });
  const theirs = path.join(layout.tasks, 'T-2');
  const take = TaskService.prototype.takeLease;
  t.after(() => void (TaskService.prototype.takeLease = take));
  TaskService.prototype.takeLease = async function (taskId, onLost) {
    // Another window starts T-2 in the work directory, after Move looked: it runs, with its lease and lock.
    if (taskId === 'T-2' && !fs.existsSync(theirs)) {
      fs.mkdirSync(theirs, { recursive: true });
      for (const f of ['run.lease', '.lock']) fs.writeFileSync(path.join(theirs, f), `${process.ppid} theirs\n`);
    }
    return take.call(this, taskId, onLost);
  };
  const r = await moveLegacyState({ workspace: ws, home });
  assert.equal(r.tasks, 1, 'T-1 only');
  assert.deepEqual(r.kept.map((k) => k.split(' ')[0]), ['T-2']);
  assert.deepEqual(fs.readdirSync(theirs).sort(), ['.lock', 'run.lease'], 'its lease and lock are left alone');
  assert.ok(fs.existsSync(path.join(ws, '.orch', 'tasks', 'T-2', 'events.ndjson')), 'ours stays in .orch');
});

test('move: a task another window runs stays, the rest move, and none moves with a lease or lock of its own', async () => {
  const { ws, home } = legacyWorkspace();
  // T-2 runs in another live process: its lease, renewed just now.
  fs.writeFileSync(path.join(ws, '.orch', 'tasks', 'T-2', 'run.lease'), `${process.ppid} other\n`);
  const r = await moveLegacyState({ workspace: ws, home });
  assert.deepEqual({ tasks: r.tasks, worktrees: r.worktrees }, { tasks: 1, worktrees: 1 });
  assert.deepEqual(r.kept, [`T-2: it runs (process ${process.ppid}), and moves with the next Move once it stops`]);
  assert.ok(fs.existsSync(path.join(ws, '.orch', 'tasks', 'T-2', 'events.ndjson')), 'left where it runs');
  assert.deepEqual(fs.readdirSync(path.join(r.layout.tasks, 'T-1')).sort(), ['events.ndjson', 'plan'], 'what Move held it with stays behind');
  assert.ok(!fs.existsSync(path.join(ws, '.orch', 'moving')), 'Move is over');
});

test('move: no task starts in .orch while its tasks move, and a second Move waits for the first', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    fs.mkdirSync(path.join(ws, '.orch'), { recursive: true });
    // Another live process is moving them.
    fs.writeFileSync(path.join(ws, '.orch', 'moving'), `${process.ppid} other\n`);
    await assert.rejects(h.engine.start({ text: 'Add the feature' }), (e: Error & { code?: string }) => e.code === 'busy' && /moving to the work directory/.test(e.message));
    await assert.rejects(moveLegacyState({ workspace: ws, home: h.state }), (e: Error & { code?: string }) => e.code === 'busy' && /being moved already/.test(e.message));
    // It crashed: its mark counts for nothing.
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    fs.writeFileSync(path.join(ws, '.orch', 'moving'), `${dead.stdout} other\n`);
    const { taskId } = await h.engine.start({ text: 'Add the feature' });
    assert.ok(fs.existsSync(h.engine.svc.dir(taskId)));
  } finally {
    h.hooks.dispose();
  }
});

test('move: the engine moves the tasks only from .orch and only while none runs, here or in another window', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    assert.equal(h.engine.layout.root, workspaceLayout(ws).root, 'the harness gives it .orch');
    const { taskId } = await h.engine.start({ text: 'Add the feature' });
    h.engine.running.add(taskId);
    await assert.rejects(h.engine.moveState(), (e: Error & { code?: string }) => e.code === 'busy' && e.message.startsWith(`${taskId} is running`));
    h.engine.running.delete(taskId);
    const lease = path.join(h.engine.svc.dir(taskId), 'run.lease');
    fs.writeFileSync(lease, `${process.ppid} other\n`);
    await assert.rejects(h.engine.moveState(), (e: Error & { code?: string }) => e.code === 'busy', 'nor while another process runs it');
    fs.rmSync(lease);

    const r = await h.engine.moveState();
    assert.equal(r.tasks, 1);
    assert.ok(r.layout.root.startsWith(path.join(h.state, '.claudestrator', 'projects') + path.sep));
    assert.ok(fs.existsSync(path.join(r.layout.tasks, taskId, 'events.ndjson')));
    assert.ok(!fs.existsSync(path.join(ws, '.orch', 'tasks')));
  } finally {
    h.hooks.dispose();
  }
});

test('move: an engine in the work directory has nothing to move, but a task that turned up in .orch since', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, {}, { workDir: true });
  try {
    await assert.rejects(h.engine.moveState(), (e: Error & { code?: string }) => e.code === 'state_moved');
    fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'PROJ-9'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.orch', 'tasks', 'PROJ-9', 'events.ndjson'), '{"type":"task_created","taskId":"PROJ-9"}\n');
    const r = await h.engine.moveState();
    assert.deepEqual({ tasks: r.tasks, kept: r.kept, root: r.layout.root }, { tasks: 1, kept: [], root: h.engine.layout.root });
    assert.ok(fs.existsSync(path.join(h.engine.layout.tasks, 'PROJ-9', 'events.ndjson')));
  } finally {
    h.hooks.dispose();
  }
});
