// The Atlassian REST client: a timeout on every request, retries that never post a comment twice.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { IntakeError, classifyInput, otherSite, runIntake } from '../src/intake';
import { AtlassianClient, AtlassianError, childIssues } from '../src/atlassian';
import { Engine, type EngineOptions } from '../src/engine';
import type { Source, TaskState } from '../src/types';
import { workspaceLayout } from '../src/state';

const AUTH = { site: 'acme.atlassian.net', email: 'dev@example.com', token: 't' };

/** A fetch that answers from a script, one entry per call: a status (with headers) or an error to throw. */
function scripted(steps: ({ status: number; headers?: Record<string, string>; body?: unknown } | Error)[]) {
  const calls: { url: string; method: string; signal: boolean }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), signal: init.signal instanceof AbortSignal });
    const step = steps.shift();
    if (!step) throw new Error('no more answers');
    if (step instanceof Error) throw step;
    return new Response(JSON.stringify(step.body ?? {}), { status: step.status, headers: step.headers ?? {} });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const named = (name: string, message = name): Error => Object.assign(new Error(message), { name });

test('atlassian: a GET is retried after a "try later" status, a network error or a timeout', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => void waits.push(ms);

  const busy = scripted([{ status: 503 }, named('TypeError', 'fetch failed'), { status: 200, body: { displayName: 'Dev', emailAddress: 'dev@example.com' } }]);
  const me = await new AtlassianClient(AUTH, { fetch: busy.fetch, sleep }).myself();
  assert.deepEqual(me, { name: 'Dev', email: 'dev@example.com' });
  assert.equal(busy.calls.length, 3);
  assert.ok(busy.calls.every((c) => c.signal), 'every request carries a timeout signal');
  assert.deepEqual(waits, [1000, 2000], 'backs off between attempts');

  const slow = scripted([named('TimeoutError'), named('TimeoutError'), named('TimeoutError')]);
  await assert.rejects(new AtlassianClient(AUTH, { fetch: slow.fetch, sleep, timeoutMs: 5000 }).myself(), /no answer in 5s/);
  assert.equal(slow.calls.length, 3, 'gives up after three attempts');

  const missing = scripted([{ status: 404 }]);
  await assert.rejects(new AtlassianClient(AUTH, { fetch: missing.fetch, sleep }).myself(), /404/);
  assert.equal(missing.calls.length, 1, 'a client error is not retried');
});

test('atlassian: a comment is posted again only when the server says it did not take it', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => void waits.push(ms);

  const limited = scripted([{ status: 429, headers: { 'retry-after': '2' } }, { status: 201, body: { id: '10001' } }]);
  assert.equal(await new AtlassianClient(AUTH, { fetch: limited.fetch, sleep }).addComment('PROJ-1', 'hi'), '10001');
  assert.equal(limited.calls.length, 2);
  assert.deepEqual(waits, [2000], 'waits as long as Retry-After says');

  const dropped = scripted([named('TypeError', 'socket hang up'), { status: 201, body: { id: 'twice' } }]);
  await assert.rejects(new AtlassianClient(AUTH, { fetch: dropped.fetch, sleep }).addComment('PROJ-1', 'hi'), /socket hang up/);
  assert.equal(dropped.calls.length, 1, 'a POST that may have arrived is not sent twice');

  const broken = scripted([{ status: 502 }, { status: 201, body: { id: 'twice' } }]);
  await assert.rejects(new AtlassianClient(AUTH, { fetch: broken.fetch, sleep }).addComment('PROJ-1', 'hi'), /502/);
  assert.equal(broken.calls.length, 1, 'a 502 may come after the comment was saved');
});

