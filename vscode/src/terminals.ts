// The terminals Claudestrator opens with Claude Code in them (Fix in chat, Continue in terminal, the Claudestrator
// terminal, a merge to resolve), with what each session is doing: its hooks report to the guard's server, and
// core/src/terminals.ts says what each report makes of it.
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { launch } from '../../core/src/git';
import { nextTermState, needsYou, seenTerm, type TermEvent, type TermKind, type TermSession, type TermState } from '../../core/src/terminals';
import type { HookServer } from '../../core/src/hookserver';

interface OpenArgs {
  kind: TermKind;
  /** The terminal's name: `Fix · CP-123`. */
  title: string;
  taskId?: string | undefined;
  repo?: string | undefined;
  command: string;
  /** Claude Code's arguments, given the session's settings (`--settings`, JSON). */
  args: (settings: string) => string[];
  cwd: string;
  env: Record<string, string | null>;
  icon: string;
}

/** A session changed its state: `was` is the one before. */
interface TermChange {
  session: TermSession;
  was: TermState;
}

/**
 * Where a window keeps the port its terminals post to (its workspace's state): a reload ends the server but not the
 * terminals, which go on posting there.
 */
interface PortMemory {
  get(): unknown;
  set(port: number | undefined): PromiseLike<void>;
}

/** Set in a terminal this window opens, to its kind: after a reload the window knows its terminals by it. */
const TERMINAL_ENV = 'CLAUDESTRATOR_TERMINAL';
const KINDS: ReadonlySet<string> = new Set<TermKind>(['fix', 'review-fix', 'plan', 'continue', 'claude', 'merge']);

/** The kind of a terminal this window opened, by the env it was opened with; null for anyone else's. */
function kindOf(t: vscode.Terminal): TermKind | null {
  const options: unknown = t.creationOptions;
  const env = options && typeof options === 'object' && 'env' in options ? options.env : undefined;
  const kind = env && typeof env === 'object' && TERMINAL_ENV in env ? (env as Record<string, unknown>)[TERMINAL_ENV] : undefined;
  return typeof kind === 'string' && KINDS.has(kind) ? (kind as TermKind) : null;
}

interface Entry {
  session: TermSession;
  terminal: vscode.Terminal;
  token: string;
}

class TerminalSessions implements vscode.Disposable {
  private readonly byId = new Map<string, Entry>();
  /**
   * Terminals this window opened before a reload, still open: not listed (what they do is no longer heard), but they
   * post to the remembered port, and their kind's resources stay while they are there.
   */
  private readonly survivors = new Map<vscode.Terminal, TermKind>();
  private readonly closed: vscode.Disposable;
  private readonly _onDidChange = new vscode.EventEmitter<TermChange>();
  readonly onDidChange = this._onDidChange.event;
  private readonly _onDidEmpty = new vscode.EventEmitter<TermKind>();
  /** The last terminal of a kind closed, of this window's life or one before a reload. */
  readonly onDidEmpty = this._onDidEmpty.event;

  constructor(
    private readonly hooks: HookServer,
    private readonly memory: PortMemory,
  ) {
    this.closed = vscode.window.onDidCloseTerminal((t) => {
      for (const [id, x] of this.byId) if (x.terminal === t) this.end(id);
      const kind = this.survivors.get(t);
      if (kind === undefined) return;
      this.survivors.delete(t);
      this.ended(kind);
    });
  }

  /** Opens Claude Code in a terminal, with the hooks that report its state, and shows it. */
  async open({ kind, title, taskId, repo, command, args, cwd, env, icon }: OpenArgs): Promise<void> {
    await this.hooks.listen(this.rememberedPort());
    const id = crypto.randomUUID();
    const watch = this.hooks.watch((e) => this.apply(id, e));
    // Claude runs in the terminal itself, not a command line typed into a shell: the arguments are never shell text.
    const [shellPath, shellArgs] = launch(command, args(JSON.stringify(this.hooks.terminalSettings())));
    let terminal: vscode.Terminal;
    try {
      terminal = vscode.window.createTerminal({ name: title, shellPath, shellArgs, cwd, env: { ...env, ...watch.env, [TERMINAL_ENV]: kind }, iconPath: new vscode.ThemeIcon(icon) });
    } catch (e) {
      this.hooks.unwatch(watch.token);
      throw e;
    }
    this.byId.set(id, { session: { id, kind, title, taskId, repo, state: 'starting', since: Date.now() }, terminal, token: watch.token });
    terminal.show();
    // Terminals from before a reload post to the remembered port: kept while they are open, if this one is elsewhere.
    if (!this.survivors.size || this.hooks.port() === this.rememberedPort()) this.remember(this.hooks.port());
    this.changed(id, 'starting');
  }

