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

interface Entry {
  session: TermSession;
  terminal: vscode.Terminal;
  token: string;
}

class TerminalSessions implements vscode.Disposable {
  private readonly byId = new Map<string, Entry>();
  private readonly closed: vscode.Disposable;
  private readonly _onDidChange = new vscode.EventEmitter<TermChange>();
  readonly onDidChange = this._onDidChange.event;

  constructor(
    private readonly hooks: HookServer,
    private readonly memory: PortMemory,
  ) {
    this.closed = vscode.window.onDidCloseTerminal((t) => {
      for (const [id, x] of this.byId) if (x.terminal === t) this.end(id);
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
      terminal = vscode.window.createTerminal({ name: title, shellPath, shellArgs, cwd, env: { ...env, ...watch.env }, iconPath: new vscode.ThemeIcon(icon) });
    } catch (e) {
      this.hooks.unwatch(watch.token);
      throw e;
    }
    this.byId.set(id, { session: { id, kind, title, taskId, repo, state: 'starting', since: Date.now() }, terminal, token: watch.token });
    terminal.show();
    this.remember(this.hooks.port());
    this.changed(id, 'starting');
  }

  /**
   * After a reload: listens again on the port this window's terminals posted to. Those still open then find a server,
   * which no longer knows them and answers nothing, instead of a refused connection after every tool call.
   */
  async resume(): Promise<void> {
    const port = this.rememberedPort();
    if (port !== undefined) await this.hooks.listen(port);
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
    // None left: a reload has no terminal to listen for.
    if (this.byId.size === 0) this.remember(undefined);
    this._onDidChange.fire({ session: { ...x.session, state: 'ended', since: Date.now() }, was: x.session.state });
  }

  private changed(id: string, was: TermState): void {
    const x = this.byId.get(id);
    if (x) this._onDidChange.fire({ session: x.session, was });
  }

  dispose(): void {
    this.closed.dispose();
    for (const x of this.byId.values()) this.hooks.unwatch(x.token);
    this.byId.clear();
    this._onDidChange.dispose();
  }
}

export type { TermChange };
export { TerminalSessions };
