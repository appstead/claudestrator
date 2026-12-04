// The extension's side of the guard: Claude Code POSTs every tool call of an agent to a local HTTP endpoint (a
// PreToolUse `http` hook), with the session's token in a header, and the session's permission policy answers. No
// process starts per tool call, and nothing but Claude Code itself has to run for the guard to work.
import * as http from 'http';
import * as crypto from 'crypto';
import { READS_BODY, TERM_EVENTS, isTermEvent, parseNotification, type TermEvent } from './terminals';

/** What an agent asked to do, and the policy's answer. */
interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
}
type Decision = { allow: boolean; reason?: string };
type Decide = (call: ToolCall) => Promise<Decision> | Decision;

/**
 * The variable the session's token travels in; Claude Code puts it into the hook's Authorization header. Its name must
 * not read as a credential's: with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB set (an agent outside the sandbox), Claude Code
 * interpolates no credential into an HTTP hook header, and every tool call would arrive with no token and be denied.
 *
 * It is in the agent's environment, so the agent can read it (`env`): what that gets it is a session's decision on a
 * tool call, which the agent could only ask for, and the hook answers on the policy, never on who asks. The token names
 * the session and is no secret from it; what keeps others out is that it is random per session and dropped at its end.
 */
const TOKEN_ENV = 'CLAUDESTRATOR_HOOK_SESSION';
const HOOK_PATH = '/pretooluse';
/** A Write carries the whole file; anything larger is refused rather than read into memory. */
const MAX_BODY = 32 * 1024 * 1024;
/** How long Claude Code waits for an answer, in seconds: an "Ask me" question waits for you. */
const HOOK_TIMEOUT_S = 900;

/**
 * The variable a terminal session's token travels in, for its state hooks (`/terminal/<event>`). Not the guard's: a
 * terminal session is yours, so its hooks only say what it does and never decide a tool call.
 */
const TERMINAL_TOKEN_ENV = 'CLAUDESTRATOR_TERMINAL_SESSION';
const TERMINAL_PATH = '/terminal/';
/** A notification is a line of text; anything larger is not one. */
const MAX_TERMINAL_BODY = 16 * 1024;
/** A state hook that does not answer at once is not waited for: the session goes on, its state shows a moment late. */
const TERMINAL_TIMEOUT_S = 5;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The hook's input as Claude Code sends it: `{ tool_name, tool_input, cwd, … }`. Null when it is not that shape: the
 * server then denies, so a malformed call never passes as an unknown tool would.
 */
function parseHookRequest(body: string): ToolCall | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  const { tool_name: tool, tool_input: input, cwd } = data;
  if (typeof tool !== 'string' || !tool) return null;
  if (input !== undefined && !isRecord(input)) return null;
  return { tool, input: input ?? {}, cwd: typeof cwd === 'string' ? cwd : '' };
}

/** What a PreToolUse hook answers. */
const answer = (d: Decision): string => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.allow ? 'allow' : 'deny', permissionDecisionReason: d.reason || (d.allow ? 'allowed by Claudestrator' : 'denied by Claudestrator') } });

interface HandleTerminalArgs {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  name: string;
}

class HookServer {
  sessions = new Map<string, Decide>();
  /** Terminal sessions by token: what each of their hook events is handed to. */
  terminals = new Map<string, (e: TermEvent) => void>();
  server: http.Server | null = null;
  /** Where Claude Code posts tool calls, once listening. */
  url: string | null = null;
  readonly #maxBody: number;

  /** `maxBody`: the largest tool call read, in bytes. */
  constructor({ maxBody = MAX_BODY }: { maxBody?: number } = {}) {
    this.#maxBody = maxBody;
  }

  /**
   * Listens on loopback: on `port` when it is free (the one a reloaded window's terminals still post to), else on one
   * the system picks. Already listening, it stays where it is.
   */
  async listen(port?: number): Promise<void> {
    if (this.server) return;
    if (port) {
      try {
        return await this.#listenOn(port);
      } catch {
        // Taken by now (another window, another program): a new one.
      }
    }
    await this.#listenOn(0);
  }

