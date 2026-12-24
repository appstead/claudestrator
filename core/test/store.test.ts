// The task store: transcripts are written off the extension host's thread, and the lock never waits on a dead process.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

import { TaskService } from '../src/store';
import { withLock } from '../src/file-lock';
import { workspaceLayout } from '../src/state';

/** Waits for what a timer or another process brings about, up to a deadline a loaded machine still meets. */
const until = async (what: () => boolean, ms = 10000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(what(), 'it never came to be');
};

test('store: transcript lines are written asynchronously, in order, and readable before they land', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tr-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  for (let i = 0; i < 500; i++) svc.appendTranscript({ taskId: 'T-1', key: '0001-dev', item: { type: 'text', text: `line ${i}` } });
  assert.equal((await svc.readTranscript({ taskId: 'T-1', key: '0001-dev' })).length, 500, 'queued lines are part of what a reader sees');
  await svc.flushTranscripts();
  const lines = fs.readFileSync(svc.transcriptFile('T-1', '0001-dev'), 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((l) => JSON.parse(l).text), Array.from({ length: 500 }, (_, i) => `line ${i}`));

  fs.rmSync(svc.dir('T-1'), { recursive: true });
  svc.appendTranscript({ taskId: 'T-1', key: '0001-dev', item: { type: 'text', text: 'late' } });
  await svc.flushTranscripts();
  assert.ok(!fs.existsSync(svc.dir('T-1')), 'a deleted task does not come back as a folder of transcripts');
});

test('store: a lock left by a crashed process is taken over at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lock-'));
  const lock = path.join(dir, '.lock');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(lock, `${dead.stdout}\n`);
  const started = Date.now();
  assert.equal(await withLock(lock, async () => 'ran', { timeoutMs: 30000, staleMs: 60000 }), 'ran');
  assert.ok(Date.now() - started < 5000, 'no wait for a holder that is gone');
  assert.ok(!fs.existsSync(lock), 'released');

  fs.writeFileSync(lock, `${process.ppid}\n`); // alive, and not this process: a real holder
  await assert.rejects(() => withLock(lock, async () => 'ran', { timeoutMs: 200, staleMs: 60000 }), /timed out/);
});

test('store: waiting for a lock another process holds leaves the event loop free, and writes of one task take turns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lock-'));
  const lock = path.join(dir, '.lock');
  fs.writeFileSync(lock, `${process.ppid}\n`); // a live holder: the claudestrator CLI, say
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  let settled = false;
  const waited = withLock(lock, async () => 'ran', { timeoutMs: 30000, staleMs: 60000 }).catch((e: Error) => e.message).finally(() => (settled = true));
  await until(() => ticks >= 10); // timers keep running while it waits
  clearInterval(timer);
  assert.equal(settled, false, 'still waiting for the holder');
  fs.rmSync(lock); // it lets go
  assert.equal(await waited, 'ran');

  // In this process, dispatches of one task run one after another: each reads the log the one before wrote.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-queue-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  const { taskId } = await svc.start({ input: 'x', source: { kind: 'text', text: 'x' }, auto: false, pipeline: { mode: 'auto', stages: [], reviewLoop: null }, config: { limits: { reviewRounds: 1, gateAttempts: 1 }, repos: {}, context: [], git: { mode: 'branch' } } });
  const notes = await Promise.all(Array.from({ length: 20 }, (_, i) => svc.record(taskId, { type: 'note', message: `n${i}` })));
  assert.deepEqual(notes.map((e) => e.seq), Array.from({ length: 20 }, (_, i) => i + 2), 'no two got the same number');
  assert.deepEqual((await svc.events(taskId)).map((e) => e.seq), Array.from({ length: 21 }, (_, i) => i + 1));
});

