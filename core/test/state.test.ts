// Where a project's tasks, worktrees and logs live: the work directory for a new project, `.orch` for one whose tasks
// are still there; the config's say over it; and what an agent in a worktree out of the workspace is told to read.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { loadConfig } from '../src/config';
import { workspaceKey } from '../src/daemon/discovery';
import { memoryLeftBehind } from '../src/memory';
import { otherProjects, resolveLayout, workDirOf, workDirProblem, workspaceLayout } from '../src/state';
import { git, harness, only, runTask, text, waitFor, workspace } from './helpers/e2e';
import * as view from '../src/view';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** Your own config.yaml in `home`. */
function userConfig(home: string, yaml: string): void {
  fs.mkdirSync(path.join(home, '.claudestrator'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claudestrator', 'config.yaml'), yaml);
}

test('state: a new project keeps its state in ~/.claudestrator/projects/<name>-<key>, and makes it on its first write', async () => {
  const home = tmp('cs-state-home-');
  const ws = path.join(tmp('cs-state-ws-'), 'game rgs');
  fs.mkdirSync(ws);
  const layout = await resolveLayout({ workspace: ws, home });
  assert.equal(layout.legacy, false);
  assert.equal(layout.root, path.join(home, '.claudestrator', 'projects', `game-rgs-${workspaceKey(ws)}`));
  assert.equal(layout.worktree('T-1', 'api'), path.join(layout.root, 'worktrees', 'T-1', 'api'));
  assert.equal(layout.tasks, path.join(layout.root, 'tasks'));
  assert.ok(!fs.existsSync(layout.root), 'reading where it is makes nothing');

  await layout.ensure();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(layout.root, 'project.json'), 'utf8')), { path: ws });
  assert.equal(layout.own, path.join(layout.root, 'project.json'));
  assert.ok(!fs.existsSync(path.join(ws, '.orch')), 'nothing in the workspace');

  const link = path.join(tmp('cs-state-link-'), 'ws');
  fs.symlinkSync(ws, link);
  assert.equal((await resolveLayout({ workspace: link, home })).root, layout.root, 'a link to the folder is the same project');
});

test('state: a project whose .orch holds tasks stays there', async () => {
  const home = tmp('cs-state-home-');
  const ws = tmp('cs-state-ws-');
  fs.mkdirSync(path.join(ws, '.orch', 'worktrees'), { recursive: true });
  assert.equal((await resolveLayout({ workspace: ws, home })).legacy, false, 'a .orch with no task is no reason to stay');

  fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'T-1'), { recursive: true });
  const layout = await resolveLayout({ workspace: ws, home });
  assert.deepEqual({ root: layout.root, legacy: layout.legacy }, { root: path.join(ws, '.orch'), legacy: true });
  await layout.ensure();
  assert.equal(fs.readFileSync(path.join(ws, '.orch', '.gitignore'), 'utf8'), '*\n');
  assert.equal(layout.own, path.join(ws, '.orch', '.gitignore'));
  assert.deepEqual(workspaceLayout(ws).root, layout.root);
});

test('state: once the work directory holds the tasks, a task that turns up in .orch does not take the project back there', async () => {
  const home = tmp('cs-state-home-');
  const ws = tmp('cs-state-ws-');
  const project = await resolveLayout({ workspace: ws, home });
  fs.mkdirSync(path.join(project.tasks, 'T-1'), { recursive: true });
  // A host that keeps to .orch started one there.
  fs.mkdirSync(path.join(ws, '.orch', 'tasks', 'PROJ-1'), { recursive: true });
  const layout = await resolveLayout({ workspace: ws, home });
  assert.deepEqual({ root: layout.root, legacy: layout.legacy }, { root: project.root, legacy: false }, 'the work directory\'s tasks stay in sight');
});

test('state: workDir of your own config moves the work directory; one that cannot be read falls back', async () => {
  const home = tmp('cs-state-home-');
  assert.equal(await workDirOf(home), path.join(home, '.claudestrator'));
  userConfig(home, 'workDir: ~/work/cs\n');
  assert.equal(await workDirOf(home), path.join(home, 'work', 'cs'));
  const ws = tmp('cs-state-ws-');
  assert.equal(path.dirname((await resolveLayout({ workspace: ws, home })).root), path.join(home, 'work', 'cs', 'projects'));
  userConfig(home, 'workDir: [not: yaml\n');
  assert.equal(await workDirOf(home), path.join(home, '.claudestrator'), "a config that does not parse says nothing of it (the config's own check does)");
});

