// The Telegram bot: what needs you reaches your phone, with the answers as buttons, and a few commands to look at and
// start tasks. It answers one person (pairing.ts) and stays silent for everyone else. It polls Telegram (`getUpdates`),
// so nothing on this computer listens to the internet.
//
// What it says is the least a decision needs: the task's title, the question, the agent, and for a tool the agent asks
// to use, what it would do (its command or file): Allow without it would be blind, so one not shown whole is allowed on
// the dashboard only. The plan and diffs stay on this computer, and what looks like a credential is put out: what the
// bot sends passes through Telegram's servers.
//
// It speaks for every folder Claudestrator has open (hub.ts): each event comes with its folder, each button names the
// folder it acts in, and with more than one folder each message says which.
import * as crypto from 'node:crypto';
import { CHECKPOINT_TITLE } from '../describe';
import { appliesChanges, needsYes } from '../protocol';
import { redact } from '../secrets';
import type { BridgeOps, TaskReport } from '../bridge';
import type { EngineEvent, PhoneNews } from '../wire';
import { TelegramError, parseSent, parseUpdate, type TelegramApi, type Update } from './telegram';
import { claim, newsOf, pairedWith, type Paired, type PairingState } from './pairing';
import type { Workspace, WorkspaceProvider } from './hub';

type BotOps = Pick<BridgeOps, 'scenarios' | 'tasks' | 'task' | 'start' | 'answer' | 'stop' | 'resume'>;

/** What the bot does to the engine: the bridge's operations, and an answer to an agent's question. */
interface BotEngine {
  ops: BotOps;
  /**
   * Whether the answer reached the engine that waited for it: false when nothing waits (it was answered, or timed
   * out), an error when the engine could not be reached. A folder of this process answers at once, another window's
   * after the round trip.
   */
  permissionReply(requestId: string, allow: boolean): boolean | Promise<boolean>;
}

interface PairingStore {
  read(): Promise<PairingState>;
  write(state: PairingState): Promise<void>;
}