test('store: a transcript read while lines are being written has each line once, in order', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tr-race-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  let written = 0;
  const reads: number[][] = [];
  // An agent streams while the task screen reads its transcript again and again.
  const writer = (async () => {
    for (let i = 0; i < 400; i++) {
      svc.appendTranscript({ taskId: 'T-1', key: '0001-dev', item: { type: 'text', text: `${i}` } });
      written++;
      if (i % 20 === 0) await new Promise((r) => setImmediate(r));
    }
  })();
  for (let k = 0; k < 30; k++) {
    const seen = written;
    const items = (await svc.readTranscript({ taskId: 'T-1', key: '0001-dev', limit: 10000 })).map((i) => Number('text' in i ? i.text : -1));
    assert.ok(items.length >= seen, `a read misses nothing written before it (${items.length} < ${seen})`);
    reads.push(items);
    await new Promise((r) => setImmediate(r));
  }
  await writer;
  await svc.flushTranscripts();
  reads.push((await svc.readTranscript({ taskId: 'T-1', key: '0001-dev', limit: 10000 })).map((i) => Number('text' in i ? i.text : -1)));
  for (const items of reads) assert.deepEqual(items, Array.from({ length: items.length }, (_, i) => i), 'each line once, in order');
  assert.equal(reads.at(-1)!.length, 400);
});

test('store: a long transcript is read from its end, whole lines only, also where a chunk cuts a character', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tail-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  const file = svc.transcriptFile('T-1', '0001-dev');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 20,000 items of mixed length with Cyrillic in them: several megabytes, chunk borders anywhere.
  const lines: string[] = [];
  for (let i = 0; i < 20000; i++) lines.push(`${JSON.stringify({ type: 'text', text: `${i} ${'ї'.repeat(i % 97)}` })}\n`);
  fs.writeFileSync(file, lines.join(''));
  const items = await svc.readTranscript({ taskId: 'T-1', key: '0001-dev' });
  assert.equal(items.length, 1500);
  assert.deepEqual(items.map((i) => Number(String('text' in i ? i.text : '').split(' ')[0])), Array.from({ length: 1500 }, (_, k) => 18500 + k));
  assert.ok(items.every((i) => !String('text' in i ? i.text : '').includes('�')), 'no character cut in two');
  assert.equal((await svc.readTranscript({ taskId: 'T-1', key: '0001-dev', limit: 30000 })).length, 20000, 'a limit above the length reads it all');
  assert.deepEqual(await svc.readTranscript({ taskId: 'T-1', key: 'none' }), [], 'no file yet');
});

test('store: a task another live process runs is not run here, and a lease nobody holds any more is taken over', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lease-'));
  const freed: string[] = [];
  const svc = new TaskService({ layout: workspaceLayout(ws), leaseRenewMs: 150, onFreed: (id) => void freed.push(id) });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  const lease = path.join(svc.dir('T-1'), 'run.lease');

  const mine = await svc.takeLease('T-1');
  assert.ok(mine.ok);
  assert.equal(await svc.runsElsewhere('T-1'), null, 'this process is not elsewhere');
  await mine.release();
  assert.ok(!fs.existsSync(lease), 'released');

  // Another VS Code window: alive, and not this process.
  fs.writeFileSync(lease, `${process.ppid}\n`);
  const held = await svc.takeLease('T-1');
  assert.deepEqual(held, { ok: false, pid: process.ppid });
  assert.equal(await svc.runsElsewhere('T-1'), process.ppid);
  assert.deepEqual(await svc.runningElsewhere(), ['T-1']);

  // A minute without a renewal is a laptop that slept, not a dead window: still its run.
  const slept = new Date(Date.now() - 60000);
  fs.utimesSync(lease, slept, slept);
  assert.equal(await svc.runsElsewhere('T-1'), process.ppid);
  // The laptop slept for long, and that window's timer has not fired since: it gets the time to renew.
  const old = new Date(Date.now() - 11 * 60000);
  fs.utimesSync(lease, old, old);
  assert.equal(await svc.runsElsewhere('T-1'), process.ppid, 'not free the moment it is looked at');
  const early = svc.takeLease('T-1');
  await new Promise((r) => setTimeout(r, 60));
  fs.utimesSync(lease, new Date(), new Date());
  assert.deepEqual(await early, { ok: false, pid: process.ppid }, 'it renewed: its run goes on');
  // That window stopped renewing it for minutes and still does not (hung, or its pid went to another program).
  const older = new Date(old.getTime() - 1000);
  fs.utimesSync(lease, older, older);
  freed.length = 0;
  assert.equal(await svc.runsElsewhere('T-1'), process.ppid);
  await until(() => freed.length > 0);
  assert.deepEqual(freed, ['T-1'], 'the host hears that it may be free, to draw it so');
  assert.equal(await svc.runsElsewhere('T-1'), null);
  const taken = await svc.takeLease('T-1');
  assert.ok(taken.ok, 'an unrenewed lease is taken over');
  await taken.release();
  fs.writeFileSync(lease, `${process.ppid}\n`);
  fs.utimesSync(lease, old.getTime() / 1000 - 2, old.getTime() / 1000 - 2);
  const waited = await svc.takeLease('T-1');
  assert.ok(waited.ok, 'one taken without a look before waits the grace out itself');
  await waited.release();

  // A window that crashed holding it.
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(lease, `${dead.stdout}\n`);
  const after = await svc.takeLease('T-1');
  assert.ok(after.ok, 'the lease of a process that is gone is taken over');
  await after.release();
});

