// A task's worktree of a repo gets what git does not hold (`repos.<name>.worktree`): the files git ignores, copied from
// your checkout, and the commands that make the rest. What would go into the task's commit is neither copied nor kept.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import { validateConfigLayer } from '../src/protocol';
import { setUpWorktree } from '../src/worktree-setup';
import { branchName } from '../src/machine';
import { workspaceLayout } from '../src/state';
import { git, harness, runTask, waitFor, workspace } from './helpers/e2e';

const IGNORED = '.env.test\nnode_modules/\nmade.txt\nlink.txt\n';

/** A repo whose .gitignore holds `IGNORED`, with the files of yours that git does not hold, and a worktree of it. */
function repoWithWorktree() {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const api = path.join(ws, 'api');
  fs.writeFileSync(path.join(api, '.gitignore'), IGNORED);
  git(api, 'add', '.');
  git(api, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'ignore');
  fs.writeFileSync(path.join(api, '.env.test'), 'DB=test\n');
  fs.mkdirSync(path.join(api, 'node_modules', 'left'), { recursive: true });
  fs.writeFileSync(path.join(api, 'node_modules', 'left', 'index.js'), 'x\n');
  fs.writeFileSync(path.join(api, 'notes.txt'), 'mine\n');
  fs.symlinkSync(path.join(api, '.env.test'), path.join(api, 'link.txt'));
  const dir = path.join(ws, 'wt');
  git(api, 'worktree', 'add', '-q', '--detach', dir);
  return { api, dir };
}

test('worktree setup: copies what git ignores, links as what they lead to, and says what it could not copy', async () => {
  const { api, dir } = repoWithWorktree();
  const notes = await setUpWorktree({ setup: { copy: ['.env.test', 'node_modules', 'link.txt', 'notes.txt', 'missing.env'] }, checkout: api, dir });
  assert.equal(fs.readFileSync(path.join(dir, '.env.test'), 'utf8'), 'DB=test\n');
  assert.ok(fs.existsSync(path.join(dir, 'node_modules', 'left', 'index.js')), 'a folder, whole');
  assert.ok(!fs.lstatSync(path.join(dir, 'link.txt')).isSymbolicLink(), 'a link becomes the file: writing it does not change yours');
  assert.ok(!fs.existsSync(path.join(dir, 'notes.txt')), 'what git does not ignore would be committed');
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /not in your checkout.*`missing\.env`/);
  assert.match(notes[1]!, /git does not ignore them.*`notes\.txt`.*\.gitignore/);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the worktree is clean');
});

test('worktree setup: runs its commands there, keeps what git ignores, drops the rest and says why; a failing one is a note', async () => {
  const { api, dir } = repoWithWorktree();
  const notes = await setUpWorktree({ setup: { setup: ['echo made > made.txt', 'echo junk > junk.txt && echo changed > README.md', 'echo broke >&2; exit 3'] }, checkout: api, dir });
  assert.equal(fs.readFileSync(path.join(dir, 'made.txt'), 'utf8'), 'made\n');
  assert.ok(!fs.existsSync(path.join(dir, 'junk.txt')));
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# api\n');
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /`echo broke >&2; exit 3` failed \(exit 3\)[\s\S]*broke/);
  assert.match(notes[1]!, /dropped so it is not committed: .*`README\.md`.*`junk\.txt`|dropped so it is not committed: .*`junk\.txt`.*`README\.md`/);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('worktree setup: a crashed one sets aside what it left when it runs again, and what you changed there before one that was stopped stays', async () => {
  const { api, dir } = repoWithWorktree();
  const mark = path.join(git(dir, 'rev-parse', '--path-format=absolute', '--git-dir'), 'claudestrator-setup');
  // The process died while `npm ci` had half its files written.
  fs.writeFileSync(mark, 'begun\n');
  fs.writeFileSync(path.join(dir, 'half.txt'), 'half\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'half\n');
  const notes = await setUpWorktree({ setup: { setup: ['echo made > made.txt'] }, checkout: api, dir });
  assert.match(notes.join('\n'), /was cut off and runs again; .* git stash .*`half\.txt`/);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'none of it is left for the commit');
  assert.match(git(dir, 'show', '--name-only', '--format=', 'stash@{0}^3'), /half\.txt/, 'nor lost');
  assert.equal(fs.readFileSync(mark, 'utf8'), 'done\n');

  const stop = new AbortController();
  const running = setUpWorktree({ setup: { setup: ['echo junk > junk.txt; sleep 30'] }, checkout: api, dir, signal: stop.signal });
  const failed = assert.rejects(running, (e: { code?: string }) => e.code === 'stopped');
  while (!fs.existsSync(path.join(dir, 'junk.txt'))) await new Promise((r) => setTimeout(r, 20));
  stop.abort();
  await failed;
  assert.equal(git(dir, 'status', '--porcelain'), '', 'what the stopped one left is dropped at once');
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'mine\n');
  assert.deepEqual(await setUpWorktree({ setup: { setup: ['echo made > made.txt'] }, checkout: api, dir }), []);
  assert.equal(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8'), 'mine\n', 'so what is there after it is yours');
});

test("worktree setup: one that Stop ended runs again on Resume, before the task's first step; one that went through does not", { skip: process.platform === 'win32' }, async () => {
  const ws = workspace(['api'], 'repos:\n  api:\n    worktree:\n      setup: ["echo x >> ../runs.txt; echo junk > junk.txt; test -f ../go || sleep 30; echo made > made.txt"]\ngit: { mode: worktree }\npipeline: [planner, developer]\n');
  const api = path.join(ws, 'api');
  fs.writeFileSync(path.join(api, '.gitignore'), IGNORED);
  git(api, 'add', '.');
  git(api, 'commit', '-q', '-m', 'ignore');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Do a thing', auto: true });
    const dir = workspaceLayout(ws).worktree(taskId, 'api');
    const runs = (): number => (fs.existsSync(path.join(dir, '..', 'runs.txt')) ? fs.readFileSync(path.join(dir, '..', 'runs.txt'), 'utf8').trim().split('\n').length : 0);
    h.engine.launch(taskId);
    await waitFor(() => fs.existsSync(path.join(dir, 'junk.txt')));
    await h.engine.stop(taskId);
    await waitFor(() => !h.engine.isRunning(taskId));
    assert.equal(h.engine.lastError(taskId), null, 'a Stop is no failure');
    const started = async (): Promise<string[]> => (await h.engine.svc.events(taskId)).flatMap((e) => (e.type === 'stage_started' ? [e.agent] : []));
    assert.deepEqual(await started(), ['planner'], 'no step in a worktree half set up');

    fs.writeFileSync(path.join(dir, '..', 'go'), '');
    await h.engine.resume(taskId);
    let s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.checkpoint?.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(runs(), 2);
    assert.ok(fs.existsSync(path.join(dir, 'made.txt')), 'it has what the checks need');
    assert.ok(!git(api, 'ls-tree', '-r', '--name-only', branchName(s)!).includes('junk.txt'));

    // A worktree of before setups were recorded: a step has worked in it, so its setup went through.
    fs.rmSync(path.join(git(dir, 'rev-parse', '--path-format=absolute', '--git-dir'), 'claudestrator-setup'));
    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'change', args: { feedback: 'Rename it' } });
    s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.ok((await started()).filter((a) => a === 'developer').length > 1, 'the developer worked again');
    assert.equal(runs(), 2, 'without setting the worktree up again');
  } finally {
    h.hooks.dispose();
  }
});