test('state: workDir is not the home folder or the disk, nor in or around a folder agents write', () => {
  const home = '/home/me';
  const dirs = ['/home/me/ws', '/home/me/ws/api', '/srv/web'];
  assert.equal(workDirProblem({ workDir: '~/.claudestrator', home, dirs }), null);
  assert.equal(workDirProblem({ workDir: '/data/claudestrator', home, dirs }), null);
  assert.match(workDirProblem({ workDir: '~', home, dirs })!, /your home folder/);
  assert.match(workDirProblem({ workDir: '/home', home, dirs })!, /your home folder/);
  assert.match(workDirProblem({ workDir: '/', home, dirs })!, /whole disk/);
  assert.match(workDirProblem({ workDir: '~/ws/.cs', home, dirs })!, /is inside \/home\/me\/ws, where agents write/);
  assert.match(workDirProblem({ workDir: '/srv', home, dirs })!, /holds \/srv\/web/);
});

test("state: the config says so when workDir is set outside your own config, or names a folder it may not", async () => {
  const home = tmp('cs-state-home-');
  const ws = workspace(['api'], 'workDir: ~/elsewhere\n');
  let r = await loadConfig({ workspace: ws, home });
  assert.ok(!r.ok && r.errors.some((e) => e.code === 'workdir_not_here'), JSON.stringify(r));

  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'repos:\n  api: {}\n');
  userConfig(home, `workDir: ${path.join(ws, 'api', '.cs')}\n`);
  r = await loadConfig({ workspace: ws, home });
  assert.ok(!r.ok && r.errors.some((e) => e.code === 'workdir_unsafe' && /where agents write/.test(e.message)), JSON.stringify(r));

  userConfig(home, 'workDir: relative/folder\n');
  r = await loadConfig({ workspace: ws, home });
  assert.ok(!r.ok && /workDir/.test(JSON.stringify(r.errors)), 'a path from ~ or the root only');

  userConfig(home, 'workDir: ~/cs-work\n');
  r = await loadConfig({ workspace: ws, home });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.errors));
});