test('store: an event recorded after its task was deleted does not bring the task back', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gone-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  const pipeline = { mode: 'full', stages: [{ agent: 'planner', output: 'plan', scope: 'task', approval: true }], reviewLoop: null };
  const config = { limits: { reviewRounds: 2, gateAttempts: 2 }, repos: {}, context: [], git: { mode: 'branch' } };
  const { taskId } = await svc.start({ input: 'hi', source: { kind: 'text', text: 'hi' }, auto: false, pipeline, config } as unknown as Parameters<TaskService['start']>[0]);
  await svc.remove(taskId);
  // What a run that ends after the delete records.
  await assert.rejects(() => svc.record(taskId, { type: 'agent_stopped', agent: 'planner', payload: { costUsd: 1 } } as unknown as Parameters<TaskService['record']>[1]), /is gone/);
  assert.ok(!fs.existsSync(svc.dir(taskId)));
  assert.deepEqual(await svc.list(), []);
});

test('store: a task moved away under a write (another window\'s Move) is not made again in .orch, and the host is told', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-moved-'));
  const gone: string[] = [];
  const svc = new TaskService({ layout: workspaceLayout(ws), onGone: (id) => void gone.push(id) });
  const pipeline = { mode: 'full', stages: [{ agent: 'planner', output: 'plan', scope: 'task', approval: true }], reviewLoop: null };
  const config = { limits: { reviewRounds: 2, gateAttempts: 2 }, repos: {}, context: [], git: { mode: 'branch' } };
  const { taskId } = await svc.start({ input: 'hi', source: { kind: 'text', text: 'hi' }, auto: false, pipeline, config } as unknown as Parameters<TaskService['start']>[0]);
  const elsewhere = path.join(ws, 'moved');
  // The folder leaves while this write holds the task's lock: the moment between the lock and the append.
  await assert.rejects(
    () =>
      svc.locked(taskId, async () => {
        fs.renameSync(svc.dir(taskId), elsewhere);
        return svc.append({ taskId, event: { type: 'agent_stopped', agent: 'planner', payload: {}, at: '' } as unknown as Parameters<TaskService['append']>[0]['event'] });
      }),
    (e: Error & { code?: string }) => e.code === 'state_moved'
  );
  assert.ok(!fs.existsSync(svc.dir(taskId)), 'no folder with one event left behind');
  // A diff opened on a task that moved does not make its folder either.
  await assert.rejects(() => svc.writeArtifact(taskId, 'diff.patch', 'x'), (e: Error & { code?: string }) => e.code === 'state_moved');
  assert.ok(!fs.existsSync(svc.dir(taskId)));
  assert.deepEqual(gone, [taskId, taskId], 'the host hears of each, to look again for where the tasks are');
});

