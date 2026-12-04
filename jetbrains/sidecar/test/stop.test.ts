import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { stopAgents } from '../src/stop';

test("the project closing stops every engine's agents, the retired ones' too, and the phone, with why", async () => {
  const asked: (string | undefined)[] = [];
  await stopAgents({ shutdown: async (reason) => void asked.push(reason) });
  assert.deepEqual(asked, ['the IDE closed the project']);
  await stopAgents(undefined);
});