test("memory: a session outside the workspace is pointed at the workspace's CLAUDE.md files it does not read", async () => {
  const top = tmp('cs-mem-');
  const ws = path.join(top, 'ws');
  fs.mkdirSync(path.join(ws, 'api'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'));
  for (const f of [path.join(top, 'CLAUDE.md'), path.join(ws, 'CLAUDE.md'), path.join(ws, '.claude', 'CLAUDE.md'), path.join(ws, 'CLAUDE.local.md'), path.join(ws, 'api', 'CLAUDE.local.md')]) fs.writeFileSync(f, '# x\n');
  const tree = path.join(tmp('cs-mem-tree-'), 'worktrees', 'T-1', 'api');

  assert.deepEqual(await memoryLeftBehind({ workspace: ws, cwd: tree, checkouts: [path.join(ws, 'api')] }), [path.join(top, 'CLAUDE.md'), path.join(ws, 'CLAUDE.md'), path.join(ws, '.claude', 'CLAUDE.md'), path.join(ws, 'CLAUDE.local.md')], 'the folders above it, top first; not a repo of its own (its checkout is not above)');
  assert.deepEqual(await memoryLeftBehind({ workspace: ws, cwd: tree, checkouts: [ws] }), [path.join(top, 'CLAUDE.md'), path.join(ws, 'CLAUDE.local.md')], 'a workspace that is the repo: its CLAUDE.md is in the worktree as committed');
  assert.deepEqual(await memoryLeftBehind({ workspace: ws, cwd: path.join(ws, '.orch', 'worktrees', 'T-1', 'api'), checkouts: [] }), [], 'in the workspace Claude Code reads them itself');
  assert.deepEqual(await memoryLeftBehind({ workspace: ws, cwd: path.join(top, 'other'), checkouts: [] }), [path.join(ws, 'CLAUDE.md'), path.join(ws, '.claude', 'CLAUDE.md'), path.join(ws, 'CLAUDE.local.md')], 'not what is above the session anyway');
});

test('state: a task in worktree mode keeps its log and worktree in the work directory, and the workspace stays clean', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: worktree }\n');
  fs.writeFileSync(path.join(ws, 'CLAUDE.md'), '# How we work\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' }, { workDir: true });
  try {
    const layout = h.engine.layout;
    assert.equal(layout.legacy, false);
    assert.ok(layout.root.startsWith(path.join(h.state, '.claudestrator', 'projects') + path.sep));
    const { taskId } = await h.engine.start({ text: 'Add the feature' });
    let s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint!.id, 'approve-plan');
    await h.engine.answer({ taskId, checkpointId: 'approve-plan', option: 'approve' });
    s = await waitFor(async () => {
      const st = await h.engine.svc.state(taskId);
      return !h.engine.isRunning(taskId) && st.checkpoint ? st : null;
    }, 60000);
    assert.equal(s.checkpoint!.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));

    assert.ok(fs.existsSync(path.join(layout.tasks, taskId, 'events.ndjson')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(layout.root, 'project.json'), 'utf8')), { path: ws });
    const tree = layout.worktree(taskId, 'api');
    assert.equal(git(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/add-feature');
    assert.equal(git(tree, 'status', '--porcelain'), '', 'a working tree git knows, all committed');
    assert.equal(git(path.join(ws, 'api'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'your checkout is untouched');
    assert.ok(!fs.existsSync(path.join(ws, '.orch')), 'no .orch in the workspace');

    const dev = (await view.detail(h.engine, taskId)).steps.find((st) => st.agent === 'developer')!;
    const prompt = text((await h.engine.svc.readTranscript({ taskId, key: dev.key! })).find((i) => i.type === 'prompt')!.text);
    assert.ok(prompt.includes(`did not read the workspace's own CLAUDE.md files. Read them now and follow them as you would have:\n- ${path.join(ws, 'CLAUDE.md')}`), prompt);
    assert.equal(only(await h.engine.svc.events(taskId), 'stage_started')[0]!.agent, 'planner');
  } finally {
    h.hooks.dispose();
  }
});

test("state: the other projects are the work directory's project folders but this one, read when asked", async () => {
  const home = tmp('cs-state-home-');
  const ws = tmp('cs-state-ws-');
  const layout = await resolveLayout({ workspace: ws, home });
  assert.deepEqual(await otherProjects({ home, layout }), [], 'no projects folder yet');

  const projects = path.join(home, '.claudestrator', 'projects');
  await layout.ensure();
  fs.mkdirSync(path.join(projects, 'web-0123456789ab'));
  fs.writeFileSync(path.join(projects, 'notes.txt'), 'a file is no project');
  assert.deepEqual(await otherProjects({ home, layout }), [path.join(projects, 'web-0123456789ab')]);

  fs.mkdirSync(path.join(projects, 'api-ba9876543210'));
  assert.deepEqual((await otherProjects({ home, layout })).sort(), [path.join(projects, 'api-ba9876543210'), path.join(projects, 'web-0123456789ab')], 'one made since is among them');

  // workDir changed while this project's engine still works in the old one: both places' other projects stay hidden.
  userConfig(home, 'workDir: ~/elsewhere\n');
  fs.mkdirSync(path.join(home, 'elsewhere', 'projects', 'docs-0123456789ab'), { recursive: true });
  assert.deepEqual((await otherProjects({ home, layout })).sort(), [path.join(projects, 'api-ba9876543210'), path.join(projects, 'web-0123456789ab'), path.join(home, 'elsewhere', 'projects', 'docs-0123456789ab')]);
});

test('state: a .orch whose tasks folder holds only files is no project to stay in; a workDir that is no text falls back', async () => {
  const home = tmp('cs-state-home-');
  const ws = tmp('cs-state-ws-');
  fs.mkdirSync(path.join(ws, '.orch', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.orch', 'tasks', '.DS_Store'), '');
  assert.equal((await resolveLayout({ workspace: ws, home })).legacy, false);

  for (const yaml of ['workDir: 42\n', 'workDir: "  "\n', 'workDir:\n', '- a list\n']) {
    userConfig(home, yaml);
    assert.equal(await workDirOf(home), path.join(home, '.claudestrator'), yaml);
  }
  userConfig(home, 'workDir: "  ~/cs  "\n');
  assert.equal(await workDirOf(home), path.join(home, 'cs'), 'trimmed');
});

test('state: a workDir the config refuses is not used: each host would put the tasks somewhere else, or in your home folder', async () => {
  const home = tmp('cs-state-home-');
  // Relative: from each process's own working folder. ~ and /: your own folders, which agents would then not read.
  for (const value of ['cs-tasks', './cs', '~', '/', path.dirname(home), '${HOME}/cs']) {
    userConfig(home, `workDir: "${value}"\n`);
    assert.equal(await workDirOf(home), path.join(home, '.claudestrator'), value);
  }
  assert.match(workDirProblem({ workDir: 'cs-tasks', home, dirs: [] })!, /no full path/);
});
