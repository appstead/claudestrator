// Which engine event makes a sound at each level of the sound setting: off unless asked, a question before a result.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { soundFor, soundLevel } from '../src/sounds';
import { validateSetting } from '../src/protocol';
import type { EngineEvent } from '../src/wire';

const checkpoint = { name: 'checkpoint', data: { taskId: 'T-1', checkpoint: { id: 'approve-plan', options: [], at: 'now' }, title: 'x' } } as unknown as EngineEvent;
const permission = { name: 'permission', data: { requestId: 'r', taskId: 'T-1' } } as unknown as EngineEvent;
const finished = { name: 'finished', data: { taskId: 'T-1', state: {} } } as unknown as EngineEvent;
const failed: EngineEvent = { name: 'log', data: { level: 'error', message: 'the run failed', taskId: 'T-1' } };
const quiet: EngineEvent[] = [
  { name: 'log', data: { level: 'error', message: 'the guard could not start' } },
  { name: 'log', data: { level: 'warn', message: 'a slow check', taskId: 'T-1' } },
  { name: 'changed', data: 'T-1' },
  { name: 'live', data: { taskId: 'T-1', live: null } },
  { name: 'permissionDone', data: 'r' },
];

test('sounds: off makes none; needsYou only a question or a failed task; all a finished task too', () => {
  for (const e of [checkpoint, permission, finished, failed, ...quiet]) assert.equal(soundFor(e, 'off'), null, e.name);
  assert.deepEqual([checkpoint, permission, failed, finished].map((e) => soundFor(e, 'needsYou')), ['needsYou', 'needsYou', 'needsYou', null]);
  assert.deepEqual([checkpoint, permission, failed, finished].map((e) => soundFor(e, 'all')), ['needsYou', 'needsYou', 'needsYou', 'done']);
  for (const e of quiet) assert.equal(soundFor(e, 'all'), null, `${e.name}: no sound, not a task's failure`);
});

test('sounds: the setting is one of its levels; anything else, or nothing, is off', () => {
  assert.deepEqual(['needsYou', 'all', 'off', undefined, 'loud', 1].map(soundLevel), ['needsYou', 'all', 'off', 'off', 'off', 'off']);
  assert.deepEqual(validateSetting('sound', 'all'), []);
  assert.equal(validateSetting('sound', 'loud').length, 1, 'the page cannot write another value');
});
