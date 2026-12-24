// The bridge from a Claude Code session in a terminal to Claudestrator: an MCP server (Streamable HTTP, JSON answers
// only) on the loopback, which only a session started with its token reaches. Through it the session lists scenarios
// and tasks, starts a task, follows it, answers its checkpoint, stops and resumes it: the engine does the work, as for a
// task started in the dashboard, which shows it.
import * as http from 'http';
import * as crypto from 'crypto';
import type { Engine } from './engine';
import { appliesChanges, needsYes } from './protocol';
import { buildPipeline, takesPr } from './pipeline';
import { scenarioLines, type ScenarioChoice, type TaskLine } from './terminal';
import * as view from './view';
import { readOffer } from './handoff-offer';
import type { Started } from './wire';
import { isRecord } from './narrow';

/** A task as task_status answers: where it is, what it waits for, and where its files are. */
interface TaskReport {
  taskId: string;
  title: string;
  scenario: string;
  status: string;
  /** Its status's key, as `TaskLine.state`. */
  state: string;
  phase: string;
  branch: string | null;
  prs: Record<string, string>;
  costUsd: number;
  taskDir: string;
  steps: { agent: string; repo?: string; status: string }[];
  /**
   * The question it waits at: its options, what the dashboard shows with it, and when it was asked (an answer may name
   * it). `files`: the settings an agent changed, which "Apply" writes, each as `repo: path`.
   */
  checkpoint: { id: string; options: string[]; text: string; at: string; files?: string[] } | null;
  error: string | null;
  /** Why it is where it is: what it waits for, what holds it back, what a resume would run into. */
  why: string[];
}

/** What the bridge does, as the host gives it: over its engine of the moment. */
interface BridgeOps {
  scenarios(): Promise<ScenarioChoice[]>;
  tasks(): Promise<TaskLine[]>;
  task(taskId: string): Promise<TaskReport>;
  start(args: { text: string; scenario?: string; auto?: boolean; once?: boolean }): Promise<Started>;
  /**
   * With `at`, only the question asked then is answered: one asked since (a new plan) is not. An answer that sends
   * something out (a push, a review, a Jira comment), or applies an agent's changes to the repos' settings, is done
   * only with `confirmed`: set by a path where the person saw what it does and said yes (the bot's Yes button), never
   * by a session's tool call.
   */
  answer(args: { taskId: string; option: string; feedback?: string; at?: string; confirmed?: boolean }): Promise<void>;
  stop(taskId: string): Promise<void>;
  resume(taskId: string): Promise<void>;
  /**
   * Waits until the task is at one of `until`, or `timeoutMs` passed: `matched` says which, null on a timeout. Throws
   * once `signal` aborts: no one is there to be answered.
   */
  wait(args: { taskId: string; until: readonly WaitUntil[]; timeoutMs: number | null; signal?: AbortSignal | undefined }): Promise<{ matched: WaitUntil | null; report: TaskReport }>;
}

/** Where a wait ends: at a checkpoint, done, failed, or stopped (also cut off, with nothing running it). */
type WaitUntil = 'checkpoint' | 'done' | 'failed' | 'stopped';
const WAIT_UNTIL: readonly WaitUntil[] = ['checkpoint', 'done', 'failed', 'stopped'];

/**
 * Where a task with this status has settled, or null while it may still move by itself: running, here or in another
 * window, or ready (a task just started is ready until its run takes it, and that must not read as stopped).
 */
function settledAt(statusKey: string): WaitUntil | null {
  switch (statusKey) {
    case 'waiting':
      return 'checkpoint';
    case 'done':
      return 'done';
    case 'failed':
    case 'corrupt':
      return 'failed';
    case 'stopped':
    case 'interrupted':
      return 'stopped';
    default:
      return null;
  }
}

/**
 * How often a wait looks at the task besides its engine's own changes: another process (the background engine,
 * another window) may run it, and its appends are no event here.
 */
const WAIT_LOOK_MS = 1000;

/** How much of a checkpoint's text task_status carries: a plan can be long, and the session can read its file. */
const CHECKPOINT_TEXT = 20000;

