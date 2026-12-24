// The QR code of the phone's pairing link (qr.ts).
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { qrModules, qrPath } from '../src/qr';

const LINK = 'https://t.me/acme_claudestrator_bot?start=042917';

test('qr: a pairing link is the code a camera reads', () => {
  const rows = qrModules(LINK).map((row) => row.map(Number).join(''));
  assert.equal(rows.length, 33);
  assert.deepEqual(rows.slice(0, 7).map((r) => r.slice(0, 8)), ['11111110', '10000010', '10111010', '10111010', '10111010', '10000010', '11111110'], 'a finder in its corner');
  // The code of this link as macOS's Vision read it back: another digest is another drawing, to be scanned again.
  assert.equal(createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16), 'e80de4dac76ba6ce');
});

test('qr: the longest bot name fits, more than that is an error', () => {
  assert.equal(qrModules(`https://t.me/${'b'.repeat(32)}?start=999999`).length, 33);
  assert.throws(() => qrModules('x'.repeat(63)), /holds 62 bytes, not 63/);
});

test('qr: drawn with the light border a camera needs', () => {
  const { side, path } = qrPath(LINK);
  assert.equal(side, 41);
  assert.ok(path.startsWith('M4 4h1v1h-1z'));
  assert.ok(![...path.matchAll(/M(\d+) (\d+)/g)].some(([, x, y]) => Number(x) < 4 || Number(y) < 4 || Number(x) > 36 || Number(y) > 36));
});