  #listenOn(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res));
      server.on('error', reject);
      // Loopback only: nothing outside this machine can reach it.
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') return reject(new Error('the guard server has no port'));
        // Two calls at once (an agent and a terminal): the first to listen is the server, the other closes.
        if (this.server) return void server.close(() => resolve());
        this.server = server;
        this.url = `http://127.0.0.1:${addr.port}${HOOK_PATH}`;
        resolve();
      });
    });
  }

  /** The port it listens on. */
  port(): number {
    if (!this.url) throw new Error('the guard server is not listening');
    return Number(new URL(this.url).port);
  }

  /** `127.0.0.1:<port>`: what the sandbox's network proxy must let through for the hook to arrive. */
  host(): string {
    if (!this.url) throw new Error('the guard server is not listening');
    return new URL(this.url).host;
  }

  /** Registers a session's policy. Returns the env for the agent: its token, which only that session holds. */
  register(decide: Decide): { token: string; env: Record<string, string> } {
    const token = crypto.randomBytes(24).toString('hex');
    this.sessions.set(token, decide);
    return { token, env: { [TOKEN_ENV]: token } };
  }

  unregister(token: string): void {
    this.sessions.delete(token);
  }

  /** Registers a terminal session's state hooks. Returns the env for its terminal: its token, which only it holds. */
  watch(onEvent: (e: TermEvent) => void): { token: string; env: Record<string, string> } {
    const token = crypto.randomBytes(24).toString('hex');
    this.terminals.set(token, onEvent);
    return { token, env: { [TERMINAL_TOKEN_ENV]: token } };
  }

  unwatch(token: string): void {
    this.terminals.delete(token);
  }

  /**
   * A terminal session's settings (`--settings`), merged by Claude Code with yours: its state hooks, each event to its
   * own path, so a tool call's body is never read. None of them blocks: a server that is gone (a reloaded window)
   * leaves the session as it is, and the window listens on that port again (TerminalSessions.resume) so that it is not
   * told of a refused connection after every tool call. With your sandbox on, Claude Code sends an http hook through
   * the sandbox's proxy, which would ask you about this host on every event: it is allowed here.
   */
  terminalSettings(): { hooks: Record<string, { hooks: Record<string, unknown>[] }[]>; sandbox: { network: { allowedDomains: string[] } } } {
    if (!this.url) throw new Error('the guard server is not listening');
    const base = new URL(this.url).origin;
    const hook = (event: string): Record<string, unknown> => ({ type: 'http', url: `${base}${TERMINAL_PATH}${event}`, headers: { Authorization: `Bearer $${TERMINAL_TOKEN_ENV}` }, allowedEnvVars: [TERMINAL_TOKEN_ENV], timeout: TERMINAL_TIMEOUT_S });
    return { hooks: Object.fromEntries(TERM_EVENTS.map((event) => [event, [{ hooks: [hook(event)] }]])), sandbox: { network: { allowedDomains: [this.host()] } } };
  }

  /**
   * The `hooks` part of an agent's settings: every tool call goes to this server first. A guard that cannot answer
   * (VS Code gone, a timeout, an error) blocks the call: by default Claude Code would go on without it, and an allow
   * rule in the repo's own settings could then let a push or an edit through.
   */
  settings(): { PreToolUse: { matcher: string; hooks: Record<string, unknown>[] }[] } {
    if (!this.url) throw new Error('the guard server is not listening');
    return {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'http', url: this.url, headers: { Authorization: `Bearer $${TOKEN_ENV}` }, allowedEnvVars: [TOKEN_ENV], timeout: HOOK_TIMEOUT_S, onFailure: 'block' }] }],
    };
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (d: Decision): void => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(answer(d));
    };
    if (req.method === 'POST' && req.url && req.url.startsWith(TERMINAL_PATH)) return this.handleTerminal({ req, res, name: req.url.slice(TERMINAL_PATH.length) });
    if (req.method !== 'POST' || req.url !== HOOK_PATH) {
      res.writeHead(404).end();
      return;
    }
    const token = (String(req.headers.authorization || '').match(/^Bearer (\S+)$/) || [])[1];
    const decide = token ? this.sessions.get(token) : undefined;
    // Answered before its body is read, which is dropped unread: any local process (or a page in a browser that found
    // the port) could otherwise have the extension host hold many large bodies at once.
    if (!decide) {
      res.setHeader('Connection', 'close');
      reply({ allow: false, reason: 'this agent session is no longer active in Claudestrator' });
      req.resume();
      return;
    }
    let body = '';
    let size = 0;
    req.setEncoding('utf8');
    try {
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk as string);
        if (size > this.#maxBody) return reply({ allow: false, reason: 'Claudestrator: the tool call is too large to check' });
        body += chunk;
      }
      const call = parseHookRequest(body);
      if (!call) return reply({ allow: false, reason: 'Claudestrator could not read the tool call' });
      reply(await decide(call));
    } catch (e) {
      if (!res.headersSent) reply({ allow: false, reason: `Claudestrator error: ${(e as Error).message}` });
    }
  }

  /**
   * A terminal session's hook event. The answer is always empty: these hooks report, they never allow or deny. A body
   * is read only for an event that needs one, and only with a known token.
   */
  async handleTerminal({ req, res, name }: HandleTerminalArgs): Promise<void> {
    const done = (): void => {
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    };
    const token = (String(req.headers.authorization || '').match(/^Bearer (\S+)$/) || [])[1];
    const onEvent = token ? this.terminals.get(token) : undefined;
    const event = isTermEvent(name) ? name : null;
    if (!onEvent || !event || !READS_BODY.has(event)) {
      // Answered before the body, which is dropped unread.
      res.setHeader('Connection', 'close');
      done();
      req.resume();
      if (onEvent && event && event !== 'Notification') onEvent({ event });
      return;
    }
    let body = '';
    let size = 0;
    req.setEncoding('utf8');
    try {
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk as string);
        if (size > MAX_TERMINAL_BODY) return done();
        body += chunk;
      }
    } catch {
      return done();
    }
    done();
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      return;
    }
    const e = parseNotification(data);
    if (e) onEvent(e);
  }

  dispose(): void {
    if (this.server) this.server.close();
    this.server = null;
    this.url = null;
  }
}

export type { Decide, Decision, ToolCall };
export { HookServer, parseHookRequest, HOOK_TIMEOUT_S, TERMINAL_TOKEN_ENV, TOKEN_ENV };