interface BotClock {
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

interface BotArgs {
  api: TelegramApi;
  botId: number;
  /** The folders open now: this process's first. */
  workspaces: () => readonly WorkspaceProvider[];
  pairing: PairingStore;
  clock?: BotClock;
  log: (level: 'info' | 'warn', message: string) => void;
}

/** Why polling ended: told to, another process polls this bot, or Telegram does not know the token. */
type BotEnd = 'stopped' | 'conflict' | 'rejected';

/** What a button does. Its `callback_data` is a key into a map of these: Telegram allows only 64 bytes there. */
type Action = { ws: string } & (
  | { kind: 'permission'; requestId: string; allow: boolean }
  | { kind: 'answer'; taskId: string; at: string; option: string; confirmed: boolean }
  | { kind: 'cancel'; taskId: string; at: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'stop'; taskId: string }
  | { kind: 'resume'; taskId: string }
  | { kind: 'new-in'; text: string }
  | { kind: 'new'; text: string; scenario: string }
);

/** An action with the message its button is on: null until Telegram has said that message's id. */
interface Remembered {
  action: Action;
  messageId: number | null;
}

/** A button: what it does here, or the Mini App it opens (at a task, with `task`). */
type Button = { text: string; action: Action } | { text: string; app: string };
/** Buttons as Telegram takes them under a message. */
type Keyboard = { inline_keyboard: ({ text: string; callback_data: string } | { text: string; web_app: { url: string } })[][] };

/** A question of a task the bot has shown, with its buttons: the latest per task. */
interface ShownCheckpoint {
  messageId: number;
  ws: string;
  taskId: string;
  id: string;
  at: string;
  options: string[];
  text: string;
}

/** A question to the user, `Reply` forced: their reply is the feedback of this answer. */
interface FeedbackPrompt {
  ws: string;
  taskId: string;
  at: string;
  option: string;
}

const POLL_TIMEOUT_S = 50;
const BACKOFF_MS = [1000, 2000, 5000, 15_000, 30_000, 60_000];
/** Buttons remembered; the oldest go first. A button older than that says it is out of date. */
const MAX_ACTIONS = 2000;
/** A message is at most 4096 characters. */
const MAX_TEXT = 4000;
const LIST_TASKS = 10;
/** Wrong pairing codes from one person, or from all, before the pending code is ended. */
const PAIR_TRIES = 5;
const PAIR_TRIES_ALL = 25;

/** The answers as buttons say them: short, the page's longer labels do not fit a phone's row. */
const OPTION_LABEL: Record<string, string> = {
  approve: 'Approve',
  'approve-post': 'Approve & post to Jira',
  change: 'Request changes',
  retry: 'Retry',
  continue: 'Continue',
  stop: 'Stop task',
  apply: 'Apply',
  skip: 'Skip',
  push: 'Push',
  'push-comment': 'Push & comment on Jira',
  local: 'Keep local',
  post: 'Post the review',
  both: 'Sub-tasks too',
  close: 'Sub-tasks only',
};
/** The answers that need words, as the page asks for them: the bot asks for a reply first. */
const FEEDBACK_REQUIRED: Readonly<Record<string, readonly string[]>> = { 'approve-step': ['retry'], 'approve-plan': ['change'], 'confirm-push': ['change'] };

/** What each event is told as; one without a name here is told whatever you chose (it only edits a message sent before). */
const NEWS_OF: Partial<Record<EngineEvent['name'], PhoneNews>> = { checkpoint: 'needsYou', finished: 'finished', permission: 'permission', limits: 'limit' };
/** From this share of a window on, a limit is almost used up. */
const LIMIT_NEAR = 90;

const STATE_ICON: Record<string, string> = { waiting: '⏸', running: '▶️', elsewhere: '▶️', queued: '⏳', done: '✅', failed: '❌', corrupt: '❌', stopped: '⏹', interrupted: '⚠️', ready: '○' };
const RUNNING = new Set(['running', 'elsewhere', 'queued']);
const RESUMABLE = new Set(['stopped', 'failed', 'interrupted', 'ready']);

const HELP = [
  '/open: the dashboard, on your phone',
  '/tasks: the latest tasks',
  '/task <id>: one task, with what you can do with it',
  '/new <what to do>: start a task',
  'Questions of your tasks and their agents come here as they are asked.',
].join('\n');

const COMMANDS = [
  { command: 'open', description: 'The dashboard, on your phone' },
  { command: 'tasks', description: 'The latest tasks' },
  { command: 'task', description: 'One task: /task <id>' },
  { command: 'new', description: 'Start a task: /new <what to do>' },
  { command: 'help', description: 'What the bot does' },
];

/** The most of a tool's input a message shows. */
const MAX_INPUT = 800;

/** Text of an agent's or a tool's as one plain line: line breaks, control and invisible characters go. */
const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ');

/**
 * What a tool would do, as one short plain line (a message has no markup, so nothing in it can be read as one): the
 * command, the file, the address or the pattern; else its input as JSON. `whole`: the line says all of it, bar runs of
 * spaces. One that is cut, spans lines, hides characters or holds a credential (put out here) does not.
 */
function describeInput(input: unknown): { text: string; whole: boolean } {
  let text: string;
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const fields = input as Record<string, unknown>;
    const key = ['command', 'file_path', 'path', 'url', 'pattern', 'query'].find((k) => typeof fields[k] === 'string');
    text = key ? String(fields[key]) : JSON.stringify(input);
  } else text = typeof input === 'string' ? input : JSON.stringify(input) ?? '';
  const flat = plain(text);
  // Before it is cut: half a token would no longer look like one.
  const safe = redact(flat, []);
  const line = safe.replace(/ {2,}/g, ' ').trim();
  return { text: line === '{}' ? '' : cut(line, MAX_INPUT), whole: flat === text && safe === flat && line.length <= MAX_INPUT };
}

const label = (option: string): string => OPTION_LABEL[option] ?? option;
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** When a window starts again, on this computer's clock: the weekly one is days away, so with the day. */
const resetTime = (ms: number): string => new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * The question about an agent's changes to the repos' settings, with the files it changed. "Apply" only when the
 * message names all of them: else it would take a change you were not told of, so the dashboard asks.
 */
function namingChanges<T extends Pick<ShownCheckpoint, 'text' | 'options'>>(cp: T, files: readonly string[]): T {
  const text = `${cp.text}\n${files.map(plain).join('\n')}`;
  if (files.length && text.length <= MAX_TEXT) return { ...cp, text };
  return { ...cp, text: `${cp.text}\nRead and apply them on the dashboard.`, options: cp.options.filter((o) => o !== 'apply') };
}

const icon = (state: string): string => STATE_ICON[state] ?? '•';
const questionOf = (id: string): string => CHECKPOINT_TITLE[id] ?? id;
/** A task, or an agent's question, of a folder: ids are a folder's own. */
const keyOf = (ws: string, id: string): string => `${ws}\n${id}`;

/** `/cmd@bot args` → its name and what follows; null for a text that is no command. */
function parseCommand(text: string): { name: string; args: string } | null {
  const m = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!.toLowerCase(), args: (m[2] ?? '').trim() } : null;
}

const realClock: BotClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    }),
};

interface SendArgs {
  chatId: number;
  text: string;
  rows?: readonly (readonly Button[])[] | undefined;
}

