// The window's integrations: which MCP server reads a tracker's tickets, Bitbucket's credentials, the Telegram bot.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import Module from 'module';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { McpServer } from '../../core/src/wire';

/** VS Code's settings and secret storage, as far as these methods use them. */
const values = new Map<string, unknown>();
const vscodeStub = {
  workspace: { getConfiguration: () => ({ get: (key: string) => values.get(key), update: async (key: string, value: unknown) => void values.set(key, value) }) },
  ConfigurationTarget: { Global: 1 },
};
/* eslint-disable @typescript-eslint/no-require-imports */
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
const { Credentials } = require('../src/credentials') as typeof import('../src/credentials');
const { McpService } = require('../src/mcp-service') as typeof import('../src/mcp-service');
const { TelegramHost } = require('../src/telegram-host') as typeof import('../src/telegram-host');
const { botTokenFrom } = require('../../core/src/remote/telegram') as typeof import('../../core/src/remote/telegram');
loader._load = load;

interface ServerArgs {
  name: string;
  state?: string | undefined;
  extra?: Partial<McpServer> | undefined;
}

const server = ({ name, state = 'connected', extra = {} }: ServerArgs): McpServer => ({ name, scope: 'user', state, ...extra });

/** The MCP servers as a check found them (or none checked yet), in a window with no workspace. */
function mcpService(servers: McpServer[], checked = true) {
  const none = (): never => {
    throw new Error('not used here');
  };
  const service = new McpService({ dir: none, root: () => null, account: () => null, command: none, env: () => ({}), changed: () => {}, emit: () => {}, untilEnded: () => {} });
  service.state = { servers, checking: false, checkedAt: checked ? new Date().toISOString() : null, error: null };
  return service;
}

/** The window's Telegram bot, over a secret storage of its own; no workspace, no engine, no phone page. */
function telegramHost() {
  const secrets = new Map<string, string>();
  const store = { store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k), get: async (k: string) => secrets.get(k) } as unknown as import('vscode').SecretStorage;
  const host = new TelegramHost({
    secrets: store,
    root: () => null,
    engine: () => null,
    health: { ensureReady: async () => {}, path: () => undefined },
    permissionReply: async () => false,
    phone: async () => null,
    log: () => {},
    changed: () => {},
  });
  return { host, secrets };
}

test('mcp: Linear tickets are read with the Linear MCP server, Jira ones with the Atlassian one', async () => {
  values.clear();
  values.set('atlassian.site', 'acme.atlassian.net');
  const orch = mcpService([server({ name: 'Atlassian' }), server({ name: 'linear-work' }), server({ name: 'linear-old', state: 'needs_auth' })]);
  assert.deepEqual(await orch.intakeServer('linear'), { server: 'linear-work', site: undefined });
  assert.deepEqual(await orch.intakeServer('atlassian'), { server: 'Atlassian', site: 'acme.atlassian.net' });
  assert.deepEqual(await orch.intakeServer(), { server: 'Atlassian', site: 'acme.atlassian.net' }, 'Atlassian unless asked otherwise');

  const none = mcpService([server({ name: 'Atlassian' }), server({ name: 'linear', state: 'failed' }), server({ name: 'linear-off', state: 'connected', extra: { disabled: true } })]);
  assert.equal(await none.intakeServer('linear'), null, 'one that failed or is off is not used');
  const unchecked = mcpService([server({ name: 'Linear', state: 'installed' })], false);
  assert.deepEqual(await unchecked.intakeServer('linear'), { server: 'Linear', site: undefined }, 'before the first check, a configured one');
});

