// What listens for agents, sessions and the phone's page listens on the loopback alone: no other machine reaches it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import type * as http from 'http';
import { createRequire } from 'module';

import { HookServer } from '../src/hookserver';
import { BridgeServer } from '../src/bridge';
import type { BridgeOps } from '../src/bridge';
import { PageServer } from '../src/remote/server';

/** The address each http server made while the test runs listens on, once it does. */
function addresses(t: TestContext): () => string[] {
  // The module itself: the servers' modules read through to it.
  const real = createRequire(__filename)('http') as typeof http;
  const made: http.Server[] = [];
  const create = real.createServer as (...args: unknown[]) => http.Server;
  t.mock.method(real, 'createServer', (...args: unknown[]) => {
    const server = create.apply(real, args);
    made.push(server);
    return server;
  });
  return () => made.map((s) => {
    const a = s.address();
    return a && typeof a === 'object' ? a.address : String(a);
  });
}

test('loopback: the hook server, the bridge and the page server listen on 127.0.0.1 only', async (t) => {
  const listening = addresses(t);
  const hooks = new HookServer();
  const bridge = new BridgeServer({} as BridgeOps);
  const page = new PageServer({ files: { dir: __dirname, scripts: [] }, workspaces: () => [], botToken: '1:x', owner: async () => null, log: () => undefined });
  try {
    await hooks.listen();
    await bridge.listen();
    await page.listen();
    assert.deepEqual(listening(), ['127.0.0.1', '127.0.0.1', '127.0.0.1']);
  } finally {
    hooks.dispose();
    bridge.dispose();
    page.close();
  }
});