/** The bridge's operations over `engineOf()`: the engine of the workspace open now. */
function engineOps(engineOf: () => Engine | null): BridgeOps {
  const engine = (): Engine => {
    const e = engineOf();
    if (!e) throw new Error('Claudestrator has no workspace open');
    return e;
  };
  return {
    async scenarios() {
      const config = await engine().config();
      // Only a scenario of your own reviews a pull request; the built-in ones take a ticket or the workspace.
      return scenarioLines(config).map((s) => ({ ...s, takesPr: Boolean(config.custom[s.id]) && takesPr(buildPipeline(config, { scenario: s.id })) }));
    },
    async tasks() {
      const e = engine();
      const cards = await Promise.all((await e.svc.list()).map((entry) => view.summary(e, entry)));
      const lines = await Promise.all(
        cards.map(async (c): Promise<TaskLine> => {
          const offer = await readOffer({ layout: e.layout, taskId: c.taskId });
          return {
            taskId: c.taskId,
            title: c.title,
            scenario: c.scenarioLabel || c.scenario,
            status: c.status.label,
            state: c.status.key,
            updatedAt: c.updatedAt,
            ...(c.branch && { branch: c.branch, repos: c.repos }),
            ...((c.source?.kind === 'jira' || c.source?.kind === 'linear') && { issue: c.source.label }),
            ...(c.source?.kind === 'pr' && c.source.url && { reviews: c.source.url, rounds: c.maxRounds }),
            ...(Object.keys(c.prs).length > 0 && { prs: c.prs }),
            createdAt: c.createdAt,
            steps: c.mini.map(({ label: _, agent, repo, ...s }) => ({ ...s, ...(agent && { agent }), ...(repo && { repo }) })),
            ...(offer && { offeredTo: offer.to }),
          };
        })
      );
      return lines.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async task(taskId) {
      const e = engine();
      const d = await view.detail(e, taskId);
      const s = await e.svc.state(taskId);
      const cp = s.checkpoint;
      const context = cp ? await e.checkpointContext(s, cp).catch(() => null) : null;
      // One tried with a shell command has no content to apply.
      const files = context?.protectedChanges?.map((c) => `${c.repo}: ${c.file}${c.after === null ? ' (not applied: make it yourself)' : ''}`);
      return {
        taskId,
        title: d.title,
        scenario: d.scenarioLabel || d.scenario,
        status: d.status.label,
        state: d.status.key,
        phase: d.phase,
        branch: d.branch,
        prs: d.prs,
        costUsd: d.cost,
        taskDir: d.taskDir,
        steps: d.steps.filter((x) => x.agent).map((x) => ({ agent: x.agent!, ...(x.repo && { repo: x.repo }), status: x.status })),
        checkpoint: cp ? { id: cp.id, options: cp.options, text: ((context && context.text) || files?.join('\n') || cp.reason || '').slice(0, CHECKPOINT_TEXT), at: cp.at, ...(files && { files }) } : null,
        error: d.error && d.error.message ? d.error.message : null,
        why: d.why.map((r) => r.text),
      };
    },
    async start({ text, scenario, auto, once }) {
      const e = engine();
      const r = await e.start({ text, ...(scenario && { scenario }), ...(auto !== undefined && { auto }), ...(once && { once }) });
      // One that a trigger left be is not run again.
      if (!r.skipped) e.launch(r.taskId);
      return r;
    },
    async answer({ taskId, option, feedback, at, confirmed }) {
      const e = engine();
      const cp = (await e.svc.state(taskId)).checkpoint;
      if (!cp) throw new Error(`${taskId} waits for no answer now`);
      if (!cp.options.includes(option)) throw new Error(`${option} is not an answer to ${cp.id}; choose one of ${cp.options.join(', ')}`);
      if (needsYes(cp.id, option) && !confirmed) throw new Error(`${option} ${appliesChanges(cp.id, option) ? "writes an agent's changes into the repos' settings" : 'sends this out (a push, a review or a Jira comment)'}, so the user answers it themselves, in the dashboard or the bot: tell them ${taskId} waits for it`);
      await e.answer({ taskId, checkpointId: cp.id, option, args: { ...(feedback && { feedback }), at: at ?? cp.at, ...(confirmed && { confirmed: true }) } });
    },
    async stop(taskId) {
      await engine().stop(taskId);
    },
    async resume(taskId) {
      await engine().resume(taskId);
    },
    async wait({ taskId, until, timeoutMs, signal }) {
      const e = engine();
      signal?.throwIfAborted();
      const where = async (): Promise<WaitUntil | null> => {
        if (!(await e.svc.exists(taskId))) throw new Error(`${taskId} was deleted`);
        const at = settledAt((await view.summary(e, { taskId, state: await e.svc.state(taskId) })).status.key);
        return at && until.includes(at) ? at : null;
      };
      let matched = await where();
      if (!matched) {
        // Woken by the task's own changes: each one is looked at, one at a time, and one that came meanwhile again.
        matched = await new Promise<WaitUntil | null>((resolve, reject) => {
          let looking = false;
          let again = false;
          const finish = (v: WaitUntil | null, err?: Error): void => {
            clearTimeout(timer);
            clearInterval(poll);
            e.off('changed', onChange);
            signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve(v);
          };
          const look = async (): Promise<void> => {
            if (looking) return void (again = true);
            looking = true;
            try {
              do {
                again = false;
                const at = await where();
                if (at) return finish(at);
              } while (again);
            } catch (err) {
              finish(null, err as Error);
            } finally {
              looking = false;
            }
          };
          const onChange = (id: string): void => void (id === taskId && look());
          const onAbort = (): void => finish(null, new Error('the session that waited went away'));
          // A wait keeps no process up: the window closing ends it.
          const timer = timeoutMs === null ? undefined : setTimeout(() => finish(null), timeoutMs).unref();
          const poll = setInterval(() => void look(), WAIT_LOOK_MS).unref();
          e.on('changed', onChange);
          signal?.addEventListener('abort', onAbort, { once: true });
          void look();
        });
      }
      return { matched, report: await this.task(taskId) };
    },
  };
}

// ---------- the MCP server ----------

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A wait answers within this: a tool call that long is still answered, and the session can wait again. */
const MAX_WAIT_S = 600;
const DEFAULT_WAIT_S = 300;

const TASK_ID = { taskId: { type: 'string', description: 'The task id, as list_tasks gives it' } };
const TOOLS: readonly ToolDef[] = [
  { name: 'list_scenarios', description: "The workspace's scenarios: their ids, names and what each does.", inputSchema: { type: 'object', properties: {} } },
  { name: 'list_tasks', description: "Claudestrator's tasks in this workspace, newest first: id, title, scenario, status.", inputSchema: { type: 'object', properties: {} } },
  { name: 'task_status', description: 'A task: its status and why it is there (what it waits for, what holds it back), its steps, the checkpoint it waits at (its options and what it shows), its branch, PRs, cost and the folder of its files.', inputSchema: { type: 'object', properties: TASK_ID, required: ['taskId'] } },
  {
    name: 'start_task',
    description: 'Starts a Claudestrator task that runs a scenario, as the dashboard would: in its sandbox, on its own branch, stopping at its checkpoints for the user. Returns its id.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to do, in plain words; or a Jira key, an issue link or a pull request link' },
        scenario: { type: 'string', description: 'A scenario id from list_scenarios; left out, the text picks one (deliver by default)' },
        auto: { type: 'boolean', description: "Deliver only: true goes on without the plan's approval. Only when the user says so" },
      },
      required: ['text'],
    },
  },
  {
    name: 'answer_checkpoint',
    description: "Answers the checkpoint a task waits at, with one of its options (task_status lists them). Only with the user's own answer. An option that sends something out (push, post the review, post to Jira) or applies an agent's changes to the repos' settings (apply) is refused here: the user answers that one in the dashboard.",
    inputSchema: { type: 'object', properties: { ...TASK_ID, option: { type: 'string' }, feedback: { type: 'string', description: 'What the agent reads with the answer (a change to the plan, say)' } }, required: ['taskId', 'option'] },
  },
  { name: 'stop_task', description: 'Stops a task; resume_task runs it again from where it stopped.', inputSchema: { type: 'object', properties: TASK_ID, required: ['taskId'] } },
  { name: 'resume_task', description: 'Runs a stopped, failed or not yet started task from where it is.', inputSchema: { type: 'object', properties: TASK_ID, required: ['taskId'] } },
  {
    name: 'wait_task',
    description:
      'Waits until a task is at a checkpoint, done, failed or stopped (by default any of them; `until` picks), or the timeout passed, and returns where it is (task_status). It returns at once when the task is there already. A timeout does not mean nothing happened: read the status, and call wait_task again to keep waiting.',
    inputSchema: {
      type: 'object',
      properties: {
        ...TASK_ID,
        until: { type: 'array', items: { type: 'string', enum: [...WAIT_UNTIL] }, description: 'Where the wait may end; left out, any of them' },
        timeoutSec: { type: 'integer', minimum: 1, maximum: MAX_WAIT_S, description: `How long to wait at most, in seconds (default ${DEFAULT_WAIT_S})` },
      },
      required: ['taskId'],
    },
  },
];

