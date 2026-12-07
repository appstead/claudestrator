// A task made ready to go to another machine: the archive it writes, read the way the other side reads it, on real repos.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { exportTask, type ExportArgs } from '../src/handoff-export';
import { MANIFEST_FILE, parseManifest } from '../src/handoff';
import { workspaceLayout } from '../src/state';
import { git } from './helpers/e2e';
import { AWS_KEY, BRANCH, commit, onBranch, reposOf, task } from './helpers/handoff';

const HANDOFF_ID = 'a'.repeat(32);
const sha256 = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The task's folder in the workspace, with what a stopped task leaves in it, and a store over it. */
function taskFolder(ws: string): { dir: string; tasks: ExportArgs['tasks'] } {
  const layout = workspaceLayout(ws);
  const dir = path.join(layout.tasks, 'T-1');
  fs.mkdirSync(path.join(dir, 'plan'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.ndjson'), '{"type":"task_created"}\n');
  fs.writeFileSync(path.join(dir, 'ticket.md'), '# ticket\n');
  fs.writeFileSync(path.join(dir, 'plan', 'planner.md'), 'the plan\n');
  fs.writeFileSync(path.join(dir, 'transcripts', 'developer.ndjson'), '{"line":1}\n');
  fs.writeFileSync(path.join(dir, '.lock'), '1 x\n');
  fs.writeFileSync(path.join(dir, 'run.lease'), '1 y\n');
  if (!fs.readdirSync(dir).includes('hosts-link')) fs.symlinkSync('/etc/hosts', path.join(dir, 'hosts-link'));
  return { dir, tasks: { dir: () => dir, locked: (_id, fn) => fn() } };
}

const args = (ws: string, patch: Partial<ExportArgs> = {}): ExportArgs => {
  const state = task();
  return { state, repos: reposOf(ws, state), tasks: taskFolder(ws).tasks, layout: workspaceLayout(ws), workspace: ws, machine: 'laptop', handoffId: HANDOFF_ID, out: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-out-')), 'archive'), now: () => new Date('2026-12-07T10:00:00.000Z'), ...patch };
};

test('handoff export: the archive holds the task, a bundle of its branch with the unsaved work committed, and a manifest that says it all', async () => {
  const { ws, dir } = onBranch();
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@t');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
  git(dir, 'add', '.gitignore');
  commit(dir, 'ignore');
  // Hooks of the repo are code the agents could have changed: none runs for the commit of the unsaved work.
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const a = args(ws);
  const r = await exportTask(a);
  assert.ok(r.ok, JSON.stringify(r));
  const m = r.manifest;
  assert.deepEqual(r.saved, [], 'nothing was unsaved yet');

  // Now with work not committed.
  fs.appendFileSync(path.join(dir, 'bets.txt'), 'more\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'wip\n');
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=1\n');
  const b = args(ws);
  const second = await exportTask(b);
  assert.ok(second.ok, JSON.stringify(second));
  assert.deepEqual(second.saved, ['api']);
  assert.match(git(dir, 'log', '-1', '--format=%s'), /^wip: the unsaved work of T-1/);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the tree is clean: what was unsaved is in the commit, the ignored file stays');
  assert.equal(fs.existsSync(path.join(dir, '.env')), true);

  // The manifest as the other side reads it.
  const text = fs.readFileSync(path.join(b.out, MANIFEST_FILE), 'utf8');
  const read = parseManifest(text);
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(read.manifest, second.manifest);
  assert.deepEqual([m.handoffId, m.taskId, m.createdAt, m.from.machine], [HANDOFF_ID, 'T-1', '2026-12-07T10:00:00.000Z', 'laptop']);
  assert.deepEqual(m.from, { machine: 'laptop', root: workspaceLayout(ws).root, workspace: ws }, 'where the task\'s folders were');
  assert.deepEqual(second.manifest.repos, [{ name: 'api', branch: BRANCH, base: git(dir, 'rev-parse', 'main'), head: git(dir, 'rev-parse', BRANCH), bundle: 'repos/api.bundle' }]);
  assert.deepEqual(second.manifest.ignored, [{ repo: 'api', paths: ['.env'] }]);

  // The files: the task's folder but for what belongs to the machine, and the bundle; each as hashed.
  assert.deepEqual(second.manifest.files.map((f) => f.path), ['events.ndjson', 'plan/planner.md', 'repos/api.bundle', 'ticket.md', 'transcripts/developer.ndjson']);
  for (const f of second.manifest.files) assert.deepEqual([f.size, f.sha256], [fs.statSync(path.join(b.out, f.path)).size, sha256(path.join(b.out, f.path))], f.path);
  assert.equal(fs.existsSync(path.join(b.out, '.lock')) || fs.existsSync(path.join(b.out, 'run.lease')) || fs.existsSync(path.join(b.out, 'hosts-link')), false, 'a lock, a lease and a link stay');
});

test('handoff export: the bundle brings the branch, with the work saved, to a clone that has only the base', async () => {
  const { ws, dir } = onBranch();
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@t');
  const there = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-there-'));
  // The receiving machine's clone, from before the task's branch had commits: main only.
  git(there, 'clone', '-q', '--branch', 'main', path.join(ws, 'api'), 'api');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'unsaved\n');
  const a = args(ws);
  const r = await exportTask(a);
  assert.ok(r.ok, JSON.stringify(r));
  const bundle = path.join(a.out, 'repos', 'api.bundle');
  const clone = path.join(there, 'api');
  git(clone, 'bundle', 'verify', bundle);
  git(clone, 'fetch', '-q', bundle, `refs/heads/${BRANCH}:refs/heads/${BRANCH}`);
  assert.equal(git(clone, 'rev-parse', BRANCH), git(dir, 'rev-parse', BRANCH));
  assert.equal(git(clone, 'show', `${BRANCH}:notes.txt`), 'unsaved', 'the unsaved work is in it');
});

test('handoff export: what stands in the way is said and nothing is written or committed', async () => {
  const { ws, dir } = onBranch();
  const running = args(ws, { state: task({ status: 'active' }) });
  assert.deepEqual(await exportTask(running), { ok: false, blocks: [{ code: 'not_stopped', message: 'task T-1 is not stopped; stop it first' }] });
  assert.equal(fs.existsSync(running.out), false);

  fs.writeFileSync(path.join(dir, 'deploy.sh'), `KEY=${AWS_KEY}\n`);
  const head = git(dir, 'rev-parse', 'HEAD');
  const secret = args(ws);
  const r = await exportTask(secret);
  assert.ok(!r.ok && r.blocks[0]!.code === 'secrets', JSON.stringify(r));
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head, 'no commit was made');
  assert.equal(fs.existsSync(secret.out), false);
});

test('handoff export: a branch that has not moved from its base carries no bundle, and an archive folder that exists is not touched', async () => {
  const ws = onBranch().ws;
  const dir = path.join(ws, 'api');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'branch', '-D', BRANCH);
  git(dir, 'branch', BRANCH, 'main');
  const a = args(ws);
  const r = await exportTask(a);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.manifest.repos, []);
  assert.deepEqual(r.manifest.files.map((f) => f.path), ['events.ndjson', 'plan/planner.md', 'ticket.md', 'transcripts/developer.ndjson']);

  const taken = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-taken-'));
  fs.writeFileSync(path.join(taken, 'mine.txt'), 'x');
  await assert.rejects(exportTask(args(ws, { out: taken })), /is there already/);
  assert.equal(fs.readFileSync(path.join(taken, 'mine.txt'), 'utf8'), 'x', 'what was there is still there');
});

test('handoff export: a failure in the middle leaves no half archive', async () => {
  const { ws } = onBranch();
  const a = args(ws, { tasks: { dir: () => path.join(ws, 'no-such-task'), locked: (_id, fn) => fn() } });
  await assert.rejects(exportTask(a));
  assert.equal(fs.existsSync(a.out), false);
});
