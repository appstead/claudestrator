// The dashboard on the phone (Telegram Mini App): who may sign in, what the page server serves and lets through, and
// the tunnel that gives it an https address.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { checkInitData, signInitData } from '../src/remote/initdata';
import { PageServer } from '../src/remote/server';
import { REMOTE_METHODS } from '../src/requests';
import type { PageOpener, Workspace, WorkspaceProvider } from '../src/remote/hub';
import { TUNNELS, Tunnel, serverTunnel, tunnelKind, type TunnelKind, type TunnelProcess } from '../src/remote/tunnel';
import { TelegramRemote } from '../src/remote/remote';
import { validateSetting } from '../src/protocol';
import { TelegramBot, type BotOps } from '../src/remote/bot';
import type { TelegramApi } from '../src/remote/telegram';
import type { Route } from '../src/wire';
import { socketHome } from './fixtures/socket-home';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
const NOW = 1_800_000_000_000;
let launches = 0;

/** `initData` as Telegram would sign it for this bot. */
function launch({ userId = 42, authDate = NOW / 1000, token = TOKEN, extra = {} }: { userId?: number; authDate?: number; token?: string; extra?: Record<string, string> } = {}): string {
  const fields = new Map<string, string>([['auth_date', String(authDate)], ['query_id', `AAH${++launches}`], ['user', JSON.stringify({ id: userId, first_name: 'Ada' })], ...Object.entries(extra)]);
  fields.set('hash', signInitData(fields, token));
  return new URLSearchParams([...fields]).toString();
}

test('mini app: a launch Telegram signed for this bot names its person; anything else names no one', () => {
  const ok = checkInitData({ initData: launch(), botToken: TOKEN, now: NOW });
  assert.deepEqual({ ...ok, hash: undefined }, { userId: 42, authDate: NOW / 1000, hash: undefined });
  assert.match(ok!.hash, /^[0-9a-f]{64}$/);
  assert.equal(checkInitData({ initData: launch({ token: '987654321:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0' }), botToken: TOKEN, now: NOW }), null, 'signed for another bot');
  assert.equal(checkInitData({ initData: launch().replace('%22id%22%3A42', '%22id%22%3A7'), botToken: TOKEN, now: NOW }), null, 'someone else’s id, not signed');
  assert.equal(checkInitData({ initData: launch({ authDate: NOW / 1000 - 2 * 86400 }), botToken: TOKEN, now: NOW }), null, 'two days old');
  assert.equal(checkInitData({ initData: launch({ authDate: NOW / 1000 - 16 * 60 }), botToken: TOKEN, now: NOW }), null, 'a quarter of an hour old');
  assert.ok(checkInitData({ initData: launch({ authDate: NOW / 1000 - 14 * 60 }), botToken: TOKEN, now: NOW }), 'fourteen minutes old');
  assert.equal(checkInitData({ initData: launch({ authDate: NOW / 1000 + 3600 }), botToken: TOKEN, now: NOW }), null, 'from the future');
  assert.equal(checkInitData({ initData: `${launch()}&user=x`, botToken: TOKEN, now: NOW }), null, 'a field twice');
  assert.equal(checkInitData({ initData: `${launch()}&auth_date=${NOW / 1000}`, botToken: TOKEN, now: NOW }), null, 'a field twice, the same both times');
  assert.ok(checkInitData({ initData: launch({ extra: { pad: 'x'.repeat(7500) } }), botToken: TOKEN, now: NOW }), 'long, under the limit');
  assert.equal(checkInitData({ initData: launch({ extra: { pad: 'x'.repeat(8200) } }), botToken: TOKEN, now: NOW }), null, 'signed, but longer than any launch');
  assert.equal(checkInitData({ initData: '', botToken: TOKEN, now: NOW }), null);
  assert.equal(checkInitData({ initData: 'hash=zz', botToken: TOKEN, now: NOW }), null);
});

interface Opened {
  ws: string;
  route: Route | null;
  asked: unknown[];
  post: (msg: unknown) => void;
  visible: () => boolean;
  shown: number;
  disposed: boolean;
}

/** A folder whose page sessions record what they are asked, and let the test post to them. */
function folder(ws: Workspace, opened: Opened[]): WorkspaceProvider {
  const page: PageOpener = ({ post, visible, route }) => {
    const s: Opened = { ws: ws.id, route, asked: [], post, visible, shown: 0, disposed: false };
    opened.push(s);
    return { onMessage: (m) => void s.asked.push(m), shown: () => void s.shown++, dispose: () => void (s.disposed = true) };
  };
  return { workspace: ws, engine: { ops: {} as BotOps, permissionReply: () => false }, page };
}
const SHOP = { id: 'aaaaaaaaaaaa', name: 'shop' };
const BLOG = { id: 'bbbbbbbbbbbb', name: 'blog' };