interface StrArgs {
  args: Record<string, unknown>;
  key: string;
  optional?: boolean | undefined;
}

/** A string argument, required unless `optional`. */
function str({ args, key, optional = false }: StrArgs): string | undefined {
  const v = args[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${key} must be a non-empty string`);
  return v.trim();
}

interface CallToolArgs {
  ops: BridgeOps;
  name: string;
  args: Record<string, unknown>;
}

/** Runs a tool: its result as text, JSON for data. */
async function callTool({ ops, name, args }: CallToolArgs): Promise<string> {
  const json = (v: unknown): string => JSON.stringify(v, null, 2);
  switch (name) {
    case 'list_scenarios':
      return json(await ops.scenarios());
    case 'list_tasks':
      // The steps are for a page that draws them: a session asks `task_status` for those of the task it cares about.
      return json((await ops.tasks()).map((t) => ({ ...t, steps: undefined })));
    case 'task_status':
      return json(await ops.task(str({ args, key: 'taskId' })!));
    case 'start_task': {
      const auto = args.auto;
      if (auto !== undefined && typeof auto !== 'boolean') throw new Error('auto must be true or false');
      const scenario = str({ args, key: 'scenario', optional: true });
      const r = await ops.start({ text: str({ args, key: 'text' })!, ...(scenario && { scenario }), ...(auto !== undefined && { auto }) });
      return json({ ...r, note: r.created ? 'Started: it runs in Claudestrator, and its dashboard shows it. Follow it with task_status.' : 'A task for this already exists: it was not started again. See task_status.' });
    }
    case 'answer_checkpoint': {
      const feedback = str({ args, key: 'feedback', optional: true });
      const taskId = str({ args, key: 'taskId' })!;
      await ops.answer({ taskId, option: str({ args, key: 'option' })!, ...(feedback && { feedback }) });
      return `Answered; ${taskId} goes on.`;
    }
    case 'stop_task': {
      const taskId = str({ args, key: 'taskId' })!;
      await ops.stop(taskId);
      return `${taskId} stopped.`;
    }
    case 'resume_task': {
      const taskId = str({ args, key: 'taskId' })!;
      await ops.resume(taskId);
      return `${taskId} runs again.`;
    }
    case 'wait_task': {
      const taskId = str({ args, key: 'taskId' })!;
      const until = args.until === undefined ? WAIT_UNTIL : args.until;
      if (!Array.isArray(until) || !until.length || !until.every((u): u is WaitUntil => (WAIT_UNTIL as readonly unknown[]).includes(u))) throw new Error(`until must list some of ${WAIT_UNTIL.join(', ')}`);
      const secs = args.timeoutSec === undefined ? DEFAULT_WAIT_S : args.timeoutSec;
      if (typeof secs !== 'number' || !Number.isInteger(secs) || secs < 1 || secs > MAX_WAIT_S) throw new Error(`timeoutSec must be a whole number of seconds from 1 to ${MAX_WAIT_S}`);
      const { matched, report } = await ops.wait({ taskId, until, timeoutMs: secs * 1000 });
      return json({ matched, timedOut: matched === null, ...(matched === null && { note: `Not there after ${secs} s: it is where report says. Call wait_task again to keep waiting.` }), report });
    }
    default:
      throw new Error(`there is no tool ${name}`);
  }
}

type JsonRpcId = string | number | null;
type RpcReply = { jsonrpc: '2.0'; id: JsonRpcId; result: unknown } | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

/** One JSON-RPC message: its reply, or null for a notification (which has none). */
async function handleMessage(ops: BridgeOps, msg: unknown): Promise<RpcReply | null> {
  if (!isRecord(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'not a JSON-RPC request' } };
  const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
  if (msg.id === undefined) return null;
  const params = isRecord(msg.params) ? msg.params : {};
  const ok = (result: unknown): RpcReply => ({ jsonrpc: '2.0', id, result });
  switch (msg.method) {
    case 'initialize':
      // The version the client asks for: this server uses nothing a version changed.
      return ok({ protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'claudestrator', version: '1' } });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      try {
        return ok({ content: [{ type: 'text', text: await callTool({ ops, name, args: isRecord(params.arguments) ? params.arguments : {} }) }] });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: (e as Error).message }], isError: true });
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${msg.method}` } };
  }
}

