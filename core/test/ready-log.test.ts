// A service's ready.log comes from a project's config: text, and a regular expression only when it is a cheap one.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { readyLineMatcher } from '../src/services';

test('services: ready.log is a substring, and a regular expression only when it is one that cannot take exponential time', () => {
  const plain = readyLineMatcher('listening on');
  assert.equal(plain('server listening on :3000'), true);
  assert.equal(plain('starting'), false);
  assert.equal(readyLineMatcher('ready in \\d+ms')('ready in 120ms'), true, 'a safe regular expression is one');
  assert.equal(readyLineMatcher('^ready$')('ready'), true);
  // A pattern that is not accepted as a regular expression still matches as text, and never throws.
  assert.equal(readyLineMatcher('(a+)+$')('(a+)+$ x'), true);
  assert.equal(readyLineMatcher('(')('wait ( for it'), true, 'an invalid one is text');
  assert.equal(readyLineMatcher('a'.repeat(300))('a'.repeat(300)), true, 'a long pattern is text, and matches as text');
});

test('services: ready.log patterns that would take exponential time on a line do not run as regular expressions', () => {
  const evil = `${'a'.repeat(60)}!`;
  const started = Date.now();
  for (const pattern of ['(a+)+$', '(a|aa)+$', '(a*)*b', '(.*a){20}', 'a.*a.*a.*a.*a.*a.*b', '(x+x+)+y']) {
    assert.equal(readyLineMatcher(pattern)(evil), false, pattern);
  }
  assert.ok(Date.now() - started < 1000, 'none of them ran');
  assert.equal(readyLineMatcher('ready')(`${'x'.repeat(100000)} ready`), false, 'a very long line is cut before it is tested');
});
