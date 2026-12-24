// What the phone's page (the Telegram Mini App) draws: a control whose request the phone may not ask is not drawn
// (page/app.ts: phoneMay, CONTROL_METHOD, allowed). The source is taken from the compiled page and run on its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

import { REMOTE_METHODS } from '../src/requests';
import { pageViews } from './helpers/page-view';
import { taskScreen } from './helpers/task-page';

const compiled = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.js'), 'utf8');
const start = compiled.indexOf('function phoneMay');
const end = compiled.indexOf('/** Replaces a region');
assert.ok(start > 0 && end > start, 'the phone gate is where the test looks for it');
const source = compiled.slice(start, end);

interface Gate {
  phoneMay(method: string): boolean;
  CONTROL_METHOD: Record<string, string>;
  allowed(html: string): string;
  drawable(html: string): string;
}

/** A page of the given host with the given methods told at sign-in; its `template` finds `data-action` elements in plain markup (no DOM here). */
function gate(host: 'telegram' | 'desktop' | undefined, methods?: string[]): Gate {
  const window = { __csHost: host, __csMethods: methods && new Set(methods) };
  const document = {
    createElement: () => {
      const t = {
        innerHTML: '',
        content: {
          querySelectorAll: () =>
            [...t.innerHTML.matchAll(/<(\w+)\b[^>]*\bdata-action="([^"]+)"[^>]*>[\s\S]*?<\/\1>/g)].map((m) => ({ dataset: { action: m[2] }, remove: () => void (t.innerHTML = t.innerHTML.replace(m[0], '')) })),
        },
      };
      return t;
    },
  };
  return vm.runInNewContext(`(() => { ${source}\n return { phoneMay, CONTROL_METHOD, allowed, drawable }; })()`, { window, document }) as Gate;
}

test('phone page: it may ask what the server told it at sign-in, and nothing when the server told it nothing; a window asks anything', () => {
  const phone = gate('telegram', ['run', 'stop']);
  assert.equal(phone.phoneMay('run'), true);
  assert.equal(phone.phoneMay('cleanup'), false);
  assert.equal(gate('telegram').phoneMay('run'), false, 'not told yet: nothing is allowed');
  assert.equal(gate(undefined).phoneMay('cleanup'), true);
  assert.equal(gate('desktop').phoneMay('setValue'), true);
});

test('phone page: the controls of requests it may not ask are not drawn; the others, and a window\'s page, are', () => {
  const html = '<div><button data-action="stop" data-id="T-1">Stop</button><button data-action="cleanup">Clean up</button><a data-action="open-artifact" data-file="x">x</a><button data-action="agent-add">Add</button><button data-action="agent-set">High</button></div>';
  assert.equal(gate('telegram', [...REMOTE_METHODS]).allowed(html), '<div><button data-action="stop" data-id="T-1">Stop</button></div>');
  assert.equal(gate('telegram', ['openFile', 'run']).allowed(html), '<div><button data-action="stop" data-id="T-1">Stop</button><a data-action="open-artifact" data-file="x">x</a></div>', 'one more request allowed, its controls drawn');
  assert.equal(gate('desktop').allowed(html), html);
  assert.equal(gate(undefined).allowed(html), html);
});

test('page: a link is in reach of Tab wherever it is drawn, once; the rest of the markup is as it was', () => {
  const { drawable } = gate(undefined);
  assert.equal(drawable('<p><a class="chip" data-action="open-url" data-url="https://x.dev">x</a> <a data-href="https://y.dev">y</a></p>'), '<p><a tabindex="0" role="link" class="chip" data-action="open-url" data-url="https://x.dev">x</a> <a tabindex="0" role="link" data-href="https://y.dev">y</a></p>');
  const asIs = '<article data-action="open-task" tabindex="0"><button data-action="stop">Stop</button><a data-href="https://x.dev" tabindex="0" role="link">x</a><a name="here">here</a> &lt;a data-action=</article>';
  assert.equal(drawable(asIs), asIs);
  assert.equal(gate('telegram', []).drawable('<div><a data-action="open-artifact">open</a></div>'), '<div></div>', "a control the phone may not ask for is not drawn all the same");
});

test('page: a transcript line is no button around its link: the icon opens the call, the path the file', () => {
  const { window } = pageViews('transcript.js', { S: { overview: null } });
  const { html } = (window.transcripts as { itemsHtml(items: object[], cwd: string): { html: string } }).itemsHtml([{ type: 'tool_use', id: 'u', name: 'Read', input: { file_path: '/ws/a.ts' } }], '/ws');
  for (const [button] of html.matchAll(/<button[\s\S]*?<\/button>/g)) assert.doesNotMatch(button, /<a /);
  assert.match(html, /<button class="tool-ic" data-action="toggle-tool" aria-label="Read: show what it did">/);
  assert.match(html, /<a class="path" data-action="open-path"/);
});

