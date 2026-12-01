// The shell parser the guard reads commands with: it splits, tokenizes and strips prefixes.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { redirectTargets, simpleCommands, splitPrefixes, stripPrefixes, tokenize, unquoted, withoutRedirects, wordsOf } from '../src/shell';

test('shell: a command line is split into simple commands, with the pipes marked', () => {
  assert.deepEqual(simpleCommands('ls | xargs rm; echo "a | b" && cat x'), [
    { text: 'ls', and: false, piped: true },
    { text: 'xargs rm', and: false, piped: false },
    { text: 'echo "a | b"', and: false, piped: false },
    { text: 'cat x', and: true, piped: false },
  ]);
  assert.deepEqual(
    simpleCommands('a || b # c | d\ncat <<EOF\nx | y\nEOF').map((s) => s.text),
    ['a', 'b', 'cat <<EOF'],
  );
  assert.deepEqual(
    simpleCommands('echo $(date | wc) `id`').map((s) => s.text),
    ['date', 'wc', 'id', 'echo $SUBST $SUBST'],
  );
});

test('shell: words, redirections and what runs before the command', () => {
  assert.deepEqual(tokenize(`git commit -m 'a b' "c d" e\\ f $'g\\th'`), ['git', 'commit', '-m', 'a b', 'c d', 'e f', 'g\th']);
  assert.deepEqual(tokenize('rm {a,b}.txt'), ['rm', 'a.txt', 'b.txt']);
  assert.deepEqual(withoutRedirects(wordsOf('cat x 2>/dev/null > out <<< hi')), { words: ['cat', 'x'], herestring: 'hi' });
  assert.deepEqual(redirectTargets('echo x > a.txt 2>> b.txt'), ['a.txt', 'b.txt']);
  assert.equal(unquoted('echo "<<EOF"'), `echo ${' '.repeat(7)}`);
  assert.deepEqual(stripPrefixes(['FOO=1', 'timeout', '5', 'nice', '-n', '3', 'git', 'status']), ['git', 'status']);
  assert.deepEqual(splitPrefixes(['xargs', '-a', 'list', 'rm']), { env: [], argv: ['rm'], fed: true, fromFile: true });
  assert.deepEqual(splitPrefixes(['xargs', '-I{}', 'rm', 'a/{}']).argv, ['rm', 'a/$INPUT']);
});