test("atlassian: a link to another site is not read or commented on with this site's token", async () => {
  const none = scripted([]);
  const client = new AtlassianClient(AUTH, { fetch: none.fetch, sleep: async () => {} });
  const elsewhere = classifyInput('https://clientb.atlassian.net/browse/PROJ-12') as Source;
  assert.equal(otherSite(elsewhere, client.site), 'clientb.atlassian.net');
  assert.equal(otherSite(classifyInput('https://ACME.atlassian.net/browse/PROJ-12'), client.site), null, 'the same site, any case');
  assert.equal(otherSite(classifyInput('PROJ-12'), client.site), null, 'a bare key is on the token\'s site');
  assert.equal(otherSite(classifyInput('https://clientb.atlassian.net/wiki/spaces/X/pages/123/Title'), client.site), 'clientb.atlassian.net');
  await assert.rejects(runIntake({ taskId: 'PROJ-12', source: elsewhere, opts: { atlassian: client } }), (e: IntakeError) => e.code === 'other_site' && /PROJ-12 is on clientb\.atlassian\.net/.test(e.message));
  assert.equal(none.calls.length, 0, "acme's PROJ-12 was never asked for");

  // The engine reads it through the account's Atlassian MCP server instead, and comments there too; without one it says why.
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-site-')));
  const engine = new Engine({ workspace: ws, layout: workspaceLayout(ws), home: ws, runner: {} as EngineOptions['runner'], hooks: {} as EngineOptions['hooks'], atlassian: () => client });
  const r = await engine.comment({ taskId: 'PROJ-12', source: elsewhere } as TaskState, 'Plan approved.');
  assert.ok(!r.ok && /PROJ-12 is on clientb\.atlassian\.net, and the API token is for acme\.atlassian\.net/.test(r.error ?? ''), r.error);
  assert.equal(none.calls.length, 0, 'no comment on the wrong issue');
});

test('atlassian: a ticket with a huge description or hundreds of comments is cut, and says so', async () => {
  const { capSpec } = await import('../src/intake');
  const spec = { id: 'T', source: { kind: 'text' as const, text: 'x' }, title: 'x', description: 'd'.repeat(100000), acceptanceCriteria: [], links: [], context: `${'old '.repeat(20000)}LATEST COMMENT` };
  const capped = capSpec(spec);
  assert.ok(capped.description.length < 41000 && /more characters of the description are left out/.test(capped.description));
  assert.ok(capped.context!.length < 21000 && capped.context!.endsWith('LATEST COMMENT'), 'the latest comments stay');
  assert.deepEqual(capSpec({ ...spec, description: 'short', context: 'short' }), { ...spec, description: 'short', context: 'short' });
});

test('atlassian: a refused token, a missing access or a misspelt site says what to do, never with the token', async () => {
  const secret = { site: 'acme.atlassian.net', email: 'dev@example.com', token: 'ATATT-secret-123' };
  const header = Buffer.from(`${secret.email}:${secret.token}`).toString('base64');
  const sleep = async (): Promise<void> => {};
  const failure = async (steps: Parameters<typeof scripted>[0], read: (c: AtlassianClient) => Promise<unknown>): Promise<Error> => {
    const { fetch } = scripted(steps);
    try {
      await read(new AtlassianClient(secret, { fetch, sleep }));
    } catch (e) {
      const message = (e as Error).message;
      assert.ok(!message.includes(secret.token) && !message.includes(header), `no token in "${message}"`);
      return e as Error;
    }
    throw new Error('it did not fail');
  };

  const expired = await failure([{ status: 401 }], (c) => c.myself());
  assert.match(expired.message, /^GET \/rest\/api\/3\/myself: 401: acme\.atlassian\.net refused the API token: .*Settings → Jira & Confluence$/);
  assert.equal((expired as AtlassianError).status, 401);
  // The intake tells a refused token from the rest, so the engine can read through the MCP server instead.
  const { fetch } = scripted([{ status: 401 }]);
  await assert.rejects(runIntake({ taskId: 'PROJ-1', source: { kind: 'jira', key: 'PROJ-1' }, opts: { atlassian: new AtlassianClient(secret, { fetch, sleep }) } }), (e: IntakeError) => e.code === 'atlassian_auth' && /API token/.test(e.message));

  assert.match((await failure([{ status: 403 }], (c) => c.issue('PROJ-1'))).message, /403: the API token's account has no access to this on acme\.atlassian\.net/);
  assert.match((await failure([{ status: 404 }], (c) => c.page('42'))).message, /404: there is no such issue or page on acme\.atlassian\.net, or the API token's account cannot see it/);

  // Node's fetch says "fetch failed"; the reason is in its cause.
  const cause = (code: string, message: string): Error => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });
  const misspelt = cause('ENOTFOUND', 'getaddrinfo ENOTFOUND acme.atlassian.net');
  const nowhere = await failure([misspelt, misspelt, misspelt], (c) => c.myself());
  assert.match(nowhere.message, /the connection to acme\.atlassian\.net failed: fetch failed \(getaddrinfo ENOTFOUND acme\.atlassian\.net\): is the site right\? \(Settings → Jira & Confluence\)/);
  assert.equal((nowhere as AtlassianError).status, null);
  const proxy = cause('UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'unable to verify the first certificate');
  assert.match((await failure([proxy, proxy, proxy], (c) => c.myself())).message, /fetch failed \(UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate\): its certificate is not trusted here/);
  // Every address refused: an AggregateError without a message of its own.
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([new Error('connect ECONNREFUSED 10.0.0.1:443')], ''), { code: 'ECONNREFUSED' }) });
  assert.match((await failure([refused, refused, refused], (c) => c.myself())).message, /fetch failed \(connect ECONNREFUSED 10\.0\.0\.1:443\)$/);
  // A library that put the credentials into its text does not get them into the message.
  const leaky = new TypeError(`invalid header Basic ${header}`);
  assert.match((await failure([leaky], (c) => c.addComment('PROJ-1', 'hi'))).message, /invalid header Basic \*\*\*/);
});