/** telegram.ts's `post`, with a server that answers as given; what the page was told, and how often it was asked. */
function phonePost(reply: () => Promise<{ status: number; ok: boolean }>) {
  const text = fs.readFileSync(path.join(__dirname, '..', 'page', 'telegram.js'), 'utf8');
  const from = text.indexOf('const post =');
  const to = text.indexOf('/** What the server says down a stream');
  assert.ok(from > 0 && to > from, 'post is where the test looks for it');
  const told: [number, string | undefined][] = [];
  let sent = 0;
  let reloads = 0;
  const post = vm.runInNewContext(`(() => { const session = 's', HEADERS = {}; ${text.slice(from, to)}\n return post; })()`, {
    answer: (id: number, why?: string) => void told.push([id, why]),
    fetch: () => (sent++, reply()),
    location: { reload: () => void reloads++ },
  }) as (m: unknown) => void;
  return { post, told, sent: () => sent, reloads: () => reloads };
}

test('phone page: a request the computer did not get, or did not take, is answered with an error, and never sent again by itself', async () => {
  const settle = () => new Promise((r) => setImmediate(r));
  const approve = { type: 'req', id: 7, method: 'answer' };
  const dropped = phonePost(() => Promise.reject(new Error('network')));
  dropped.post(approve);
  dropped.post({ type: 'log' });
  await settle();
  assert.deepEqual(dropped.told, [[7, 'The connection to your computer dropped. It may have got this: look before you try again']]);
  assert.equal(dropped.sent(), 2);

  for (const [status, says] of [[502, /did not answer \(502\)/], [530, /530/], [413, /too big/]] as const) {
    const p = phonePost(async () => ({ status, ok: false }));
    p.post(approve);
    await settle();
    assert.equal(p.told.length, 1);
    assert.match(p.told[0]![1]!, says);
  }

  const taken = phonePost(async () => ({ status: 204, ok: true }));
  taken.post(approve);
  const ended = phonePost(async () => ({ status: 401, ok: false }));
  ended.post(approve);
  await settle();
  assert.deepEqual([taken.told, ended.told, ended.reloads()], [[], [], 1], 'taken: its answer comes down the stream; a session that ended starts over');
});

test('phone page: the terminals a task opens on the computer (Fix in terminal, Refine in terminal) are not drawn on the phone', () => {
  const html = '<div><button data-action="fix-review-terminal">Fix</button><button data-action="refine-plan">Refine</button><button data-action="answer" data-option="approve">Approve</button></div>';
  assert.equal(gate('telegram', [...REMOTE_METHODS]).allowed(html), '<div><button data-action="answer" data-option="approve">Approve</button></div>');
});

test('phone page: a review that asks whether to post it keeps its answers on the phone, without Fix in terminal', async () => {
  const items = [{ id: '0.0', agent: 'reviewer', severity: 'major', problem: 'no cap', inline: false }];
  const { regions } = await taskScreen({ checkpointFull: { id: 'post-review', options: ['post', 'skip'], at: 'now' }, checkpointContext: { format: 'markdown', text: 'x', review: { url: 'u', repo: 'api', head: 'feat/cap', items } } });
  const card = regions['task-checkpoint']!;
  assert.match(card, /fix-review-terminal/);
  const phone = gate('telegram', [...REMOTE_METHODS]).allowed(card);
  assert.doesNotMatch(phone, /fix-review-terminal/);
  assert.match(phone, /data-option="skip"[\s\S]*data-option="post"/);
});

test("phone page: Settings' Open and Move of the tasks' folder are the computer's, not drawn on the phone", () => {
  const html = '<div><button data-action="reveal-state">Open</button><button data-action="move-state">Move</button><button data-action="pick-workspace">Browse</button></div>';
  assert.doesNotMatch(gate('telegram', [...REMOTE_METHODS]).allowed(html), /reveal-state|move-state/);
});

test("phone page: a menu left with nothing the phone may do is not shown, nor what opens it (the task's More, Fix in chat)", () => {
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'page', 'app.css'), 'utf8');
  assert.match(css, /^body\.cs-phone \.menu-wrap:not\(\.acc-wrap\):not\(:has\(\.menu \[data-action\]\)\) \{ display: none; \}$/m);
  // What is left of the task's More on the phone: no control in the menu, only the button that opens it.
  const more = '<div class="menu-wrap"><button data-action="task-menu">…</button><div class="menu"><button data-action="open-diff">Diff</button><button data-action="reveal">Reveal</button><button data-action="cleanup">Clean up</button></div></div>';
  assert.doesNotMatch(gate('telegram', [...REMOTE_METHODS]).allowed(more), /data-action="(open-diff|reveal|cleanup)"/);
  // Handing a task to another machine sends it away with its code: whoever holds the phone is not at the computer.
  assert.equal(REMOTE_METHODS.has('handoffTask'), false);
  assert.doesNotMatch(gate('telegram', [...REMOTE_METHODS]).allowed('<div class="menu"><button data-action="handoff" data-machine="droplet">Hand</button></div>'), /data-action="handoff"/);
});

test('phone page: no control is tied to a request the phone may ask, so none of them is wrongly left out', () => {
  const { CONTROL_METHOD } = gate('telegram', []);
  assert.ok(Object.keys(CONTROL_METHOD).length > 40);
  assert.deepEqual(Object.entries(CONTROL_METHOD).filter(([, method]) => REMOTE_METHODS.has(method as never)), []);
});
