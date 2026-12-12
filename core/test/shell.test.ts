// The shell parser the guard reads commands with: it splits, tokenizes and strips prefixes, and never throws or hangs on garbage.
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
  assert.deepEqual(splitPrefixes(['xargs', '-a', 'list', 'rm']), { env: [], argv: ['rm'], fed: true, fromFile: true, blind: null });
  assert.deepEqual(splitPrefixes(['xargs', '-I{}', 'rm', 'a/{}']).argv, ['rm', 'a/$INPUT']);
});

/** A small deterministic generator (mulberry32), so a failure can be replayed. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ['"', "'", '`', '$(', ')', '(', '{', '}', '$', '\\', '|', '||', '&', '&&', ';', '\n', '<', '>', '<<', '<<<', '<(', '>(', '#', ' ', '\t', '=', '*', '?', '[', ']', '~', '!', '$\'', '{a,b}', '{1..9}', '{{{{', 'xargs', 'rm', '-rf', 'git', 'push', 'FOO=1', 'for', 'do', 'done', 'EOF', '<<EOF', 'a', 'b', '/', '..', '\x00', 'é', '🤖'];

test('shell: random garbage is split, tokenized and stripped without throwing or hanging', () => {
  const next = random(20260101);
  const started = Date.now();
  for (let n = 0; n < 3000; n++) {
    const line = Array.from({ length: 1 + Math.floor(next() * 30) }, () => PIECES[Math.floor(next() * PIECES.length)]!).join(next() < 0.5 ? '' : ' ');
    try {
      tokenize(line);
    } catch (error) {
      // An unbalanced quote or a brace list that is too long is refused, with an error that says so.
      assert.ok(error instanceof Error, line);
    }
    for (const { text } of simpleCommands(line)) {
      const { words } = withoutRedirects(wordsOf(text));
      splitPrefixes(words);
      redirectTargets(text);
      unquoted(text);
    }
  }
  assert.ok(Date.now() - started < 20_000, 'it should not take long');
});

test('shell: a brace list that would explode becomes a word of unknown value, not the word as written', () => {
  const started = Date.now();
  assert.doesNotThrow(() => wordsOf(`echo ${'{a,b}'.repeat(40)}`));
  // The shell expands this to 8192 words, half of them /home/u: written out it would look like a name in the folder.
  assert.deepEqual(wordsOf(`rm -rf ${'{,}'.repeat(12)}{x,/home/u}`), ['rm', '-rf', '$TOO_MANY_BRACE_EXPANSIONS']);
  assert.deepEqual(wordsOf('echo {a,b}{c,d}'), ['echo', 'ac', 'ad', 'bc', 'bd'], 'a list within the limit is expanded as before');
  assert.doesNotThrow(() => simpleCommands('('.repeat(5000) + 'x' + ')'.repeat(5000)));
  assert.ok(Date.now() - started < 5_000);
});
