// The manifest of a task handed to another machine: it comes from there, so what it names is checked before it is used.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { HANDOFF_VERSION, formatManifest, insideArchive, mapPath, newHandoffId, parseManifest, type HandoffManifest } from '../src/handoff';
import { STATE_EVENTS } from '../src/protocol';

const H = (c: string, n = 64): string => c.repeat(n);

const manifest = (): HandoffManifest => ({
  version: HANDOFF_VERSION,
  handoffId: H('a', 32),
  taskId: 'T-1',
  createdAt: '2026-12-07T10:00:00.000Z',
  from: { machine: 'laptop', root: '/Users/me/.claudestrator/projects/app-1a2b', worktrees: '/Users/me/.claudestrator/projects/app-1a2b/worktrees' },
  files: [
    { path: 'events.ndjson', size: 120, sha256: H('1') },
    { path: 'ticket.md', size: 10, sha256: H('2') },
    { path: 'transcripts/plan.ndjson', size: 900, sha256: H('3') },
    { path: 'repos/api.bundle', size: 4096, sha256: H('4') },
  ],
  repos: [{ name: 'api', branch: 'feat/checkout', base: H('b', 40), head: H('c', 40), bundle: 'repos/api.bundle' }],
  ignored: [{ repo: 'api', paths: ['.env', 'node_modules'] }],
});

/** The manifest as text after `change` has had its way with a copy of the object. */
const changed = (change: (m: Record<string, unknown>) => void): string => {
  const m = JSON.parse(formatManifest(manifest())) as Record<string, unknown>;
  change(m);
  return JSON.stringify(m);
};

const refusal = (source: string): string => {
  const r = parseManifest(source);
  assert.equal(r.ok, false, 'it was taken');
  return r.ok ? '' : r.error;
};

test('handoff manifest: what is written is read back as it was', () => {
  assert.deepEqual(parseManifest(formatManifest(manifest())), { ok: true, manifest: manifest() });
  const none = { ...manifest(), repos: [], ignored: [], files: [{ path: 'events.ndjson', size: 0, sha256: H('1') }] };
  assert.deepEqual(parseManifest(formatManifest(none)), { ok: true, manifest: none }, 'a task with no repo yet');
});

test('handoff manifest: fields it does not know are dropped, not carried on', () => {
  const r = parseManifest(changed((m) => { m.extra = 1; (m.files as Record<string, unknown>[])[0]!.mode = '0777'; }));
  assert.deepEqual(r, { ok: true, manifest: manifest() });
});

test('handoff manifest: text that is not a manifest says why', () => {
  assert.equal(refusal('{nope'), 'the manifest is not JSON');
  assert.equal(refusal('[1]'), 'the manifest is not an object');
  assert.equal(refusal(changed((m) => { m.version = 2; })), 'the manifest is version 2; this build reads version 1');
  assert.equal(refusal(changed((m) => { delete m.version; })), 'the manifest is version undefined; this build reads version 1');
  assert.equal(refusal(changed((m) => { m.handoffId = 'abc'; })), 'manifest: handoffId is not 32 hex digits');
  assert.equal(refusal(changed((m) => { m.taskId = '../T-1'; })), 'manifest: taskId is not a task id');
  assert.equal(refusal(changed((m) => { m.createdAt = 'yesterday'; })), 'manifest: createdAt is not a time');
  assert.equal(refusal(changed((m) => { m.files = {}; })), 'files is not a list');
  assert.equal(refusal(changed((m) => { m.from = 'laptop'; })), 'from is not an object');
  assert.equal(refusal(changed((m) => { (m.from as Record<string, unknown>).machine = 'a/b'; })), 'from: machine is not a machine name');
});

test('handoff manifest: a path that leaves the archive is refused, however it is spelled', () => {
  for (const p of ['../events.ndjson', '/etc/passwd', 'a/../../b', 'a//b', './a', 'a\\b', 'C:x', 'a/b:c', 'a\0b', '']) {
    const error = refusal(changed((m) => { (m.files as Record<string, unknown>[])[1]!.path = p; }));
    assert.match(error, /^files\[1\]: path (leaves the archive|is missing)$/, JSON.stringify(p));
  }
  assert.equal(refusal(changed((m) => { (m.repos as Record<string, unknown>[])[0]!.bundle = '../api.bundle'; })), 'repos[0]: bundle leaves the archive');
  for (const p of ['events.ndjson', 'transcripts/plan.ndjson', 'a.b/c-d_e']) assert.equal(insideArchive(p), true, p);
});