test('store: a lease another engine of this process holds counts as elsewhere, so a task never runs twice here', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lease-'));
  const a = new TaskService({ layout: workspaceLayout(workspace) });
  const b = new TaskService({ layout: workspaceLayout(workspace) });
  fs.mkdirSync(a.dir('T-1'), { recursive: true });
  const held = await a.takeLease('T-1');
  assert.equal(held.ok, true);
  assert.deepEqual(await b.takeLease('T-1'), { ok: false, pid: process.pid });
  assert.equal(await b.runsElsewhere('T-1'), process.pid);
  assert.equal(await a.runsElsewhere('T-1'), null, 'not elsewhere for the one that holds it');
  if (held.ok) await held.release();
  const again = await b.takeLease('T-1');
  assert.equal(again.ok, true);
  if (again.ok) await again.release();
});

test('store: a lock held past its staleness and taken over is not removed by its first holder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lock-'));
  const lock = path.join(dir, '.lock');
  let release: () => void = () => {};
  const slow = withLock(lock, () => new Promise<string>((resolve) => (release = () => resolve('slow'))), { timeoutMs: 2000, staleMs: 60000 });
  await new Promise((r) => setTimeout(r, 30));
  // A holder that stays longer than another waiter's staleness is taken over.
  let second: () => void = () => {};
  const taken = new Promise<void>((resolve) => (second = resolve));
  let hold: () => void = () => {};
  const fast = withLock(lock, () => (second(), new Promise<string>((resolve) => (hold = () => resolve('fast')))), { timeoutMs: 2000, staleMs: 1 });
  await taken;
  const theirs = fs.readFileSync(lock, 'utf8');
  release();
  assert.equal(await slow, 'slow');
  assert.equal(fs.readFileSync(lock, 'utf8'), theirs, "the first holder's end leaves the lock that took it over");
  hold();
  assert.equal(await fast, 'fast');
  assert.ok(!fs.existsSync(lock), 'and that one goes with its own end');
});

test('store: a lock held longer than its staleness by a live holder is renewed, and the next waits for its end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lock-'));
  const lock = path.join(dir, '.lock');
  const order: string[] = [];
  // A move or a handoff: far longer than the lock's staleness.
  const long = withLock(lock, async () => {
    order.push('long starts');
    await new Promise((r) => setTimeout(r, 900));
    order.push('long ends');
  }, { timeoutMs: 5000, staleMs: 300 });
  await until(() => order.length > 0);
  await new Promise((r) => setTimeout(r, 400));
  // An answer, a stop: it waits, rather than take the lock as stale and write into a log already copied.
  await withLock(lock, async () => void order.push('write'), { timeoutMs: 5000, staleMs: 300 });
  await long;
  assert.deepEqual(order, ['long starts', 'long ends', 'write']);
  assert.ok(!fs.existsSync(lock));
});

test('store: a lock that cannot be read is waited out to the timeout, never spun on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lock-'));
  const lock = path.join(dir, '.lock');
  fs.mkdirSync(lock);
  const started = Date.now();
  await assert.rejects(withLock(lock, async () => 'never', { timeoutMs: 200 }), /timed out after 200ms/);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(fs.readdirSync(dir), ['.lock'], 'nothing it wrote is left');
});

test('store: a lock appears with its holder in it, never empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lock-'));
  const lock = path.join(dir, '.lock');
  const seen: string[] = [];
  // The file system's own threads take and let go meanwhile: gone between a look and a read is no lock to judge.
  const watcher = setInterval(() => {
    try {
      seen.push(fs.readFileSync(lock, 'utf8'));
    } catch {
      // not there
    }
  }, 0);
  for (let i = 0; i < 50; i++) await withLock(lock, async () => undefined);
  clearInterval(watcher);
  assert.ok(seen.every((t) => /^\d+ [0-9a-f]+\n$/.test(t)), JSON.stringify(seen.filter((t) => !/^\d+ /.test(t)).slice(0, 3)));
});