/** A request's body is a tool call's arguments: anything larger is refused unread. */
const MAX_BODY = 1024 * 1024;
const MCP_PATH = '/mcp';

/** The bridge's server: loopback only, one token per host, and nothing a page in a browser can reach. */
class BridgeServer {
  #server: http.Server | null = null;
  #token = crypto.randomBytes(24).toString('hex');
  /** The listen under way: a second call meanwhile gets the same server. */
  #listening: Promise<{ url: string; token: string }> | null = null;
  #ops: BridgeOps;
  /** The requests being answered: a wait among them ends with the bridge. */
  readonly #pending = new Set<AbortController>();
  url: string | null = null;

  constructor(ops: BridgeOps) {
    this.#ops = ops;
  }

  /**
   * Listening (once): on `port` with `token` when given and the port is free (what a reloaded window's terminals still
   * reach it at), else on a port the system picks. Where a session reaches it, and with which token.
   */
  listen({ port, token }: { port?: number | undefined; token?: string | undefined } = {}): Promise<{ url: string; token: string }> {
    if (!this.#listening) {
      if (token && /^[0-9a-f]{48}$/.test(token)) this.#token = token;
      this.#listening = this.#listen(port).catch((e: unknown) => {
        this.#listening = null;
        throw e;
      });
    }
    return this.#listening;
  }

  async #listen(port: number | undefined): Promise<{ url: string; token: string }> {
    if (port) {
      try {
        await this.#listenOn(port);
        return { url: this.url!, token: this.#token };
      } catch {
        // Taken by now (another window, another program): a new one.
      }
    }
    await this.#listenOn(0);
    return { url: this.url!, token: this.#token };
  }

  #listenOn(port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res).catch(() => void (res.headersSent ? res.destroy() : res.writeHead(500).end())));
      server.on('error', reject);
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') return reject(new Error('the bridge has no port'));
        this.#server = server;
        this.url = `http://127.0.0.1:${addr.port}${MCP_PATH}`;
        resolve();
      });
    });
  }

  /** The port it listens on, once it does. */
  port(): number | null {
    return this.url ? Number(new URL(this.url).port) : null;
  }

  /** Whether a request comes from a session with the token, and not from a page (DNS rebinding, a form) in a browser. */
  #allowed(req: http.IncomingMessage): boolean {
    const host = this.url ? new URL(this.url).host : '';
    if (req.headers.origin !== undefined || req.headers.host !== host) return false;
    const given = Buffer.from((String(req.headers.authorization || '').match(/^Bearer (\S+)$/) || [])[1] || '');
    const token = Buffer.from(this.#token);
    return given.length === token.length && crypto.timingSafeEqual(given, token);
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown): void => {
      res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.url !== MCP_PATH) return send(404);
    if (!this.#allowed(req)) {
      res.setHeader('Connection', 'close');
      req.resume();
      return send(401);
    }
    // No stream of server messages: a session asks, and is answered.
    if (req.method !== 'POST') {
      req.resume();
      return send(405);
    }
    let body = '';
    let size = 0;
    req.setEncoding('utf8');
    try {
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk as string);
        if (size > MAX_BODY) return send(413);
        body += chunk;
      }
    } catch {
      // The session hung up mid-body: there is no one to answer.
      if (!res.headersSent) res.destroy();
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(body);
    } catch {
      return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } });
    }
    // A session that hangs up (closed, killed, its terminal gone) is waited for no longer.
    const abort = new AbortController();
    const gone = (): void => abort.abort();
    res.on('close', gone);
    this.#pending.add(abort);
    const ops: BridgeOps = { ...this.#ops, wait: (args) => this.#ops.wait({ ...args, signal: abort.signal }) };
    try {
      const replies = (await Promise.all((Array.isArray(msg) ? msg : [msg]).map((m) => handleMessage(ops, m)))).filter((r): r is RpcReply => r !== null);
      if (abort.signal.aborted) return void res.destroy();
      if (!replies.length) return send(202);
      send(200, Array.isArray(msg) ? replies : replies[0]);
    } finally {
      res.off('close', gone);
      this.#pending.delete(abort);
    }
  }

  dispose(): void {
    for (const abort of this.#pending) abort.abort();
    this.#pending.clear();
    if (this.#server) {
      this.#server.close();
      this.#server.closeAllConnections();
    }
    this.#server = null;
    this.#listening = null;
    this.url = null;
  }
}


export type { BridgeOps, TaskReport, WaitUntil };
export { BridgeServer, engineOps, handleMessage, settledAt, TOOLS };