test('handoff manifest: the files must be whole, once each, with the event log among them', () => {
  assert.equal(refusal(changed((m) => { (m.files as Record<string, unknown>[])[1]!.path = 'events.ndjson'; })), 'files: events.ndjson is listed twice');
  assert.equal(refusal(changed((m) => { m.files = (m.files as unknown[]).slice(1); })), "files: the task's event log (events.ndjson) is not in the archive");
  assert.equal(refusal(changed((m) => { (m.files as Record<string, unknown>[])[0]!.sha256 = 'Z'.repeat(64); })), 'files[0]: sha256 is not a SHA-256');
  for (const size of [-1, 1.5, '10', null]) assert.equal(refusal(changed((m) => { (m.files as Record<string, unknown>[])[0]!.size = size; })), 'files[0]: size is not a number of bytes', String(size));
});

test('handoff manifest: a repo is a name, a branch and two commits git would take, and its bundle is in the archive', () => {
  const repo = (change: (r: Record<string, unknown>) => void): string => changed((m) => change((m.repos as Record<string, unknown>[])[0]!));
  assert.equal(refusal(repo((r) => { r.name = '../api'; })), 'repos[0]: name is not a repo name');
  assert.equal(refusal(repo((r) => { r.name = 'a..b'; })), 'repos[0]: name is not a repo name');
  assert.equal(refusal(repo((r) => { r.branch = '--upload-pack=x'; })), 'repos[0]: branch is not a branch name');
  assert.equal(refusal(repo((r) => { r.base = 'main'; })), 'repos[0]: base is not a commit');
  assert.equal(refusal(repo((r) => { r.head = H('c', 41); })), 'repos[0]: head is not a commit');
  assert.equal(refusal(repo((r) => { r.bundle = 'repos/web.bundle'; })), 'repos[0]: its bundle repos/web.bundle is not in the archive');
  assert.equal(refusal(changed((m) => { m.repos = [...(m.repos as unknown[]), ...(m.repos as unknown[])]; })), 'repos: api is listed twice');
  const sha256 = parseManifest(changed((m) => { (m.repos as Record<string, unknown>[])[0]!.head = H('c', 64); }));
  assert.equal(sha256.ok, true, 'a repo that uses SHA-256 object names');
});

test('handoff manifest: ignored files are listed by name, for a repo that is a repo name', () => {
  assert.equal(refusal(changed((m) => { (m.ignored as Record<string, unknown>[])[0]!.repo = '../web'; })), 'ignored[0]: repo is not a repo name');
  assert.equal(parseManifest(changed((m) => { (m.ignored as Record<string, unknown>[])[0]!.repo = 'web'; })).ok, true, 'a repo with no work to carry has its checkout too');
  assert.equal(refusal(changed((m) => { (m.ignored as Record<string, unknown>[])[0]!.paths = ['.env', 3]; })), 'ignored[0]: a path is not text');
  assert.equal(refusal(changed((m) => { (m.ignored as Record<string, unknown>[])[0]!.paths = '.env'; })), 'ignored[0].paths is not a list');
});

test('handoff paths: what an event names from before is read where it is now, through every machine the task went by', () => {
  const laptop = [{ from: '/Users/me/.claudestrator/projects/app', to: '/home/bot/.claudestrator/projects/app' }];
  assert.equal(mapPath('/Users/me/.claudestrator/projects/app/worktrees/T-1/api', laptop), '/home/bot/.claudestrator/projects/app/worktrees/T-1/api');
  assert.equal(mapPath('/Users/me/.claudestrator/projects/app', laptop), '/home/bot/.claudestrator/projects/app', 'the folder itself');
  assert.equal(mapPath('/Users/me/.claudestrator/projects/application/x', laptop), '/Users/me/.claudestrator/projects/application/x', 'a folder that only begins with the same letters is another');
  assert.equal(mapPath('/home/bot/.claudestrator/projects/app/tasks/T-1', laptop), '/home/bot/.claudestrator/projects/app/tasks/T-1', 'a path of this machine stays');
  assert.equal(mapPath('C:\\work\\app\\x', [{ from: 'C:\\work\\app\\', to: '/srv/app/' }]), '/srv/app\\x', 'a trailing separator on either side does not matter');
  const twice = [...laptop, { from: '/home/bot/.claudestrator/projects/app', to: '/srv/cs/app' }];
  assert.equal(mapPath('/Users/me/.claudestrator/projects/app/tasks/T-1/transcripts/dev.ndjson', twice), '/srv/cs/app/tasks/T-1/transcripts/dev.ndjson');
  assert.equal(mapPath('/anything', []), '/anything');
});

test('handoff events: a handoff is a state event, so the log refuses it where the task cannot take it', () => {
  assert.equal(STATE_EVENTS.has('handed_off'), true);
  assert.equal(STATE_EVENTS.has('received'), true);
});

test('handoff id: 32 hex digits, a new one each time', () => {
  const [a, b] = [newHandoffId(), newHandoffId()];
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});
