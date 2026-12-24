// The Telegram bot this window runs for its token: what it may do to the engine, the dashboard for the phone, the
// tunnel the phone reaches it through, and the pairing with whom it answers.
import * as vscode from 'vscode';
import * as os from 'os';
import type { Engine } from '../../core/src/engine';
import { engineOps } from '../../core/src/bridge';
import { TelegramRemote, type RemoteArgs } from '../../core/src/remote/remote';
import { tunnelKind } from '../../core/src/remote/tunnel';
import { workspaceOf, type PageOpener, type WorkspaceProvider } from '../../core/src/remote/hub';
import { TelegramError, botIdOf, botTokenFrom, httpTelegram, parseMe } from '../../core/src/remote/telegram';
import { PairingFile, newCode, newsOf, pairedWith } from '../../core/src/remote/pairing';
import type { BotEngine } from '../../core/src/remote/bot';
import { qrPath } from '../../core/src/qr';
import { which } from '../../core/src/env';
import type { EngineEvent, PhoneNews, ServerTunnel, TelegramCode, TelegramSettings, TunnelChoice } from '../../core/src/wire';
import type { HealthChecks } from './health';
import { settings } from './settings';

/** The Telegram bot's token, from @BotFather: whoever has it can sign in to the bot's Mini App, so it is a secret. */
const TELEGRAM_SECRET_KEY = 'claudestrator.telegramToken';
/** The settings of the tunnel to the phone: the fields of your server are saved one by one. */
const TUNNEL_SETTINGS = ['telegramTunnel', 'telegramTunnelHost', 'telegramTunnelUrl', 'telegramTunnelPort'];

/** The dashboard for the phone, where this build has its page. */
interface Phone {
  page: PageOpener;
  files: RemoteArgs['files'];
}

interface TelegramHostArgs {
  secrets: vscode.SecretStorage;
  root: () => string | null;
  engine: () => Engine | null;
  health: Pick<HealthChecks, 'ensureReady' | 'path'>;
  permissionReply: (args: { requestId: string; allow: boolean }) => Promise<boolean>;
  /** The phone's dashboard, null where this build has no page for it (the background engine, JetBrains). */
  phone: () => Promise<Phone | null>;
  log: RemoteArgs['log'];
  /** A token was saved or forgotten: the background engine is told. */
  changed: () => void;
}

class TelegramHost {
  /** The bot's token: one bot per process with a token, one of which polls. */
  token: string | undefined;
  /** The bot of now (remote.ts). */
  remote: TelegramRemote | null = null;
  readonly #args: TelegramHostArgs;
  /** The token the bot of now runs with. */
  #for: string | undefined;
  /** A change of the tunnel's settings, applied once they settle. */
  #tunnelTimer: NodeJS.Timeout | undefined;

  constructor(args: TelegramHostArgs) {
    this.#args = args;
  }

