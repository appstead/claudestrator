// What an agent did, as its card lists it (page/transcript.ts): a line per tool call with what came of it, the call
// itself under it, and nothing of an agent's text run as markup.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import type { TranscriptItem } from '../src/wire';
import { pageViews } from './helpers/page-view';

interface Transcripts {
  itemsHtml(items: TranscriptItem[], cwd?: string): { html: string; open: Map<string, unknown> };
  nextHtml(item: TranscriptItem, cwd?: string): string;
}

const { window } = pageViews('transcript.js', { S: { overview: null }, shell: { md: (s: string) => `<p>${s}</p>`, money: (n: number) => `$${n}`, dur: (ms: number) => `${ms / 1000} s` } });
const page = window.transcripts as Transcripts;

const use = (name: string, input: unknown, id = 'u'): TranscriptItem => ({ type: 'tool_use', id, name, input }) as TranscriptItem;
const result = (text: string, isError = false, id = 'u'): TranscriptItem => ({ type: 'tool_result', id, text, isError }) as TranscriptItem;
const part = (html: string, cls: string) => html.match(new RegExp(`<span class="${cls}">([\\s\\S]*?)</span>(?=<span class="tool-state">|\\s*</button>)`))?.[1] ?? '';
const plain = (html: string) => html.replace(/<[^>]+>/g, '');

/** The line of one call that ended: its name on hover, what it was about, what came of it. */
function line(name: string, input: unknown, came: TranscriptItem | null = result('ok')) {
  const { html } = page.itemsHtml(came ? [use(name, input), came] : [use(name, input)], '/ws/api');
  return [html.match(/class="tool-head"[^>]*title="([^"]*)"/)?.[1], plain(part(html, 'tool-detail')), plain(part(html, 'tool-state'))];
}

