// Phone & machines (page/phone.ts): what its fields and buttons ask of the host, and what stays unsaved when it says no.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { pageViews } from './helpers/page-view';

const TELEGRAM = { hasToken: true, bot: 'shop_bot', paired: null as string | null, code: null, state: 'polling', app: null, tunnel: 'cloudflared', server: { host: 'root@203.0.113.5', url: 'https://cs.example.org', port: 8787 }, news: ['needsYou', 'permission'] };
const machine = (more: object) => ({ name: 'droplet', ssh: 'dev@droplet', workspace: '~/shop', state: 'connected', error: null, retryAt: null, tasks: [], ...more });

type Bot = Partial<Omit<typeof TELEGRAM, 'code' | 'app'>> & { code?: unknown; app?: string };

interface Shown {
  telegram?: Bot;
  machines?: object[] | null;
  /** What the host refuses. */
  refuses?: string[];
}

async function shown({ telegram = {}, machines = [], refuses = [] }: Shown = {}) {
  /** What is typed in the fields, by selector. */
  const typed: Record<string, string> = {};
  const said: [string, string][] = [];
  const saved: [string, unknown][] = [];
  const page = pageViews('phone.js', {
    S: { overview: { machines, tasks: [{ status: { group: 'running' } }, { status: { group: 'done' } }] }, route: { name: 'phone' } },
    answers: { settings: { telegram: { ...TELEGRAM, ...telegram } }, telegramTest: true, ...(!refuses.includes('removeMachine') && { removeMachine: true }) },
    shell: {
      $: (sel: string) => (sel === '#view' ? { innerHTML: '' } : { value: typed[sel] ?? '', focus: () => void said.push(['focus', sel]) }),
      save: async ({ method, params, ok }: { method: string; params: unknown; ok?: string | null }) => {
        saved.push([method, params === undefined ? undefined : JSON.parse(JSON.stringify(params))]);
        if (refuses.includes(method)) return false;
        if (ok) said.push(['ok', ok]);
        return true;
      },
      attempt: async (method: string, params: unknown) => (saved.push([method, params === undefined ? undefined : JSON.parse(JSON.stringify(params))]), refuses.includes(method) ? undefined : true),
      toast: (text: string, tone: string) => void said.push([tone, text]),
      clock: (at: number) => `at ${at}`,
      debounce: () => {},
      machineTasks: (m: { name: string }) => `<tasks of ${m.name}>`,
    },
  });
  const view = page.views.phone!;
  await view.enter({ name: 'phone' });
  const press = async (action: string, dataset: Record<string, string> = {}) => void (await view.actions![action]!({ dataset }));
  return { ...page, view, typed, said, saved, press };
}

test('phone page: the bot token is saved trimmed, an empty one is not; Change opens the field over the saved one', async () => {
  const p = await shown();
  assert.doesNotMatch(p.regions['phone-bot']!, /id="tg-token"/);
  assert.match(p.regions['phone-bot']!, /@shop_bot/);
  await p.press('tg-change');
  assert.match(p.regions['phone-bot']!, /id="tg-token"[^>]*type="password"/);
  assert.deepEqual(p.said, [['focus', '#tg-token']]);
  await p.press('tg-save');
  assert.deepEqual(p.saved, []);
  assert.deepEqual(p.said.at(-1), ['warn', 'Paste the token @BotFather gave you']);
  p.typed['#tg-token'] = ' 1:AAH ';
  await p.press('tg-save');
  assert.deepEqual(p.saved, [['saveTelegram', { token: '1:AAH' }]]);
  assert.doesNotMatch(p.regions['phone-bot']!, /id="tg-token"/, 'saved: the field is closed');

  const no = await shown({ refuses: ['saveTelegram'] });
  await no.press('tg-change');
  no.typed['#tg-token'] = 'bad';
  await no.press('tg-save');
  assert.match(no.regions['phone-bot']!, /id="tg-token"/, 'refused: it stays open');
});