interface EditArgs {
  chatId: number;
  messageId: number;
  text: string;
  rows?: readonly (readonly Button[])[] | undefined;
}

interface ButtonsArgs {
  chatId: number;
  messageId: number;
  rows: readonly (readonly Button[])[];
}

interface AckArgs {
  callbackId: string;
  text?: string | undefined;
  alert?: boolean | undefined;
}

interface RetireArgs {
  chat: number;
  ws: string;
  taskId: string;
  answered?: string | undefined;
}

interface PressArgs {
  chat: number;
  callbackId: string;
  messageId: number;
  data: string;
}

interface TaskArgs {
  chat: number;
  taskId: string;
  ws?: string | undefined;
}

interface ScenariosArgs {
  chat: number;
  p: WorkspaceProvider;
  text: string;
  messageId?: number | undefined;
}

class TelegramBot {
  readonly #a: BotArgs;
  readonly #clock: BotClock;
  readonly #abort = new AbortController();
  readonly #actions = new Map<string, Remembered>();
  /**
   * What the keys of this bot's buttons begin with. The messages outlive the process: a button of the bot before it
   * must be unknown here, not the action this one gave the same number.
   */
  readonly #run = crypto.randomBytes(6).toString('base64url');
  #seq = 0;
  /** The latest question shown per task (keyOf). */
  readonly #checkpoints = new Map<string, ShownCheckpoint>();
  /** The message of each agent's question, by folder and request (keyOf). */
  readonly #permissions = new Map<string, number>();
  readonly #prompts = new Map<number, FeedbackPrompt>();
  /** What the engine tells, one at a time: a task's question before its end. */
  #queue: Promise<void> = Promise.resolve();
  /** Pairing: what comes one at a time (see #serially), and the wrong codes tried against the pending one. */
  #pairing: Promise<void> = Promise.resolve();
  /** The windows told to be almost used up, by name and when they start again: each is told once. */
  readonly #limitsTold = new Set<string>();
  #tries: { code: string | null; byUser: Map<number, number> } = { code: null, byUser: new Map() };
  /** The Mini App's address while its tunnel is up; null: no dashboard on the phone now. */
  #app: string | null = null;

  constructor(args: BotArgs) {
    this.#a = args;
    this.#clock = args.clock ?? realClock;
  }