test('store: a task whose events left the cache reads them again, as they are', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cache-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  const ids: string[] = [];
  for (let i = 0; i < 45; i++) {
    const { taskId } = await svc.start({ taskId: `T-${i}`, input: 'x', source: { kind: 'text', text: 'x' }, auto: false, pipeline: { mode: 'auto', stages: [], reviewLoop: null }, config: { limits: { reviewRounds: 1, gateAttempts: 1 }, repos: {}, context: [], git: { mode: 'branch' } } });
    await svc.record(taskId, { type: 'note', message: `note of ${taskId}` });
    await svc.events(taskId);
    ids.push(taskId);
  }
  const held = [...svc.cache.values()].filter((e) => e.events).length;
  assert.ok(held <= 40, `events of at most 40 tasks stay in memory (${held})`);
  assert.equal(svc.cache.size, 45, 'every state stays');
  const first = await svc.events('T-0');
  assert.deepEqual(first.map((e) => e.type), ['task_created', 'note']);
  await svc.record('T-0', { type: 'note', message: 'again' });
  assert.deepEqual((await svc.events('T-0')).map((e) => e.seq), [1, 2, 3], 'an append after a read again numbers on');
});

test('store: a transcript read while an agent streams ends, with every line once and in order', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tr-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  let n = 0;
  const stream = setInterval(() => {
    for (let i = 0; i < 20; i++) svc.appendTranscript({ taskId: 'T-1', key: '0001-dev', item: { type: 'text', text: `line ${n++}` } });
  }, 1);
  await new Promise((r) => setTimeout(r, 30));
  const items = await svc.readTranscript({ taskId: 'T-1', key: '0001-dev', limit: 100000 });
  clearInterval(stream);
  const texts = items.map((i) => (i as { text: string }).text);
  assert.ok(texts.length > 0);
  assert.deepEqual(texts, Array.from({ length: texts.length }, (_, i) => `line ${i}`), 'no line lost, doubled or out of order');
  await svc.flushTranscripts();
});

const TASK: Parameters<TaskService['start']>[0] = { input: 'x', source: { kind: 'text', text: 'x' }, auto: false, pipeline: { mode: 'auto', stages: [], reviewLoop: null }, config: { limits: { reviewRounds: 1, gateAttempts: 1 }, repos: {}, context: [], git: { mode: 'branch' } } };

test('store: two descriptions made in one minute are two tasks, also when made at the same moment', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-same-'));
  const svc = new TaskService({ layout: workspaceLayout(ws), now: () => new Date('2026-03-04T05:06:07Z') });
  const made = await Promise.all([svc.start(TASK), svc.start(TASK), svc.start(TASK)]);
  assert.ok(made.every((m) => m.created), 'none of them was dropped as the first one again');
  assert.deepEqual(made.map((m) => m.taskId).sort(), ['T-20260304-0506', 'T-20260304-0506-2', 'T-20260304-0506-3']);
});

test('store: a corrupt line in the middle is skipped and said so, the rest is read, and the next event has a number of its own', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-skip-'));
  const logged: string[] = [];
  const svc = new TaskService({ layout: workspaceLayout(ws), log: (level, message) => void logged.push(`${level}: ${message}`) });
  const { taskId } = await svc.start(TASK);
  await svc.record(taskId, { type: 'note', message: 'a' });
  const file = path.join(svc.dir(taskId), 'events.ndjson');
  const [first, second] = fs.readFileSync(file, 'utf8').trim().split('\n');
  fs.writeFileSync(file, `${first}\n\n{"seq":2,"type":"no\n${second}\n`);
  const fresh = new TaskService({ layout: workspaceLayout(ws), log: (level, message) => void logged.push(`${level}: ${message}`) });
  assert.deepEqual((await fresh.events(taskId)).map((e) => e.seq), [1, 2]);
  assert.ok(logged.some((l) => l.includes('events.ndjson:3: not valid JSON, skipped')), `the line number is the line's own: ${logged.join('|')}`);
  const next = await fresh.record(taskId, { type: 'note', message: 'b' });
  assert.equal(next.seq, 3);
});

