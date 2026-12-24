// One bot for every window: the hub and its peers over a real local socket, the bot speaking for several folders, the
// phone's page signing in to the folder it asks for, and another window taking over when the hub's closes.
import test, { type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { HubServer, hubPaths, joinHub, workspaceOf, type PageOpener, type Workspace, type WorkspaceProvider } from '../src/remote/hub';
import { TelegramBot, type BotOps } from '../src/remote/bot';
import { TelegramRemote } from '../src/remote/remote';
import { PageServer } from '../src/remote/server';
import { signInitData } from '../src/remote/initdata';
import { TUNNELS } from '../src/remote/tunnel';
import type { TelegramApi } from '../src/remote/telegram';
import type { EngineEvent } from '../src/wire';
import { socketHome } from './fixtures/socket-home';

const SHOP: Workspace = { id: 'aaaaaaaaaaaa', name: 'shop' };
const BLOG: Workspace = { id: 'bbbbbbbbbbbb', name: 'blog' };
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';

const until = async (what: () => boolean, ms = 10000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(what(), 'it never came to be');
};

const waitFor = async (what: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 10000;
  while (!(await what())) {
    assert.ok(Date.now() < deadline, 'it never came to be');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** A folder whose operations say what they did, and whose page sessions record what they are asked. */
function folder(ws: Workspace) {
  const did: string[] = [];
  const sessions: { route: unknown; asked: unknown[]; post: (m: unknown) => void; disposed: boolean }[] = [];
  const ops: BotOps = {
    scenarios: async () => [{ id: 'deliver', label: 'Deliver', description: '', takesPr: false }],
    tasks: async () => [{ taskId: `${ws.name}-1`, title: `Task of ${ws.name}`, scenario: 'Deliver', status: 'Running', state: 'running', updatedAt: '' }],
    task: async (taskId) => {
      if (!taskId.startsWith(ws.name)) throw new Error(`no task ${taskId}`);
      return { taskId, title: `Task of ${ws.name}`, scenario: 'Deliver', status: 'Running', state: 'running', phase: 'stages', branch: null, prs: {}, costUsd: 0, taskDir: '/t', steps: [], checkpoint: null, error: null, why: [] };
    },
    start: async ({ text, scenario }) => (did.push(`start ${scenario}: ${text}`), { taskId: `${ws.name}-2`, created: true }),
    answer: async ({ taskId, option, confirmed }) => void did.push(`answer ${taskId} ${option}${confirmed ? ' confirmed' : ''}`),
    stop: async (taskId) => void did.push(`stop ${taskId}`),
    resume: async (taskId) => void did.push(`resume ${taskId}`),
  };
  const page: PageOpener = ({ post, route }) => {
    const s = { route, asked: [] as unknown[], post, disposed: false };
    sessions.push(s);
    return { onMessage: (m) => void s.asked.push(m), shown: () => undefined, dispose: () => void (s.disposed = true) };
  };
  const provider: WorkspaceProvider = { workspace: ws, engine: { ops, permissionReply: (id, allow) => (did.push(`permission ${id} ${allow}`), true) }, page };
  return { provider, did, sessions };
}

async function paths() {
  const home = socketHome('cs-hub-');
  return { home, paths: hubPaths({ home, botKey: 'test' }) };
}

test('hub: a folder’s id is its path’s, the same in every process', () => {
  assert.deepEqual(workspaceOf('/work/shop'), workspaceOf('/work/shop'));
  assert.notEqual(workspaceOf('/work/shop').id, workspaceOf('/old/shop').id, 'two folders of one name are two');
  assert.equal(workspaceOf('/work/shop').name, 'shop');
  assert.match(workspaceOf('/work/shop').id, /^[0-9a-f]{12}$/);
});

test('hub: a peer brings its folder; its events come up, and the hub asks it, and opens page sessions in it', async (t) => {
  const { paths: p } = await paths();
  const joined: WorkspaceProvider[] = [];
  const events: [string, EngineEvent['name']][] = [];
  const hub = new HubServer({ paths: p, log: () => undefined, onPeer: (x, j) => (j ? joined.push(x) : joined.splice(joined.indexOf(x), 1)), onEvent: (x, e) => void events.push([x.workspace.name, e.name]) });
  t.after(() => hub.close());
  await hub.listen();
  if (process.platform !== 'win32') assert.equal((await fs.stat(p.token)).mode & 0o777, 0o600, 'the token is the user’s alone');
  const blog = folder(BLOG);
  const peer = await joinHub({ paths: p, provider: blog.provider, log: () => undefined });
  assert.ok(peer);
  t.after(() => peer.close());
  await until(() => joined.length === 1);
  const remote = joined[0]!;
  assert.deepEqual(remote.workspace, BLOG);

  // Its events: only what the bot tells goes up.
  peer.event({ name: 'checkpoint', data: { taskId: 'blog-1', checkpoint: { id: 'approve-plan', options: ['approve'], at: 'A' }, title: 'x' } });
  peer.event({ name: 'live', data: { taskId: 'blog-1', live: null } });
  await until(() => events.length === 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, [['blog', 'checkpoint']]);

  // The hub asks it: the operations run in its folder.
  assert.equal((await remote.engine.ops.tasks())[0]!.title, 'Task of blog');
  await remote.engine.ops.answer({ taskId: 'blog-1', option: 'approve', at: 'A' });
  await assert.rejects(remote.engine.ops.task('shop-1'), /no task shop-1/, 'its error comes back');
  assert.equal(await remote.engine.permissionReply('r1', true), true, 'told once the peer’s engine had it');
  assert.ok(blog.did.includes('permission r1 true'));
  assert.ok(blog.did.includes('answer blog-1 approve'));
  await remote.engine.ops.answer({ taskId: 'blog-1', option: 'push', at: 'A', confirmed: true });
  assert.ok(blog.did.includes('answer blog-1 push confirmed'), 'the person’s yes goes with the answer');
  assert.deepEqual(await remote.engine.ops.scenarios(), [{ id: 'deliver', label: 'Deliver', description: '', takesPr: false }]);
  assert.deepEqual(await remote.engine.ops.start({ text: 'Cap bets', scenario: 'deliver' }), { taskId: 'blog-2', created: true }, 'what it started, from its folder');
  await remote.engine.ops.stop('blog-2');
  await remote.engine.ops.resume('blog-2');
  assert.deepEqual(blog.did.slice(-3), ['start deliver: Cap bets', 'stop blog-2', 'resume blog-2'], 'each with what it was given');

  // A page session in its folder: opened there, asked there, its posts come back.
  const posted: unknown[] = [];
  const handle = remote.page!({ post: (m) => posted.push(m), visible: () => true, route: { name: 'task', taskId: 'blog-1' } });
  await until(() => blog.sessions.length === 1);
  assert.deepEqual(blog.sessions[0]!.route, { name: 'task', taskId: 'blog-1' });
  handle.onMessage({ type: 'req', id: 1, method: 'overview' });
  await until(() => blog.sessions[0]!.asked.length === 1);
  blog.sessions[0]!.post({ type: 'res', id: 1, ok: true, data: 'cards' });
  await until(() => posted.length === 1);
  assert.deepEqual(posted, [{ type: 'res', id: 1, ok: true, data: 'cards' }]);
  handle.dispose();
  await until(() => blog.sessions[0]!.disposed);

  // It leaves: what waited on it fails, and the hub hears it left.
  peer.close();
  await until(() => joined.length === 0);
  await assert.rejects(async () => remote.engine.permissionReply('r2', true), /blog is no longer open/, 'an answer to a window that left is no answer');
});

test('hub: without the token no one joins', async (t) => {
  const { paths: p } = await paths();
  const joined: WorkspaceProvider[] = [];
  const hub = new HubServer({ paths: p, log: () => undefined, onPeer: (x) => void joined.push(x), onEvent: () => undefined });
  t.after(() => hub.close());
  await hub.listen();
  await fs.writeFile(p.token, 'f'.repeat(64));
  assert.equal(await joinHub({ paths: p, provider: folder(BLOG).provider, log: () => undefined }), null);
  await fs.rm(p.token);
  assert.equal(await joinHub({ paths: p, provider: folder(BLOG).provider, log: () => undefined }), null, 'no token file: no hub to join');
  assert.equal(joined.length, 0);
});

test('hub: a peer that cannot prove it holds the token is turned away, and the hub goes on', async (t) => {
  const { paths: p } = await paths();
  const joined: WorkspaceProvider[] = [];
  const hub = new HubServer({ paths: p, log: () => undefined, onPeer: (x) => void joined.push(x), onEvent: () => undefined });
  t.after(() => hub.close());
  await hub.listen();
  const s = net.connect(p.socket);
  t.after(() => s.destroy());
  const closed = new Promise<void>((r) => s.on('close', () => r()));
  s.on('error', () => undefined);
  // The challenge, answered with an HMAC of another token.
  s.once('data', (d) => {
    const { nonce } = JSON.parse(String(d).split('\n')[0]!) as { nonce: string };
    const mine = 'a'.repeat(64);
    const proof = crypto.createHmac('sha256', 'f'.repeat(64)).update(`claudestrator-hub peer ${nonce} ${mine}`).digest('hex');
    s.write(`${JSON.stringify({ t: 'hello', proof, nonce: mine, protocol: 2, workspace: BLOG, page: false })}\n`);
  });
  await closed;
  assert.equal(joined.length, 0);
  assert.ok(await joinHub({ paths: p, provider: folder(BLOG).provider, log: () => undefined }), 'one with the token still joins');
});

test('hub: a peer tells a hub that cannot prove it holds the token nothing, and does nothing it asks', { skip: process.platform === 'win32' && 'unix sockets' }, async (t) => {
  const { paths: p } = await paths();
  const token = 'e'.repeat(64);
  await fs.mkdir(path.dirname(p.token), { recursive: true });
  await fs.writeFile(p.token, token);
  await fs.mkdir(path.dirname(p.socket), { recursive: true });
  // Another process at the hub's address, without the token.
  const heard: string[] = [];
  const server = net.createServer((c) => {
    c.on('error', () => undefined);
    c.write(`${JSON.stringify({ t: 'challenge', nonce: 'b'.repeat(64) })}\n`);
    c.on('data', (d) => {
      heard.push(String(d));
      c.write(`${JSON.stringify({ t: 'welcome', proof: 'c'.repeat(64) })}\n${JSON.stringify({ t: 'req', id: 1, method: 'stop', params: { taskId: 'T-1' } })}\n`);
    });
  });
  await new Promise<void>((r) => server.listen(p.socket, r));
  t.after(() => server.close());
  const f = folder(BLOG);
  assert.equal(await joinHub({ paths: p, provider: f.provider, log: () => undefined }), null);
  assert.equal(heard.length, 1, 'its hello only');
  assert.ok(!heard[0]!.includes(token), 'which holds no token');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(f.did, [], 'and nothing it asked was done');
});

// ---------- the bot, for several folders ----------

function botFor(t: TestContext, folders: WorkspaceProvider[]) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let n = 100;
  const updates: unknown[] = [];
  let wake: (() => void) | null = null;
  let id = 0;
  const api: TelegramApi = {
    async call(method, params, signal) {
      if (method === 'getUpdates') {
        while (!updates.length) {
          if (signal?.aborted) throw new Error('aborted');
          await new Promise<void>((r) => {
            wake = r;
            signal?.addEventListener('abort', () => r(), { once: true });
          });
        }
        return updates.splice(0);
      }
      calls.push({ method, params });
      return method === 'sendMessage' ? { message_id: ++n } : true;
    },
  };
  const bot = new TelegramBot({ api, botId: 123456789, workspaces: () => folders, pairing: { read: async () => ({ paired: { botId: 123456789, userId: 42, chatId: 42, name: 'Ada' }, pending: null }), write: async () => undefined }, log: () => undefined });
  void bot.run();
  t.after(() => bot.stop());
  const from = { id: 42, first_name: 'Ada' };
  const chat = { id: 42, type: 'private' };
  return {
    bot,
    calls,
    sent: () => calls.filter((c) => c.method === 'sendMessage'),
    text: (text: string) => (updates.push({ update_id: ++id, message: { message_id: 1, chat, from, text } }), wake?.()),
    press: (text: string, c: { params: Record<string, unknown> }) => {
      const b = ((c.params.reply_markup as { inline_keyboard: { text: string; callback_data?: string }[][] }).inline_keyboard.flat()).find((x) => x.text === text);
      assert.ok(b && b.callback_data, `no button ${text}`);
      updates.push({ update_id: ++id, callback_query: { id: `q${id}`, data: b.callback_data, from, message: { message_id: n, chat } } });
      wake?.();
    },
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};

test('bot: with several folders, a message says its folder, and its buttons act there', async (c) => {
  const shop = folder(SHOP);
  const blog = folder(BLOG);
  const t = botFor(c, [shop.provider, blog.provider]);
  t.bot.onEvent(BLOG, { name: 'checkpoint', data: { taskId: 'blog-1', checkpoint: { id: 'approve-step', options: ['approve', 'stop'], at: 'A' }, title: 'Cap bets' } });
  await t.bot.idle;
  const msg = t.sent().at(-1)!;
  assert.match(String(msg.params.text), /^📁 blog\n⏸ Cap bets/);
  t.press('Approve', msg);
  await settle();
  assert.deepEqual(blog.did, ['answer blog-1 approve']);
  assert.deepEqual(shop.did, [], 'not in the other folder');

  // A task id of one folder is not the other's: the same id in two folders is two questions.
  t.bot.onEvent(SHOP, { name: 'checkpoint', data: { taskId: 'blog-1', checkpoint: { id: 'approve-step', options: ['approve', 'stop'], at: 'B' }, title: 'Same id' } });
  await t.bot.idle;
  assert.match(String(t.sent().at(-1)!.params.text), /^📁 shop\n/);
});

test('bot: /tasks lists every folder’s, and /new asks which folder first', async (c) => {
  const shop = folder(SHOP);
  const blog = folder(BLOG);
  const t = botFor(c, [shop.provider, blog.provider]);
  t.text('/tasks');
  await settle();
  assert.match(String(t.sent().at(-1)!.params.text), /📁 shop\n.*Task of shop[\s\S]*📁 blog\n.*Task of blog/);

  t.text('/new Add a health endpoint');
  await settle();
  const ask = t.sent().at(-1)!;
  assert.match(String(ask.params.text), /in:$/);
  t.press('📁 blog', ask);
  await settle();
  const edit = t.calls.filter((c) => c.method === 'editMessageText').at(-1)!;
  assert.match(String(edit.params.text), /^📁 blog\nStart “Add a health endpoint” as:/);
  t.press('Deliver', edit);
  await settle();
  assert.deepEqual(blog.did, ['start deliver: Add a health endpoint']);
  assert.deepEqual(shop.did, []);

  // /task finds the folder that has it.
  t.text('/task blog-1');
  await settle();
  assert.match(String(t.sent().at(-1)!.params.text), /^📁 blog\n/);
});

test('bot: with one folder, nothing says which', async (c) => {
  const shop = folder(SHOP);
  const t = botFor(c, [shop.provider]);
  t.bot.onEvent(SHOP, { name: 'checkpoint', data: { taskId: 'shop-1', checkpoint: { id: 'approve-step', options: ['approve'], at: 'A' }, title: 'Cap bets' } });
  await t.bot.idle;
  assert.match(String(t.sent().at(-1)!.params.text), /^⏸ Cap bets/);
  t.text('/new Fix it');
  await settle();
  assert.match(String(t.sent().at(-1)!.params.text), /^Start “Fix it” as:/, 'no folder to choose');
});

// ---------- the phone signs in to a folder ----------

let launches = 0;
/** What Telegram signs when the Mini App opens: each one its own (a launch signs in once). */
function launch(): string {
  const fields = new Map<string, string>([['auth_date', String(Math.floor(Date.now() / 1000))], ['query_id', `AAH${++launches}`], ['user', JSON.stringify({ id: 42 })]]);
  fields.set('hash', signInitData(fields, TOKEN));
  return new URLSearchParams([...fields]).toString();
}

test('mini app: the page signs in to the folder it asks for, and hears which are open; a closed folder’s sessions end', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-page-'));
  const shop = folder(SHOP);
  const blog = folder(BLOG);
  const server = new PageServer({ files: { dir, scripts: [] }, workspaces: () => [shop.provider, blog.provider], botToken: TOKEN, owner: async () => 42, log: () => undefined });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${await server.listen()}`;
  const auth = async (body: Record<string, string>) => (await fetch(`${base}/auth`, { method: 'POST', body: JSON.stringify({ initData: launch(), ...body }) })).json() as Promise<{ token: string; workspace: string; workspaces: Workspace[] }>;
  const first = await auth({});
  assert.equal(first.workspace, SHOP.id, 'none asked: this process’s');
  assert.deepEqual(first.workspaces, [SHOP, BLOG]);
  const second = await auth({ workspace: BLOG.id, task: 'blog-1' });
  assert.equal(second.workspace, BLOG.id);
  assert.deepEqual(blog.sessions[0]!.route, { name: 'task', taskId: 'blog-1' });
  const gone = await auth({ workspace: 'cccccccccccc' });
  assert.equal(gone.workspace, SHOP.id, 'a folder no longer open: this process’s');
  assert.equal(server.sessions, 3);
  server.endWorkspace(BLOG.id);
  assert.equal(server.sessions, 2);
  assert.equal(blog.sessions[0]!.disposed, true);
});

test('mini app: a folder shows the page of its own process, whichever version serves the phone', async (t) => {
  const { paths: p } = await paths();
  /** A built page of some version, with these scripts. */
  const built = async (version: string, scripts: string[]) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-page-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    for (const f of [...scripts, 'telegram.js', 'app.css']) await fs.writeFile(path.join(dir, f), `/* ${version} ${f} */`);
    return { dir, scripts };
  };
  const old = await built('old', ['app.js']);
  const fresh = await built('fresh', ['app.js', 'score.js']);
  const shop = folder(SHOP);
  const peers: WorkspaceProvider[] = [];
  const hub = new HubServer({ paths: p, log: () => undefined, onPeer: (x, j) => (j ? peers.push(x) : peers.splice(peers.indexOf(x), 1)), onEvent: () => undefined });
  t.after(() => hub.close());
  await hub.listen();
  const server = new PageServer({ files: old, workspaces: () => [{ ...shop.provider, files: old }, ...peers], botToken: TOKEN, owner: async () => 42, log: () => undefined });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${await server.listen()}`;
  const get = async (at: string) => (await fetch(`${base}${at}`)).text();
  /** The scripts of the page a folder opens with, each as it is served. */
  const page = async (ws: string) => Promise.all([...(await get(`/?ws=${ws}`)).matchAll(/src="(\/page\/[^"]+)"/g)].map((m) => get(m[1]!)));
  const join = async (files: WorkspaceProvider['files']) => {
    const peer = await joinHub({ paths: p, provider: { ...folder(BLOG).provider, ...(files && { files }) }, log: () => undefined });
    await until(() => peers.length === 1);
    assert.ok(peer);
    return async () => (peer.close(), until(() => peers.length === 0));
  };

  let leave = await join(fresh);
  assert.deepEqual(await page(BLOG.id), ['/* fresh telegram.js */', '/* fresh app.js */', '/* fresh score.js */'], 'the newer window’s own page');
  assert.deepEqual(await page(SHOP.id), ['/* old telegram.js */', '/* old app.js */'], 'and the hub’s for its folder');
  assert.equal(await get(`/page/${BLOG.id}/app.css`), '/* fresh app.css */');

  // An update removed that version's files: the hub's page, not a broken one.
  await fs.rm(fresh.dir, { recursive: true });
  assert.deepEqual(await page(BLOG.id), ['/* old telegram.js */', '/* old app.js */']);
  await leave();

  // A version that does not say which page it has, and one that names what is no page script.
  for (const files of [undefined, { dir: old.dir, scripts: ['../app.js'] }]) {
    leave = await join(files);
    assert.equal(peers[0]!.files, null);
    assert.deepEqual(await page(BLOG.id), ['/* old telegram.js */', '/* old app.js */']);
    await leave();
  }
});

// ---------- windows ----------

/** Telegram for remotes: who the bot is; polls wait until stopped, and messages are recorded. */
function quietTelegram(sent: string[]): TelegramApi {
  return {
    async call(method, params, signal) {
      if (method === 'getMe') return { id: 123456789, username: 'cs_bot' };
      if (method === 'sendMessage') return (sent.push(String(params.text)), { message_id: sent.length });
      if (method !== 'getUpdates') return true;
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error('aborted');
    },
  };
}

test('remote: every window’s folder is the bot’s; when the hub’s window closes, another is the hub', async (t) => {
  const home = socketHome('cs-hub-');
  const pairing = path.join(home, '.claudestrator', 'telegram.json');
  await fs.mkdir(path.dirname(pairing), { recursive: true });
  await fs.writeFile(pairing, JSON.stringify({ paired: { botId: 123456789, userId: 42, chatId: 42, name: 'Ada' }, pending: null }));
  const shop = folder(SHOP);
  const blog = folder(BLOG);
  const sentA: string[] = [];
  const sentB: string[] = [];
  const common = { token: TOKEN, home, log: () => undefined, files: null, tunnel: TUNNELS.cloudflared, findTunnel: async () => null, retryMs: 50 };
  const a = new TelegramRemote({ ...common, local: () => shop.provider, api: quietTelegram(sentA) });
  t.after(() => a.dispose());
  await until(() => a.state === 'polling');
  const b = new TelegramRemote({ ...common, local: () => blog.provider, api: quietTelegram(sentB) });
  t.after(() => b.dispose());
  await until(() => a.workspaces().length === 2);
  assert.equal(b.state, 'elsewhere');
  assert.deepEqual(a.workspaces().map((w) => w.workspace.name), ['shop', 'blog']);

  // The joined window's question reaches the bot, which the hub's window runs.
  // The hub counts it once it said hello, a moment before it hears the welcome: until then its events go nowhere.
  const question: EngineEvent = { name: 'checkpoint', data: { taskId: 'blog-1', checkpoint: { id: 'approve-step', options: ['approve'], at: 'A' }, title: 'From blog' } };
  await until(() => (b.onEvent(question), sentA.some((t) => t.includes('From blog'))));
  assert.match(sentA.find((t) => t.includes('From blog'))!, /^📁 blog\n/);

  // The hub's window closes: the other one is the hub, with its own folder.
  a.dispose();
  await until(() => b.state === 'polling');
  assert.deepEqual(b.workspaces().map((w) => w.workspace.name), ['blog']);
  b.dispose();
  await until(() => b.state === 'stopped');
});

test('remote: a hub’s lock left by a process whose pid is another program’s now is taken over', async (t) => {
  const home = socketHome('cs-hub-');
  const dir = path.join(home, '.claudestrator', 'telegram');
  const lock = path.join(dir, `${crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 16)}.lock`);
  await fs.mkdir(dir, { recursive: true });
  // This test's parent lives, and is no hub.
  await fs.writeFile(lock, String(process.ppid));
  const args = { token: TOKEN, home, log: () => undefined, files: null, tunnel: TUNNELS.cloudflared, findTunnel: async () => null, retryMs: 50, local: () => folder(SHOP).provider, api: quietTelegram([]) };
  const a = new TelegramRemote(args);
  t.after(() => a.shutdown());
  await until(() => a.state === 'elsewhere');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.state, 'elsewhere', 'a moment ago it was taken or renewed: that hub polls');
  const long = (Date.now() - 5 * 60_000) / 1000;
  await fs.utimes(lock, long, long);
  await until(() => a.state === 'polling');
  assert.equal(await fs.readFile(lock, 'utf8'), String(process.pid));
});

test('remote: a hub that ends lets go of the lock last, its socket and token gone', { skip: process.platform === 'win32' && 'a named pipe has no file' }, async (t) => {
  const home = socketHome('cs-hub-');
  const a = new TelegramRemote({ token: TOKEN, home, log: () => undefined, files: null, tunnel: TUNNELS.cloudflared, findTunnel: async () => null, local: () => folder(SHOP).provider, api: quietTelegram([]) });
  await until(() => a.state === 'polling');
  const p = hubPaths({ home, botKey: crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 16) });
  const there = async (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);
  await waitFor(() => there(p.socket));
  // What is there at the moment the lock goes: the next hub, which has it from then on, puts its own at the same paths.
  let left: boolean[] | null = null;
  const rm = fs.rm;
  t.after(() => void (fs.rm = rm));
  fs.rm = async (file, options) => {
    if (String(file).endsWith('.lock')) left = [await there(p.socket), await there(p.token)];
    return rm(file, options);
  };
  await a.shutdown();
  assert.deepEqual(left, [false, false]);
});