test('worktree setup: config.yaml names files of the repo and commands', () => {
  assert.deepEqual(validateConfigLayer({ repos: { api: { worktree: { copy: ['.env.test', 'packages/web/.env'], setup: ['npm ci'] } } } }), []);
  for (const bad of [{ copy: ['/etc/passwd'] }, { copy: ['../other/.env'] }, { copy: ['~/.env'] }, { setup: [''] }, { link: ['node_modules'] }]) {
    assert.notDeepEqual(validateConfigLayer({ repos: { api: { worktree: bad } } }), [], JSON.stringify(bad));
  }
});

test("worktree setup: a task's new worktree has them before its first step, its checks pass on them, and its commit has none of them", async () => {
  const ws = workspace(['api'], [
    'repos:',
    '  api:',
    '    gates:',
    '      - { name: env, cmd: "test -f .env.test && test -f made.txt" }',
    '    worktree:',
    '      copy: [.env.test]',
    '      setup: ["echo made > made.txt", "echo junk > junk.txt"]',
    'git: { mode: worktree }',
    'pipeline: [planner, developer]',
    '',
  ].join('\n'));
  const api = path.join(ws, 'api');
  fs.writeFileSync(path.join(api, '.gitignore'), IGNORED);
  git(api, 'add', '.');
  git(api, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'ignore');
  fs.writeFileSync(path.join(api, '.env.test'), 'DB=test\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Do a thing', auto: true });
    const s = await runTask(h.engine, taskId);
    const events = await h.engine.svc.events(taskId);
    const gates = events.filter((e) => e.type === 'gates_ran');
    assert.ok(gates.length > 0 && gates.every((e) => e.type === 'gates_ran' && e.status === 'pass'), JSON.stringify(gates));
    const notes = events.flatMap((e) => (e.type === 'note' ? [e.message] : []));
    assert.ok(notes.some((m) => /^api: worktree\.setup changed what git does not ignore.*`junk\.txt`/.test(m)), JSON.stringify(notes));
    const branch = branchName(s)!;
    const files = git(api, 'ls-tree', '-r', '--name-only', branch).split('\n');
    assert.ok(files.includes('feature.txt'), "the developer's work is committed");
    for (const f of ['.env.test', 'made.txt', 'junk.txt']) assert.ok(!files.includes(f), f);
    assert.equal(fs.readFileSync(path.join(api, '.env.test'), 'utf8'), 'DB=test\n', 'yours is as it was');
  } finally {
    h.hooks.dispose();
  }
});

test("worktree setup: a project's config that copies or runs something waits for your approval, each command and file once", async () => {
  const ws = workspace(['api'], 'repos:\n  api:\n    worktree:\n      copy: [.env.test]\n      setup: [npm ci, npx prisma generate]\n');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-home-'));
  assert.deepEqual(await config.pendingProjectApproval({ workspace: ws, home }), ["runs in a task's worktree of api: npm ci, npx prisma generate", "copies .env.test of your checkout of api into a task's worktree of it"]);
  const first = await config.loadConfig({ workspace: ws, home });
  assert.ok(first.ok);
  assert.deepEqual(first.config.repos.api!.worktree, {}, 'nothing runs that you did not approve');
  assert.equal(await config.approveProjectConfig({ workspace: ws, home }), 3);
  const approved = await config.loadConfig({ workspace: ws, home });
  assert.ok(approved.ok);
  assert.deepEqual(approved.config.repos.api!.worktree, { copy: ['.env.test'], setup: ['npm ci', 'npx prisma generate'] });
});