test('transcript: each tool says what it was about and what came of it', () => {
  assert.deepEqual(line('Read', { file_path: '/ws/api/src/a.ts' }), ['Read', 'src/a.ts', ''], 'a file is named from the folder the agent works in');
  assert.deepEqual(line('Read', { file_path: '/home/me/lib/x/y.ts' }), ['Read', 'lib/x/y.ts', ''], 'elsewhere, by its last folders');
  assert.deepEqual(line('Read', { file_path: 'notes.md' }), ['Read', 'notes.md', '']);
  assert.deepEqual(line('Read', {}), ['Read', '', '']);
  assert.deepEqual(line('Edit', { file_path: '/ws/api/a.ts', old_string: 'one\ntwo\nthree', new_string: 'one\n2\n2.5\nthree' }), ['Edited', 'a.ts', '+2 −1'], 'the lines both share are not counted');
  assert.deepEqual(line('MultiEdit', { file_path: '/ws/api/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: '', new_string: 'x\ny' }] }), ['Edited', 'a.ts', '+3 −1']);
  assert.deepEqual(line('Write', { file_path: '/ws/api/new.ts', content: 'a\nb' }), ['Wrote', 'new.ts', '+2 −0']);
  assert.deepEqual(line('NotebookEdit', { notebook_path: '/ws/api/n.ipynb' }), ['Edited a notebook', 'n.ipynb', '']);
  assert.deepEqual(line('Bash', { command: 'npm test\necho done', description: 'Run the tests' }), ['Run the tests', 'npm test', 'passed']);
  assert.deepEqual(line('Bash', { command: 'false' }, result('', true)), ['Ran', 'false', 'failed']);
  assert.deepEqual(line('Edit', { file_path: '/ws/api/.env' }, result('no', true)), ['Edited', '.env', 'refused']);
  assert.deepEqual(line('WebFetch', { url: 'https://example.com/a' }), ['Read a page', 'https://example.com/a', '']);
  assert.deepEqual(line('WebSearch', { query: 'node 24' }), ['Searched the web', 'node 24', '']);
  assert.deepEqual(line('Task', { description: 'Find callers' }), ['Subagent', 'Find callers', '']);
  assert.deepEqual(line('Agent', {}), ['Subagent', 'Subagent', '']);
  assert.deepEqual(line('TodoWrite', { todos: [] }), ['Updated its to-do list', 'To-do list', '']);
  assert.deepEqual(line('StructuredOutput', {}), ['Handed over its report&#39;s data', 'Report', ''].map((s) => s.replace('&#39;', "'")));
  assert.deepEqual(line('mcp__jira__getIssue', { key: 'SHOP-1' }), ['mcp__jira__getIssue', 'mcp__jira__getIssue', '']);
});

test('transcript: a search counts what it found, as its tool says it or by its lines', () => {
  const found = (name: string, text: string) => line(name, { pattern: 'cap', path: '/ws/api/src' }, result(text))[2];
  assert.equal(found('Grep', 'Found 12 files\na.ts'), '12 found');
  assert.equal(found('Grep', 'No matches found'), '0 found');
  assert.equal(found('Glob', 'No files found'), '0 found');
  assert.equal(found('Glob', 'a.ts\nb.ts\n'), '2 found');
  assert.equal(line('Grep', { pattern: 'cap', path: '/ws/api/src' })[1], 'cap in src');
  assert.equal(line('Glob', { pattern: '**/*.ts' })[1], '**/*.ts');
});

test('transcript: a call waits until its result comes; a result whose call is not here stands alone', () => {
  const { html, open } = page.itemsHtml([use('Bash', { command: 'a' }, '1'), result('x', false, '1'), use('Bash', { command: 'b' }, '2')]);
  assert.deepEqual([...open.keys()], ['2']);
  assert.match(html, /t-ok" data-tool="1"/);
  assert.match(html, /t-pending" data-tool="2"[\s\S]*spinner/);
  assert.equal((html.match(/<pre class="code-pre muted">x</g) ?? []).length, 1, 'under its call only');
  assert.match(page.nextHtml(result('gone', true, '9')), /class="tool t-error open"[\s\S]*gone/);
});

test('transcript: the body of a call: an edit as a diff, a long file cut, the to-do list with where each is', () => {
  const body = (name: string, input: unknown) => page.nextHtml(use(name, input));
  const edit = body('Edit', { old_string: 'was', new_string: 'is' });
  assert.match(edit, /<div class="dl del">- was<\/div><div class="dl add">\+ is<\/div>/);
  assert.equal((body('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }).match(/class="diff"/g) ?? []).length, 2);
  const long = Array.from({ length: 63 }, (_, i) => `line ${i + 1}`).join('\n');
  assert.match(body('Edit', { old_string: '', new_string: long }), /\+ line 60<\/div><div class="dl muted">… 3 more lines/);
  const written = body('Write', { content: long });
  assert.match(written, /line 60\n…<\/pre>/);
  assert.doesNotMatch(written, /line 61/);
  assert.doesNotMatch(body('Write', { content: 'short' }), /…/);
  assert.match(body('Bash', { command: 'npm test\nnpm run lint' }), /\$ npm test\nnpm run lint/, 'the whole command');
  const todos = body('TodoWrite', { todos: [{ content: 'Read', status: 'completed' }, { activeForm: 'Writing', status: 'in_progress' }, { content: 'Test', status: '" onclick="x' }] });
  assert.match(todos, /class="tool open /, 'shown without a press');
  assert.match(todos, /todo completed"><i data-icon="check"><\/i>Read[\s\S]*todo in_progress"><span class="spinner xs"><\/span>Writing[\s\S]*todo pending"><span class="st-dot"><\/span>Test/);
  assert.doesNotMatch(todos, /onclick/, 'a status it does not know adds nothing to the element');
  assert.match(body('mcp__x__y', { a: 1 }), /&quot;a&quot;: 1/);
});

test('transcript: what was blocked, who wrote, the checks and the end of a turn', () => {
  const item = (i: unknown) => page.nextHtml(i as TranscriptItem);
  assert.match(item({ type: 'blocked', tool: 'Bash', reason: 'It pushes', input: { command: 'git push <x>' } }), /blocked Bash<\/b><div>It pushes<\/div><code class="cmd">\$ git push &lt;x&gt;</);
  assert.doesNotMatch(item({ type: 'blocked', tool: 'Write', reason: 'Outside', input: {} }), /class="cmd"/);
  assert.match(item({ type: 'user', from: 'orchestrator', text: 'Fix <this>' }), /bubble orchestrator[\s\S]*Fix &lt;this&gt;/);
  assert.match(item({ type: 'user', from: 'user', text: 'Hi' }), /bubble you[\s\S]*<p>Hi<\/p>/);
  assert.match(item({ type: 'text', text: 'Done' }), /bubble agent[\s\S]*<p>Done<\/p>/);
  assert.match(item({ type: 'prompt', text: 'Do <b>' }), /<details class="t-prompt">[\s\S]*Do &lt;b&gt;/);
  const checks = item({ type: 'gates', status: 'fail', attempt: 2, summary: '1 failed <x>', results: [{ gate: 'lint', status: 'pass', ms: 200 }, { gate: 'test', status: 'fail', ms: 4000 }, { gate: 'e2e', status: 'skipped' }] });
  assert.match(checks, /Checks failed<\/b><span class="muted small">attempt 2<[\s\S]*gate-chip on"[^>]*><i data-icon="check"><\/i>lint<\/span>[\s\S]*gate-chip bad"[^>]*><i data-icon="x"><\/i>test<span class="muted">4 s<[\s\S]*1 failed &lt;x&gt;/);
  assert.doesNotMatch(item({ type: 'gates', status: 'pass', attempt: 1, summary: 'ok' }), /log error/);
  assert.match(item({ type: 'turn_end', ok: true, costUsd: 2 }), /turn finished · \$2 so far/);
  assert.match(item({ type: 'turn_end', ok: false }), /turn failed · \$0 so far/);
  assert.equal(item({ type: 'text_delta', text: 'x' }), '', 'a piece of a message is not an item');
});