test("atlassian: a ticket's sub-tasks (an epic's child issues) come with it, by one search; a refused search only means none", async () => {
  const sleep = async (): Promise<void> => {};
  const issue = { key: 'PROJ-805', fields: { summary: 'RNG', description: 'Seeds.', issuetype: { name: 'Story' } } };
  const found = scripted([
    { status: 200, body: issue },
    {
      status: 200,
      body: {
        issues: [
          { key: 'PROJ-806', fields: { summary: '[BE] seeds', issuetype: { name: 'Sub-task' }, status: { statusCategory: { key: 'indeterminate' } } } },
          { key: 'PROJ-808', fields: { summary: 'Spike', issuetype: { name: 'Sub-task' }, status: { statusCategory: { key: 'done' } } } },
          { key: 'PROJ-806', fields: { summary: 'again' } },
        ],
      },
    },
  ]);
  const spec = await runIntake({ taskId: 'PROJ-805', source: { kind: 'jira', key: 'PROJ-805' }, opts: { atlassian: new AtlassianClient(AUTH, { fetch: found.fetch, sleep }) } });
  assert.equal(spec.issueType, 'Story');
  assert.deepEqual(spec.children, [
    { key: 'PROJ-806', summary: '[BE] seeds', type: 'Sub-task', done: false },
    { key: 'PROJ-808', summary: 'Spike', type: 'Sub-task', done: true },
  ]);
  assert.match(found.calls[0]!.url, /\/rest\/api\/3\/issue\/PROJ-805\?fields=.*issuetype/);
  assert.equal(found.calls[1]!.url, `https://${AUTH.site}/rest/api/3/search/jql?jql=${encodeURIComponent('parent = PROJ-805 ORDER BY key ASC')}&fields=summary,issuetype,status&maxResults=100`);

  const refused = scripted([{ status: 200, body: issue }, { status: 400, body: { errorMessages: ['no such field'] } }]);
  const plain = await runIntake({ taskId: 'PROJ-805', source: { kind: 'jira', key: 'PROJ-805' }, opts: { atlassian: new AtlassianClient(AUTH, { fetch: refused.fetch, sleep }) } });
  assert.equal(plain.title, 'PROJ-805 RNG');
  assert.deepEqual(plain.children, [], 'the ticket reads; it just does not split');
});

test('intake: child issues an agent hands back are narrowed: a Jira key each, once, done only when it says so', () => {
  assert.deepEqual(childIssues([{ key: 'proj-1 ', summary: ' A ', type: 'Story' }, { key: 'PROJ-1' }, { key: '../etc' }, 'PROJ-2', null, { key: 'PROJ-3', done: 'yes', summary: 7 }]), [
    { key: 'PROJ-1', summary: 'A', type: 'Story', done: false },
    { key: 'PROJ-3', summary: '', type: '', done: false },
  ]);
  assert.deepEqual(childIssues('PROJ-1'), []);
});

