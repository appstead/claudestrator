// A stand-in for the `vscode` module, only as much of it as the Claudestrator engine (vscode/src/orchestrator.ts
// and panel.ts) touches, for the hosts that run that code outside VS Code: the JetBrains plugin's sidecar and the
// desktop app. Their builds alias `vscode` to this file. Anything that needs an editor (dialogs, opening a file,
// terminals, secrets) is asked of the host (`setHost`); settings and file watching live here. The engine's code is
// not modified.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withLock } from './file-lock';

/** Flat, like VS Code's: `claudestrator.claudePath`, `claudestrator.atlassian.site`, … */
type Settings = Record<string, unknown>;

/**
 * What the shim asks of the application that runs it: the IDE plugin over stdio, the desktop app across a thread.
 * `request` gets exactly one answer for each call (the methods are listed in jetbrains/…/engine/HostRequests.kt).
 */
interface ShimHost {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  /** A message for the dashboard page. */
  post(msg: unknown): void;
  /** Brings the dashboard forward. */
  revealDashboard(): void;
}

let host: ShimHost | undefined;

/** Set once, before the engine's code runs. */
function setHost(h: ShimHost): void {
  host = h;
}

function current(): ShimHost {
  if (!host) throw new Error('vscode-shim: no host set');
  return host;
}

const request = <T = unknown>(method: string, params: unknown): Promise<T> => current().request<T>(method, params);

interface Disposable {
  dispose(): unknown;
}
type Listener<T> = (value: T) => unknown;

const listenerFailed = (e: unknown): void => console.error('[claudestrator] a listener failed:', e instanceof Error ? e.stack || e.message : e);

class EventEmitter<T = void> {
  private readonly fns = new Set<Listener<T>>();

  readonly event = (fn: Listener<T>, thisArg?: unknown, disposables?: Disposable[]): Disposable => {
    const bound = thisArg ? fn.bind(thisArg) : fn;
    this.fns.add(bound);
    const d = { dispose: () => void this.fns.delete(bound) };
    if (Array.isArray(disposables)) disposables.push(d);
    return d;
  };

  /**
   * As in VS Code, a listener that throws is logged and the others still hear it; one that returns a promise that
   * rejects too, where VS Code's would be an unhandled rejection that ends a Node process.
   */
  fire(value: T): void {
    for (const fn of [...this.fns]) {
      try {
        const r = fn(value);
        if (r instanceof Promise) r.catch(listenerFailed);
      } catch (e) {
        listenerFailed(e);
      }
    }
  }

  dispose(): void {
    this.fns.clear();
  }
}

// ---------- Uri ----------