/** The built page, and the folders open: shop and blog. */
async function endpoint() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-page-'));
  for (const name of ['app.js', 'task.js', 'telegram.js', 'app.css']) await fs.writeFile(path.join(dir, name), `/* ${name} */`);
  await fs.writeFile(path.join(dir, 'secret.txt'), 'no');
  const opened: Opened[] = [];
  const folders = [folder(SHOP, opened), folder(BLOG, opened)];
  return { files: { dir, scripts: ['app.js', 'task.js'] }, folders, opened };
}

async function served(owner: number | null = 42) {
  const { files, folders, opened } = await endpoint();
  const logs: string[] = [];
  const clock = { now: NOW };
  const pairing = { owner };
  const server = new PageServer({ files, workspaces: () => folders, botToken: TOKEN, owner: async () => pairing.owner, now: () => clock.now, log: (_l, m) => logs.push(m) });
  const base = `http://127.0.0.1:${await server.listen()}`;
  const auth = ({ initData, task, workspace, session }: { initData: string; task?: string; workspace?: string; session?: string }) => fetch(`${base}/auth`, { method: 'POST', body: JSON.stringify({ initData, ...(session && { session }), ...(task && { task }), ...(workspace && { workspace }) }) });
  const rpc = (session: string, msg: unknown) => fetch(`${base}/rpc`, { method: 'POST', headers: { 'x-cs-session': session }, body: JSON.stringify(msg) });
  return { server, base, opened, folders, logs, auth, rpc, clock, pairing };
}

interface EventsArgs {
  base: string;
  token: string;
  n: number;
}

