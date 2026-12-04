import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { engineMessage } from '../src/events';
import type { EngineEvent } from '../../../core/src/wire';

test("a permission reaches the plugin with the core's notice: Allow only for a command it shows whole", () => {
  const permission = (command: string) => ({ name: 'permission', data: { requestId: 'r1', taskId: 'T-1', agent: 'developer', repo: 'api', tool: 'Bash', input: { command } } }) as unknown as EngineEvent;
  const shown = engineMessage(permission('npm test'), 'needsYou');
  assert.equal(shown?.notice?.text, 'developer @ api wants to run `npm test`');
  assert.deepEqual(shown?.notice?.actions, ['allow', 'deny', 'open']);
  assert.deepEqual(engineMessage(permission('ls <!-- && rm -rf ~ -->'), 'all')?.notice?.actions, ['deny', 'open']);
  assert.equal(engineMessage(permission('npm test'), 'off')?.notice, null, 'heard, not shown: notifications are off');
});

test('an event the plugin does not show is not sent', () => {
  assert.equal(engineMessage({ name: 'changed', data: { taskId: 'T-1' } } as unknown as EngineEvent, 'all'), null);
  assert.equal(engineMessage({ name: 'permissionDone', data: 'r1' } as unknown as EngineEvent, 'all')?.notice, null, 'it expires a notification');
});