interface Uri {
  fsPath: string;
  path: string;
  scheme: string;
  toString(): string;
}
const Uri = {
  file: (p: string): Uri => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` }),
  parse: (u: string): Uri => ({ fsPath: u, path: u, scheme: u.split(':')[0] || '', toString: () => u }),
  joinPath: (base: Uri, ...parts: string[]): Uri => Uri.file(path.join(base.fsPath, ...parts)),
};

// ---------- settings ----------

let settings: Settings = {};
const configListeners = new EventEmitter<{ affectsConfiguration(section: string): boolean }>();

const lookup = (key: string): unknown => settings[key];

function setSettings(next: Settings, changed: string[]): void {
  settings = next;
  const affects = (section: string): boolean => changed.some((k) => k === section || k.startsWith(`${section}.`) || section.startsWith(`${k}.`));
  if (changed.length) configListeners.fire({ affectsConfiguration: affects });
}

const workspace = {
  workspaceFolders: [] as { uri: Uri }[],
  getConfiguration: (section?: string) => {
    const full = (key: string): string => (section ? `${section}.${key}` : key);
    return {
      get: <T>(key: string): T | undefined => lookup(full(key)) as T | undefined,
      // The IDE's settings are the user's own: no workspace layer.
      inspect: <T>(key: string): { key: string; globalValue?: T } => ({ key: full(key), globalValue: lookup(full(key)) as T }),
      update: async (key: string, value: unknown): Promise<void> => {
        await request('setSetting', { key: full(key), value });
        // Taken after the round trip: a change the IDE pushed meanwhile is kept, not overwritten with an old copy.
        setSettings({ ...settings, [full(key)]: value }, [full(key)]);
      },
    };
  },
  onDidChangeConfiguration: configListeners.event,
  createFileSystemWatcher: (pattern: RelativePattern): FileSystemWatcher => watchFiles(pattern),
  openTextDocument: async (uri: Uri): Promise<{ uri: Uri; languageId?: string }> => ({ uri }),
  asRelativePath: (p: Uri | string): string => {
    const abs = typeof p === 'string' ? p : p.fsPath;
    const root = workspace.workspaceFolders[0];
    return root ? path.relative(root.uri.fsPath, abs) : abs;
  },
};

// ---------- file watching ----------

class RelativePattern {
  readonly base: string;
  constructor(base: Uri | string, readonly pattern: string) {
    this.base = typeof base === 'string' ? base : base.fsPath;
  }
}

interface FileSystemWatcher extends Disposable {
  onDidChange: EventEmitter<Uri>['event'];
  onDidCreate: EventEmitter<Uri>['event'];
  onDidDelete: EventEmitter<Uri>['event'];
}

/** `*` stays within a folder, `**` crosses folders. Enough for the two patterns the engine watches. */
function globToRegExp(glob: string): RegExp {
  const body = glob
    .split('/')
    .map((seg) => (seg === '**' ? '(?:.*)' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')))
    .join('/')
    .replace(/\/\(\?:\.\*\)$/, '(?:/.*)?');
  return new RegExp(`^${body}$`);
}

/** The folders of a glob before its first wildcard: `tasks` for the task logs, `.claudestrator` for the config. */
function staticPrefix(glob: string): string {
  const segments = glob.split('/');
  const wild = segments.findIndex((seg) => /[*?[{]/.test(seg));
  return segments.slice(0, wild === -1 ? segments.length - 1 : wild).join('/');
}

/** How often a folder that does not exist yet (`tasks` before a project's first task, its whole folder too) is looked for. */
const APPEAR_POLL_MS = 2000;

/**
 * Whether a glob reaches below the folder of its static prefix: `**`, or a pattern of more than one segment there
 * (`*\/events.ndjson`). A single file (`config.yaml`) or a pattern of one segment (`*`) is matched in that folder alone.
 */
function reachesBelow(glob: string, prefix: string): boolean {
  const rest = glob.split('/').slice(prefix ? prefix.split('/').length : 0);
  return rest.length > 1 || rest.includes('**');
}

/**
 * Watches only the folder the pattern can match in, not the whole workspace: a recursive watch of the workspace would
 * walk node_modules, .git and the agents' worktrees (on Linux, one inotify watch per folder). And that folder alone
 * when the pattern goes no deeper: a file's folder may hold a project's whole tree. Recursive watching works on macOS,
 * Windows and, from Node 20 (the minimum, see main.ts), Linux.
 */
function watchFiles(pattern: RelativePattern): FileSystemWatcher {
  const changed = new EventEmitter<Uri>();
  const created = new EventEmitter<Uri>();
  const deleted = new EventEmitter<Uri>();
  const glob = pattern.pattern.replace(/\\/g, '/');
  const match = globToRegExp(glob);
  const prefix = staticPrefix(glob);
  const dir = path.join(pattern.base, prefix);
  const recursive = reachesBelow(glob, prefix);
  let watcher: fs.FSWatcher | undefined;
  let poll: NodeJS.Timeout | undefined;

  const start = (): void => {
    try {
      watcher = fs.watch(dir, { recursive, persistent: false }, (_event, name) => {
        // macOS names the watched folder itself, by its own name, when a change in it touches it: that is no file in it.
        if (!name || name.toString() === path.basename(dir)) return;
        const rel = [prefix, name.toString().replace(/\\/g, '/')].filter(Boolean).join('/');
        if (!match.test(rel)) return;
        const full = path.join(pattern.base, rel);
        const uri = Uri.file(full);
        // fs.watch does not say which it was; look. The engine treats a new file as a changed one.
        fs.stat(full, (err) => (err ? deleted.fire(uri) : changed.fire(uri)));
      });
      watcher.on('error', (e) => console.error('[claudestrator] watching', dir, 'failed:', e.message));
    } catch (e) {
      console.error('[claudestrator] cannot watch', dir, (e as Error).message);
    }
  };
  let disposed = false;
  // Looked for without blocking: the engine's thread is the page's and the agents' too.
  const appear = (): void => {
    fs.promises.access(dir).then(
      () => {
        if (disposed || watcher) return;
        clearInterval(poll);
        poll = undefined;
        start();
      },
      () => undefined
    );
  };
  poll = setInterval(appear, APPEAR_POLL_MS);
  poll.unref();
  appear();
  return {
    onDidChange: changed.event,
    onDidCreate: created.event,
    onDidDelete: deleted.event,
    dispose: () => {
      disposed = true;
      if (poll) clearInterval(poll);
      watcher?.close();
      [changed, created, deleted].forEach((e) => e.dispose());
    },
  };
}

// ---------- window: messages, dialogs, files ----------

type Level = 'info' | 'warning' | 'error';
interface MessageOptions {
  modal?: boolean;
  detail?: string;
}

interface ShowMessageArgs {
  level: Level;
  message: string;
  args: unknown[];
}

/** `showWarningMessage(message, [options], ...items)`: the choice that was made, else undefined. */
async function showMessage({ level, message, args }: ShowMessageArgs): Promise<string | undefined> {
  const options: MessageOptions = args[0] && typeof args[0] === 'object' ? (args[0] as MessageOptions) : {};
  const items = args.filter((a): a is string => typeof a === 'string');
  return request<string | undefined>('showMessage', { level, message, modal: Boolean(options.modal), detail: options.detail, items });
}

interface OpenDialogOptions {
  canSelectFolders?: boolean;
  canSelectFiles?: boolean;
  canSelectMany?: boolean;
  defaultUri?: Uri;
  openLabel?: string;
  title?: string;
  filters?: Record<string, string[]>;
}

interface SaveDialogOptions {
  defaultUri?: Uri;
  saveLabel?: string;
  title?: string;
  filters?: Record<string, string[]>;
}

interface TextDocument {
  uri: Uri;
  languageId?: string;
}

// ---------- window: terminals ----------

interface TerminalOptions {
  name: string;
  shellPath?: string;
  shellArgs?: string[];
  cwd?: string;
  env?: Record<string, string | null | undefined>;
}

/** See `Terminal.startIdsAt`. */
const startTerminalIdsAt = (first: number): void => Terminal.startIdsAt(first);

class Terminal {
  exitStatus: { code: number | undefined } | undefined;
  private static count = 0;
  readonly id = ++Terminal.count;

  /**
   * Where this process's terminal ids start, past those of an engine before it: the IDE's terminals outlive a restart
   * of the engine, and an id it hands out again would name an older terminal there.
   */
  static startIdsAt(first: number): void {
    Terminal.count = first - 1;
  }

  /** What it was opened with, as VS Code keeps it: a window finds its own terminals by their env. */
  readonly creationOptions: Readonly<TerminalOptions>;

  constructor(private readonly options: TerminalOptions) {
    this.creationOptions = options;
    // A terminal that runs one process (a sign-in) is run by the IDE and reports when it ends; one without is a shell
    // the engine types a command into.
    const { shellPath, shellArgs, ...rest } = options;
    terminals.set(this.id, this);
    request('terminalOpen', { id: this.id, ...rest, command: shellPath ? [shellPath, ...(shellArgs || [])] : null }).catch((e: Error) => {
      this.#failed(e);
      // One that did not open is closed: a sign-in that waits for its end would wait for good.
      terminalClosed(this.id, undefined);
    });
  }

  /** As VS Code does, tells you of a terminal it could not start: nothing else would show. */
  #failed(e: Error): void {
    console.error('[claudestrator] terminal', e.message);
    showMessage({ level: 'error', message: `The terminal "${this.options.name}" did not open: ${e.message}`, args: [] }).catch(() => undefined);
  }

  show(): void {
    void request('terminalShow', { id: this.id }).catch(() => undefined);
  }

  sendText(text: string): void {
    request('terminalSend', { id: this.id, text: withEnv(text, this.options.env) }).catch((e: Error) => this.#failed(e));
  }

  /** As in VS Code, a disposed terminal is a closed one: `onDidCloseTerminal` fires (the engine waits for it). */
  dispose(): void {
    void request('terminalClose', { id: this.id }).catch(() => undefined);
    terminalClosed(this.id, undefined);
  }
}

const terminals = new Map<number, Terminal>();
const closeListeners = new EventEmitter<Terminal>();

/** A shell started by the IDE has no per-terminal env, so what the engine set for it is put in front of the command. */
function withEnv(command: string, env: TerminalOptions['env']): string {
  const entries = Object.entries(env || {}).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== '');
  if (!entries.length) return command;
  if (process.platform === 'win32') return `${entries.map(([k, v]) => `$env:${k}='${v.replace(/'/g, "''")}'`).join('; ')}; ${command}`;
  return `${entries.map(([k, v]) => `${k}='${v.replace(/'/g, `'\\''`)}'`).join(' ')} ${command}`;
}

function terminalClosed(id: number, code: number | undefined): void {
  const t = terminals.get(id);
  if (!t) return;
  t.exitStatus = { code };
  terminals.delete(id);
  closeListeners.fire(t);
}

// ---------- window: the dashboard panel ----------

interface Webview {
  html: string;
  options: unknown;
  cspSource: string;
  asWebviewUri(uri: Uri): Uri;
  postMessage(msg: unknown): Promise<boolean>;
  onDidReceiveMessage: EventEmitter<unknown>['event'];
}

/** False while a panel is made for a dashboard the IDE already shows (after an engine restart): nothing to bring forward. */
let revealPanels = true;

function quietly<T>(fn: () => T): T {
  revealPanels = false;
  try {
    return fn();
  } finally {
    revealPanels = true;
  }
}

const revealDashboard = (): void => {
  if (revealPanels) current().revealDashboard();
};

/** Whether the dashboard is in view, as the host last said (`dashboardShown`); one just opened, or brought forward, is. */
let dashboardVisible = true;
let panelViewState: EventEmitter<{ webviewPanel: { visible: boolean } }> | undefined;

/** The dashboard went out of view (another tab over it, its window minimized), or came back. */
function dashboardShown(visible: boolean): void {
  if (visible === dashboardVisible) return;
  dashboardVisible = visible;
  panelViewState?.fire({ webviewPanel: { visible } });
}

/** What the engine's DashboardPanel needs of a webview panel; the IDE shows the page and relays messages. */
function createWebviewPanel(): unknown {
  const disposed = new EventEmitter<void>();
  const viewState = new EventEmitter<{ webviewPanel: { visible: boolean } }>();
  const received = new EventEmitter<unknown>();
  pageInbox = received;
  panelViewState = viewState;
  const webview: Webview = {
    html: '',
    options: {},
    cspSource: '',
    asWebviewUri: (uri) => uri,
    postMessage: async (msg) => {
      current().post(msg);
      return true;
    },
    onDidReceiveMessage: received.event,
  };
  revealDashboard();
  const panel = {
    webview,
    get visible() {
      return dashboardVisible;
    },
    viewColumn: 1,
    iconPath: undefined as unknown,
    onDidDispose: disposed.event,
    onDidChangeViewState: viewState.event,
    reveal: revealDashboard,
    dispose: () => disposed.fire(),
  };
  panelDisposed = () => {
    pageInbox = undefined;
    panelViewState = undefined;
    dashboardVisible = true;
    disposed.fire();
  };
  return panel;
}

/** Where messages from the page go, and what runs when the IDE closes the page. Set while a panel exists. */
let pageInbox: EventEmitter<unknown> | undefined;
let panelDisposed: (() => void) | undefined;
const deliverPageMessage = (msg: unknown): void => pageInbox?.fire(msg);
const closeDashboard = (): void => panelDisposed?.();

const window = {
  createWebviewPanel,
  showInformationMessage: (message: string, ...args: unknown[]) => showMessage({ level: 'info', message, args }),
  showWarningMessage: (message: string, ...args: unknown[]) => showMessage({ level: 'warning', message, args }),
  showErrorMessage: (message: string, ...args: unknown[]) => showMessage({ level: 'error', message, args }),
  showTextDocument: async (target: TextDocument | Uri, options?: { viewColumn?: number; preview?: boolean }): Promise<void> => {
    const doc = 'uri' in target ? target : { uri: target };
    await request('openFile', { path: doc.uri.fsPath, language: doc.languageId, beside: options?.viewColumn === ViewColumn.Beside });
  },
  showOpenDialog: async (options: OpenDialogOptions = {}): Promise<Uri[] | undefined> => {
    const picked = await request<string[] | undefined>('openDialog', { ...options, defaultPath: options.defaultUri?.fsPath });
    return picked?.map(Uri.file);
  },
  showSaveDialog: async (options: SaveDialogOptions = {}): Promise<Uri | undefined> => {
    const picked = await request<string | null>('saveDialog', { title: options.title, saveLabel: options.saveLabel, defaultPath: options.defaultUri?.fsPath, filters: options.filters });
    return picked ? Uri.file(picked) : undefined;
  },
  createTerminal: (options: TerminalOptions): Terminal => new Terminal(options),
  /** The terminals open now; the engine's process sees none it did not open. */
  get terminals(): readonly Terminal[] {
    return [...terminals.values()];
  },
  onDidCloseTerminal: closeListeners.event,
  /** There is no status bar: the page shows it as a toast, which goes away by itself. */
  setStatusBarMessage: (text: string): Disposable => {
    current().post({ type: 'toast', kind: 'info', text });
    return { dispose: () => undefined };
  },
};

const languages = {
  setTextDocumentLanguage: async (doc: TextDocument, languageId: string): Promise<TextDocument> => {
    doc.languageId = languageId;
    return doc;
  },
};

const commands = {
  executeCommand: async (command: string, ...args: unknown[]): Promise<void> => {
    const target = args[0] as Uri | undefined;
    if (command === 'markdown.showPreviewToSide' && target) await request('openFile', { path: target.fsPath, preview: true, beside: true });
    else if (command === 'vscode.open' && target) await request('openFile', { path: target.fsPath, beside: true });
    else if (command === 'revealInExplorer' && target) await request('reveal', { path: target.fsPath, inOS: false });
    else if (command === 'revealFileInOS' && target) await request('reveal', { path: target.fsPath, inOS: true });
    else if (command !== 'setContext') console.error('[claudestrator] ignored command', command);
  },
};

const env = {
  openExternal: async (uri: Uri): Promise<boolean> => {
    await request('openExternal', { url: uri.toString() });
    return true;
  },
  clipboard: { writeText: async (text: string): Promise<void> => void (await request('clipboard', { text })) },
  /** The engine runs where the page is (the IDE, the desktop app): a local address is reached as it is. */
  asExternalUri: async (uri: Uri): Promise<Uri> => uri,
};

// ---------- the extension context ----------

interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
}

/** A file's state as an object, or null: missing, unreadable, or not an object. */
const stateIn = (text: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * State kept in a file. Another process may keep its own in the same file (the global state of two IDE projects): a
 * write takes what the file holds now and changes only the keys updated here since the last one. `seed` is what it
 * starts from when the file is not there yet.
 */
async function fileMemento(file: string, seed?: string): Promise<Memento> {
  const read = (f: string): Promise<Record<string, unknown> | null> => fs.promises.readFile(f, 'utf8').then(stateIn, () => null);
  let data: Record<string, unknown> = (await read(file)) ?? (seed !== undefined ? await read(seed) : null) ?? {};
  /** Writes run one after another: two at once would interleave their bytes in the file. */
  let queue: Promise<void> = Promise.resolve();
  let writes = 0;
  const pending = new Map<string, unknown>();
  return {
    get: <T>(key: string) => data[key] as T | undefined,
    update: (key, value) => {
      data = { ...data, [key]: value };
      pending.set(key, value);
      const run = queue.then(async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        // Read, merged and written under the file's lock: another process's write between the read and the rename
        // would otherwise be lost.
        const written = await withLock(`${file}.lock`, async () => {
          const now = await fs.promises.readFile(file, 'utf8').then(stateIn, () => null);
          if (now) data = { ...now, ...Object.fromEntries(pending) };
          // Kept until the file has them: a write that fails leaves them for the next, which reads the file afresh.
          const taken = new Map(pending);
          // Whole or not at all: written beside the file, then moved over it. What is written is the newest data.
          const tmp = `${file}.${process.pid}.${writes++}.tmp`;
          try {
            await fs.promises.writeFile(tmp, JSON.stringify(data));
            await fs.promises.rename(tmp, file);
          } catch (e) {
            await fs.promises.rm(tmp, { force: true });
            throw e;
          }
          return taken;
        });
        for (const [key, value] of written) if (pending.get(key) === value) pending.delete(key);
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

interface ExtensionContext {
  globalStorageUri: Uri;
  extensionPath: string;
  extensionUri: Uri;
  /** Its settings stand for those a package.json declares: the background engine gets them as VS Code's own. */
  extension: { packageJSON: { name: string; version: string; contributes: { configuration: { properties: Settings } } } };
  globalState: Memento;
  /** One window per process here: its workspace's state is the global one. */
  workspaceState: Memento;
  /** Secrets (the Atlassian token) go to the IDE's password safe, not to a file. */
  secrets: { get(key: string): Promise<string | undefined>; store(key: string, value: string): Promise<void>; delete(key: string): Promise<void> };
  subscriptions: Disposable[];
}

/** `host` names the application (`jetbrains`, `desktop`): the extension's name is `claudestrator-<host>` there. */
interface ContextOptions {
  /** The window's own folder: its state, and its files. */
  storageDir: string;
  /**
   * Where the global state is kept, when this process is one of several windows (an IDE's projects): it is the
   * same for all of them, as VS Code's is. Left out, one window per process: kept with the window's.
   */
  globalStorageDir?: string | undefined;
  extensionDir: string;
  version: string;
  host: string;
}

async function createContext(options: ContextOptions): Promise<ExtensionContext> {
  await fs.promises.mkdir(options.storageDir, { recursive: true });
  const own = path.join(options.storageDir, 'global-state.json');
  const workspaceState = await fileMemento(own);
  // The first time, the global state starts from what this window kept as its own before there was one.
  const globalState = options.globalStorageDir ? await fileMemento(path.join(options.globalStorageDir, 'global-state.json'), own) : workspaceState;
  return {
    globalStorageUri: Uri.file(options.storageDir),
    extensionPath: options.extensionDir,
    extensionUri: Uri.file(options.extensionDir),
    extension: {
      packageJSON: {
        name: `claudestrator-${options.host}`,
        version: options.version,
        // The host's settings as they are now, read when asked.
        contributes: {
          configuration: {
            get properties(): Settings {
              return settings;
            },
          },
        },
      },
    },
    globalState,
    workspaceState,
    secrets: {
      get: (key) => request<string | undefined>('secret', { op: 'get', key }),
      store: async (key, value) => void (await request('secret', { op: 'store', key, value })),
      delete: async (key) => void (await request('secret', { op: 'delete', key })),
    },
    subscriptions: [],
  };
}

// ---------- the rest of the API the engine names ----------

const ViewColumn = { Active: -1, Beside: -2 } as const;
const ConfigurationTarget = { Global: 1 } as const;
class ThemeIcon {
  constructor(readonly id: string) {}
}
class ThemeColor {
  constructor(readonly id: string) {}
}

/** What a host does as it exits, as VS Code does on deactivate: whatever the engine registered is let go. */
function disposeContext(context: ExtensionContext): void {
  for (const d of context.subscriptions.splice(0)) {
    try {
      d.dispose();
    } catch (e) {
      console.error('[claudestrator] disposing failed:', (e as Error).message);
    }
  }
}

function setWorkspaceFolders(folders: string[]): void {
  workspace.workspaceFolders = folders.map((f) => ({ uri: Uri.file(f) }));
}

export {
  EventEmitter,
  Uri,
  RelativePattern,
  ViewColumn,
  ConfigurationTarget,
  ThemeIcon,
  ThemeColor,
  workspace,
  window,
  languages,
  commands,
  env,
  // not part of vscode: how a host feeds the shim
  setHost,
  createContext,
  setSettings,
  setWorkspaceFolders,
  disposeContext,
  deliverPageMessage,
  closeDashboard,
  dashboardShown,
  quietly,
  terminalClosed,
  startTerminalIdsAt,
};
export type { ExtensionContext, Settings, ShimHost, Terminal };
