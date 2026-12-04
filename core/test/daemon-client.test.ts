// One connection to a background engine: welcomed only with its token, calls answered by id, pushes passed on, and
// what still waits fails once the engine goes away.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { openConnection } from '../src/daemon/client';
import { frame, lineReader, parseToDaemon } from '../src/daemon/protocol';

/** An engine as far as the connection sees it: welcomes the right token, answers `status`, pushes a question, never answers `wait`. */
async function fakeEngine(token: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cl-'));
  const socket = path.join(dir, 's');
  const clients = new Set<net.Socket>();
  const server = net.createServer((c) => {
    clients.add(c);
    c.on(
      'data',
      lineReader(
        (line) => {
          const r = parseToDaemon(line);
          if (!r.ok) return;
          if (r.msg.type === 'hello') {
            if (r.msg.token !== token) return void c.destroy();
            c.write(frame({ type: 'welcome', pid: 4242, version: '1.0.0', protocol: 1 }));
            c.write(frame({ type: 'checkpoint', taskId: 'T-1' }));
            return;
          }
          if (r.msg.method === 'status') c.write(frame({ type: 'res', id: r.msg.id, ok: true, value: { running: ['T-1'] } }));
          if (r.msg.method === 'stop') c.write(frame({ type: 'res', id: r.msg.id, ok: false, error: { code: 'no_task', message: 'no T-9' } }));
        },
        () => c.destroy()
      )
    );
  });
  await new Promise<void>((r) => server.listen(socket, r));
  return { socket, kill: () => clients.forEach((c) => c.destroy()), close: () => new Promise((r) => server.close(r)) };
}

test('daemon client: welcomed with the token, answers by id, pushes passed on; a wrong token is refused; a gone engine fails what waits', { skip: process.platform === 'win32' && 'a named pipe' }, async () => {
  const engine = await fakeEngine('t0k');
  try {
    await assert.rejects(openConnection({ socket: engine.socket, token: 'wrong', client: 'cli' }), (e: Error & { code?: string }) => e.code === 'refused');
    await assert.rejects(openConnection({ socket: `${engine.socket}-none`, token: 't0k', client: 'cli' }), (e: Error & { code?: string }) => e.code === 'unreachable');

    const pushes: unknown[] = [];
    const conn = await openConnection({ socket: engine.socket, token: 't0k', client: 'cli', onPush: (m) => pushes.push(m) });
    assert.deepEqual([conn.pid, conn.version, conn.protocol], [4242, '1.0.0', 1]);
    assert.deepEqual(await conn.call('status', {}), { running: ['T-1'] });
    await assert.rejects(conn.call('stop', { taskId: 'T-9' }), (e: Error & { code?: string }) => e.code === 'no_task' && e.message === 'no T-9');
    assert.deepEqual(pushes, [{ type: 'checkpoint', taskId: 'T-1' }]);
    await assert.rejects(conn.call('wait', { taskId: 'T-1', until: ['done'], timeoutMs: null }, { timeoutMs: 50 }), (e: Error & { code?: string }) => e.code === 'no_answer');

    let closed = 0;
    conn.onClose(() => closed++);
    const waiting = conn.call('wait', { taskId: 'T-1', until: ['done'], timeoutMs: null }, { timeoutMs: null });
    engine.kill();
    await assert.rejects(waiting, (e: Error & { code?: string }) => e.code === 'closed');
    assert.equal(closed, 1);
    // Asked after it went: no answer will come, and nothing would end a wait with no timeout.
    const late = await Promise.race([
      conn.call('wait', { taskId: 'T-1', until: ['done'], timeoutMs: null }, { timeoutMs: null }).then(
        () => 'answered',
        (e: Error & { code?: string }) => e.code
      ),
      new Promise((r) => setTimeout(() => r('hangs'), 1000)),
    ]);
    assert.equal(late, 'closed', 'a call on a closed connection fails at once');
    conn.onClose(() => closed++);
    assert.equal(closed, 2, 'told at once that it is closed');
  } finally {
    await engine.close();
  }
});
