// What is typed and not saved (page/app.ts: typed, dropTyped, patch), and the fields that keep it: the tokens of the
// Integrations page. The real thing, with the caret and the focus, is in vscode/test/ui.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { pageViews } from './helpers/page-view';

interface Field {
  value: string;
  defaultValue: string;
  dataset: { draft: string };
}

/** A region whose fields are the inputs of the markup it is given, as a browser makes them. */
class Region {
  fields: Field[] = [];
  set innerHTML(html: string) {
    this.fields = [...html.matchAll(/<input data-draft="([^"]*)" value="([^"]*)">/g)].map((m) => ({ value: m[2]!, defaultValue: m[2]!, dataset: { draft: m[1]! } }));
  }
  contains() {
    return false;
  }
}

function drafts() {
  const compiled = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.js'), 'utf8');
  const start = compiled.indexOf('const typed = new Map');
  const end = compiled.indexOf('const timers = new Map');
  assert.ok(start > 0 && end > start, 'patch is where the test looks for it');
  const region = new Region();
  const context = {
    region,
    $$: (sel: string) => (sel.includes('data-draft') ? region.fields.filter((f) => f.dataset.draft.startsWith(sel.match(/\^="(.*)"/)?.[1] ?? '')) : []),
    HTMLElement: class {},
    CSS: { escape: (s: string) => s },
    document: { activeElement: null },
  };
  return vm.runInNewContext(`(() => { let pressed = null; const held = new Map(), rendered = new WeakMap(), drawable = (h) => h, tick = () => {}; ${compiled.slice(start, end)}\n return { typed, dropTyped, region, draw: (html) => patch(region, html) }; })()`, context) as {
    typed: Map<string, string>;
    dropTyped(prefix: string): void;
    region: Region;
    draw(html: string): boolean;
  };
}

test('page: what is typed is in its field after the region is drawn anew, until it is dropped', () => {
  const { typed, dropTyped, region, draw } = drafts();
  const page = (said: string, email = 'me@acme.com') => `${said}<input data-draft="mcp:jira:email" value="${email}"><input data-draft="mcp:jira:token" value=""><input data-draft="why:1" value="">`;
  draw(page('Checking…'));
  typed.set('mcp:jira:token', 'abc');
  typed.set('why:1', 'not now');
  assert.equal(draw(page('Checked 1m ago')), true);
  assert.deepEqual(region.fields.map((f) => f.value), ['me@acme.com', 'abc', 'not now']);

  dropTyped('mcp:jira:');
  assert.deepEqual(region.fields.map((f) => f.value), ['me@acme.com', '', 'not now'], 'forgotten on screen too, and the other field is left alone');
  draw(page('Checked 2m ago', 'you@acme.com'));
  assert.deepEqual(region.fields.map((f) => f.value), ['you@acme.com', '', 'not now']);
});

test('integrations page: its fields keep what is typed by a name of their card; saving, folding or leaving forgets it', async () => {
  const dropped: string[] = [];
  const saved: { method: string; params: object }[] = [];
  const S = { overview: null, ui: { integrationsOpen: { atlassian: true, bitbucket: true } } };
  const field: Record<string, { value: string }> = { '#at-token': { value: ' secret ' }, '#at-site': { value: 'acme.atlassian.net' }, '#at-email': { value: 'me@acme.com' } };
  const { views, regions } = pageViews('config.js', {
    S,
    answers: {
      mcp: { servers: [], hidden: [], checking: false, checkedAt: null },
      settings: { atlassian: { site: '', email: '', hasToken: false, connected: false }, bitbucket: { email: '', hasToken: false, connected: false }, health: { checking: true } },
      config: { ok: false, layer: {}, errors: [] },
    },
    shell: {
      dropTyped: (prefix: string) => void dropped.push(prefix),
      save: async (args: (typeof saved)[number]) => (saved.push(args), true),
      ALL_EFFORTS: [],
      $: (sel: string) => field[sel] ?? { innerHTML: '' },
    },
    dom: { document: { body: {}, addEventListener() {} } },
  });
  const v = views.mcp as (typeof views)[string] & { leave(): void };
  await v.enter({ name: 'mcp' });
  const names = [...regions.mcp!.matchAll(/<input id="([\w-]+)" data-draft="([\w:]+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(names, [['at-site', 'mcp:atlassian:site'], ['at-email', 'mcp:atlassian:email'], ['at-token', 'mcp:atlassian:token'], ['bb-email', 'mcp:bitbucket:email'], ['bb-token', 'mcp:bitbucket:token']]);
  assert.doesNotMatch(regions.mcp!, /type="password"[^>]*value=/, 'a token is in no markup');

  await v.actions!['at-save']!({});
  assert.deepEqual(JSON.parse(JSON.stringify(saved[0])), { method: 'saveAtlassian', params: { site: 'acme.atlassian.net', email: 'me@acme.com', token: 'secret' } });
  assert.deepEqual(dropped.splice(0), ['mcp:atlassian:']);
  v.actions!['integ-fold']!({ dataset: { key: 'bitbucket' } });
  v.leave();
  assert.deepEqual(dropped, ['mcp:bitbucket:', 'mcp:']);
});