test('phone page: pairing, a test message, and forgetting the phone or the bot', async () => {
  const p = await shown({ telegram: { paired: 'Ann' } });
  for (const action of ['tg-pair', 'tg-test', 'tg-unpair', 'tg-forget']) await p.press(action);
  assert.deepEqual(p.saved, [['telegramPair', undefined], ['telegramTest', undefined], ['telegramUnpair', undefined], ['saveTelegram', { token: '' }]]);
  assert.equal(p.asked.filter(([m]) => m === 'settings').length, 4, 'read again after each that changes something');
  await p.view.changes!['tg-news']!({ dataset: { news: 'finished' }, checked: true });
  assert.deepEqual(p.saved.at(-1), ['telegramNews', { news: 'finished', on: true }]);
});

test('phone page: the ssh tunnel shows your server with what to set up there; its three settings are saved, up to one refused', async () => {
  const p = await shown({ telegram: { tunnel: 'ssh' } });
  const card = p.regions['phone-bot']!;
  assert.match(card, /id="tg-ssh-host"[^>]*value="root@203\.0\.113\.5"[\s\S]*id="tg-ssh-url"[^>]*value="https:\/\/cs\.example\.org"[\s\S]*id="tg-ssh-port"[^>]*value="8787"/);
  assert.match(card, /cs\.example\.org \{\n {2}reverse_proxy 127\.0\.0\.1:8787\n\}/);
  await p.view.changes!['tg-tunnel']!({ value: 'ngrok' });
  assert.deepEqual(p.saved, [['updateSetting', { key: 'telegramTunnel', value: 'ngrok' }]]);
  Object.assign(p.typed, { '#tg-ssh-host': ' me@box ', '#tg-ssh-url': ' https://a.b ', '#tg-ssh-port': '9000' });
  await p.press('tg-ssh-save');
  assert.deepEqual(p.saved.slice(1).map(([, v]) => v), [{ key: 'telegramTunnelHost', value: 'me@box' }, { key: 'telegramTunnelUrl', value: 'https://a.b' }, { key: 'telegramTunnelPort', value: 9000 }]);
  assert.deepEqual(p.said.at(-1), ['ok', 'Saved: the tunnel to your server starts']);

  const no = await shown({ telegram: { tunnel: 'ssh', server: { host: '', url: 'not one', port: 8787 } }, refuses: ['updateSetting'] });
  assert.match(no.regions['phone-bot']!, /cs\.example\.com \{/, 'an address that is none: the example');
  await no.press('tg-ssh-save');
  assert.equal(no.saved.length, 1, 'the rest is not sent');
  assert.deepEqual(no.said, []);
});

test('phone page: what keeps the bot from working, and whether the dashboard reaches the phone', async () => {
  const card = async (telegram: Bot) => (await shown({ telegram })).regions['phone-bot']!;
  assert.match(await card({ state: 'rejected' }), /Not working[\s\S]*Telegram does not know the saved token[\s\S]*id="tg-token"/);
  assert.match(await card({ state: 'conflict' }), /Something else polls @shop_bot/);
  assert.match(await card({}), /No phone yet/);
  assert.match(await card({ paired: 'Ann', app: 'https://x' }), /Connected[\s\S]*The menu button of @shop_bot opens this dashboard/);
  assert.match(await card({ paired: 'Ann' }), /does not reach the phone yet/);
  assert.match(await card({ paired: 'Ann', state: 'elsewhere' }), /Another Claudestrator window or the background engine answers/);
  assert.match(await card({ news: ['needsYou'] }), /A tool nobody answers for is denied/);
  const pair = async (telegram: Bot) => (await shown({ telegram })).regions['phone-pair']!;
  assert.match(await pair({ hasToken: false }), /Make your bot/);
  assert.match(await pair({ code: { code: 'K7', expiresAt: 5, qr: null } }), /Send the code<\/b>[\s\S]*Until at 5, send @shop_bot <code>\/start K7</);
  assert.match(await pair({ code: { code: 'K7', expiresAt: 5, qr: { side: 21, path: 'M0 0' } } }), /viewBox="0 0 21 21"[\s\S]*Scan it with the camera/);
});

test('machines page: each says how it is; its tasks open under it', async () => {
  const p = await shown({ machines: [machine({ tasks: [{ state: 'waiting' }, { state: 'running' }] }), machine({ name: 'box', tasks: [{ state: 'queued' }] }), machine({ name: 'idle' }), machine({ name: 'new', state: 'connecting' }), machine({ name: 'far', state: 'unreachable', error: 'timed out', retryAt: 9 })] });
  const list = () => p.regions['machines-list']!;
  const states = [...list().matchAll(/<b>([\w ]+)<\/b><span class="muted"[^>]*>([^<]*)<\/span><\/div><span class="badge [\w-]+">([^<]+)</g)].map((m) => m.slice(1));
  assert.deepEqual(states, [
    ['This computer', '1 active task', 'Here'],
    ['droplet', 'ssh dev@droplet, ~/shop', '1 task needs you'],
    ['box', 'ssh dev@droplet, ~/shop', '1 task working'],
    ['idle', 'ssh dev@droplet, ~/shop', 'Connected'],
    ['new', 'ssh dev@droplet, ~/shop', 'Connecting…'],
    ['far', 'timed out · tries again at at 9', 'Does not answer'],
  ]);
  assert.doesNotMatch(list(), /<tasks of/);
  await p.press('mc-open', { name: 'droplet' });
  assert.match(list(), /<tasks of droplet>/);
  assert.doesNotMatch(list(), /<tasks of box>/);
  await p.press('mc-open', { name: 'droplet' });
  assert.doesNotMatch(list(), /<tasks of/);
  assert.equal((await shown({ machines: null })).regions['machines-list'], '', 'a host that reaches no machine lists none');
});

test('machines page: a machine is added once its three fields are filled, changed under its old name, and removed', async () => {
  const p = await shown({ machines: [machine({})] });
  const head = () => p.regions['machines-head']!;
  await p.press('mc-add');
  assert.match(head(), /id="mc-name"[^>]*value=""[\s\S]*>Connect</);
  await p.press('mc-save');
  assert.deepEqual(p.said.at(-1), ['warn', 'Fill in the name, the SSH host and the folder there']);
  assert.deepEqual(p.saved, []);
  Object.assign(p.typed, { '#mc-name': ' box ', '#mc-ssh': 'dev@box', '#mc-workspace': '~/app' });
  await p.press('mc-save');
  assert.deepEqual(p.saved, [['saveMachine', { machine: { name: 'box', ssh: 'dev@box', workspace: '~/app' } }]]);
  assert.deepEqual(p.said.at(-1), ['ok', 'Connecting to box']);
  assert.doesNotMatch(head(), /mc-name/);

  await p.press('mc-edit', { name: 'droplet' });
  assert.match(head(), /id="mc-name"[^>]*value="droplet"[\s\S]*>Save</);
  await p.press('mc-save');
  assert.deepEqual(p.saved.at(-1), ['saveMachine', { was: 'droplet', machine: { name: 'box', ssh: 'dev@box', workspace: '~/app' } }]);
  await p.press('mc-edit', { name: 'droplet' });
  await p.press('mc-cancel');
  assert.match(head(), /data-action="mc-add"/);
  await p.press('mc-remove', { name: 'droplet' });
  assert.deepEqual(p.saved.at(-1), ['removeMachine', { name: 'droplet' }]);

  const no = await shown({ machines: [machine({})], refuses: ['saveMachine'] });
  await no.press('mc-edit', { name: 'droplet' });
  Object.assign(no.typed, { '#mc-name': 'droplet', '#mc-ssh': 'x', '#mc-workspace': 'y' });
  await no.press('mc-save');
  assert.match(no.regions['machines-head']!, /id="mc-name"/, 'refused: what you typed stays');
});
