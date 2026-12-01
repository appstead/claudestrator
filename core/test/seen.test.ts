// Which finished tasks you have opened: new until you look, old tasks never new after an update, kept in the host's store.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { SeenTasks, memorySeen, parseSeen, type SeenData, type SeenStore } from '../src/seen';

/** A store that records what was written, starting from `value`. */
function recording(value?: unknown): SeenStore & { writes: SeenData[] } {
  const writes: SeenData[] = [];
  return { writes, get: () => (writes.length ? writes[writes.length - 1] : value), set: async (v) => void writes.push(v) };
}

const at = (minute: number): string => new Date(Date.UTC(2026, 10, 30, 10, minute)).toISOString();

test('seen: a task that finished after the store began is new until you see it as it is, and again once it changes', () => {
  const store = recording();
  const seen = new SeenTasks(store, () => new Date(at(0)));
  assert.deepEqual(store.writes, [{ since: at(0), tasks: {} }], 'a first start keeps when it began');
  assert.equal(seen.isNew('T-1', at(5)), true);
  let changed = 0;
  seen.onChange(() => changed++);
  seen.see('T-1', at(5));
  assert.equal(seen.isNew('T-1', at(5)), false);
  assert.equal(seen.isNew('T-1', at(9)), true, 'it changed since: a later result is new again');
  seen.see('T-1', at(5));
  seen.see('T-1', at(3));
  assert.equal(changed, 1, 'seeing it as it was, or older, writes nothing');
  assert.deepEqual(store.writes.at(-1), { since: at(0), tasks: { 'T-1': at(5) } });
});

test('seen: what finished before the store began is not new, so an update marks no old task', () => {
  const seen = new SeenTasks(recording({ since: at(30), tasks: {} }), () => new Date(at(59)));
  assert.equal(seen.isNew('OLD-1', at(10)), false);
  assert.equal(seen.isNew('NEW-1', at(31)), true);
});

test('seen: the store is read as untrusted data, and a broken one starts again from now', () => {
  assert.deepEqual(parseSeen({ since: at(1), tasks: { a: at(2), b: 3, c: null } }), { since: at(1), tasks: { a: at(2) } }, 'entries that are not times are dropped');
  for (const bad of [undefined, null, 'x', [], { since: 1, tasks: {} }, { since: at(1), tasks: [] }, { since: at(1) }]) assert.equal(parseSeen(bad), null, JSON.stringify(bad));
  const store = recording({ since: 5 });
  new SeenTasks(store, () => new Date(at(7)));
  assert.deepEqual(store.writes, [{ since: at(7), tasks: {} }]);
});

test('seen: it keeps the 500 tasks seen last, dropping the oldest first', () => {
  const store = recording({ since: at(0), tasks: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`T-${i}`, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()])) });
  const seen = new SeenTasks(store);
  seen.see('T-NEW', at(1));
  const kept = Object.keys(store.writes.at(-1)!.tasks);
  assert.equal(kept.length, 500);
  assert.ok(kept.includes('T-NEW') && !kept.includes('T-0') && kept.includes('T-1'));
});

test('seen: without a host it keeps nothing past the process', async () => {
  const store = memorySeen();
  assert.equal(store.get(), undefined);
  await store.set({ since: at(0), tasks: {} });
  assert.deepEqual(store.get(), { since: at(0), tasks: {} });
});