  /**
   * After a reload: listens again on the port this window's terminals posted to. Those still open then find a server,
   * which no longer knows them and answers nothing, instead of a refused connection after every tool call.
   */
  async resume(): Promise<void> {
    for (const t of vscode.window.terminals) {
      const kind = kindOf(t);
      if (kind && ![...this.byId.values()].some((x) => x.terminal === t)) this.survivors.set(t, kind);
    }
    const port = this.rememberedPort();
    if (port !== undefined) await this.hooks.listen(port);
  }

  /** Whether a terminal of this kind is open, one from before a reload included. */
  alive(kind: TermKind): boolean {
    return [...this.byId.values()].some((x) => x.session.kind === kind) || [...this.survivors.values()].includes(kind);
  }

  private rememberedPort(): number | undefined {
    const port = this.memory.get();
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
  }

  /** Losing it costs only the next reload's quiet: a write that fails is let go. */
  private remember(port: number | undefined): void {
    void Promise.resolve(this.memory.set(port)).catch(() => undefined);
  }

  /** The open sessions, oldest first; with a task, only those opened for it. */
  list(taskId?: string): TermSession[] {
    return [...this.byId.values()].map((x) => x.session).filter((s) => taskId === undefined || s.taskId === taskId);
  }

  /** How many wait for you: they ask something, or finished a turn you have not looked at. */
  waiting(): number {
    return this.list().filter(needsYou).length;
  }

  /** Brings its terminal to the front: a finished turn there is no longer new. */
  show(id: string): void {
    const x = this.byId.get(id);
    if (!x) throw new Error('That terminal is closed');
    x.terminal.show();
    this.update(id, seenTerm(x.session, Date.now()));
  }

  /** The terminal of a session, while it is open. */
  terminalOf(id: string): vscode.Terminal | undefined {
    return this.byId.get(id)?.terminal;
  }

  /** You are looking at this terminal (it got the focus): a finished turn there is no longer new. */
  seen(terminal: vscode.Terminal): void {
    for (const [id, x] of this.byId) if (x.terminal === terminal) this.update(id, seenTerm(x.session, Date.now()));
  }

  private apply(id: string, e: TermEvent): void {
    const x = this.byId.get(id);
    if (!x) return;
    const next = nextTermState({ s: x.session, e, now: Date.now() });
    if (next.state === 'ended') return this.end(id);
    this.update(id, next);
  }

  private update(id: string, next: TermSession): void {
    const x = this.byId.get(id);
    if (!x || next === x.session) return;
    const was = x.session.state;
    x.session = next;
    this.changed(id, was);
  }

  /** The session or its terminal closed: it is no longer listed, and its token no longer reports. */
  private end(id: string): void {
    const x = this.byId.get(id);
    if (!x) return;
    this.byId.delete(id);
    this.hooks.unwatch(x.token);
    this.ended(x.session.kind);
    this._onDidChange.fire({ session: { ...x.session, state: 'ended', since: Date.now() }, was: x.session.state });
  }

  /** A terminal of this kind closed: with none left of it, or of any, what they needed goes. */
  private ended(kind: TermKind): void {
    // None left at all: a reload has no terminal to listen for.
    if (this.byId.size === 0 && this.survivors.size === 0) this.remember(undefined);
    if (!this.alive(kind)) this._onDidEmpty.fire(kind);
  }

  private changed(id: string, was: TermState): void {
    const x = this.byId.get(id);
    if (x) this._onDidChange.fire({ session: x.session, was });
  }

  dispose(): void {
    this.closed.dispose();
    for (const x of this.byId.values()) this.hooks.unwatch(x.token);
    this.byId.clear();
    this.survivors.clear();
    this._onDidChange.dispose();
    this._onDidEmpty.dispose();
  }
}

export type { TermChange };
export { TerminalSessions };