/** The first `n` events of the stream of a session. */
async function events({ base, token, n }: EventsArgs): Promise<unknown[]> {
  const res = await fetch(`${base}/events`, { headers: { 'x-cs-session': token } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const got: unknown[] = [];
  let text = '';
  while (got.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
    let at: number;
    while ((at = text.indexOf('\n\n')) >= 0) {
      const block = text.slice(0, at);
      text = text.slice(at + 2);
      const data = block.split('\n').find((l) => l.startsWith('data: '));
      if (data) got.push(JSON.parse(data.slice(6)));
    }
  }
  await reader.cancel();
  return got;
}

test('mini app: the shell loads Telegram’s script, the shim, then the page’s in order; only the page’s files are served', async () => {
  const t = await served();
  try {
    const res = await fetch(`${t.base}/`);
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self' https:\/\/telegram\.org/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /font-src data:/, 'the font is in the stylesheet');
    const order = ['telegram-web-app.js', '/page/aaaaaaaaaaaa/telegram.js', '/page/aaaaaaaaaaaa/app.js', '/page/aaaaaaaaaaaa/task.js'].map((s) => html.indexOf(s));
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'Telegram’s, the shim, then the page’s');
    assert.ok(order.every((i) => i > 0));

    assert.equal(await (await fetch(`${t.base}/page/app.js`)).text(), '/* app.js */');
    assert.equal((await fetch(`${t.base}/page/secret.txt`)).status, 404, 'a file of the folder that is no page file');
    for (const p of ['..%2Fsecret.txt', 'aaaaaaaaaaaa/secret.txt', 'aaaaaaaaaaaa/..%2Fsecret.txt', 'x/aaaaaaaaaaaa/app.js']) assert.equal((await fetch(`${t.base}/page/${p}`)).status, 404, p);
    assert.equal((await fetch(`${t.base}/nothing`)).status, 404);
  } finally {
    t.server.close();
  }
});

test('mini app: only the paired person signs in, and gets a session of their own', async () => {
  const t = await served();
  try {
    assert.equal((await t.auth({ initData: launch({ userId: 7 }) })).status, 403, 'someone else');
    assert.match(t.logs.join('\n'), /Telegram user 7 tried to open it/);
    assert.equal((await t.auth({ initData: 'user=%7B%22id%22%3A42%7D' })).status, 403, 'not signed');
    assert.equal(t.server.sessions, 0);

    const res = await t.auth({ initData: launch(), task: 'T-1' });
    assert.equal(res.status, 200);
    const { token, methods } = (await res.json()) as { token: string; methods: string[] };
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.deepEqual(methods.sort(), [...REMOTE_METHODS].sort(), 'the page is told what it may ask, from the same set the server enforces');
    assert.equal(t.server.sessions, 1);
    assert.deepEqual(t.opened[0]!.route, { name: 'task', taskId: 'T-1' }, 'opened from a task’s button, it starts there');
    assert.equal((await t.auth({ initData: launch(), task: '../x' })).status, 200);
    assert.equal(t.opened[1]!.route, null, 'not a task id: the start');
  } finally {
    t.server.close();
  }
  const unpaired = await served(null);
  try {
    assert.equal((await unpaired.auth({ initData: launch() })).status, 403, 'paired with no one: no one signs in');
  } finally {
    unpaired.server.close();
  }
});

test('mini app: a session asks only what the phone may; the answers come down its stream', async () => {
  const t = await served();
  try {
    assert.equal((await t.rpc('nope', { type: 'req', id: 1, method: 'overview' })).status, 401);
    const { token } = (await (await t.auth({ initData: launch() })).json()) as { token: string };
    const s = t.opened[0]!;
    assert.equal((await t.rpc(token, { type: 'req', id: 1, method: 'overview' })).status, 204);
    assert.equal((await t.rpc(token, { type: 'req', id: 2, method: 'openFile', params: { file: '/etc/passwd' } })).status, 204);
    assert.equal((await t.rpc(token, { type: 'req', id: 3, method: 'revealTask', params: { taskId: 'T-1' } })).status, 204);
    await t.rpc(token, 'junk');
    assert.deepEqual(s.asked, [{ type: 'req', id: 1, method: 'overview' }], 'only the allowed request reaches the session');

    // Told while no stream listened: kept, and sent when one does. The page is in view once it listens.
    assert.equal(s.visible(), false);
    s.post({ type: 'res', id: 1, ok: true, data: 'cards' });
    const got = await events({ base: t.base, token, n: 3 });
    assert.deepEqual(got, [
      { type: 'res', id: 2, ok: false, error: 'Not from the phone: do this at the computer' },
      { type: 'res', id: 3, ok: false, error: 'Not from the phone: do this at the computer' },
      { type: 'res', id: 1, ok: true, data: 'cards' },
    ]);
    assert.equal(s.shown, 1);
    assert.equal((await fetch(`${t.base}/events`, { headers: { 'x-cs-session': 'nope' } })).status, 401);
    assert.equal((await fetch(`${t.base}/events?s=${token}`)).status, 401, 'a token in the address is no session');
  } finally {
    t.server.close();
  }
  assert.equal(t.opened[0]!.disposed, true, 'closing ends the sessions');
});

test('mini app: the phone may not write config or approve services: the set is pinned, and the server refuses the rest', async () => {
  assert.deepEqual([...REMOTE_METHODS].sort(), [
    'answer', 'boot', 'checkAwake', 'config', 'configSnapshots', 'deleteTask', 'detect', 'editPipeline', 'fileDiff', 'health', 'message', 'offerTask', 'overview', 'permission', 'pluginStates', 'postReport',
    'preview', 'previewScenario', 'repoStarts', 'retryComment', 'run', 'setAccount', 'setAwake', 'settings', 'skills', 'start', 'startBranches', 'stop', 'task', 'transcript', 'useWorktree', 'view',
  ]);
  const t = await served();
  try {
    const { token } = (await (await t.auth({ initData: launch() })).json()) as { token: string };
    const refused = ['setValue', 'updateAgent', 'saveScenario', 'saveGroup', 'saveInstruction', 'setScenario', 'setPipeline', 'restoreScenario', 'approveServices', 'cleanup', 'handoffTask', 'machineTake', 'saveRepo', 'runGates'];
    for (const [i, method] of refused.entries()) assert.equal((await t.rpc(token, { type: 'req', id: i + 1, method, params: { keyPath: ['policy', 'sandbox'], value: false } })).status, 204);
    assert.deepEqual(t.opened[0]!.asked, [], 'none of them reaches the session');
  } finally {
    t.server.close();
  }
});

test('mini app: a task is deleted from the phone only with the yes its dialog got', async () => {
  const t = await served();
  try {
    const { token } = (await (await t.auth({ initData: launch() })).json()) as { token: string };
    await t.rpc(token, { type: 'req', id: 1, method: 'deleteTask', params: { taskId: 'T-1' } });
    await t.rpc(token, { type: 'req', id: 2, method: 'deleteTask', params: { taskId: 'T-1', confirmed: 'yes' } });
    await t.rpc(token, { type: 'req', id: 3, method: 'deleteTask', params: { taskId: 'T-1', confirmed: true } });
    assert.deepEqual(t.opened[0]!.asked.map((m) => (m as { id: number }).id), [3]);
    assert.deepEqual(await events({ base: t.base, token, n: 2 }), [
      { type: 'res', id: 1, ok: false, error: 'Deleting a task cannot be undone: confirm it first' },
      { type: 'res', id: 2, ok: false, error: 'Deleting a task cannot be undone: confirm it first' },
    ]);
  } finally {
    t.server.close();
  }
});

interface AnswerArgs {
  id: number;
  option: string;
  extra?: Record<string, unknown> | undefined;
}

test('mini app: an answer that sends something out goes only with the person’s yes, which the page says it got', async () => {
  const t = await served();
  try {
    const res = await t.auth({ initData: launch() });
    const { token, publishing } = (await res.json()) as { token: string; publishing: Record<string, string[]> };
    assert.deepEqual(publishing['confirm-push'], ['push', 'push-comment'], 'the page is told which answers to ask about');
    const answer = ({ id, option, extra = {} }: AnswerArgs) => t.rpc(token, { type: 'req', id, method: 'answer', params: { taskId: 'T-1', checkpointId: 'confirm-push', option, at: 'A', ...extra } });
    await answer({ id: 1, option: 'push' });
    await answer({ id: 2, option: 'push', extra: { confirmed: 'yes' } });
    await answer({ id: 3, option: 'local' });
    await answer({ id: 4, option: 'push', extra: { confirmed: true } });
    assert.deepEqual(t.opened[0]!.asked.map((m) => (m as { id: number }).id), [3, 4], 'the answer that keeps things here, and the confirmed one');
    assert.deepEqual(await events({ base: t.base, token, n: 2 }), [
      { type: 'res', id: 1, ok: false, error: 'push sends this out: confirm it first' },
      { type: 'res', id: 2, ok: false, error: 'push sends this out: confirm it first' },
    ]);
  } finally {
    t.server.close();
  }
});

interface AskArgs {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

test('mini app: a report or a comment posted on the Jira issue goes only with the person’s yes', async () => {
  const t = await served();
  try {
    const { token } = (await (await t.auth({ initData: launch() })).json()) as { token: string };
    const ask = ({ id, method, params }: AskArgs) => t.rpc(token, { type: 'req', id, method, params });
    await ask({ id: 1, method: 'postReport', params: { taskId: 'T-1' } });
    await ask({ id: 2, method: 'retryComment', params: { taskId: 'T-1', seq: 3, confirmed: 'yes' } });
    await ask({ id: 3, method: 'postReport', params: { taskId: 'T-1', confirmed: true } });
    await ask({ id: 4, method: 'retryComment', params: { taskId: 'T-1', seq: 3, confirmed: true } });
    assert.deepEqual(t.opened[0]!.asked.map((m) => (m as { id: number }).id), [3, 4], 'only the confirmed ones');
    assert.deepEqual(await events({ base: t.base, token, n: 2 }), [
      { type: 'res', id: 1, ok: false, error: 'This posts on the Jira issue: confirm it first' },
      { type: 'res', id: 2, ok: false, error: 'This posts on the Jira issue: confirm it first' },
    ]);
  } finally {
    t.server.close();
  }
});

test('mini app: Telegram’s launch data signs in once; the page’s own session stands in for it to switch folders', async () => {
  const t = await served();
  try {
    const data = launch();
    const first = await t.auth({ initData: data });
    assert.equal(first.status, 200);
    const { token } = (await first.json()) as { token: string };
    assert.equal((await t.auth({ initData: data })).status, 403, 'the same launch again');
    assert.match(((await (await t.auth({ initData: data })).json()) as { error: string }).error, /open it again/);
    assert.equal(t.server.sessions, 1);

    const next = await t.auth({ initData: data, workspace: BLOG.id, session: token });
    assert.equal(next.status, 200, 'its session, though the launch is used');
    const body = (await next.json()) as { token: string; workspace: string };
    assert.equal(body.workspace, BLOG.id);
    assert.notEqual(body.token, token);
    assert.equal(t.server.sessions, 1, 'the old session ended');
    assert.equal(t.opened[0]!.disposed, true);
    assert.equal((await t.rpc(token, { type: 'req', id: 1, method: 'overview' })).status, 401);
    assert.equal((await t.auth({ initData: data, session: 'made-up' })).status, 403, 'a session that is none');
  } finally {
    t.server.close();
  }
});

test('mini app: a session ends after two idle hours, and at most five phones are signed in at once', async () => {
  const t = await served();
  try {
    const { token } = (await (await t.auth({ initData: launch() })).json()) as { token: string };
    t.clock.now += 100 * 60_000;
    assert.equal((await t.rpc(token, { type: 'req', id: 1, method: 'overview' })).status, 204, 'asking keeps it');
    t.clock.now += 100 * 60_000;
    assert.equal((await t.rpc(token, { type: 'req', id: 2, method: 'overview' })).status, 204, 'a long time since it began, not since it was asked');
    t.clock.now += 121 * 60_000;
    assert.equal((await t.rpc(token, { type: 'req', id: 3, method: 'overview' })).status, 401);
    assert.equal(t.server.sessions, 0);

    const tokens: string[] = [];
    for (let i = 0; i < 6; i++) tokens.push(((await (await t.auth({ initData: launch({ authDate: t.clock.now / 1000 }) })).json()) as { token: string }).token);
    assert.equal(t.server.sessions, 5);
    assert.equal((await t.rpc(tokens[0]!, { type: 'req', id: 1, method: 'overview' })).status, 401, 'the oldest made room');
    assert.equal((await t.rpc(tokens[5]!, { type: 'req', id: 1, method: 'overview' })).status, 204);
  } finally {
    t.server.close();
  }
});

test('mini app: unpaired or paired with someone else, the bot’s old person loses their sessions: asking, listening or neither', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = await served();
  try {
    const signIn = async (): Promise<string> => ((await (await s.auth({ initData: launch({ authDate: s.clock.now / 1000 }) })).json()) as { token: string }).token;
    const asking = await signIn();
    const listening = await signIn();
    const stream = await fetch(`${s.base}/events`, { headers: { 'x-cs-session': listening } });
    assert.equal(stream.status, 200);
    assert.equal(s.server.sessions, 2);

    s.pairing.owner = null;
    assert.equal((await s.rpc(asking, { type: 'req', id: 1, method: 'overview' })).status, 401, 'unpaired: its next request is refused');
    assert.equal((await fetch(`${s.base}/events`, { headers: { 'x-cs-session': asking } })).status, 401);
    assert.equal(s.opened[0]!.disposed, true);
    assert.equal(s.server.sessions, 1, 'the one that only listens is still there, until the sweep');
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(s.server.sessions, 0, 'the sweep ends it too');
    assert.equal(s.opened[1]!.disposed, true);
    assert.equal((await stream.text()).startsWith('retry:'), true, 'its stream is closed');

    s.pairing.owner = 42;
    const before = await signIn();
    s.pairing.owner = 7;
    assert.equal((await s.rpc(before, { type: 'req', id: 1, method: 'overview' })).status, 401, 'paired with someone else');
    assert.equal((await s.auth({ initData: launch({ authDate: s.clock.now / 1000 }), session: before })).status, 403, 'nor does it sign in with its old session');
    assert.equal(s.server.sessions, 0);
  } finally {
    s.server.close();
  }
});

test('mini app: what a page missed is kept only up to a size, and a stream nobody reads is closed', async () => {
  const t = await served();
  try {
    const { token } = (await (await t.auth({ initData: launch() })).json()) as { token: string };
    const s = t.opened[0]!;
    for (let id = 0; id < 5; id++) s.post({ type: 'res', id, ok: true, data: 'x'.repeat(600_000) });
    const [first] = (await events({ base: t.base, token, n: 1 })) as { id: number }[];
    assert.equal(first!.id, 2, 'the oldest went when the bytes passed their bound');

    // A phone that does not read: its stream is closed once what it has not taken passes the bound.
    const stalled = await new Promise<http.IncomingMessage>((resolve) => http.get(`${t.base}/events`, { headers: { 'x-cs-session': token } }, resolve));
    stalled.pause();
    assert.equal(s.visible(), true, 'listening');
    for (let i = 0; i < 100 && s.visible(); i++) {
      s.post({ type: 'res', id: 100 + i, ok: true, data: 'x'.repeat(500_000) });
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.equal(s.visible(), false, 'the server let go of the stream that was not read');
    stalled.destroy();
    s.post({ type: 'res', id: 1000, ok: true, data: 'later' });
    assert.equal((await events({ base: t.base, token, n: 1 })).length, 1, 'a new stream goes on from there, with what was kept');
  } finally {
    t.server.close();
  }
});

// ---------- the tunnel ----------

/** cloudflared as the test plays it. */
function fakeProcess() {
  let line: (l: string) => void = () => undefined;
  let exit: (c: number | null) => void = () => undefined;
  const proc: TunnelProcess & { killed: boolean } = { killed: false, onLine: (fn) => void (line = fn), onExit: (fn) => void (exit = fn), kill: () => void (proc.killed = true) };
  return { proc, say: (l: string) => line(l), exit: (c: number | null) => exit(c) };
}

test('tunnel: the address cloudflared prints is the app’s; when it ends, there is none until it starts again', async () => {
  const procs: ReturnType<typeof fakeProcess>[] = [];
  const started: string[][] = [];
  const urls: (string | null)[] = [];
  const tunnel = new Tunnel({
    kind: TUNNELS.cloudflared,
    port: 4321,
    find: async () => '/opt/homebrew/bin/cloudflared',
    onUrl: (u) => urls.push(u),
    log: () => undefined,
    backoffMs: [1],
    spawn: (command, args) => {
      started.push([command, ...args]);
      const p = fakeProcess();
      procs.push(p);
      return p.proc;
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started[0], ['/opt/homebrew/bin/cloudflared', 'tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:4321']);
  procs[0]!.say('2026-12-01T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...');
  procs[0]!.say('2026-12-01T10:00:00Z ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host');
  procs[0]!.say('2026-12-01T10:00:00Z INF see https://fancy-words-here.trycloudflare.com for details');
  assert.equal(tunnel.url, null, 'an address in an error, or in a sentence, is not the tunnel’s');
  procs[0]!.say('2026-12-01T10:00:01Z INF |  https://fancy-words-here.trycloudflare.com  |');
  assert.equal(tunnel.url, 'https://fancy-words-here.trycloudflare.com');
  procs[0]!.exit(1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(started.length, 2, 'started again');
  procs[1]!.say('INF |  https://other-words.trycloudflare.com  |');
  assert.deepEqual(urls, ['https://fancy-words-here.trycloudflare.com', null, 'https://other-words.trycloudflare.com']);
  tunnel.dispose();
  assert.equal(procs[1]!.proc.killed, true);
});

test('tunnel: without cloudflared it says how to install it', async () => {
  const logs: string[] = [];
  const tunnel = new Tunnel({ kind: TUNNELS.cloudflared, port: 1, find: async () => null, onUrl: () => assert.fail('no address'), log: (_l, m) => logs.push(m) });
  await new Promise((r) => setImmediate(r));
  assert.match(logs.join('\n'), /brew install cloudflared/);
  tunnel.dispose();
});

test('tunnel: ngrok’s address is the one its log says it started; when it fails, its reason is told', async () => {
  const procs: ReturnType<typeof fakeProcess>[] = [];
  const started: string[][] = [];
  const urls: (string | null)[] = [];
  const logs: string[] = [];
  const tunnel = new Tunnel({
    kind: TUNNELS.ngrok,
    port: 4321,
    find: async (command) => `/opt/homebrew/bin/${command}`,
    onUrl: (u) => urls.push(u),
    log: (_l, m) => logs.push(m),
    backoffMs: [1],
    spawn: (command, args) => {
      started.push([command, ...args]);
      const p = fakeProcess();
      procs.push(p);
      return p.proc;
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started[0], ['/opt/homebrew/bin/ngrok', 'http', '127.0.0.1:4321', '--log', 'stdout', '--log-format', 'logfmt']);
  procs[0]!.say('t=2026-12-01T13:23:04+0200 lvl=eror msg="session closing" obj=tunnels.session err="authentication failed: Your ngrok-agent version \\"3.27.0\\" is too old.\\r\\n\\r\\nERR_NGROK_121\\r\\n"');
  procs[0]!.exit(1);
  await new Promise((r) => setTimeout(r, 20));
  assert.match(logs[0]!, /ngrok exited with 1: authentication failed: Your ngrok-agent version "3.27.0" is too old\. ERR_NGROK_121\); it starts again$/, 'its line breaks read as spaces');
  procs[1]!.say('t=2026-12-01T13:30:00+0200 lvl=info msg="tunnel session started" obj=tunnels.session');
  procs[1]!.say('t=2026-12-01T13:30:01+0200 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://127.0.0.1:4321 url=https://calm-otter.ngrok-free.app');
  assert.deepEqual(urls, ['https://calm-otter.ngrok-free.app']);
  tunnel.dispose();
});

test('tunnel: your own server is reached with ssh -R, and its address is the app’s once the forward holds', async () => {
  assert.equal(typeof serverTunnel({ host: '', url: 'https://cs.example.com', port: 8787 }), 'string', 'no host yet');
  assert.equal(typeof serverTunnel({ host: '-oProxyCommand=evil', url: 'https://cs.example.com', port: 8787 }), 'string', 'an option is no host');
  assert.equal(typeof serverTunnel({ host: '-v@203.0.113.5', url: 'https://cs.example.com', port: 8787 }), 'string', 'an option as the user is none either');
  assert.equal(typeof serverTunnel({ host: 'root@203.0.113.5', url: 'http://cs.example.com', port: 8787 }), 'string', 'not https');
  assert.equal(typeof serverTunnel({ host: 'root@203.0.113.5', url: 'https://cs.example.com/app', port: 8787 }), 'string', 'a path');
  assert.equal(tunnelKind('ngrok', { host: '', url: '', port: 8787 }), TUNNELS.ngrok);
  const kind = serverTunnel({ host: 'root@203.0.113.5', url: 'https://cs.example.com/', port: 8787 }) as TunnelKind;
  assert.deepEqual(kind.args(51234), ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-R', '127.0.0.1:8787:127.0.0.1:51234', '--', 'root@203.0.113.5']);

  const procs: ReturnType<typeof fakeProcess>[] = [];
  const urls: (string | null)[] = [];
  const logs: string[] = [];
  const tunnel = new Tunnel({
    kind: { ...kind, fixed: { url: 'https://cs.example.com', afterMs: 15 } },
    port: 51234,
    find: async (command) => `/usr/bin/${command}`,
    onUrl: (u) => urls.push(u),
    log: (_l, m) => logs.push(m),
    backoffMs: [60],
    spawn: () => {
      const p = fakeProcess();
      procs.push(p);
      return p.proc;
    },
  });
  await new Promise((r) => setImmediate(r));
  // The server refused the key: ssh ends before the forward held; its reason is told, and no address.
  procs[0]!.say('root@203.0.113.5: Permission denied (publickey).');
  procs[0]!.exit(255);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(urls, []);
  assert.match(logs[0]!, /ssh to root@203\.0\.113\.5 exited with 255: root@203\.0\.113\.5: Permission denied \(publickey\)\./);
  // The next one holds: the address is the app's.
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(urls, ['https://cs.example.com'], 'no slash at its end');
  tunnel.dispose();
});

test('settings: your server’s host, address and port are checked before they are kept; empty is not filled in yet', () => {
  assert.deepEqual(validateSetting('telegramTunnel', 'ssh'), []);
  assert.deepEqual(validateSetting('telegramTunnelHost', ''), []);
  assert.deepEqual(validateSetting('telegramTunnelHost', 'deploy@droplet'), []);
  assert.notDeepEqual(validateSetting('telegramTunnelHost', '-oProxyCommand=x'), []);
  assert.deepEqual(validateSetting('telegramTunnelUrl', 'https://203-0-113-5.sslip.io'), []);
  assert.notDeepEqual(validateSetting('telegramTunnelUrl', 'https://cs.example.com/path'), []);
  assert.deepEqual(validateSetting('telegramTunnelPort', 8787), []);
  assert.notDeepEqual(validateSetting('telegramTunnelPort', 80), [], 'a port of the server’s own');
});

test('remote: another tunnel replaces the one there is; the bot and the page server go on', async () => {
  const home = socketHome('cs-tg-');
  const { files, folders } = await endpoint();
  const started: string[] = [];
  const procs: ReturnType<typeof fakeProcess>[] = [];
  const api: TelegramApi = {
    async call(method, _params, signal) {
      if (method === 'getMe') return { id: 123456789, username: 'cs_bot' };
      if (method !== 'getUpdates') return true;
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error('aborted');
    },
  };
  const remote = new TelegramRemote({
    token: TOKEN,
    home,
    local: () => folders[0]!,
    log: () => undefined,
    files,
    tunnel: TUNNELS.cloudflared,
    findTunnel: async (command) => `/usr/bin/${command}`,
    api,
    spawnTunnel: (command) => {
      started.push(command);
      const p = fakeProcess();
      procs.push(p);
      return p.proc;
    },
  });
  for (const deadline = Date.now() + 10000; !started.length && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 5));
  procs[0]!.say('INF |  https://fancy-words.trycloudflare.com  |');
  assert.equal(remote.app, 'https://fancy-words.trycloudflare.com');
  remote.setTunnel(TUNNELS.ngrok);
  for (const deadline = Date.now() + 10000; started.length < 2 && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(started, ['/usr/bin/cloudflared', '/usr/bin/ngrok']);
  assert.equal(procs[0]!.proc.killed, true, 'the old tunnel ends');
  assert.equal(remote.app, null, 'no address until the new one has one');
  assert.equal(remote.state, 'polling', 'the bot went on');
  const ending = remote.shutdown();
  assert.equal(procs[1]!.proc.killed, true, 'the tunnel program ends at once, before the host waits for anything');
  await ending;
  assert.equal(remote.state, 'stopped', 'the bot stopped, the hub closed');
});

// ---------- the bot opens it ----------

test('bot: with the app reachable, the chat’s menu opens it, and a question has a button to read it there', async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let n = 0;
  const api: TelegramApi = {
    async call(method, params) {
      calls.push({ method, params });
      return method === 'sendMessage' ? { message_id: ++n } : true;
    },
  };
  const bot = new TelegramBot({
    api,
    botId: 123456789,
    workspaces: () => [{ workspace: SHOP, engine: { ops: {} as BotOps, permissionReply: () => true }, page: null }],
    pairing: { read: async () => ({ paired: { botId: 123456789, userId: 42, chatId: 42, name: 'Ada' }, pending: null }), write: async () => undefined },
    log: () => undefined,
  });
  bot.setApp('https://fancy.trycloudflare.com');
  await bot.idle;
  assert.deepEqual(calls.at(-1), { method: 'setChatMenuButton', params: { chat_id: 42, menu_button: { type: 'web_app', text: 'Claudestrator', web_app: { url: 'https://fancy.trycloudflare.com' } } } });

  bot.onEvent(SHOP, { name: 'checkpoint', data: { taskId: 'T-1', checkpoint: { id: 'approve-plan', options: ['approve', 'stop'], at: 'A' }, title: 'Cap bets' } });
  await bot.idle;
  const markup = calls.at(-1)!.params.reply_markup as { inline_keyboard: Record<string, unknown>[][] };
  assert.deepEqual(markup.inline_keyboard.at(-1), [{ text: 'Open', web_app: { url: 'https://fancy.trycloudflare.com/?ws=aaaaaaaaaaaa&task=T-1' } }], 'at its folder and task');

  bot.setApp(null);
  await bot.idle;
  assert.deepEqual(calls.at(-1)!.params.menu_button, { type: 'default' }, 'the tunnel is down: the menu is the plain one again');
});

test('mini app: a session no page listens to ends after a quarter of an hour; a task of a folder not open is no route; a big sign-in is refused', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = await served();
  try {
    const signIn = async (args: { task?: string; workspace?: string } = {}): Promise<string> => ((await (await s.auth({ initData: launch({ authDate: s.clock.now / 1000 }), ...args })).json()) as { token: string }).token;
    const quiet = await signIn();
    assert.equal((await s.rpc(quiet, { type: 'req', id: 1, method: 'overview' })).status, 204);
    s.clock.now += 14 * 60_000;
    t.mock.timers.tick(60_000);
    assert.equal(s.server.sessions, 1, 'fourteen minutes: it stays');
    s.clock.now += 2 * 60_000;
    t.mock.timers.tick(60_000);
    assert.equal(s.server.sessions, 0, 'sixteen: it is ended');
    assert.equal((await s.rpc(quiet, { type: 'req', id: 2, method: 'overview' })).status, 401);
    assert.equal(s.opened[0]!.disposed, true);

    // From a task's button of a folder that is not open here: the folder this process has, at its start.
    await signIn({ task: 'T-1', workspace: 'cccccccccccc' });
    assert.deepEqual([s.opened[1]!.ws, s.opened[1]!.route], [SHOP.id, null]);
    await signIn({ task: 'T-1', workspace: BLOG.id });
    assert.deepEqual([s.opened[2]!.ws, s.opened[2]!.route], [BLOG.id, { name: 'task', taskId: 'T-1' }], 'of a folder that is: there, on the task');

    const big = await fetch(`${s.base}/auth`, { method: 'POST', body: JSON.stringify({ initData: launch({ authDate: s.clock.now / 1000 }), pad: 'x'.repeat(17 * 1024) }) });
    assert.equal(big.status, 413);
  } finally {
    s.server.close();
  }
});
