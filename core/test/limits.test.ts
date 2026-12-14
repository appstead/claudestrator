// What the engine does when the account's usage limit is used up, and when too many tasks would run at once.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { statuslineSnapshot } from '../src/env';
import * as view from '../src/view';
import { workspace, harness, waitFor } from './helpers/e2e';

test('limits: no agent starts while Claude Code reports the account limit as used up', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const resetsAt = Math.round(Date.now() / 1000) + 3600;
    h.engine.limits = { fiveHour: { pct: 100, resetsAt, status: 'rejected' }, sevenDay: { pct: 40, resetsAt: resetsAt + 86400, status: 'allowed' }, at: Date.now() };
    const { taskId } = await h.engine.start({ text: 'Do a thing' });
    h.engine.launch(taskId);
    const err = await waitFor(async () => h.engine.lastError(taskId));
    assert.equal(err.code, 'limit_reached');
    assert.match(err.message, /5-hour limit is used up until .*; resume the task then/);
    assert.ok(!fs.existsSync(path.join(h.state, 'calls.ndjson')), 'no Claude Code session was started');

    // Once the window has reset, the same task runs.
    h.engine.limits = { fiveHour: { pct: 100, resetsAt: Math.round(Date.now() / 1000) - 1, status: 'rejected' }, sevenDay: undefined, at: Date.now() };
    const s = await h.engine.run(taskId);
    assert.equal(s!.checkpoint!.id, 'approve-plan');
  } finally {
    h.hooks.dispose();
  }
});

test("limits: one account's used-up window does not hold back agents of another", async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const opts = (h.engine.runner as unknown as { opts: { env: () => NodeJS.ProcessEnv } }).opts;
    opts.env = () => ({ CLAUDE_CONFIG_DIR: '/accounts/work' });
    const resetsAt = Math.round(Date.now() / 1000) + 3600;
    h.engine.limits = { fiveHour: { pct: 100, resetsAt, status: 'rejected' }, sevenDay: undefined, at: Date.now() };
    // You switch to your other account in the header.
    opts.env = () => ({ CLAUDE_CONFIG_DIR: '/accounts/personal' });
    const limitsNow = () => h.engine.limits;
    assert.equal(limitsNow(), null);
    const { taskId } = await h.engine.start({ text: 'Do a thing' });
    const s = await h.engine.run(taskId);
    assert.equal(s!.checkpoint!.id, 'approve-plan', JSON.stringify(h.engine.lastError(taskId)));
    opts.env = () => ({ CLAUDE_CONFIG_DIR: '/accounts/work' });
    assert.equal(limitsNow()!.fiveHour!.status, 'rejected', 'the first account still waits for its reset');
  } finally {
    h.hooks.dispose();
  }
});

test('limits: limits.parallelTasks keeps one more task from starting', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: worktree }\nlimits: { parallelTasks: 1 }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    h.engine.running.add(a);
    await assert.rejects(h.engine.run(b), (e: Error & { code?: string }) => e.code === 'busy' && /limits\.parallelTasks \(1\)/.test(e.message));
    const held = (await view.detail(h.engine, b)).why;
    assert.equal(held[0]!.code, 'ready');
    assert.deepEqual(held.slice(1), [{ code: 'busy', text: `A Resume now would wait in the queue: ${a} is running, as many tasks as limits.parallelTasks (1) allows.` }], 'why it would not start, in the words the run refuses with');

    const resetsAt = Math.round(Date.now() / 1000) + 3600;
    h.engine.limits = { fiveHour: { pct: 100, resetsAt, status: 'rejected' }, sevenDay: undefined, at: Date.now() };
    assert.deepEqual((await view.detail(h.engine, b)).why.map((r) => r.code), ['ready', 'usage_limit', 'busy'], 'and the used-up window');
    h.engine.limits = null;
    h.engine.running.delete(a);
    assert.deepEqual((await view.detail(h.engine, b)).why.map((r) => r.code), ['ready'], 'with room again nothing holds it');
    const s = await h.engine.run(b);
    assert.equal(s!.checkpoint!.id, 'approve-plan', 'with room again it runs');
  } finally {
    h.hooks.dispose();
  }
});

test("limits: the status line's snapshots are looked for no more than every few seconds", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-acct-'));
  fs.mkdirSync(path.join(account, 'statusline'));
  const write = (pct: number): void => fs.writeFileSync(path.join(account, 'statusline', 's1.json'), JSON.stringify({ five_hour: { used_percentage: pct, resets_at: 1900000000 }, updated_at: 1800000000 }));
  write(10);
  const t = 1_000_000;
  assert.equal((await statuslineSnapshot(account, t))!.fiveHour!.pct, 10);
  write(55);
  assert.equal((await statuslineSnapshot(account, t + 1000))!.fiveHour!.pct, 10, 'a refresh a second later reads nothing');
  assert.equal((await statuslineSnapshot(account, t + 6000))!.fiveHour!.pct, 55, 'a few seconds later it looks again');
});