test("credentials: Bitbucket's token is kept in secret storage, with its email or the Jira one", async () => {
  values.clear();
  const env = { BITBUCKET_EMAIL: process.env.BITBUCKET_EMAIL, BITBUCKET_API_TOKEN: process.env.BITBUCKET_API_TOKEN, ATLASSIAN_EMAIL: process.env.ATLASSIAN_EMAIL };
  delete process.env.BITBUCKET_EMAIL;
  delete process.env.BITBUCKET_API_TOKEN;
  delete process.env.ATLASSIAN_EMAIL;
  try {
    const secrets = new Map<string, string>();
    const changes: string[] = [];
    const store = { store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k), get: async (k: string) => secrets.get(k) } as unknown as import('vscode').SecretStorage;
    const creds = new Credentials({ secrets: store, changed: () => void changes.push('changed') });
    assert.equal(creds.bitbucketAuth(), null);
    assert.equal(creds.bitbucket(), null);

    values.set('atlassian.email', 'dev@acme.com');
    await creds.saveBitbucket({ email: '', token: 'bb-token-1' });
    assert.equal(secrets.get('claudestrator.bitbucketToken'), 'bb-token-1');
    assert.deepEqual(creds.bitbucketAuth(), { email: 'dev@acme.com', token: 'bb-token-1' }, "the Jira email when it has none of its own");

    await creds.saveBitbucket({ email: 'ci@acme.com' });
    assert.deepEqual(creds.bitbucketAuth(), { email: 'ci@acme.com', token: 'bb-token-1' }, 'no token given: the saved one stays');
    assert.equal(creds.bitbucket()!.auth.email, 'ci@acme.com');

    await creds.saveBitbucket({ email: 'ci@acme.com', token: '' });
    assert.equal(secrets.has('claudestrator.bitbucketToken'), false, 'forgotten');
    assert.equal(creds.bitbucketAuth(), null);

    process.env.BITBUCKET_API_TOKEN = 'from-env';
    assert.deepEqual(creds.bitbucketAuth(), { email: 'ci@acme.com', token: 'from-env' });
    assert.equal(changes.length, 2, 'the background engine is told of a saved token and a forgotten one, not of an email');
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('telegram: a Telegram token is checked before it is kept; pairing makes a code, and whom the bot answers is the user’s', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-tg-'));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const { host: orch, secrets } = telegramHost();
    await assert.rejects(orch.save('not a token'), /not a bot token/);
    assert.equal(secrets.size, 0, 'nothing kept');
    await assert.rejects(orch.pair(), /Save the bot token first/);
    assert.deepEqual(await orch.settings(), { hasToken: false, bot: null, paired: null, code: null, state: null, app: null, tunnel: 'cloudflared', server: { host: '', url: '', port: 8787 }, news: ['needsYou', 'finished', 'permission'] });

    // As if saved: Telegram is not asked here.
    orch.token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
    const code = await orch.pair();
    assert.match(code.code, /^\d{6}$/);
    assert.deepEqual((await orch.settings()).code, code);
    assert.equal(code.qr, null, 'no link while the bot has no name');
    await orch.setNews('limit', true);
    await orch.setNews('finished', false);
    assert.deepEqual((await orch.settings()).code, code, 'the code stays');
    await assert.rejects(orch.test(), /Pair your phone first/);
    const file = path.join(home, '.claudestrator', 'telegram.json');
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

    // Paired with another bot: this one answers no one.
    await fs.writeFile(file, JSON.stringify({ paired: { botId: 1, userId: 42, chatId: 42, name: 'Ada' }, pending: null }));
    assert.equal((await orch.settings()).paired, null);
    await fs.writeFile(file, JSON.stringify({ paired: { botId: 123456789, userId: 42, chatId: 42, name: 'Ada' }, pending: null }));
    assert.equal((await orch.settings()).paired, 'Ada');
    await orch.setNews('permission', false);
    const { fetch } = globalThis;
    const sent: unknown[] = [];
    globalThis.fetch = (async (url: unknown, init: { body: string }) => (sent.push([String(url).split('/').at(-1), JSON.parse(init.body)]), new Response(JSON.stringify({ ok: true, result: {} })))) as typeof globalThis.fetch;
    try {
      await orch.test();
    } finally {
      globalThis.fetch = fetch;
    }
    assert.deepEqual(sent, [['sendMessage', { chat_id: 42, text: 'It works: what needs you in Claudestrator comes here.' }]]);
    await orch.unpair();
    assert.equal((await orch.settings()).paired, null);
    assert.deepEqual((await orch.settings()).news, ['needsYou', 'finished'], 'what it writes about stays for the next phone');

    await orch.save('');
    assert.equal(orch.token, undefined);
    assert.ok(!orch.remote, 'no bot');
  } finally {
    process.env.HOME = saved;
  }
});

test('telegram: a machine with no window gets its bot token from the environment, and a saved one wins', () => {
  assert.equal(botTokenFrom({ stored: undefined, env: { TELEGRAM_BOT_TOKEN: ' 123:AAH ' } }), '123:AAH');
  assert.equal(botTokenFrom({ stored: '1:saved', env: { TELEGRAM_BOT_TOKEN: '2:env' } }), '1:saved');
  assert.equal(botTokenFrom({ stored: undefined, env: {} }), undefined);
  assert.equal(botTokenFrom({ stored: '', env: { TELEGRAM_BOT_TOKEN: '  ' } }), undefined);
});