  /** Reads the token from the secret storage again (the background engine's changed), and runs the bot for it. */
  async reload(): Promise<void> {
    this.token = botTokenFrom({ stored: await this.#args.secrets.get(TELEGRAM_SECRET_KEY), env: process.env });
    this.#sync();
  }

  /** The tunnel program to the phone, as the settings say. */
  tunnel(): TunnelChoice {
    const v = settings().get('telegramTunnel');
    return v === 'ngrok' || v === 'ssh' ? v : 'cloudflared';
  }

  /** Your own server, for the ssh tunnel, as the settings say. */
  server(): ServerTunnel {
    const s = settings();
    const port = s.get('telegramTunnelPort');
    return { host: String(s.get('telegramTunnelHost') || '').trim(), url: String(s.get('telegramTunnelUrl') || '').trim(), port: typeof port === 'number' && Number.isInteger(port) ? port : 8787 };
  }

  /** A changed setting: the tunnel changes once the tunnel's settings settle. Whether it was one of them. */
  settingChanged(e: vscode.ConfigurationChangeEvent): boolean {
    if (!TUNNEL_SETTINGS.some((k) => e.affectsConfiguration(`claudestrator.${k}`))) return false;
    clearTimeout(this.#tunnelTimer);
    this.#tunnelTimer = setTimeout(() => this.remote?.setTunnel(tunnelKind(this.tunnel(), this.server())), 500);
    return true;
  }

  /** The bot for the token there is now: another token starts it again, none stops it. */
  #sync(): void {
    const token = this.token;
    if (this.#for === token) return;
    this.remote?.dispose();
    this.remote = null;
    this.#for = token;
    if (token) void this.#start(token).catch((e: Error) => this.#args.log('warn', `Telegram: ${e.message}`));
  }

  /** The bot, with the dashboard for the phone where this build has the page. */
  async #start(token: string): Promise<void> {
    const phone = await this.#args.phone();
    if (this.#for !== token || this.remote) return;
    const engine = this.botEngine();
    /** This window's folder as the bot and the phone have it: the same object while the folder is the same. */
    let local: { root: string; provider: WorkspaceProvider } | null = null;
    this.remote = new TelegramRemote({
      token,
      home: os.homedir(),
      local: () => {
        const root = this.#args.root();
        if (!root) return null;
        if (local?.root !== root) local = { root, provider: { workspace: workspaceOf(root), engine, page: phone ? phone.page : null, files: phone ? phone.files : null } };
        return local.provider;
      },
      files: phone ? phone.files : null,
      tunnel: tunnelKind(this.tunnel(), this.server()),
      findTunnel: (command) => which(command, this.#args.health.path()),
      log: this.#args.log,
    });
  }

  /** What the bot does to the engine: the bridge's operations (after the health checks, for what runs an agent), and the agents' questions. */
  botEngine(): BotEngine {
    const ops = engineOps(this.#args.engine);
    const ready = async (): Promise<void> => {
      await this.#args.health.ensureReady();
    };
    return {
      ops: {
        scenarios: () => ops.scenarios(),
        tasks: () => ops.tasks(),
        task: (taskId) => ops.task(taskId),
        stop: (taskId) => ops.stop(taskId),
        start: async (args) => (await ready(), ops.start(args)),
        answer: async (args) => (await ready(), ops.answer(args)),
        resume: async (taskId) => (await ready(), ops.resume(taskId)),
      },
      permissionReply: (requestId, allow) => this.#args.permissionReply({ requestId, allow }),
    };
  }

  /** Saves the bot's token once Telegram knows it; an empty one forgets it, and the bot stops. */
  async save(token: string): Promise<void> {
    const t = token.trim();
    if (t) {
      if (botIdOf(t) === null) throw new Error('That is not a bot token: @BotFather gives one like 123456789:AAH…');
      try {
        parseMe(await httpTelegram(t).call('getMe', {}));
      } catch (e) {
        if (e instanceof TelegramError && (e.code === 401 || e.code === 404)) throw new Error('Telegram does not know this token: copy it again from @BotFather');
        throw e;
      }
      await this.#args.secrets.store(TELEGRAM_SECRET_KEY, t);
    } else await this.#args.secrets.delete(TELEGRAM_SECRET_KEY);
    this.token = t || undefined;
    this.#sync();
    this.#args.changed();
  }

  /** The bot as the settings show it: its name, whom it answers, a code not yet sent. */
  async settings(): Promise<TelegramSettings> {
    const botId = this.token ? botIdOf(this.token) : null;
    const state = await new PairingFile(os.homedir()).read();
    const paired = botId === null ? null : pairedWith(state, botId);
    const p = state.pending;
    const code = p && p.botId === botId && p.expiresAt > Date.now() ? this.#code(p) : null;
    return { hasToken: Boolean(this.token), bot: this.remote?.me?.username ?? null, paired: paired ? paired.name : null, code, state: this.remote?.state ?? null, app: this.remote?.app ?? null, tunnel: this.tunnel(), server: this.server(), news: [...newsOf(state)] };
  }

  /** A code to send the bot; whoever it answered, it answers no more until the code is sent. */
  async pair(): Promise<TelegramCode> {
    const botId = this.token ? botIdOf(this.token) : null;
    if (botId === null) throw new Error('Save the bot token first');
    const pending = newCode({ botId, now: Date.now() });
    const file = new PairingFile(os.homedir());
    await file.write({ ...(await file.read()), paired: null, pending });
    return this.#code(pending);
  }

  /** The code as the page shows it: with the link that sends it, for the phone's camera, once the bot's name is known. */
  #code({ code, expiresAt }: { code: string; expiresAt: number }): TelegramCode {
    const bot = this.remote?.me?.username;
    return { code, expiresAt, qr: bot ? qrPath(`https://t.me/${bot}?start=${code}`) : null };
  }

  async unpair(): Promise<void> {
    const file = new PairingFile(os.homedir());
    await file.write({ ...(await file.read()), paired: null, pending: null });
  }

  /** Has the bot write about something by itself, or not. */
  async setNews(news: PhoneNews, on: boolean): Promise<void> {
    const file = new PairingFile(os.homedir());
    const state = await file.read();
    const rest = newsOf(state).filter((n) => n !== news);
    await file.write({ ...state, news: on ? [...rest, news] : rest });
  }

  /** A message to the paired phone, to see that it arrives. */
  async test(): Promise<void> {
    const botId = this.token ? botIdOf(this.token) : null;
    const paired = botId === null ? null : pairedWith(await new PairingFile(os.homedir()).read(), botId);
    if (!this.token || !paired) throw new Error('Pair your phone first');
    await httpTelegram(this.token).call('sendMessage', { chat_id: paired.chatId, text: 'It works: what needs you in Claudestrator comes here.' });
  }

  /** What needs you goes to your phone too, from whichever process polls the bot. */
  onEvent(e: EngineEvent): void {
    this.remote?.onEvent(e);
  }

  /** Another folder: the bot and the phone have this one now. */
  workspaceChanged(): void {
    this.remote?.workspaceChanged();
  }

  /** Before the host exits: the phone's tunnel and the bot end, so no program of this window outlives it. */
  async shutdown(): Promise<void> {
    await this.remote?.shutdown();
  }

  dispose(): void {
    clearTimeout(this.#tunnelTimer);
    this.remote?.dispose();
  }
}

export { TelegramHost, TELEGRAM_SECRET_KEY };
