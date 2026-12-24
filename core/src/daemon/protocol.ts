// What a window (or another client) and the background engine say to each other over its socket: one JSON message per
// line. The first message is `hello` with the engine's token; until it is right, nothing else is read. A client of
// another protocol may still ask an engine to drain: `hello` and `drain` keep their shape across protocols.
import type { AgentMessage, PermissionRequest, Started } from '../wire';
import type { TaskReport, WaitUntil } from '../bridge';
import type { ScenarioChoice, TaskLine } from '../terminal';
import type { Offer } from '../handoff-offer';
import { isRecord } from '../narrow';

/** The protocol this build speaks. An engine of another one only drains: it finishes its tasks and exits. */
export const DAEMON_PROTOCOL = 1;
/** The longest line either side reads; a longer one ends the connection. */
export const MAX_LINE = 1 << 20;

export type DaemonClientKind = 'vscode' | 'jetbrains' | 'cli';
/** Settings as the shim keeps them: flat, `claudestrator.claudePath`, … */
export type HostSettings = Record<string, unknown>;
/** The secrets the engine reads from the editor's safe (Atlassian, Bitbucket), by key: kept in the engine's memory only. */
export type Secrets = Record<string, string>;

/** What the engine reports of itself. */
export interface DaemonStatus {
  pid: number;
  version: string;
  protocol: number;
  running: string[];
  clients: number;
  draining: boolean;
}

/** Each method a client may call, with its params and what it answers. */
export interface DaemonCalls {
  /** Runs a task that was started, resumed or answered. */
  launch: { params: { taskId: string }; value: null };
  /** A message for the agent of a task the engine runs. */
  message: { params: { taskId: string } & AgentMessage; value: null };
  /** The questions its agents wait on. */
  permissions: { params: Record<string, never>; value: PermissionRequest[] };
  /** Answers one; false when it no longer waits. */
  permissionReply: { params: { requestId: string; allow: boolean; message?: string }; value: boolean };
  /** Keeps the computer awake while the task runs (for so many minutes; null: until it ends), or lets it sleep (0). */
  awake: { params: { taskId: string; minutes: number | null }; value: null };
  /** The window's settings and secrets changed. */
  settings: { params: { settings: HostSettings; secrets: Secrets }; value: null };
  status: { params: Record<string, never>; value: DaemonStatus };
  /** Takes no new task, and exits once its tasks are through. */
  drain: { params: Record<string, never>; value: null };
  // The bridge's operations (bridge.ts), as the command line calls them.
  scenarios: { params: Record<string, never>; value: ScenarioChoice[] };
  tasks: { params: Record<string, never>; value: TaskLine[] };
  task: { params: { taskId: string }; value: TaskReport };
  start: { params: { text: string; scenario?: string; once?: boolean }; value: Started };
  /**
   * `at`: only the question asked then; `confirmed`: the person's own yes to an answer that needs one (BridgeOps.answer).
   * An engine from before them drops both: it refuses the answers that need the yes, and answers the question of now.
   */
  answer: { params: { taskId: string; option: string; feedback?: string; at?: string; confirmed?: boolean }; value: null };
  stop: { params: { taskId: string }; value: null };
  resume: { params: { taskId: string }; value: null };
  /** Offers the task back to the machine `to`, which takes it over its own ssh link (handoff-offer.ts). */
  offer: { params: { taskId: string; to: string }; value: Offer };
  /** Waits until the task is at one of `until`, or `timeoutMs` passed (null: as long as it takes). */
  wait: { params: { taskId: string; until: WaitUntil[]; timeoutMs: number | null }; value: { matched: WaitUntil | null; report: TaskReport } };
}
export type DaemonMethod = keyof DaemonCalls;

export interface Hello {
  type: 'hello';
  token: string;
  protocol: number;
  client: DaemonClientKind;
  /** A window's settings and secrets, which the engine takes; a client that only asks (the CLI, a drain) has none. */
  host?: { settings: HostSettings; secrets: Secrets };
}
export type DaemonRequest = { [M in DaemonMethod]: { type: 'req'; id: number; method: M; params: DaemonCalls[M]['params'] } }[DaemonMethod];
export type ToDaemon = Hello | DaemonRequest;

export interface DaemonError {
  code: string;
  message: string;
}
export type FromDaemon =
  | { type: 'welcome'; pid: number; version: string; protocol: number }
  | { type: 'res'; id: number; ok: true; value: unknown }
  | { type: 'res'; id: number; ok: false; error: DaemonError }
  | { type: 'permission'; request: PermissionRequest }
  | { type: 'permissionDone'; requestId: string }
  /** A task of its waits for you, or is done: a window says so as it would of its own (it reads the task itself). */
  | { type: 'checkpoint' | 'finished'; taskId: string }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string; taskId?: string };

export type Parsed<T> = { ok: true; msg: T } | { ok: false; error: string };