test('atlassian: a body that times out while it is read is retried like a request that did, and one that is not JSON says so', async () => {
  const sleep = async (): Promise<void> => undefined;
  let calls = 0;
  const stalls = (async () => {
    calls++;
    if (calls < 3) return { ok: true, status: 200, headers: new Headers(), json: async () => Promise.reject(named('TimeoutError')) } as unknown as Response;
    return new Response(JSON.stringify({ displayName: 'Dev', emailAddress: 'dev@example.com' }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  assert.deepEqual(await new AtlassianClient(AUTH, { fetch: stalls, sleep }).myself(), { name: 'Dev', email: 'dev@example.com' });
  assert.equal(calls, 3);

  calls = 0;
  const always = (async () => (calls++, { ok: true, status: 200, headers: new Headers(), json: async () => Promise.reject(named('TimeoutError')) }) as unknown as Response) as unknown as typeof globalThis.fetch;
  await assert.rejects(new AtlassianClient(AUTH, { fetch: always, sleep, timeoutMs: 5000 }).myself(), /no answer in 5s/);
  assert.equal(calls, 3, 'gives up after three attempts');

  const html = (async () => new Response('<html>', { status: 200 })) as unknown as typeof globalThis.fetch;
  await assert.rejects(new AtlassianClient(AUTH, { fetch: html, sleep }).myself(), /answered with something that is not JSON/);
});

test("atlassian: an epic's children are read page by page until the search says it is last", async () => {
  const issue = (n: number) => ({ key: `PROJ-${n}`, fields: { summary: `s${n}`, issuetype: { name: 'Story' }, status: { statusCategory: { key: 'new' } } } });
  const found = scripted([
    { status: 200, body: { issues: [issue(1), issue(2)], isLast: false, nextPageToken: 'tok 2' } },
    { status: 200, body: { issues: [issue(3)], isLast: true } },
  ]);
  const children = await new AtlassianClient(AUTH, { fetch: found.fetch }).children('PROJ-100');
  assert.deepEqual(children.map((c) => c.key), ['PROJ-1', 'PROJ-2', 'PROJ-3']);
  assert.equal(found.calls.length, 2);
  assert.match(found.calls[1]!.url, /&nextPageToken=tok%202$/, 'the second page is asked for with the first one\'s token');
  assert.doesNotMatch(found.calls[0]!.url, /nextPageToken/);
});

test('atlassian: an issue, its children and a page that come back oddly shaped read as what they have, never a TypeError', async () => {
  const sleep = async (): Promise<void> => undefined;
  const odd = scripted([
    {
      status: 200,
      body: {
        key: 'PROJ-1',
        fields: {
          summary: 7,
          description: { type: 'doc', content: [{ type: 'heading', attrs: { level: -1 }, content: [{ type: 'text', text: 'AC' }] }, { type: 'heading', attrs: { level: 1000 }, content: [{ type: 'text', text: 'Deep' }] }] },
          comment: { comments: 'none' },
          issuelinks: [null, { outwardIssue: { key: 5 } }, { type: { inward: 'is blocked by' }, inwardIssue: { key: 'PROJ-2', fields: { summary: 'First' } } }],
          issuetype: 'Story',
        },
      },
    },
  ]);
  const issue = await new AtlassianClient(AUTH, { fetch: odd.fetch, sleep }).issue('PROJ-1');
  assert.deepEqual(
    { ...issue, url: undefined },
    { key: 'PROJ-1', url: undefined, summary: '', issueType: '', description: '# AC\n\n###### Deep', comments: [], links: [{ key: 'PROJ-2', summary: 'First', relation: 'is blocked by', url: 'https://acme.atlassian.net/browse/PROJ-2' }] }
  );

  const nothing = scripted([{ status: 200, body: [] }]);
  await assert.rejects(new AtlassianClient(AUTH, { fetch: nothing.fetch, sleep }).issue('PROJ-1'), (e: Error) => e instanceof AtlassianError && /answered without the issue/.test(e.message));

  const kids = scripted([{ status: 200, body: { isLast: true, issues: [null, 'x', { key: 'PROJ-3', fields: { summary: 'Child', issuetype: { name: 'Sub-task' }, status: { statusCategory: { key: 'done' } } } }] } }]);
  assert.deepEqual(await new AtlassianClient(AUTH, { fetch: kids.fetch, sleep }).children('PROJ-1'), [{ key: 'PROJ-3', summary: 'Child', type: 'Sub-task', done: true }]);

  const page = scripted([{ status: 200, body: { title: ['x'], body: { storage: { value: 3 } } } }]);
  assert.deepEqual(await new AtlassianClient(AUTH, { fetch: page.fetch, sleep }).page('42'), { id: '42', title: '', url: 'https://acme.atlassian.net/wiki/pages/42', body: '' });
});