  /** Polls until stopped, or until polling cannot go on (another process polls this bot, a token Telegram rejects). */
  async run(): Promise<BotEnd> {
    const signal = this.#abort.signal;
    let offset = 0;
    let failures = 0;
    try {
      await this.#call('setMyCommands', { commands: COMMANDS });
    } catch (e) {
      const end = this.#fatal(e);
      if (end) return end;
    }
    while (!signal.aborted) {
      let result: unknown;
      try {
        result = await this.#a.api.call('getUpdates', { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message', 'callback_query'] }, signal);
      } catch (e) {
        if (signal.aborted) break;
        const end = this.#fatal(e);
        if (end) return end;
        const wait = e instanceof TelegramError && e.retryAfter !== null ? e.retryAfter * 1000 : BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]!;
        if (failures === 0) this.#a.log('warn', `Telegram: ${(e as Error).message}; trying again`);
        failures++;
        await this.#clock.sleep(wait, signal);
        continue;
      }
      if (failures) this.#a.log('info', 'Telegram: reachable again');
      failures = 0;
      for (const raw of Array.isArray(result) ? result : []) {
        const update = parseUpdate(raw);
        if (!update) continue;
        offset = Math.max(offset, update.updateId + 1);
        // Each on its own: starting a task must not hold up the next button.
        this.#handle(update).catch((e: Error) => this.#a.log('warn', `Telegram: ${e.message}`));
      }
    }
    return 'stopped';
  }

  stop(): void {
    this.#abort.abort();
  }

  /** What a folder's engine says; the bot passes on what needs the person, to the person it is paired with. */
  onEvent(ws: Workspace, e: EngineEvent): void {
    switch (e.name) {
      case 'permission':
      case 'permissionDone':
      case 'checkpoint':
      case 'finished':
      case 'limits':
        this.#queue = this.#queue.then(() => this.#notify(ws, e)).catch((err: Error) => this.#a.log('warn', `Telegram: ${err.message}`));
        return;
      default:
        return;
    }
  }

  /** The Mini App is at this address now (null: not reachable): the chat's menu button opens it. */
  setApp(url: string | null): void {
    this.#app = url;
    this.#queue = this.#queue.then(async () => {
      const owner = await this.#owner();
      if (owner) await this.#menu(owner.chatId);
    }).catch((err: Error) => this.#a.log('warn', `Telegram: ${err.message}`));
  }

  async #menu(chatId: number): Promise<void> {
    await this.#call('setChatMenuButton', { chat_id: chatId, menu_button: this.#app ? { type: 'web_app', text: 'Claudestrator', web_app: { url: this.#app } } : { type: 'default' } });
  }

  /** A button that opens the dashboard on the phone, at a folder and a task; none while it is not reachable. */
  #open(ws?: string, taskId?: string): Button[] {
    if (!this.#app) return [];
    const query = new URLSearchParams({ ...(ws && { ws }), ...(taskId && { task: taskId }) }).toString();
    return [{ text: 'Open', app: query ? `${this.#app}/?${query}` : this.#app }];
  }

  /** The folder of an id, while it is open. */
  #provider(ws: string): WorkspaceProvider {
    const p = this.#a.workspaces().find((x) => x.workspace.id === ws);
    if (!p) throw new Error('That folder is no longer open in Claudestrator');
    return p;
  }

  /** With more than one folder open, a message says which it is about. */
  #where(ws: Workspace): string {
    return this.#a.workspaces().length > 1 ? `📁 ${ws.name}\n` : '';
  }

  /** Settled: every event so far passed on (tests wait on it). */
  get idle(): Promise<void> {
    return this.#queue;
  }

  /** A failure polling cannot go on after, as the end it is; null for one that may pass. */
  #fatal(e: unknown): BotEnd | null {
    if (!(e instanceof TelegramError)) return null;
    if (e.code === 409) {
      this.#a.log('warn', 'Telegram: another process polls this bot (another Claudestrator, or something else with its token), so this one does not');
      return 'conflict';
    }
    if (e.code === 401 || e.code === 404) {
      this.#a.log('warn', 'Telegram does not know this bot token: make a new one with @BotFather and save it in the settings');
      return 'rejected';
    }
    return null;
  }

  async #owner(): Promise<Paired | null> {
    return pairedWith(await this.#a.pairing.read(), this.#a.botId);
  }

  // ---------- Telegram ----------

  /** A method, once more after the wait Telegram asks for with a 429. */
  async #call(method: string, params: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.#a.api.call(method, params);
    } catch (e) {
      if (!(e instanceof TelegramError) || e.retryAfter === null) throw e;
      await this.#clock.sleep(e.retryAfter * 1000, this.#abort.signal);
      return this.#a.api.call(method, params);
    }
  }

  #keyboard(rows: readonly (readonly Button[])[], messageId: number | null): Keyboard {
    return { inline_keyboard: rows.filter((row) => row.length).map((row) => row.map((b) => ('app' in b ? { text: b.text, web_app: { url: b.app } } : { text: b.text, callback_data: this.#remember({ action: b.action, messageId }) }))) };
  }

  /** The buttons of a message, if it has any. */
  #markup(rows: readonly (readonly Button[])[] | undefined, messageId: number | null): { reply_markup?: Keyboard } {
    return rows && rows.some((row) => row.length) ? { reply_markup: this.#keyboard(rows, messageId) } : {};
  }

  #remember(button: Remembered): string {
    const key = `${this.#run}${(++this.#seq).toString(36)}`;
    this.#actions.set(key, button);
    if (this.#actions.size > MAX_ACTIONS) this.#actions.delete(this.#actions.keys().next().value!);
    return key;
  }

  async #send({ chatId, text, rows }: SendArgs): Promise<number> {
    const markup = this.#markup(rows, null);
    const messageId = parseSent(await this.#call('sendMessage', { chat_id: chatId, text: cut(text, MAX_TEXT), ...markup }));
    for (const b of markup.reply_markup?.inline_keyboard.flat() ?? []) {
      const button = 'callback_data' in b ? this.#actions.get(b.callback_data) : undefined;
      if (button) button.messageId = messageId;
    }
    return messageId;
  }

  /** The message's text again, its buttons replaced (none: gone). */
  async #edit({ chatId, messageId, text, rows }: EditArgs): Promise<void> {
    await this.#call('editMessageText', { chat_id: chatId, message_id: messageId, text: cut(text, MAX_TEXT), ...this.#markup(rows, messageId) });
  }

  async #buttons({ chatId, messageId, rows }: ButtonsArgs): Promise<void> {
    await this.#call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: this.#keyboard(rows, messageId) });
  }

  /** The spinner on a pressed button stops; `text` shows for a moment (an alert, for what went wrong). */
  async #ack({ callbackId, text, alert = false }: AckArgs): Promise<void> {
    await this.#call('answerCallbackQuery', { callback_query_id: callbackId, ...(text && { text: cut(text, 200), show_alert: alert }) }).catch(() => undefined);
  }

  // ---------- what the engine says ----------

  async #notify(w: Workspace, e: EngineEvent): Promise<void> {
    const state = await this.#a.pairing.read();
    const owner = pairedWith(state, this.#a.botId);
    const news = NEWS_OF[e.name];
    if (!owner || (news && !newsOf(state).includes(news))) return;
    const chat = owner.chatId;
    const ws = w.id;
    switch (e.name) {
      case 'permission': {
        const r = e.data;
        const { text: what, whole } = describeInput(r.input);
        const text = `${this.#where(w)}🔐 ${r.taskId}: ${r.agent}${r.repo ? ` @ ${r.repo}` : ''} asks to use ${r.tool}${what ? `:\n${what}` : '.'}${whole ? '' : '\nThis is not all of it: read and allow it on the dashboard.'}\nUnanswered, it is denied.`;
        const id = await this.#send({ chatId: chat, text, rows: [[...(whole ? [{ text: 'Allow', action: { ws, kind: 'permission', requestId: r.requestId, allow: true } } as const] : []), { text: 'Deny', action: { ws, kind: 'permission', requestId: r.requestId, allow: false } }], this.#open(ws, r.taskId)] });
        this.#permissions.set(keyOf(ws, r.requestId), id);
        return;
      }
      case 'permissionDone': {
        const key = keyOf(ws, e.data);
        const id = this.#permissions.get(key);
        if (id === undefined) return;
        this.#permissions.delete(key);
        await this.#edit({ chatId: chat, messageId: id, text: `${this.#where(w)}🔐 Answered in Claudestrator.` });
        return;
      }
      case 'checkpoint': {
        const { taskId, checkpoint: cp, title } = e.data;
        const asked = cp.id === 'protected-changes' ? (await this.#provider(ws).engine.ops.task(taskId).catch(() => null))?.checkpoint : null;
        await this.#showCheckpoint(chat, { ...(asked?.at === cp.at && { files: asked.files }), ws, taskId, id: cp.id, at: cp.at, options: cp.options, text: `${this.#where(w)}⏸ ${title}\n${questionOf(cp.id)} · ${taskId}` });
        return;
      }
      case 'finished': {
        const { taskId } = e.data;
        await this.#retire({ chat, ws, taskId });
        const report = await this.#provider(ws).engine.ops.task(taskId).catch(() => null);
        await this.#send({ chatId: chat, text: `${this.#where(w)}${report ? this.#reportText(report) : `${taskId} ended.`}`, rows: [[{ text: 'Details', action: { ws, kind: 'task', taskId } }, ...this.#open(ws, taskId)]] });
        return;
      }
      case 'limits':
        for (const [label, window] of [['5-hour', e.data.fiveHour], ['weekly', e.data.sevenDay]] as const) {
          const key = `${label}:${window?.resetsAt ?? ''}`;
          if (!window || window.pct < LIMIT_NEAR || this.#limitsTold.has(key)) continue;
          this.#limitsTold.add(key);
          await this.#send({ chatId: chat, text: `⚠️ ${window.pct}% of the ${label} limit is used${window.resetsAt ? `; it starts again ${resetTime(window.resetsAt * 1000)}` : ''}.` });
        }
        return;
      default:
        return;
    }
  }

  /** Shows a task's question with its answers; the one shown before for the task loses its buttons. */
  async #showCheckpoint(chat: number, { files, ...asked }: Omit<ShownCheckpoint, 'messageId'> & { files?: string[] | undefined }): Promise<void> {
    const cp = asked.id === 'protected-changes' ? namingChanges(asked, files ?? []) : asked;
    await this.#retire({ chat, ws: cp.ws, taskId: cp.taskId });
    const messageId = await this.#send({ chatId: chat, text: cp.text, rows: this.#answerRows(cp) });
    this.#checkpoints.set(keyOf(cp.ws, cp.taskId), { ...cp, messageId });
  }

  #answerRows(cp: Pick<ShownCheckpoint, 'ws' | 'taskId' | 'at' | 'options'>): Button[][] {
    const buttons = cp.options.map((option) => ({ text: label(option), action: { ws: cp.ws, kind: 'answer', taskId: cp.taskId, at: cp.at, option, confirmed: false } as const }));
    const rows: Button[][] = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    // The plan, the diff, what failed: read on the phone before answering.
    rows.push(this.#open(cp.ws, cp.taskId));
    return rows;
  }

  /** The task's question shown before is no longer the one to answer: its buttons go. */
  async #retire({ chat, ws, taskId, answered }: RetireArgs): Promise<void> {
    const key = keyOf(ws, taskId);
    const shown = this.#checkpoints.get(key);
    if (!shown) return;
    this.#checkpoints.delete(key);
    await this.#edit({ chatId: chat, messageId: shown.messageId, text: answered ? `${shown.text}\n→ ${answered}` : shown.text }).catch(() => undefined);
  }

  #reportText(r: TaskReport): string {
    const prs = Object.entries(r.prs).map(([repo, url]) => `${repo}: ${url}`);
    return [`${icon(r.state)} ${r.title}`, `${r.status} · ${r.taskId} · ${r.scenario}`, ...(r.checkpoint ? [`Waits for: ${questionOf(r.checkpoint.id)}`] : []), ...(r.error ? [`Error: ${cut(redact(r.error, []), 300)}`] : []), ...prs].join('\n');
  }

  // ---------- what the person does ----------

  async #handle(u: Update): Promise<void> {
    if (u.kind === 'other') return;
    const state = await this.#a.pairing.read();
    const owner = pairedWith(state, this.#a.botId);
    if (u.kind === 'callback') {
      if (!owner || u.userId !== owner.userId) return this.#ack({ callbackId: u.callbackId });
      return this.#press({ chat: owner.chatId, callbackId: u.callbackId, messageId: u.messageId, data: u.data });
    }
    const cmd = parseCommand(u.text);
    if (!owner) {
      // One at a time: each reads the pairing, and writes it back whole.
      if (cmd && cmd.name === 'start' && cmd.args) return this.#serially(() => this.#claim(u, cmd.args));
      return;
    }
    if (u.userId !== owner.userId) return;
    const chat = owner.chatId;
    const prompt = u.replyTo === null ? undefined : this.#prompts.get(u.replyTo);
    if (prompt && !cmd) {
      this.#prompts.delete(u.replyTo!);
      return this.#answer(chat, { ...prompt, feedback: u.text });
    }
    switch (cmd?.name) {
      case 'tasks':
        return this.#tasks(chat);
      case 'task':
        if (!cmd.args) return void (await this.#send({ chatId: chat, text: 'Which task? /task <id>, or pick one in /tasks.' }));
        return this.#task({ chat, taskId: cmd.args });
      case 'new':
        return this.#newTask(chat, cmd.args);
      case 'open':
        await this.#send({ chatId: chat, text: this.#app ? 'The dashboard, on your phone:' : 'The dashboard is not reachable from your phone now: its tunnel is not up on the computer (see Setup → Phone & machines).', rows: [this.#open()] });
        return;
      default:
        await this.#send({ chatId: chat, text: HELP });
    }
  }

  /** Runs `job` after the ones before it: pairing reads, changes and writes one file, so two must not interleave. */
  #serially<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#pairing.then(job, job);
    this.#pairing = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * A `/start <code>` of someone not paired. Whether a code is pending is not told: the answer to a wrong one is the
   * same either way. A wrong one does not end the pending code, except after PAIR_TRIES of them from the same person
   * (or PAIR_TRIES_ALL in all): then the code is gone, and the settings make another.
   */
  async #claim(u: Extract<Update, { kind: 'message' }>, code: string): Promise<void> {
    const state = await this.#a.pairing.read();
    if (pairedWith(state, this.#a.botId)) return;
    const pending = state.pending && state.pending.botId === this.#a.botId ? state.pending : null;
    const now = this.#clock.now();
    const r = claim({ state, botId: this.#a.botId, code, userId: u.userId, chatId: u.chatId, name: u.name, now });
    if (r.paired) {
      await this.#a.pairing.write(r.state);
      this.#tries = { code: null, byUser: new Map() };
      this.#a.log('info', `Telegram: the bot answers ${u.name} now`);
      await this.#send({ chatId: u.chatId, text: `Paired with Claudestrator.\n\n${HELP}` });
      if (this.#app) await this.#menu(u.chatId);
      return;
    }
    if (pending) {
      if (r.state !== state) await this.#endPending(pending.code);
      else {
        if (this.#tries.code !== pending.code) this.#tries = { code: pending.code, byUser: new Map() };
        const mine = (this.#tries.byUser.get(u.userId) ?? 0) + 1;
        this.#tries.byUser.set(u.userId, mine);
        const all = [...this.#tries.byUser.values()].reduce((sum, n) => sum + n, 0);
        if (mine >= PAIR_TRIES || all >= PAIR_TRIES_ALL) {
          this.#a.log('warn', 'Telegram: too many wrong pairing codes; the pending code is ended');
          await this.#endPending(pending.code);
          this.#tries = { code: null, byUser: new Map() };
        }
      }
    }
    await this.#send({ chatId: u.chatId, text: 'That code is wrong or expired. Make a new one in Claudestrator’s settings.' });
  }

  /** Ends the pending code `code` as the file has it now: a new one the settings wrote since it was read stays. */
  async #endPending(code: string): Promise<void> {
    const now = await this.#a.pairing.read();
    if (now.pending?.code === code) await this.#a.pairing.write({ ...now, pending: null });
  }

  async #press({ chat, callbackId, messageId, data }: PressArgs): Promise<void> {
    const button = this.#actions.get(data);
    // One pressed before Telegram's answer to its sending came has no message yet: its key alone says it is this bot's.
    if (!button || (button.messageId !== null && button.messageId !== messageId)) return this.#ack({ callbackId, text: 'This button is out of date: see /tasks', alert: true });
    const { action } = button;
    try {
      switch (action.kind) {
        case 'permission': {
          // Said only once the engine has it: a window that cannot be reached leaves the buttons for another try.
          const ok = await this.#provider(action.ws).engine.permissionReply(action.requestId, action.allow);
          this.#permissions.delete(keyOf(action.ws, action.requestId));
          await this.#edit({ chatId: chat, messageId, text: ok ? `🔐 ${action.allow ? 'Allowed' : 'Denied'}.` : '🔐 It no longer waits for an answer.' });
          return this.#ack({ callbackId });
        }
        case 'answer': {
          const shown = this.#checkpoints.get(keyOf(action.ws, action.taskId));
          if (!shown || shown.at !== action.at) return this.#ack({ callbackId, text: 'This question is no longer open: see /task ' + action.taskId, alert: true });
          if ((FEEDBACK_REQUIRED[shown.id] ?? []).includes(action.option)) {
            const id = await this.#call('sendMessage', { chat_id: chat, text: `${label(action.option)}: what should change? Reply to this message.`, reply_markup: { force_reply: true, input_field_placeholder: 'What to change' } });
            this.#prompts.set(parseSent(id), { ws: action.ws, taskId: action.taskId, at: action.at, option: action.option });
            return this.#ack({ callbackId });
          }
          if (needsYes(shown.id, action.option) && !action.confirmed) {
            await this.#buttons({ chatId: chat, messageId, rows: [[{ text: `Yes: ${label(action.option)}`, action: { ...action, confirmed: true } }, { text: 'Back', action: { ws: action.ws, kind: 'cancel', taskId: action.taskId, at: action.at } }]] });
            return this.#ack({ callbackId, text: appliesChanges(shown.id, action.option) ? 'It writes these files into the repos’ settings. Sure?' : `${label(action.option)} sends it out. Sure?` });
          }
          await this.#ack({ callbackId });
          return this.#answer(chat, action);
        }
        case 'cancel': {
          const shown = this.#checkpoints.get(keyOf(action.ws, action.taskId));
          if (shown && shown.at === action.at) await this.#buttons({ chatId: chat, messageId, rows: this.#answerRows(shown) });
          return this.#ack({ callbackId });
        }
        case 'task':
          await this.#ack({ callbackId });
          return this.#task({ chat, taskId: action.taskId, ws: action.ws });
        case 'stop':
          await this.#provider(action.ws).engine.ops.stop(action.taskId);
          await this.#buttons({ chatId: chat, messageId, rows: [] });
          return this.#ack({ callbackId, text: 'Stopped' });
        case 'resume':
          await this.#provider(action.ws).engine.ops.resume(action.taskId);
          await this.#buttons({ chatId: chat, messageId, rows: [] });
          return this.#ack({ callbackId, text: 'Resumed' });
        case 'new-in':
          await this.#ack({ callbackId });
          return this.#scenarios({ chat, p: this.#provider(action.ws), text: action.text, messageId });
        case 'new': {
          const p = this.#provider(action.ws);
          const r = await p.engine.ops.start({ text: action.text, scenario: action.scenario });
          await this.#edit({ chatId: chat, messageId, text: `${this.#where(p.workspace)}▶️ ${r.created ? 'Started' : 'Already there'}: ${r.taskId}\n${cut(action.text, 300)}`, rows: [[{ text: 'Details', action: { ws: action.ws, kind: 'task', taskId: r.taskId } }, ...this.#open(action.ws, r.taskId)]] });
          return this.#ack({ callbackId });
        }
        default: {
          const unknown: never = action;
          return unknown;
        }
      }
    } catch (e) {
      return this.#ack({ callbackId, text: (e as Error).message, alert: true });
    }
  }

  /** `confirmed`: the person pressed Yes on what it does (an answer that needs it is not done without). */
  async #answer(chat: number, a: { ws: string; taskId: string; at: string; option: string; feedback?: string; confirmed?: boolean }): Promise<void> {
    try {
      await this.#provider(a.ws).engine.ops.answer({ taskId: a.taskId, option: a.option, at: a.at, ...(a.feedback && { feedback: a.feedback }), ...(a.confirmed && { confirmed: true }) });
    } catch (e) {
      await this.#retire({ chat, ws: a.ws, taskId: a.taskId });
      await this.#send({ chatId: chat, text: `Not answered: ${(e as Error).message}` });
      return;
    }
    await this.#retire({ chat, ws: a.ws, taskId: a.taskId, answered: label(a.option) });
  }

  /** The latest tasks of every folder open, a folder's under its name when there is more than one. */
  async #tasks(chat: number): Promise<void> {
    const providers = this.#a.workspaces();
    if (!providers.length) return void (await this.#send({ chatId: chat, text: 'No folder is open in Claudestrator.' }));
    const lists = await Promise.all(providers.map(async (p) => ({ p, tasks: (await p.engine.ops.tasks().catch(() => [])).slice(0, LIST_TASKS) })));
    const many = providers.length > 1;
    const lines: string[] = [];
    const rows: Button[][] = [];
    for (const { p, tasks } of lists) {
      if (many) lines.push(`📁 ${p.workspace.name}${tasks.length ? '' : ': no tasks'}`);
      for (const t of tasks) {
        lines.push(`${many ? '  ' : ''}${icon(t.state)} ${cut(t.title, 80)}\n${many ? '      ' : '    '}${t.status} · ${t.taskId}`);
        rows.push([{ text: `${icon(t.state)} ${many ? `${cut(p.workspace.name, 14)} · ` : ''}${cut(t.title, 40)}`, action: { ws: p.workspace.id, kind: 'task', taskId: t.taskId } }]);
      }
    }
    if (!rows.length) return void (await this.#send({ chatId: chat, text: 'No tasks yet. /new <what to do> starts one.' }));
    await this.#send({ chatId: chat, text: lines.join('\n'), rows });
  }

  /** A task, of the folder given or of the first open folder that has it. */
  async #task({ chat, taskId, ws }: TaskArgs): Promise<void> {
    const providers = ws ? [this.#provider(ws)] : this.#a.workspaces();
    let found: { r: TaskReport; p: WorkspaceProvider } | null = null;
    let error = `No folder open in Claudestrator has a task ${taskId}`;
    for (const p of providers) {
      try {
        found = { r: await p.engine.ops.task(taskId), p };
        break;
      } catch (e) {
        if (ws) error = (e as Error).message;
      }
    }
    if (!found) return void (await this.#send({ chatId: chat, text: error }));
    const { r, p } = found;
    const id = p.workspace.id;
    const text = `${this.#where(p.workspace)}${this.#reportText(r)}`;
    if (r.checkpoint) return this.#showCheckpoint(chat, { ws: id, taskId, id: r.checkpoint.id, at: r.checkpoint.at, options: r.checkpoint.options, files: r.checkpoint.files, text });
    const rows: Button[][] = [];
    if (RUNNING.has(r.state)) rows.push([{ text: 'Stop', action: { ws: id, kind: 'stop', taskId } }]);
    else if (RESUMABLE.has(r.state)) rows.push([{ text: 'Resume', action: { ws: id, kind: 'resume', taskId } }]);
    rows.push(this.#open(id, taskId));
    await this.#send({ chatId: chat, text, rows });
  }

  /** A new task: in which folder (with more than one open), then as which scenario. */
  async #newTask(chat: number, text: string): Promise<void> {
    if (!text) return void (await this.#send({ chatId: chat, text: 'What should the task do? /new <what to do>, e.g. /new Add a health endpoint to the API' }));
    const providers = this.#a.workspaces();
    if (!providers.length) return void (await this.#send({ chatId: chat, text: 'No folder is open in Claudestrator.' }));
    if (providers.length === 1) return this.#scenarios({ chat, p: providers[0]!, text });
    await this.#send({ chatId: chat, text: `Start “${cut(text, 200)}” in:`, rows: providers.map((p) => [{ text: `📁 ${p.workspace.name}`, action: { ws: p.workspace.id, kind: 'new-in', text } }]) });
  }

  /** The scenarios of a folder to start a task as; in the message of the folder's choice, when there was one. */
  async #scenarios({ chat, p, text, messageId }: ScenariosArgs): Promise<void> {
    const scenarios = await p.engine.ops.scenarios();
    const ws = p.workspace.id;
    const say = scenarios.length ? `${this.#where(p.workspace)}Start “${cut(text, 200)}” as:` : `${p.workspace.name} has no scenarios.`;
    const rows = scenarios.map((s) => [{ text: s.label, action: { ws, kind: 'new', text, scenario: s.id } as const }]);
    if (messageId === undefined) await this.#send({ chatId: chat, text: say, rows });
    else await this.#edit({ chatId: chat, messageId, text: say, rows });
  }
}

export type { BotEngine, BotOps, BotClock, BotArgs, BotEnd, PairingStore };
export { TelegramBot, parseCommand, describeInput, OPTION_LABEL };