test('store: an event the rules no longer accept is skipped on replay and reported, not a corrupt task', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tight-'));
  const logged: string[] = [];
  const svc = new TaskService({ layout: workspaceLayout(ws), log: (level, message) => void logged.push(`${level}: ${message}`) });
  const { taskId } = await svc.start(TASK);
  const file = path.join(svc.dir(taskId), 'events.ndjson');
  // A step that was never started ends: what an older, looser engine may have let through.
  fs.appendFileSync(file, `${JSON.stringify({ seq: 2, type: 'stage_failed', agent: 'ghost', error: 'x', at: '2026-01-01T00:00:00.000Z' })}\n`);
  const fresh = new TaskService({ layout: workspaceLayout(ws), log: (level, message) => void logged.push(`${level}: ${message}`) });
  assert.equal((await fresh.state(taskId)).taskId, taskId);
  assert.ok(logged.some((l) => l.includes('stage_failed #2 no longer applies')), logged.join('|'));
});

test('store: a listener of the log that throws does not fail the append that was written', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-listener-'));
  const logged: string[] = [];
  const svc = new TaskService({
    layout: workspaceLayout(ws),
    onAppend: () => {
      throw new Error('listener broke');
    },
    log: (level, message) => void logged.push(`${level}: ${message}`),
  });
  const made = await svc.start(TASK);
  assert.ok(made.created);
  const note = await svc.record(made.taskId, { type: 'note', message: 'a' });
  assert.equal(note.seq, 2);
  assert.equal((await svc.events(made.taskId)).length, 2);
  assert.ok(logged.some((l) => l.includes('listener broke')));
});

test('store: events stay in the cache without copying the log for each one, and the state is still a new object', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-inplace-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  const { taskId } = await svc.start(TASK);
  const before = await svc.events(taskId);
  const state = await svc.state(taskId);
  await svc.record(taskId, { type: 'note', message: 'a' });
  const after = await svc.events(taskId);
  assert.equal(after, before, 'the same array, grown');
  assert.equal(after.length, 2);
  assert.notEqual(await svc.state(taskId), state, 'what is derived from a state is cached by it, so a new log has a new one');
});

test('store: a transcript write that fails for another reason than a deleted task is kept for the next try', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-retry-'));
  const logged: string[] = [];
  const svc = new TaskService({ layout: workspaceLayout(ws), log: (level, message) => void logged.push(`${level}: ${message}`) });
  const file = svc.transcriptFile('T-1', '0001-dev');
  fs.mkdirSync(file, { recursive: true }); // a directory where the file goes: the append fails with EISDIR
  svc.appendTranscript({ taskId: 'T-1', key: '0001-dev', item: { type: 'text', text: 'one' } });
  await svc.flushTranscripts();
  assert.ok(logged.some((l) => l.startsWith('warn: a transcript could not be written')), logged.join('|'));
  assert.equal(svc.queued.get(file)?.length, 1, 'the line is still queued');
  fs.rmSync(file, { recursive: true });
  svc.appendTranscript({ taskId: 'T-1', key: '0001-dev', item: { type: 'text', text: 'two' } });
  await svc.flushTranscripts();
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text), ['one', 'two']);
});

test("store: a lease released while a renewal is in flight is no loss, and a loss is told once however slow the file is", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lost2-'));
  const svc = new TaskService({ layout: workspaceLayout(ws), leaseRenewMs: 1 });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  let lost = 0;
  for (let i = 0; i < 20; i++) {
    const held = await svc.takeLease('T-1', () => void lost++);
    assert.ok(held.ok);
    await new Promise((r) => setTimeout(r, 3));
    if (held.ok) await held.release();
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(lost, 0, 'a released lease is never told as lost');
  const file = path.join(svc.dir('T-1'), 'run.lease');
  const held = await svc.takeLease('T-1', () => void lost++);
  assert.ok(held.ok);
  fs.writeFileSync(file, `${process.ppid} theirs\n`);
  await until(() => lost > 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lost, 1, 'told once, with a renewal every millisecond');
  if (held.ok) await held.release();
});