type Obj = Record<string, unknown>;
const str = (v: unknown): v is string => typeof v === 'string';
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const CLIENTS: readonly string[] = ['vscode', 'jetbrains', 'cli'];
const LEVELS: readonly string[] = ['info', 'warn', 'error'];

/** Strings only, as a secret is. */
function secretsOf(v: unknown): Secrets | null {
  if (v === undefined) return {};
  if (!isRecord(v)) return null;
  const out: Secrets = {};
  for (const [k, x] of Object.entries(v)) {
    if (!str(x)) return null;
    out[k] = x;
  }
  return out;
}

const taskOnly = (p: Obj): { taskId: string } | string => (nonEmpty(p.taskId) ? { taskId: p.taskId } : 'taskId is missing');
const WAITS: readonly string[] = ['checkpoint', 'done', 'failed', 'stopped'];

/** Each method's params, narrowed; an error says what is wrong. */
const PARAMS: { [M in DaemonMethod]: (p: Obj) => DaemonCalls[M]['params'] | string } = {
  launch: (p) => (nonEmpty(p.taskId) ? { taskId: p.taskId } : 'taskId is missing'),
  message: (p) => (!nonEmpty(p.taskId) ? 'taskId is missing' : !nonEmpty(p.text) ? 'text is missing' : p.key !== undefined && !nonEmpty(p.key) ? 'key is not an agent of the task' : { taskId: p.taskId, text: p.text, ...(p.key !== undefined && { key: p.key }) }),
  permissions: () => ({}),
  permissionReply: (p) => {
    if (!nonEmpty(p.requestId)) return 'requestId is missing';
    if (typeof p.allow !== 'boolean') return 'allow is not true or false';
    if (p.message !== undefined && !str(p.message)) return 'message is not text';
    return { requestId: p.requestId, allow: p.allow, ...(str(p.message) && { message: p.message }) };
  },
  awake: (p) => {
    if (!nonEmpty(p.taskId)) return 'taskId is missing';
    if (p.minutes !== null && !(typeof p.minutes === 'number' && Number.isFinite(p.minutes) && p.minutes >= 0)) return 'minutes is not a number of minutes or null';
    return { taskId: p.taskId, minutes: p.minutes };
  },
  settings: (p) => {
    const secrets = secretsOf(p.secrets);
    if (!isRecord(p.settings)) return 'settings is not an object';
    if (!secrets) return 'secrets is not an object of text';
    return { settings: p.settings, secrets };
  },
  status: () => ({}),
  drain: () => ({}),
  scenarios: () => ({}),
  tasks: () => ({}),
  task: taskOnly,
  offer: (p) => (!nonEmpty(p.taskId) ? 'taskId is missing' : !nonEmpty(p.to) ? 'to is missing' : { taskId: p.taskId, to: p.to }),
  start: (p) => {
    if (!nonEmpty(p.text)) return 'text is missing';
    if (p.scenario !== undefined && !nonEmpty(p.scenario)) return 'scenario is not a name';
    if (p.once !== undefined && typeof p.once !== 'boolean') return 'once is not true or false';
    return { text: p.text, ...(nonEmpty(p.scenario) && { scenario: p.scenario }), ...(p.once === true && { once: true }) };
  },
  answer: (p) => {
    if (!nonEmpty(p.taskId)) return 'taskId is missing';
    if (!nonEmpty(p.option)) return 'option is missing';
    if (p.feedback !== undefined && !str(p.feedback)) return 'feedback is not text';
    if (p.at !== undefined && !str(p.at)) return 'at is not text';
    if (p.confirmed !== undefined && typeof p.confirmed !== 'boolean') return 'confirmed is not true or false';
    return { taskId: p.taskId, option: p.option, ...(nonEmpty(p.feedback) && { feedback: p.feedback }), ...(nonEmpty(p.at) && { at: p.at }), ...(p.confirmed === true && { confirmed: true }) };
  },
  stop: taskOnly,
  resume: taskOnly,
  wait: (p) => {
    if (!nonEmpty(p.taskId)) return 'taskId is missing';
    if (!Array.isArray(p.until) || !p.until.length || !p.until.every((u) => str(u) && WAITS.includes(u))) return `until is not a list of ${WAITS.join(', ')}`;
    if (p.timeoutMs !== null && !(typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs) && p.timeoutMs >= 0)) return 'timeoutMs is not a number of milliseconds or null';
    return { taskId: p.taskId, until: p.until as WaitUntil[], timeoutMs: p.timeoutMs };
  },
};
const isMethod = (m: unknown): m is DaemonMethod => str(m) && Object.prototype.hasOwnProperty.call(PARAMS, m);

const json = (line: string): Parsed<unknown> => {
  if (line.length > MAX_LINE) return { ok: false, error: `a line longer than ${MAX_LINE} characters` };
  try {
    return { ok: true, msg: JSON.parse(line) as unknown };
  } catch {
    return { ok: false, error: 'not JSON' };
  }
};