test('limits: two tasks started together in branch mode: one runs, the other waits for it, named', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const outcomes = await Promise.allSettled([h.engine.run(a), h.engine.run(b)]);
    const refused = outcomes.flatMap((o, i) => (o.status === 'rejected' ? [{ id: [a, b][i]!, error: o.reason as Error & { code?: string } }] : []));
    assert.equal(refused.length, 1, `one runs: ${JSON.stringify(refused.map((r) => r.error.message))}`);
    const ran = refused[0]!.id === a ? b : a;
    assert.equal(refused[0]!.error.code, 'busy');
    assert.match(refused[0]!.error.message, new RegExp(`^${ran} is running and branch mode shares your checkouts`), 'it names the one that runs');
  } finally {
    h.hooks.dispose();
  }
});

/** Starts `a` and `b` together, as two clicks do: the one held back is queued, with what holds it and its card then. */
async function launchTogether(h: Awaited<ReturnType<typeof harness>>, a: string, b: string) {
  const queued = new Map<string, { why: string; card: Promise<view.Card> }>();
  h.engine.on('changed', (id: string) => {
    const why = h.engine.queued(id);
    if (why && !queued.has(id)) queued.set(id, { why, card: h.engine.svc.state(id).then((state) => view.summary(h.engine, { taskId: id, state })) });
  });
  h.engine.launch(a);
  h.engine.launch(b);
  const held = await waitFor(() => [...queued.keys()][0]);
  return { held, ran: held === a ? b : a, why: queued.get(held)!.why, card: await queued.get(held)!.card };
}

test('limits: a task held back in branch mode waits in the queue, not failed, and starts by itself once the other ends', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const { held, ran, why, card } = await launchTogether(h, a, b);
    assert.equal(why, `${ran} is running and branch mode shares your checkouts`);
    assert.deepEqual([card.status.key, card.status.label, card.status.resumable, card.queued, card.error], ['queued', 'Queued', false, why, null], 'queued, not Run failed');
    const at = async (id: string) => !h.engine.isRunning(id) && (await h.engine.svc.state(id)).checkpoint?.id;
    assert.equal(await waitFor(() => at(ran)), 'approve-plan');
    assert.equal(await waitFor(() => at(held)), 'approve-plan', 'it ran by itself once the other waited for you');
    assert.equal(h.engine.queued(held), null);
    assert.equal(h.engine.lastError(held), null, 'it never failed');
  } finally {
    h.hooks.dispose();
  }
});

test('limits: a queued task that you stop leaves the queue, and does not start once the other ends', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const { held, ran } = await launchTogether(h, a, b);
    await h.engine.stop(held);
    assert.equal(h.engine.queued(held), null);
    assert.equal((await view.summary(h.engine, { taskId: held, state: await h.engine.svc.state(held) })).status.key, 'stopped');
    await waitFor(async () => !h.engine.isRunning(ran) && (await h.engine.svc.state(ran)).checkpoint?.id === 'approve-plan');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.engine.isRunning(held), false);
    const s = await h.engine.svc.state(held);
    assert.deepEqual([s.status, s.phase], ['stopped', 'intake'], 'it stays where you stopped it');
  } finally {
    h.hooks.dispose();
  }
});

test('limits: with limits.parallelTasks reached, one more task waits in the queue and runs once there is room', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: worktree }\nlimits: { parallelTasks: 1 }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const { held, ran, why } = await launchTogether(h, a, b);
    assert.equal(why, `${ran} is running, as many tasks as limits.parallelTasks (1) allows`);
    assert.equal(await waitFor(async () => !h.engine.isRunning(held) && (await h.engine.svc.state(held)).checkpoint?.id), 'approve-plan');
    assert.equal(h.engine.lastError(held), null);
  } finally {
    h.hooks.dispose();
  }
});

test("limits: a status line snapshot's fields of another type are not read; a usage that is no number is none", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-acct-odd-'));
  fs.mkdirSync(path.join(account, 'statusline'));
  const file = path.join(account, 'statusline', 's1.json');
  fs.writeFileSync(file, JSON.stringify({ five_hour: { used_percentage: 'lots', resets_at: 1 }, seven_day: { used_percentage: 40.4, resets_at: 'soon' }, updated_at: 'now', model: { id: 'x' }, effort: 3 }));
  const mtime = fs.statSync(file).mtimeMs;
  assert.deepEqual(await statuslineSnapshot(account, 1_000_000), { fiveHour: undefined, sevenDay: { pct: 40, resetsAt: undefined }, at: mtime, source: 'statusline' });
  fs.writeFileSync(file, JSON.stringify({ five_hour: 'full' }));
  assert.equal(await statuslineSnapshot(account, 1_010_000), null, 'nothing it can show');
});