test("store: a run whose lease another process took over is told, and does not remove the new holder's", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lost-'));
  const svc = new TaskService({ layout: workspaceLayout(ws), leaseRenewMs: 20 });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  const file = path.join(svc.dir('T-1'), 'run.lease');
  let lost = 0;
  const held = await svc.takeLease('T-1', () => void lost++);
  assert.ok(held.ok);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(lost, 0, 'renewing its own lease is no loss');
  fs.writeFileSync(file, `${process.ppid} theirs\n`);
  await until(() => lost > 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(lost, 1, 'told once');
  if (held.ok) await held.release();
  assert.equal(fs.readFileSync(file, 'utf8'), `${process.ppid} theirs\n`, "the other holder's lease stays");
});

test("store: what another process appended to a task's log is read alone, on what was read before; a rewritten log is read whole", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-grown-'));
  const writer = new TaskService({ layout: workspaceLayout(ws) });
  const reader = new TaskService({ layout: workspaceLayout(ws) });
  const { taskId } = await writer.start(TASK);
  const file = writer.store(taskId).file;
  await writer.record(taskId, { type: 'note', message: 'one' });
  assert.equal((await reader.events(taskId)).length, 2);

  await writer.record(taskId, { type: 'note', message: 'two' });
  const readFile = t.mock.method(fs.promises, 'readFile');
  const readsOfLog = (): number => readFile.mock.calls.filter((c) => c.arguments[0] === file).length;
  // Half a line, as a write in progress leaves it: nothing of it yet, and all of it once it is whole.
  fs.appendFileSync(file, '{"seq":4,"type":"no');
  assert.deepEqual((await reader.events(taskId)).map((e) => e.seq), [1, 2, 3]);
  fs.appendFileSync(file, `te","message":"three","at":"${new Date().toISOString()}"}\n`);
  const state = await reader.state(taskId);
  assert.deepEqual((await reader.events(taskId)).map((e) => e.seq), [1, 2, 3, 4]);
  assert.equal(readsOfLog(), 0, 'the reader read only what was added');
  assert.deepEqual(state, await new TaskService({ layout: workspaceLayout(ws) }).state(taskId), 'and has the state a whole reading has');

  // Rewritten, longer than before: what was read no longer holds.
  const lines = fs.readFileSync(file, 'utf8').split('\n').slice(0, 2);
  fs.writeFileSync(file, `${lines.join('\n')}\n${JSON.stringify({ seq: 3, type: 'note', message: 'a much longer note than any before it, so that the log is longer than it was', at: new Date().toISOString() })}\n`);
  assert.deepEqual((await reader.events(taskId)).map((e) => (e.type === 'note' ? e.message : e.type)), ['task_created', 'one', 'a much longer note than any before it, so that the log is longer than it was']);
});

test('store: a transcript line that is no item of its type is left out; the rest read as written', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tr-bad-'));
  const svc = new TaskService({ layout: workspaceLayout(ws) });
  fs.mkdirSync(svc.dir('T-1'), { recursive: true });
  const good = [
    { type: 'prompt', text: 'Do it' },
    { type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'ls' }, t: 1 },
    { type: 'tool_result', id: 'u1', isError: false, text: 'a.ts' },
    { type: 'thinking' },
    { type: 'user', text: 'and this' },
    { type: 'gates', status: 'pass', attempt: 1, summary: 'ok' },
    { type: 'turn_end', ok: true, costUsd: 0.1, turns: 2 },
    { type: 'usage', model: 'claude-x', effort: null, ctxTokens: 10, tokens: 20, costUsd: 0.1 },
  ];
  const bad = ['5', 'null', '"text"', '[]', '{"type":"tool_use","name":"Bash"}', '{"type":"text","text":3}', '{"type":"gates","status":"maybe","attempt":1,"summary":"x"}', '{"type":"nope"}', '{"type":"text","text":"x","t":"now"}'];
  const lines = [JSON.stringify(good[0]), ...bad.slice(0, 5), ...good.slice(1).map((g) => JSON.stringify(g)), ...bad.slice(5), '{"type":"te'];
  const file = svc.transcriptFile('T-1', '0001-dev');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'));
  assert.deepEqual(await svc.readTranscript({ taskId: 'T-1', key: '0001-dev' }), good);
});