/** A line from a client, narrowed. */
export function parseToDaemon(line: string): Parsed<ToDaemon> {
  const r = json(line);
  if (!r.ok) return r;
  const m = r.msg;
  if (!isRecord(m)) return { ok: false, error: 'not an object' };
  if (m.type === 'hello') {
    if (!nonEmpty(m.token)) return { ok: false, error: 'hello has no token' };
    if (typeof m.protocol !== 'number' || !Number.isInteger(m.protocol)) return { ok: false, error: 'hello has no protocol' };
    if (!str(m.client) || !CLIENTS.includes(m.client)) return { ok: false, error: 'hello names no known client' };
    const hello: Hello = { type: 'hello', token: m.token, protocol: m.protocol, client: m.client as DaemonClientKind };
    if (m.host === undefined) return { ok: true, msg: hello };
    const host = isRecord(m.host) ? m.host : {};
    const secrets = secretsOf(host.secrets);
    if (!isRecord(host.settings)) return { ok: false, error: 'hello has host settings that are not an object' };
    if (!secrets) return { ok: false, error: 'hello has secrets that are not text' };
    return { ok: true, msg: { ...hello, host: { settings: host.settings, secrets } } };
  }
  if (m.type !== 'req') return { ok: false, error: `unknown message type ${String(m.type)}` };
  if (typeof m.id !== 'number' || !Number.isInteger(m.id)) return { ok: false, error: 'a request has no id' };
  if (!isMethod(m.method)) return { ok: false, error: `unknown method ${String(m.method)}` };
  const params = PARAMS[m.method](isRecord(m.params) ? m.params : {});
  if (typeof params === 'string') return { ok: false, error: `${m.method}: ${params}` };
  return { ok: true, msg: { type: 'req', id: m.id, method: m.method, params } as DaemonRequest };
}

const isPermission = (v: unknown): v is PermissionRequest => isRecord(v) && nonEmpty(v.requestId) && nonEmpty(v.taskId) && str(v.agent) && str(v.tool) && typeof v.at === 'number';

/** A line from the engine, narrowed; a `res` value stays unknown for its caller to narrow. */
export function parseFromDaemon(line: string): Parsed<FromDaemon> {
  const r = json(line);
  if (!r.ok) return r;
  const m = r.msg;
  if (!isRecord(m)) return { ok: false, error: 'not an object' };
  switch (m.type) {
    case 'welcome':
      return typeof m.pid === 'number' && str(m.version) && typeof m.protocol === 'number' ? { ok: true, msg: { type: 'welcome', pid: m.pid, version: m.version, protocol: m.protocol } } : { ok: false, error: 'a welcome without its pid, version or protocol' };
    case 'res': {
      if (typeof m.id !== 'number') return { ok: false, error: 'a response has no id' };
      if (m.ok === true) return { ok: true, msg: { type: 'res', id: m.id, ok: true, value: m.value } };
      const e = isRecord(m.error) ? m.error : {};
      return { ok: true, msg: { type: 'res', id: m.id, ok: false, error: { code: str(e.code) ? e.code : 'failed', message: str(e.message) ? e.message : 'the request failed' } } };
    }
    case 'permission':
      return isPermission(m.request) ? { ok: true, msg: { type: 'permission', request: m.request } } : { ok: false, error: 'a permission push without its request' };
    case 'permissionDone':
      return nonEmpty(m.requestId) ? { ok: true, msg: { type: 'permissionDone', requestId: m.requestId } } : { ok: false, error: 'a permissionDone push without its requestId' };
    case 'checkpoint':
    case 'finished':
      return nonEmpty(m.taskId) ? { ok: true, msg: { type: m.type, taskId: m.taskId } } : { ok: false, error: `a ${m.type} push without its taskId` };
    case 'log':
      return str(m.level) && LEVELS.includes(m.level) && str(m.message) ? { ok: true, msg: { type: 'log', level: m.level as 'info' | 'warn' | 'error', message: m.message, ...(nonEmpty(m.taskId) && { taskId: m.taskId }) } } : { ok: false, error: 'a log push without its level or message' };
    default:
      return { ok: false, error: `unknown message type ${String(m.type)}` };
  }
}

/**
 * Splits what a socket reads into lines. A line that grows past MAX_LINE without its end calls `tooLong` once, and
 * nothing more is read: the connection is to be closed.
 */
export function lineReader(onLine: (line: string) => void, tooLong: () => void): (chunk: Buffer | string) => void {
  let buf = '';
  let over = false;
  return (chunk) => {
    if (over) return;
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.length > MAX_LINE) {
        over = true;
        tooLong();
        return;
      }
      if (line.trim()) onLine(line);
    }
    if (buf.length > MAX_LINE) {
      over = true;
      buf = '';
      tooLong();
    }
  };
}

/** One message as a line. */
export const frame = (msg: ToDaemon | FromDaemon): string => `${JSON.stringify(msg)}\n`;
