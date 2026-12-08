// Claudestrator dashboard: core (rpc, state, router, rendering helpers), the shell, home and setup.
// Views live in task.js, diagram.js (with the diagram-*.js before it) and config.js and register themselves on window.CS.views.
// Rendering: each view renders named regions; live updates re-render only regions whose HTML changed,
// and keep focus and caret, so typing is never interrupted.
interface CustomDef {
  id: string;
  label: string;
  description: string | undefined;
  agents: ScenarioStep[];
}

interface HomeView extends View {
  /** The scenario the last preview detected in the words, or null. */
  detected: string | null;
  /** Whether a start is on its way to the extension. */
  starting: boolean;
  /** The branches the start field offers, once read. */
  startBranches: string[] | null;
  loadStartBranches(): Promise<void>;
  render(): void;
  tasksHtml(tasks: Card[]): string;
  renderComposer(): void;
  scenario(): string;
  scenarioIds(): string[];
  scenarioAgents(sc: string): AgentSummary[];
  renderScenario(): void;
  renderAgentsChips(): void;
  /** The group and instructions menus, and the editor of the one being written. */
  renderAwake(): void;
  renderExtras(): void;
  extraEditorHtml(): string;
  /** The instructions a group can tick, as toggles; `ticked` are on. */
  defaultsHtml(ticked: string[]): string;
  preview(): void;
  start(): Promise<void>;
}

/** The scenarios as tiles; the one in `S.ui.scEdit` (Edit as list in its menu) in a panel over them, with its editor. */
interface ScenariosView extends View {
  /** The libraries this project uses, for the page's own section. */
  libs: LibraryView[];
  /** The earlier versions of config.yaml, while their section is open. */
  versions: { project: Snapshot[]; user: Snapshot[] } | null;
  /** What restoring each would change, by `scope/name`, once you asked. */
  diffs: Record<string, DiffLine[]>;
  versionsHtml(): string;
  load(): Promise<void>;
  render(): void;
  draftHtml(): string;
  editorHtml(sc: string): string;
  customDef(id: string, change?: Partial<CustomDef>): CustomDef;
  saveCustom(def: CustomDef, done?: string): Promise<false | undefined>;
}

/** A repo of the setup wizard: what was found, plus whether it is ticked and which of its checks are. */
interface SetupRepo extends Omit<FoundRepo, 'gates'> {
  on: boolean;
  outside?: boolean;
  gates: (SuggestedGate & { on: boolean })[];
}

interface SetupView extends View {
  repos: SetupRepo[];
  prefs: { language: string; gitMode: GitMode; map: boolean };
  render(): void;
  create(): Promise<void>;
}

interface Views {
  home: HomeView;
  scenarios: ScenariosView;
  setup: SetupView;
}

interface TreeSectionArgs {
  s: TaskSection;
  byId: Map<string, Card>;
  filter: string;
}

interface ItemArgs {
  minutes: number | null | 'off';
  text: string;
  hint?: string | undefined;
}

interface PipeSaveArgs {
  id: string;
  names: string[];
  done: string | null;
}

interface HealthItemArgs {
  ok: boolean | undefined;
  label: string;
  text: string | undefined;
  action?: string | undefined;
}

interface MenuArgs {
  name: string;
  configured: string | null | undefined;
  current: string | undefined;
}

interface ToolsArgs {
  kind: string;
  id: string;
  label: string;
}

interface PartArgs {
  scope: 'project' | 'user';
  label: string;
  list: Snapshot[];
}

interface ToolArgs {
  ok: boolean | undefined;
  name: string;
  text: string | undefined;
  fix?: string | undefined;
}

(function () {
  const vscode = acquireVsCodeApi();
  const esc = window.escapeHtml;
  const md = window.renderMarkdown;
  const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T | null => root.querySelector<T>(sel);
  const $$ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T[] => Array.from(root.querySelectorAll<T>(sel));
  /** A field of untyped JSON, such as the input of a tool call. */
  const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined);

  // ---------- rpc ----------

  let reqId = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** The one untyped door to the host: what comes back is whatever the request's entry in `Rpc` says. */
  function send(method: string, params: unknown): Promise<unknown> {
    const id = ++reqId;
    vscode.postMessage({ type: 'req', id, method, params });
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }
  function call<M extends keyof Rpc>(method: M, ...args: RpcArgs<Rpc[M]['params']>): Promise<Rpc[M]['result']> {
    return send(method, (args as unknown[])[0]) as Promise<Rpc[M]['result']>;
  }
  /** Like call(), but shows failures as toasts. Resolves to the result, `true` for requests without one, `undefined` on failure. */
  async function attempt<M extends keyof Rpc>(method: M, params?: Rpc[M]['params'], okText?: string | null): Promise<Attempted<Rpc[M]['result']>> {
    try {
      const r = await send(method, params);
      if (okText) toast(okText, 'ok');
      return (r === undefined ? true : r) as Attempted<Rpc[M]['result']>;
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code !== 'cancelled') toast(err.message, 'error');
      return undefined;
    }
  }

  // ---------- icons (lucide-style strokes) ----------

  const ICONS: Record<string, string> = {
    home: 'M3 10.5 12 3l9 7.5V21a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z',
    plus: 'M12 5v14M5 12h14',
    download: 'M12 3v12m0 0-4-4m4 4 4-4M5 21h14',
    upload: 'M12 15V3m0 0L8 7m4-4 4 4M5 21h14',
    play: 'M7 4.5v15l12-7.5z',
    stop: 'M6 6h12v12H6z',
    pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
    check: 'M20 6 9 17l-5-5',
    x: 'M18 6 6 18M6 6l12 12',
    bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0',
    alert: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
    info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 16v-4M12 8h.01',
    branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6M18 9a9 9 0 0 1-9 9',
    pr: 'M18 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6M6 9v12M13 6h3a2 2 0 0 1 2 2v7',
    commit: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M3 12h6M15 12h6',
    users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
    bot: 'M12 8V4H8M4 12a8 8 0 0 1 8-4h0a8 8 0 0 1 8 4v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM9 13v2M15 13v2',
    repo: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM8 7h8',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1',
    wand: 'M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8 19 13M15 9h0M17.8 6.2 19 5M3 21l9-9M12.2 6.2 11 5',
    refresh: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
    terminal: 'M4 17l6-6-6-6M12 19h8',
    ext: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3',
    file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
    folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
    trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
    edit: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
    send: 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
    shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
    beaker: 'M9 3h6M10 3v6L4.5 19A2 2 0 0 0 6.3 22h11.4a2 2 0 0 0 1.8-3L14 9V3',
    search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16M21 21l-4.35-4.35',
    checklist: 'M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
    eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
    eyeOff: 'M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 11 7 11 7a13.2 13.2 0 0 1-1.67 2.68M6.61 6.61A13.5 13.5 0 0 0 1 12s4 7 11 7a9.7 9.7 0 0 0 5.39-1.61M2 2l20 20',
    copy: 'M9 9h11v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
    grip: 'M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01',
    up: 'M12 19V5M5 12l7-7 7 7',
    down: 'M12 5v14M19 12l-7 7-7-7',
    chevron: 'M9 18l6-6-6-6',
    back: 'M19 12H5M12 19l-7-7 7-7',
    sparkles: 'M12 3l1.9 5.8L20 10.7l-6.1 1.9L12 18.5l-1.9-5.9L4 10.7l6.1-1.9zM19 3v4M21 5h-4',
    message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 6v6l4 2',
    dollar: 'M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6',
    jira: 'M11.5 2 4 9.5l3.5 3.5L15 5.5zM12.5 22l7.5-7.5-3.5-3.5L9 18.5z',
    doc: 'M4 4h16v16H4zM8 8h8M8 12h8M8 16h5',
    issue: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
    text: 'M17 6H3M21 12H3M15 18H3',
    dots: 'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2',
    kebab: 'M12 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M12 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2',
    link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
    inbox: 'M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
    zap: 'M13 2 3 14h9l-1 8 10-12h-9z',
    list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    menu: 'M4 6h16M4 12h16M4 18h16',
    'sidebar-left': 'M4 4h16v16H4zM9 4v16',
    'sidebar-right': 'M4 4h16v16H4zM15 4v16',
    activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
    server: 'M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01',
    gauge: 'M12 14l4-4M3.34 19a10 10 0 1 1 17.32 0',
    plug: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4',
    puzzle: 'M19.44 7.85c-.05.32.06.65.29.88l1.57 1.57a2.41 2.41 0 0 1 0 3.41l-1.61 1.61a.98.98 0 0 1-.84.28c-.47-.07-.8-.48-.97-.93a2.5 2.5 0 1 0-3.21 3.21c.45.17.86.5.93.97a.98.98 0 0 1-.28.84l-1.61 1.61a2.41 2.41 0 0 1-3.41 0l-1.57-1.57a1.03 1.03 0 0 0-.88-.29c-.49.07-.84.5-1.02.97a2.5 2.5 0 1 1-3.24-3.24c.46-.18.89-.53.97-1.02a1.03 1.03 0 0 0-.29-.88l-1.57-1.57a2.41 2.41 0 0 1 0-3.41l1.53-1.53c.24-.24.58-.35.92-.3.51.08.88.53 1.07 1.01a2.5 2.5 0 1 0 3.26-3.26c-.48-.19-.93-.56-1.01-1.07-.05-.34.06-.68.3-.92l1.53-1.53a2.41 2.41 0 0 1 3.41 0l1.57 1.57c.23.23.56.34.88.29.49-.07.84-.5 1.02-.97a2.5 2.5 0 1 1 3.24 3.24c-.46.18-.89.53-.97 1.02z',
    key: 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78zM15.5 7.5l3 3L22 7l-3-3',
    user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
    coffee: 'M10 2v2M14 2v2M6 2v2M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1zM17 9h1a3 3 0 0 1 0 6h-1',
  };
  // The extension's mark (media/icon.svg): a burst over three branches, filled rather than stroked.
  const LOGO = `<svg class="ic logo-mark" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" aria-hidden="true"><path stroke="none" d="M12.83 7.60 L12.45 1.65 A0.45 0.45 0 0 0 11.55 1.65 L11.17 7.60Z M12.72 8.02 L14.72 3.78 A0.45 0.45 0 0 0 13.95 3.33 L11.28 7.18Z M12.42 8.32 L17.05 5.20 A0.45 0.45 0 0 0 16.60 4.43 L11.58 6.88Z M12.00 8.43 L16.54 8.05 A0.45 0.45 0 0 0 16.54 7.15 L12.00 6.77Z M11.58 8.32 L16.82 10.90 A0.45 0.45 0 0 0 17.27 10.12 L12.42 6.88Z M11.28 8.02 L14.01 11.98 A0.45 0.45 0 0 0 14.79 11.53 L12.72 7.18Z M11.17 7.60 L11.55 13.04 A0.45 0.45 0 0 0 12.45 13.04 L12.83 7.60Z M11.28 7.18 L9.28 11.42 A0.45 0.45 0 0 0 10.05 11.87 L12.72 8.02Z M11.58 6.88 L6.62 10.19 A0.45 0.45 0 0 0 7.07 10.96 L12.42 8.32Z M12.00 6.77 L7.39 7.15 A0.45 0.45 0 0 0 7.39 8.05 L12.00 8.43Z M12.42 6.88 L7.35 4.40 A0.45 0.45 0 0 0 6.90 5.17 L11.58 8.32Z M12.72 7.18 L10.02 3.27 A0.45 0.45 0 0 0 9.24 3.72 L11.28 8.02Z"/><circle stroke="none" cx="12" cy="7.6" r="1.92"/><path fill="none" stroke-width="1.5" stroke-linecap="round" d="M12 14.6 L5.6 19.1 M12 14.6 L12 19.6 M12 14.6 L18.4 19.1"/><circle stroke="none" cx="4.6" cy="19.9" r="1.6"/><circle stroke="none" cx="12" cy="20.9" r="1.6"/><circle stroke="none" cx="19.4" cy="19.9" r="1.6"/></svg>`;
  const icon = (name: string, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name] || ICONS.info}"/></svg>`;

  // ---------- formatting ----------

  function ago(iso: string | undefined | null) {
    if (!iso) return '';
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 10) return 'just now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
    return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  const clock = (t: string | number | Date) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  function dur(ms: number) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }
  const fmtTokens = (n: number | undefined | null) => (!n ? '0' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
  function resetIn(unix: number | undefined | null) {
    if (!unix) return '';
    const s = Math.max(0, Math.round(unix - Date.now() / 1000));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  }
  const level = (pct: number | undefined | null) => (pct == null ? '' : pct < 60 ? 'ok' : pct < 85 ? 'warn' : 'err');
  /** ▰▰▱ meter, coloured by how full it is. */
  const meter = (pct: number | undefined | null) => `<span class="meter ${level(pct)}"><i style="width:${Math.min(100, Math.max(pct || 0, pct ? 3 : 0))}%"></i></span>`;
  const EFFORT_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const asEffort = (v: string): Effort | undefined => EFFORT_LEVELS.find((l) => l === v);
  const EFFORT_HINTS: Record<string, string> = { low: 'fastest, cheapest', medium: 'balanced', high: 'thorough', xhigh: 'very thorough', max: 'deepest, slowest' };
  const EFFORT_LABEL: Record<string, string> = { '': 'Default effort', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
  const effortTag = (e: string | undefined | null) => (e ? `<span class="effort eff-${e}" title="Reasoning effort">${esc(e)}</span>` : '');
  const money = (n: number) => (n >= 10 ? `$${n.toFixed(1)}` : `$${(n || 0).toFixed(2)}`);
  const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  /** Warnings in one chip, their count; each of them in full while the pointer is on it or it has focus. */
  const warnTip = (warnings: readonly string[] | undefined) =>
    warnings && warnings.length
      ? `<button type="button" class="warn-tip" aria-label="${esc(`${plural(warnings.length, 'warning')}: ${warnings.join('; ')}`)}">${icon('alert')}<span>${plural(warnings.length, 'warning')}</span><span class="warn-tip-body" role="tooltip">${warnings.map((w) => `<span class="warn-tip-row">${icon('info')}<span>${esc(w)}</span></span>`).join('')}</span></button>`
      : '';
  const stepName = (s: { agent?: string | undefined; label?: string | undefined; repo?: string | undefined; perRepo?: boolean | undefined }) => `${s.agent || s.label}${s.repo ? ` @ ${s.repo}` : s.perRepo ? ' · per repo' : ''}`;

  const OUTPUT_INFO: Record<string, { label: string; hint: string }> = {
    plan: { label: 'plan', hint: 'Writes the plan. You approve it before anything changes.' },
    code: { label: 'code', hint: 'Changes code, once per repo of the plan. Gates run after it.' },
    tests: { label: 'tests', hint: 'Writes tests, once per repo of the plan. Gates run after it.' },
    verdict: { label: 'review', hint: 'Reviews the diff. Blocking findings send the work back for a fix round.' },
    readiness: { label: 'readiness', hint: 'Checks a ticket\'s work against its acceptance criteria. Read-only; ends with a report.' },
    audit: { label: 'audit', hint: 'Audits the repos for bugs, bottlenecks, reliability and security issues, rated critical to low. Read-only.' },
  };

  /** What a task is for. The composer picks one from your words unless you choose. */
  /** What the terminal button opens. */
  const TERMINAL_HINT = 'Claude Code in a terminal, with Claudestrator in context: ask anything about the workspace and its tasks, hand work to any of its agents, or start a scenario as a task';
  const SCENARIO_INFO: Record<string, ScenarioInfo> = {
    deliver: { label: 'Deliver', icon: 'pr', hint: 'Plan → your approval → code and tests per repo → review → draft PRs', placeholder: 'Describe a task in plain words, or paste a Jira key (PROJ-123), an issue (#12, owner/repo#12) or a link to a Jira, GitHub, GitLab or Linear issue or a Confluence page…' },
    readiness: { label: 'Check readiness', icon: 'checklist', hint: 'Finds the work for a ticket and checks every acceptance criterion. Changes nothing.', placeholder: 'Paste a Jira key or an issue link (Jira, GitHub, GitLab, Linear), e.g. “PROJ-123 check it is ready and every acceptance criterion is met”, or describe what should be done…' },
    audit: { label: 'Audit', icon: 'search', hint: 'Looks for bugs, bottlenecks, performance and security issues; a report rated critical / high / medium / low. Changes nothing.', placeholder: 'What to audit, e.g. “Audit the api repo: bottlenecks, performance, bugs” — or leave it general…' },
  };
  /**
   * A scenario's label, icon, hint and placeholder, built-in or your own. `kind` is what it runs as: a custom scenario
   * delivers when its agents change code and makes a report when they write one.
   */
  function scInfo(id: string): ScenarioInfo & { kind: string; custom?: true } {
    const builtin = SCENARIO_INFO[id];
    if (builtin) return { ...builtin, kind: id };
    const c = (okConfig()?.custom ?? []).find((x) => x.id === id);
    const kind = (c && c.kind) || 'deliver';
    const what = ({ deliver: 'ends with draft PRs', readiness: 'read-only, ends with a readiness report', audit: 'read-only, ends with an audit report' } as Record<string, string>)[kind];
    return { label: c ? c.label : id, icon: 'wand', hint: c && c.description ? `${c.description} (${what})` : `Your scenario: ${what}`, placeholder: SCENARIO_INFO[kind]!.placeholder, kind, custom: true };
  }
  /** A task's scenario as a chip; a delivery from the Deliver scenario needs none. */
  const scenarioChip = (sc: string | undefined, label: string | undefined) => {
    if (label) return `<span class="chip sc-chip sc-custom" title="Your scenario">${icon('wand')}${esc(label)}</span>`;
    return sc && sc !== 'deliver' ? `<span class="chip sc-chip sc-${sc}" title="${esc(SCENARIO_INFO[sc]!.hint)}">${icon(SCENARIO_INFO[sc]!.icon)}${esc(SCENARIO_INFO[sc]!.label)}</span>` : '';
  };
  const GROUP_TYPES: Record<GroupType, string> = { epic: 'Epic', story: 'Story', group: 'Group' };
  const asGroupType = (v: string): GroupType => (v === 'epic' || v === 'story' ? v : 'group');
  const groupChip = (g: TaskGroup | undefined) =>
    g ? `<span class="chip group-chip" title="${esc(`${GROUP_TYPES[g.type]} ${g.label}${g.jira ? ` · Jira ${g.jira}` : ''}`)}">${icon('folder')}${esc(g.label)}${g.jira ? `<span class="muted">${esc(g.jira)}</span>` : ''}</span>` : '';
  const FALLBACK_MODELS: [string, string][] = [
    ['opus', 'Opus'],
    ['sonnet', 'Sonnet'],
    ['haiku', 'Haiku'],
  ];
  /** Model choices from the CLI's own list, with the real default named: `[value, label]`. */
  function modelChoices(defaults: DefaultsView | null | undefined): [string, string][] {
    const def = defaults && defaults.byModel.inherit;
    const name = (id: string | undefined) => (defaults && defaults.models.find((m) => m.model === id)?.name) || id;
    const pair = (m: { value: string; name: string }): [string, string] => [m.value, m.name];
    const aliases = defaults ? defaults.models.filter((m) => !/^claude-/.test(m.value)).map(pair) : FALLBACK_MODELS;
    const pinned = defaults ? defaults.models.filter((m) => /^claude-/.test(m.value)).map(pair) : [];
    return [['inherit', def ? `Default — ${name(def.model)}` : 'Default (checking…)'], ...aliases, ...pinned];
  }
  const agentColor = (c: string | undefined | null) => `c-${c || 'gray'}`;

  // ---------- toasts & modals ----------

  function toast(text: string, kind = 'info', action?: ToastAction) {
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.innerHTML = `${icon(kind === 'error' ? 'alert' : kind === 'ok' ? 'check' : kind === 'warn' ? 'alert' : 'info')}<span>${esc(text)}</span>${action ? `<button class="link">${esc(action.label)}</button>` : ''}<button class="toast-x" aria-label="Dismiss">${icon('x')}</button>`;
    $('#toasts')!.appendChild(el);
    const close = () => {
      el.classList.add('hide');
      setTimeout(() => el.remove(), 250);
    };
    el.querySelector<HTMLElement>('.toast-x')!.onclick = close;
    if (action) {
      el.querySelector<HTMLElement>('.link')!.onclick = () => {
        action.run();
        close();
      };
    }
    setTimeout(close, kind === 'error' ? 9000 : 4000);
  }

  // ---------- state & routing ----------

  const saved: PersistedState = vscode.getState() || {};
  const S: AppState = {
    route: saved.route || { name: 'home' },
    overview: null,
    draft: { text: '', no: [], auto: false, key: '', effort: {}, scenario: 'auto', group: '', instructions: [], awake: null, base: '', ...(saved.draft || {}) },
    ui: saved.ui || {},
  };
  /** The config when it is valid; the dashboard offers nothing to change in a broken one. */
  const okConfig = () => {
    const c = S.overview && S.overview.config;
    return c && c.ok ? c : null;
  };
  const persist = () => vscode.setState({ route: S.route, draft: S.draft, ui: S.ui });

  // Each script registers its screens here (config.ts and task.ts add theirs before the page boots).
  const views = {} as Views;
  let current: View | null = null;

  async function go({ tab, ...route }: Route) {
    if (current && current.leave) current.leave();
    // "Open in Tab": the task gets its tab, then shows like any other.
    if (tab && route.taskId) openTab(route.taskId);
    S.route = route;
    persist();
    // The host sends the output of the task on screen only.
    void call('view', { taskId: (route.name === 'task' && route.taskId) || null }).catch(() => undefined);
    const v = views[route.name] || views.home;
    current = v;
    renderShell();
    $('#view')!.innerHTML = `<div class="loading"><div class="spinner"></div></div>`;
    window.scrollTo(0, 0);
    try {
      await v.enter(route);
    } catch (e) {
      // A screen left before it finished loading is not this one's to replace.
      if (current !== v) return;
      $('#view')!.innerHTML = `<div class="empty-state">${icon('alert', 'big')}<h2>Something went wrong</h2><p>${esc(e instanceof Error ? e.message : String(e))}</p><button class="btn" data-action="go-home">Back to tasks</button></div>`;
    }
  }

  /** The HTML each region was last given, to skip a patch that would change nothing. */
  const rendered = new WeakMap<HTMLElement, string>();

  /**
   * A click is a press and a release on one element. A region drawn anew in between (an agent's push lands, a task
   * card moves, the checks come back) replaces that element, and the browser drops the click: the button "needs a
   * second click". While the pointer is pressed in a region, what it would be drawn with waits here, and goes in
   * once the click has been handled; a newer drawing of the region replaces what waits.
   */
  let pressed: Element | null = null;
  const held = new Map<HTMLElement, string>();
  document.addEventListener('pointerdown', (e) => {
    if (e.button === 0) pressed = e.target instanceof Element ? e.target : null;
  }, true);
  // The click is dispatched with the release, before a timer: by then the click's own drawing has gone in.
  const release = () => {
    if (!pressed) return;
    pressed = null;
    if (held.size) setTimeout(() => {
      for (const [el, html] of [...held]) patch(el, html);
    }, 0);
  };
  // A drag that starts is no click: the drop draws its region at once.
  for (const type of ['pointerup', 'pointercancel', 'dragstart'] as const) document.addEventListener(type, release, true);
  window.addEventListener('blur', release);

  /** The attributes that tell an element from its neighbours, such as a task card (`data-id`) from the others. */
  const IDENTITY = ['key', 'action', 'id', 'name', 'tab', 'option', 'file'];
  /**
   * How to find an element again in a region drawn anew: by its id, else its tag and identifying attributes (a task
   * card and its button carry the same `data-id`, not the same tag).
   */
  function selectorOf(a: HTMLElement): string | null {
    if (a.id) return `#${CSS.escape(a.id)}`;
    const attrs = IDENTITY.flatMap((k) => {
      const v = a.dataset[k];
      return v ? [`[data-${k}="${CSS.escape(v)}"]`] : [];
    });
    const name = a.getAttribute('name');
    if (name) attrs.push(`[name="${CSS.escape(name)}"]`);
    return attrs.length ? `${a.tagName.toLowerCase()}${attrs.join('')}` : null;
  }

  /** Durations ("2m 13s") from `data-since`: drawn by the ticker, never into a region's HTML, which would then change every second. */
  function tick(root: ParentNode = document) {
    for (const el of $$('[data-since]', root)) el.textContent = dur(Date.now() - Number(el.dataset.since));
  }

  /**
   * Whether this page may ask the host for `method`: any page, but the phone's (the Telegram Mini App), which may ask
   * only what the page server told it at sign-in (`window.__csMethods`, REMOTE_METHODS of src/requests.ts).
   */
  function phoneMay(method: keyof Rpc): boolean {
    return window.__csHost !== 'telegram' || (window.__csMethods?.has(method) ?? false);
  }

  /**
   * The request each control's handler sends (the one that asks the computer for what the control does), for the
   * controls that open something on the computer, install, sign in, delete or write config. A control whose request the
   * phone may not ask is not drawn there (`allowed`).
   */
  const CONTROL_METHOD: Readonly<Record<string, keyof Rpc>> = {
    'claude-terminal': 'claudeTerminal', 'open-diff': 'openDiff', 'open-repo': 'openRepo', reveal: 'revealTask', 'show-terminal': 'showTerminal',
    'resume-terminal': 'resumeTerminal', 'fix-in-chat': 'fixInChat', 'fix-review-terminal': 'fixReview', 'refine-plan': 'refinePlan', cleanup: 'cleanup', 'open-artifact': 'openFile', 'open-path': 'openFile', 'lib-open': 'openFile',
    'open-config': 'openConfig', 'open-user-config': 'openConfig', 'reveal-state': 'revealState', 'move-state': 'moveState', 'claude-login': 'claudeLogin', 'awake-install': 'installAwake',
    'delete-task': 'deleteTask', 'approve-services': 'approveServices', 'repo-approve-services': 'approveServices',
    'machine-answer': 'machineAnswer', 'machine-stop': 'machineStop', 'machine-resume': 'machineResume', handoff: 'handoffTask',
    'agent-instructions': 'editInstructions', 'agent-reset': 'resetAgent', 'dg-open-editor': 'editStepInstructions',
    'agent-up': 'setPipeline', 'agent-down': 'setPipeline', 'agent-add': 'setPipeline', 'agent-remove': 'setPipeline',
    'agent-add-scenario': 'setScenario', 'agent-remove-scenario': 'setScenario',
    'agent-new-open': 'newAgent', 'agent-create': 'newAgent', 'dg-create': 'newAgent', 'dg-create-save': 'newAgent',
    'sc-new': 'saveScenario', 'sc-edit': 'saveScenario', 'dg-save': 'saveScenario', 'sc-delete': 'deleteScenario', 'sc-restore': 'restoreScenario',
    'extra-new': 'saveGroup', 'extra-edit': 'saveGroup', 'extra-save': 'saveGroup', 'extra-delete': 'deleteGroup',
    'to-library': 'moveToLibrary', 'lib-add': 'addLibrary', 'lib-remove': 'removeLibrary',
    'run-watch': 'pluginRunLog', 'run-stop': 'stopPluginRun', 'run-again': 'runPluginRunAgain', 'run-dismiss': 'dismissPluginRun',
    'backup-save': 'backupConfig', 'backup-restore': 'restoreConfigBackup', 'snap-diff': 'configSnapshotDiff', 'snap-restore': 'restoreConfigSnapshot',
    'sync-set-save': 'setValue', 'sync-set-delete': 'setValue', 'dg-settings': 'saveAtlassian',
  };

  /** The markup without the controls of requests this page may not ask: the phone's draws none of them. Another page gets it as it is. */
  function allowed(html: string): string {
    if (window.__csHost !== 'telegram') return html;
    const t = document.createElement('template');
    t.innerHTML = html;
    for (const el of t.content.querySelectorAll<HTMLElement>('[data-action]')) {
      const method = CONTROL_METHOD[el.dataset.action ?? ''];
      if (method && !phoneMay(method)) el.remove();
    }
    return t.innerHTML;
  }

  /** Replaces a region's content only when it changed; keeps the focused element, its caret and the open menu. */
  function patch(name: string | HTMLElement, markup: string) {
    const el = typeof name === 'string' ? $(`[data-region="${name}"]`) : name;
    if (!el) return false;
    const html = allowed(markup);
    if (pressed && el.contains(pressed)) {
      // Drawn now, the element under the pointer would go, and with it the click: after the release, then.
      held.set(el, html);
      return rendered.get(el) !== html;
    }
    held.delete(el);
    if (rendered.get(el) === html) return false;
    const active = document.activeElement;
    let key: string | null = null;
    let sel: [number | null, number | null] | null = null;
    if (active instanceof HTMLElement && el.contains(active)) {
      key = selectorOf(active);
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        try {
          sel = [active.selectionStart, active.selectionEnd];
        } catch {
          sel = null;
        }
      }
    }
    // A menu is known by the button that opens it: the same button drawn again opens it again.
    const opener = (w: HTMLElement) => (w.querySelector('[data-action]') || w).outerHTML;
    const open = new Set($$('.menu-wrap.open', el).map(opener));
    el.innerHTML = html;
    rendered.set(el, html);
    tick(el);
    if (open.size) for (const w of $$('.menu-wrap', el)) if (open.has(opener(w))) w.classList.add('open');
    if (key) {
      // Only an element found once: focus never jumps to a look-alike.
      const found = el.querySelectorAll<HTMLElement>(key);
      const again = found.length === 1 ? found[0] : undefined;
      if (again) {
        again.focus();
        if (sel && (again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement)) {
          try {
            again.setSelectionRange(sel[0], sel[1]);
          } catch {
            // not a text field
          }
        }
      }
    }
    return true;
  }

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When the calls waiting under a key began: the last of them runs by DEBOUNCE_MAX_MS after the first, not after the quiet. */
  const waiting = new Map<string, number>();
  const DEBOUNCE_MAX_MS = 1000;
  function debounce(key: string, fn: () => unknown, ms = 200) {
    clearTimeout(timers.get(key));
    const now = Date.now();
    const since = waiting.get(key) ?? now;
    waiting.set(key, since);
    // Events that never pause (a streaming task) would push a plain debounce back for as long as they last.
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      waiting.delete(key);
      fn();
    }, Math.max(0, Math.min(ms, since + DEBOUNCE_MAX_MS - now))));
  }

  // ---------- shell ----------

  /**
   * The sections in the side rail: the work first, then what sets it up. The phone (the Telegram Mini App) has the
   * tasks and the agents and scenarios they run; the repos, the integrations and the settings are the computer's.
   */
  const NAV = [
    { name: 'home', label: 'Tasks', icon: 'list', group: 'work', phone: true },
    { name: 'agents', label: 'Agents', icon: 'users', group: 'setup', phone: true },
    { name: 'scenarios', label: 'Scenarios', icon: 'wand', group: 'setup', phone: true },
    { name: 'plugins', label: 'Plugins', icon: 'puzzle', group: 'setup', phone: true },
    { name: 'repos', label: 'Repos & checks', icon: 'repo', group: 'setup', phone: false },
    { name: 'mcp', label: 'Integrations', icon: 'plug', group: 'setup', phone: false },
    { name: 'settings', label: 'Settings', icon: 'gear', group: 'setup', phone: false },
  ].filter((n) => n.phone || window.__csHost !== 'telegram');

  /**
   * The side rail holds the sections, New task, the limits and the account. A narrow panel (an editor beside it, a
   * JetBrains tool window) hides it behind the menu button of a slim top bar, and opens it as a sheet.
   */
  function renderShell() {
    const app = $('#app')!;
    if (!$('.shell', app)) {
      app.innerHTML = allowed(`
        <div class="shell">
          <aside class="rail" id="rail" aria-label="Claudestrator">
            <div class="rail-head">
              <button class="brand" data-action="go-home" data-region="workspace" data-tip-when="rail-collapsed"></button>
              <button class="icon-btn rail-fold" data-action="toggle-rail" aria-controls="rail" data-region="rail-fold"></button>
              <button class="icon-btn rail-close" data-action="toggle-nav" aria-label="Close the menu" title="Close the menu">${icon('x')}</button>
            </div>
            ${PHONE ? '<div class="rail-ws" data-region="phone-ws"></div>' : ''}
            <div class="rail-new-row">
              <button class="btn primary rail-new" data-action="new-task" data-tip="New task (⌘⌥N)" data-tip-when="rail-collapsed">${icon('plus')}<span>New task</span></button>
              <button class="btn rail-terminal" data-action="claude-terminal" aria-label="Claude Code in a terminal" title="${esc(TERMINAL_HINT)}">${icon('terminal')}</button>
            </div>
            <nav class="nav" data-region="nav" aria-label="Sections"></nav>
            <div class="rail-foot" data-region="rail-foot"></div>
          </aside>
          <div class="rail-scrim" data-action="toggle-nav"></div>
          <div class="workarea">
            <header class="topbar">
              <button class="icon-btn" data-action="toggle-nav" aria-label="Open the menu" aria-controls="rail" aria-expanded="false" title="Menu">${icon('menu')}</button>
              <span class="topbar-title" data-region="topbar-title"></span>
              <button class="icon-btn" data-action="claude-terminal" aria-label="Claude Code in a terminal" title="${esc(TERMINAL_HINT)}">${icon('terminal')}</button>
              <button class="icon-btn" data-action="new-task" aria-label="New task" title="New task (⌘⌥N)">${icon('plus')}</button>
            </header>
            <div data-region="task-tabs"></div>
            <div data-region="global-alerts"></div>
            <div data-region="global-permissions"></div>
            <main id="view"></main>
          </div>
        </div>`);
    }
    // Start (choosing the account) is the whole window: no rail, no top bar.
    $('.shell', app)!.classList.toggle('bare', S.route.name === 'start');
    setRailCollapsed(S.ui.railCollapsed === true);
    renderNav();
  }

  /**
   * Folds the rail to its icons, or unfolds it, in a wide panel: the work gets the width. Each section keeps its icon
   * with its name on hover, and its count as a dot. A narrow panel opens the rail as a sheet whole either way.
   */
  function setRailCollapsed(collapsed: boolean) {
    const shell = $('.shell');
    if (!shell) return;
    shell.classList.toggle('rail-collapsed', collapsed);
    const label = collapsed ? 'Expand the sidebar' : 'Collapse the sidebar';
    const btn = $('.rail-fold');
    if (btn) {
      btn.setAttribute('aria-label', label);
      btn.dataset.tip = label;
      btn.setAttribute('aria-expanded', String(!collapsed));
    }
    hideTip();
    patch('rail-fold', icon('sidebar-left'));
  }

  /**
   * The tooltip of an element with `data-tip`, shown at once beside it and over everything (fixed, so no scrolling box
   * cuts it): to its right in the rail, under it with `data-tip-below`, else to its left. `data-tip-when="rail-collapsed"`:
   * only while the rail is folded, where the element's own label is hidden.
   */
  let tipEl: HTMLElement | null = null;
  function showTip(el: HTMLElement) {
    const text = el.dataset.tip;
    const folded = Boolean($('.shell.rail-collapsed')) && window.matchMedia('(min-width: 761px)').matches;
    if (!text || (el.dataset.tipWhen === 'rail-collapsed' && !folded)) return hideTip();
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.className = 'cs-tip';
      tipEl.setAttribute('role', 'tooltip');
      document.body.appendChild(tipEl);
    }
    tipEl.textContent = text;
    tipEl.hidden = false;
    const r = el.getBoundingClientRect();
    const t = tipEl.getBoundingClientRect();
    const right = Boolean(el.closest('.rail'));
    const below = el.dataset.tipBelow !== undefined;
    const left = below ? r.left + r.width / 2 - t.width / 2 : right ? r.right + 8 : r.left - t.width - 8;
    const top = below ? r.bottom + 6 : r.top + r.height / 2 - t.height / 2;
    tipEl.style.left = `${Math.max(4, Math.min(window.innerWidth - t.width - 4, left))}px`;
    tipEl.style.top = `${Math.max(4, Math.min(window.innerHeight - t.height - 4, top))}px`;
  }
  function hideTip() {
    if (tipEl) tipEl.hidden = true;
  }
  const tipOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>('[data-tip]') : null);
  document.addEventListener('mouseover', (e) => {
    const el = tipOf(e.target);
    if (el) showTip(el);
    else hideTip();
  });
  document.addEventListener('focusin', (e) => {
    const el = tipOf(e.target);
    if (el) showTip(el);
    else hideTip();
  });
  document.addEventListener('mouseout', (e) => {
    if (tipOf(e.target) && !tipOf(e.relatedTarget)) hideTip();
  });
  document.addEventListener('click', hideTip, true);
  window.addEventListener('scroll', hideTip, true);

  /** Opens or closes the rail as a sheet (narrow panels only; a wide one always shows it). */
  function setNavOpen(open: boolean) {
    const shell = $('.shell');
    if (!shell) return;
    shell.classList.toggle('nav-open', open);
    for (const b of $$('.topbar [data-action="toggle-nav"]')) b.setAttribute('aria-expanded', String(open));
  }

  function renderNav() {
    const o = S.overview;
    const attention = o ? o.tasks.filter((t) => t.status.group === 'attention').length : 0;
    const running = o ? o.tasks.filter((t) => t.status.group === 'running').length : 0;
    const active = S.route.name === 'task' ? 'home' : S.route.name === 'scenario-diagram' ? 'scenarios' : S.route.name === 'sync' ? 'repos' : S.route.name;
    /** A section's item; `action` replaces the link to the section (then it is never the current page). */
    const item = (n: (typeof NAV)[number], action?: string) => {
      let badge = '';
      if (n.name === 'home' && (attention || running)) badge = `<span class="nav-badges">${running ? `<span class="nb run" title="${plural(running, 'task')} running"><span class="pulse"></span>${running}</span>` : ''}${attention ? `<span class="nb warn" title="${plural(attention, 'task')} need you">${attention}</span>` : ''}</span>`;
      if (n.name === 'mcp' && o && o.mcp && o.mcp.total) {
        const bad = o.mcp.problems;
        badge = bad ? `<span class="nb err" title="${plural(bad, 'server')} with a problem">${bad}</span>` : o.mcp.connected === o.mcp.total ? '<span class="mcp-dot s-connected" title="All connected"></span>' : '<span class="mcp-dot s-installed" title="Not checked yet"></span>';
      }
      const on = !action && (S.route.name === n.name || (n.name === 'scenarios' && S.route.name === 'scenario-diagram') || (n.name === 'repos' && S.route.name === 'sync'));
      // Folded, the rail shows the icon alone: its tooltip names the section, with what its dots count.
      const counts = n.name === 'home' ? [running ? `${running} running` : '', attention ? `${attention} need you` : ''] : n.name === 'mcp' && o && o.mcp && o.mcp.problems ? [`${plural(o.mcp.problems, 'server')} with a problem`] : [];
      const tip = [n.label, ...counts.filter(Boolean)].join(' · ');
      return `<button class="nav-item ${on ? 'active' : ''}" ${action ?? `data-action="nav" data-name="${n.name}"`}${on ? ' aria-current="page"' : ''} aria-label="${esc(tip)}" data-tip="${esc(tip)}" data-tip-when="rail-collapsed">${icon(n.icon)}<span class="nav-label">${n.label}</span>${badge}</button>`;
    };
    // Tasks is the root of the tree, an item like the others: a click opens or folds the tasks under it (the logo opens
    // the Tasks page), folded until you open it. With no tasks yet it opens the page.
    const tasksOpen = S.ui.tasksOpen === true;
    const tree = taskTree(o);
    const tasks = NAV.find((n) => n.name === 'home')!;
    const root = tree ? item(tasks, `data-action="tasks-toggle" aria-expanded="${tasksOpen}"`) : item(tasks);
    patch('nav', `${root}${tree && tasksOpen ? tree : ''}${NAV.filter((n) => n.group === 'setup').map((n) => item(n)).join('')}`);
    patch('topbar-title', esc(NAV.find((n) => n.name === active)?.label || 'Claudestrator'));
    // The editor's tab already says Claudestrator: the rail names the folder it works in (a repo's icon when it is one),
    // its path on hover.
    const kind = o && o.rootIsRepo ? 'repo' : 'folder';
    patch('workspace', o && o.root ? `<span class="ws-icon ws-${kind}">${icon(kind)}</span><span class="brand-name" title="${esc(`${o.root}${kind === 'repo' ? ' (a git repository)' : ''}\nOpen the Tasks page`)}">${esc(o.rootName || o.root)}</span>` : o ? `<span class="ws-icon">${icon('folder')}</span><span class="brand-name muted">No folder open</span>` : '');
    const brand = $('.rail .brand');
    if (brand) brand.dataset.tip = o && o.root ? `${o.rootName || o.root} · the Tasks page` : 'No folder open';
    if (PHONE) patch('phone-ws', phoneWorkspaces());
    patch('task-tabs', taskTabs(o));
    patch('rail-foot', `${railHealth(o && o.health)}${limitsPanel(o && o.limits)}${accountSwitcher(o, Boolean(o && o.health && !o.health.checking && !healthProblem(o.health)))}`);
    renderGlobalPermissions();
    const a = o && o.account;
    patch('global-alerts', a && a.loggedIn === false ? `<div class="perm-strip"><div class="banner error">${icon('alert')}<div class="grow"><b>Claude Code is signed out for ${esc(a.email || a.label)}</b> <span class="muted small">(${esc(a.shownDir.replace(/^\/Users\/[^/]+/, '~'))})</span><div class="small">Agents cannot run under this account. Sign in again, or switch to a signed-in account.</div></div><div class="banner-actions"><button class="btn sm primary" data-action="claude-login">${icon('user')}Sign in</button><button class="btn sm" data-action="open-account-menu">Switch account</button></div></div></div>` : '');
  }

  /** What a section's header shows per kind, as the sidebar tree in VS Code does. */
  const SECTION_LOOK: Record<TaskSection['kind'], { prefix: string; icon: string }> = {
    epic: { prefix: 'Epic', icon: 'zap' },
    story: { prefix: 'Story', icon: 'file' },
    group: { prefix: 'Group', icon: 'folder' },
    ungrouped: { prefix: '', icon: 'inbox' },
  };
  /** A checkpoint in a word, beside a task waiting at it. */
  const CHECKPOINT_WORD: Record<string, string> = { 'approve-plan': 'plan', 'confirm-push': 'push' };

  /** The task's status as one icon: the cards and the rail's tree draw the same. */
  function statusIcon(t: Card) {
    const s = t.status;
    return s.tone === 'ok' ? 'check' : s.tone === 'error' ? 'x' : s.group === 'running' ? 'activity' : s.group === 'attention' ? 'bell' : s.group === 'stopped' ? 'pause' : 'dots';
  }

  /**
   * What VS Code's menu on a task of the rail gets (`webview/context` in package.json): the same items as the sidebar
   * tree's, by the same status. JetBrains has no such menu.
   */
  const taskMenu = (t: Card) => esc(JSON.stringify({ webviewSection: 'task', taskId: t.taskId, taskStatus: t.status.key, taskResumable: t.status.resumable, preventDefaultContextMenuItems: true }));

  /** The phone (the Telegram Mini App, telegram.ts): no editor around the page, no right-click menu. */
  const PHONE = window.__csHost === 'telegram';

  /** The phone: the folders open in Claudestrator on the computer, to switch between; nothing with only one. */
  function phoneWorkspaces() {
    const ws = window.__csWorkspaces;
    if (!ws || ws.list.length < 2) return '';
    return `<label class="field"><span class="muted small">Folder on the computer</span><select class="input" data-change="phone-workspace" aria-label="Folder">${ws.list.map((w) => `<option value="${esc(w.id)}" ${w.id === ws.current ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>`;
  }

  /** The key a click is held with to open a task in a tab: ⌘ on a Mac, Ctrl elsewhere. */
  const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

  /** A task in the rail's tree: its status icon, its title, and what it is at in a word or a time. */
  function treeTask(t: Card) {
    const row = treeTaskButton(t);
    return PHONE ? `<div class="tree-row">${row}${phoneTaskMenu(t)}</div>` : row;
  }

  function treeTaskButton(t: Card) {
    const on = S.route.name === 'task' && S.route.taskId === t.taskId;
    const since = t.status.key === 'running' && t.live && t.live.since;
    const hint = since ? `<span data-since="${since}"></span>` : t.status.group === 'done' ? esc(ago(t.updatedAt)) : t.status.group === 'attention' ? esc((t.checkpoint && CHECKPOINT_WORD[t.checkpoint.id]) || t.status.label) : '';
    return `<button class="tree-task tone-${t.status.tone} ${on ? 'active' : ''}" data-action="open-task" data-id="${esc(t.taskId)}" data-vscode-context="${taskMenu(t)}" title="${esc(`${t.title} · ${t.taskId} · ${t.status.label}\n${MOD}-click: open in a tab`)}"${on ? ' aria-current="page"' : ''}>${icon(statusIcon(t))}<span class="tt-title">${esc(t.title)}</span>${newDot(t)}${hint ? `<span class="tt-hint">${hint}</span>` : ''}</button>`;
  }

  /**
   * What VS Code's menu on a task of the rail offers, on the phone, which has no such menu: open it, run or stop it,
   * not what opens something on the computer (its folder, a tab of the editor), nor deleting it (the phone may not).
   */
  function phoneTaskMenu(t: Card) {
    const id = esc(t.taskId);
    const running = t.status.key === 'running';
    return `<span class="menu-wrap tree-task-menu"><button class="icon-btn" data-action="eff-menu" aria-label="What to do with ${esc(t.title)}">${icon('dots')}</button>
      <div class="menu">
        <button data-action="open-task" data-id="${id}">${icon('ext')}Open task</button>
        ${t.status.resumable ? `<button data-action="tree-run" data-id="${id}">${icon('play')}Run / resume task</button>` : ''}
        ${running ? `<button data-action="stop" data-id="${id}">${icon('stop')}Stop task</button>` : ''}
      </div></span>`;
  }

  /**
   * One section of the tree: open while it holds unfinished tasks (or the one on screen) unless folded by hand; its
   * finished tasks folded into one row beside the others. A filter opens every section that has a match.
   */
  function treeSection({ s, byId, filter }: TreeSectionArgs) {
    const all = s.taskIds.flatMap((id) => byId.get(id) ?? []);
    // A filter that names the section (its Jira key or label) keeps all of it; else the tasks it names.
    const named = filter && `${s.jira ?? ''} ${s.label}`.toLowerCase().includes(filter);
    const cards = filter && !named ? all.filter((c) => `${c.title} ${c.taskId}`.toLowerCase().includes(filter)) : all;
    if (!cards.length) return '';
    const active = cards.filter((c) => c.status.group !== 'done');
    const done = cards.filter((c) => c.status.group === 'done');
    const here = S.route.name === 'task' ? S.route.taskId : undefined;
    const open = filter ? true : (S.ui.treeOpen?.[s.key] ?? (active.length > 0 || cards.some((c) => c.taskId === here)));
    const doneOpen = Boolean(filter) || !active.length || Boolean(S.ui.treeDone?.[s.key]) || done.some((c) => c.taskId === here);
    const look = SECTION_LOOK[s.kind];
    const name = s.kind === 'ungrouped' ? s.label : `${look.prefix} ${s.jira || s.label}`;
    const needs = all.some((c) => c.status.group === 'attention');
    const head = `<button class="tree-sec kind-${s.kind}" data-action="tree-section" data-key="${esc(s.key)}" aria-expanded="${open}" title="${esc(`${name}${s.jira ? ` · ${s.label}` : ''} · ${plural(all.length, 'task')}`)}">${icon('chevron', 'chev')}${icon(look.icon, 'kind')}<span class="ts-name">${esc(name)}</span>${s.jira ? `<span class="ts-label">${esc(s.label)}</span>` : ''}${needs ? `<span class="ts-dot" title="A task here needs you"></span>` : ''}<span class="ts-count">${all.length}</span></button>`;
    if (!open) return `<div class="tree-group">${head}</div>`;
    const fold = active.length && done.length ? `<button class="tree-more" data-action="tree-done" data-key="${esc(s.key)}" aria-expanded="${doneOpen}">${icon('chevron', 'chev')}<span>${done.length} finished</span></button>` : '';
    return `<div class="tree-group open">${head}<div class="tree-items">${active.map(treeTask).join('')}${fold}${doneOpen ? done.map(treeTask).join('') : ''}</div></div>`;
  }

  /** The tasks under the Tasks item, by epic, story and group, as the sidebar tree in VS Code lists them. */
  function taskTree(o: Overview | null) {
    if (!o || !o.tasks.length) return '';
    const byId = new Map(o.tasks.map((t) => [t.taskId, t]));
    const filter = (S.ui.treeFilter ?? '').trim().toLowerCase();
    const sections = o.sections.map((s) => treeSection({ s, byId, filter })).join('');
    return `<input id="tree-filter" class="input sm tree-filter" type="search" placeholder="Filter tasks" aria-label="Filter tasks" data-input="tree-filter" value="${esc(S.ui.treeFilter ?? '')}">
      <div class="tree-sections">${sections || '<div class="tree-empty muted small">No task matches</div>'}</div>`;
  }

  // ---------- task tabs ----------

  /**
   * Tasks opened in a tab ("Open in Tab" on a task's menu) stay one click away over every screen, in the order you
   * drag them to, until you close them. A task deleted since loses its tab.
   */
  function tabIds(o: Overview | null): string[] {
    const ids = S.ui.taskTabs ?? [];
    return o ? ids.filter((id) => o.tasks.some((t) => t.taskId === id)) : ids;
  }

  function setTabs(ids: string[]) {
    S.ui.taskTabs = ids;
    persist();
    renderNav();
  }

  function openTab(taskId: string) {
    const ids = tabIds(S.overview);
    if (!ids.includes(taskId)) setTabs([...ids, taskId]);
  }

  /** Closes a tab; the task on screen whose tab closes gives way to the tab beside it, or to the Tasks page. */
  function closeTab(taskId: string) {
    const ids = tabIds(S.overview);
    const at = ids.indexOf(taskId);
    if (at === -1) return;
    const rest = ids.filter((id) => id !== taskId);
    setTabs(rest);
    if (S.route.name !== 'task' || S.route.taskId !== taskId) return;
    const next = rest[Math.min(at, rest.length - 1)];
    go(next ? { name: 'task', taskId: next } : { name: 'home' });
  }

  function taskTab(t: Card) {
    const on = S.route.name === 'task' && S.route.taskId === t.taskId;
    const lead = t.status.group === 'running' ? '<span class="pulse"></span>' : icon(statusIcon(t));
    return `<div class="task-tab tone-${t.status.tone} ${on ? 'active' : ''}" draggable="true" data-id="${esc(t.taskId)}">
      <button class="tab-open" data-action="open-task" data-id="${esc(t.taskId)}" data-vscode-context="${taskMenu(t)}" title="${esc(`${t.title} · ${t.taskId} · ${t.status.label}`)}"${on ? ' aria-current="page"' : ''}>${lead}<span class="tab-title">${esc(t.title)}</span></button>
      <button class="tab-x" data-action="close-tab" data-id="${esc(t.taskId)}" aria-label="${esc(`Close the tab of ${t.title}`)}" title="Close">${icon('x')}</button>
    </div>`;
  }

  function taskTabs(o: Overview | null) {
    if (!o || S.route.name === 'start') return '';
    const byId = new Map(o.tasks.map((t) => [t.taskId, t]));
    const tabs = tabIds(o).flatMap((id) => {
      const t = byId.get(id);
      return t ? [taskTab(t)] : [];
    });
    return tabs.length ? `<nav class="task-tabs" aria-label="Task tabs">${tabs.join('')}</nav>` : '';
  }

  // ---------- keeping the computer awake ----------

  const AWAKE_HOURS = [1, 2, 4, 8];
  /** At most a week, as the host takes it. */
  const AWAKE_MAX_MINUTES = 7 * 24 * 60;
  const awakeSpan = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${Number((minutes / 60).toFixed(1))} h`);

  /**
   * The menu that keeps the computer awake while a task runs: off, as long as it runs (until you are back), or at most
   * some hours. `scope` names its actions: `draft` for the composer, `task` for the task on screen, where `until` (ms)
   * says how long it has left. Its tooltip names the tool each system uses and whether this one has it; the menu offers
   * to install a missing one.
   */
  function awakeMenu({ scope, choice, until }: { scope: 'draft' | 'task'; choice: AwakeChoice | null; until?: number | null }) {
    const tool = S.overview && S.overview.awake;
    const usable = Boolean(tool && tool.name);
    const ready = Boolean(tool && tool.path);
    const label = !choice ? 'Stay awake' : choice.minutes === null ? 'Awake while it runs' : typeof until === 'number' ? `Awake · ${resetIn(until / 1000)} left` : `Awake · ${awakeSpan(choice.minutes)}`;
    const here = !tool ? 'Looking for the tool…' : `Here: ${tool.about}${ready ? ' (installed)' : ''}`;
    const tip = `Keep the computer awake while this task runs, so its agents go on while you are away.\nmacOS: caffeinate (built in) · Linux: systemd-inhibit (part of systemd)\n${here}`;
    const item = ({ minutes, text, hint = '' }: ItemArgs) => {
      const on = minutes === 'off' ? !choice : choice !== null && choice.minutes === minutes;
      return `<button role="menuitemradio" aria-checked="${on}" data-action="${scope}-awake" data-minutes="${minutes === null ? 'run' : minutes}" ${usable || minutes === 'off' ? '' : 'disabled'}>${on ? icon('check') : '<span class="ic"></span>'}<span class="acc-row"><b>${text}</b>${hint ? `<span class="muted small">${hint}</span>` : ''}</span></button>`;
    };
    const custom = choice && choice.minutes !== null && !AWAKE_HOURS.includes(choice.minutes / 60) && until === undefined ? Number((choice.minutes / 60).toFixed(2)) : '';
    const status = !tool
      ? `<div class="menu-note awake-tool"><span class="spinner xs"></span><span>Looking for the tool…</span></div>`
      : `<div class="menu-note awake-tool ${ready ? 'ok' : 'bad'}">${icon(ready ? 'check' : 'alert')}<span class="acc-row"><span>${esc(tool.about)}${ready ? ': installed' : ''}</span>${tool.install ? `<code>${esc(tool.install)}</code>` : ''}</span>
          ${tool.install ? `<button class="btn sm" data-action="awake-install" title="Opens a terminal with this command; it asks for your password">${icon('download')}Install…</button>` : ''}
          ${tool.name && !ready ? `<button class="btn ghost sm" data-action="awake-check">${icon('refresh')}Check again</button>` : ''}</div>`;
    return `<span class="menu-wrap awake-wrap">
      <button class="sc-current awake-btn ${choice ? 'picked' : ''} ${choice && !ready ? 'bad' : ''}" data-action="eff-menu" aria-haspopup="menu" title="${esc(tip)}">${icon(choice && !ready ? 'alert' : 'coffee')}${esc(label)}<span class="sc-caret">▾</span></button>
      <div class="menu awake-menu" role="menu">
        <div class="menu-title">Keep the computer awake while the task runs</div>
        ${item({ minutes: 'off', text: 'Off', hint: 'the computer sleeps as usual' })}
        ${item({ minutes: null, text: 'As long as it runs', hint: 'no time limit: until it finishes or waits for you' })}
        ${AWAKE_HOURS.map((h) => item({ minutes: h * 60, text: `At most ${h} h` })).join('')}
        <label class="awake-custom">For <input type="number" class="input sm" min="0.5" max="168" step="0.5" placeholder="hours" value="${custom}" data-change="${scope}-awake-hours" aria-label="Hours to keep the computer awake" ${usable ? '' : 'disabled'}> hours</label>
        ${status}
        <div class="menu-note muted small">${icon('info')}<span>The display may still sleep, and closing a laptop's lid still puts it to sleep.</span></div>
      </div>
    </span>`;
  }

  /** What a pick in the menu means: `off`, `run` (no limit) or minutes. */
  const awakePick = (v: string | undefined): AwakeChoice | null => (v === 'run' ? { minutes: null } : v && Number(v) > 0 ? { minutes: Math.min(Number(v), AWAKE_MAX_MINUTES) } : null);
  /** Hours typed in the menu, as a choice; null for none or nonsense. */
  const awakeHours = (v: string): AwakeChoice | null => {
    const minutes = Math.round(Number(v) * 60);
    return Number.isFinite(minutes) && minutes >= 1 ? { minutes: Math.min(minutes, AWAKE_MAX_MINUTES) } : null;
  };

  /** An account's key, as the start screen's tiles and the aliases know it: its email, lowercase, or its folder. */
  const accountKey = (a: { email?: string | undefined; dir: string }) => (a.email ? a.email.toLowerCase() : `dir:${a.dir}`);

  /** Which Claude Code account the agents, MCP and limits use; one click to switch. Named as on the start screen. */
  function accountSwitcher(o: Overview | null, toolsOk: boolean) {
    if (!o || !o.account) return '';
    const a = o.account;
    const aliases = o.accountAliases || {};
    const alias = aliases[accountKey({ email: a.email, dir: a.shownDir })];
    const who = a.email || a.label;
    const rows = (o.accounts || [])
      .map((x) => {
        const xAlias = aliases[accountKey(x)];
        return `<button data-action="set-account" data-dir="${esc(x.dir)}" class="${x.current ? 'current' : ''}">${x.current ? icon('check') : '<span class="ic"></span>'}<span class="acc-row"><b>${esc(xAlias || x.email || x.label)}${x.loggedIn === false ? ' <span class="badge tone-error">signed out</span>' : ''}</b><span class="muted small">${xAlias ? `${esc(x.email || x.label)} · ` : ''}${esc(x.label)} · ${esc(x.dir.replace(/^\/Users\/[^/]+/, '~'))}</span></span></button>`;
      })
      .join('');
    return `<span class="menu-wrap acc-wrap">
      <button class="acc-btn ${a.loggedIn === false ? 'signed-out' : ''}" data-action="eff-menu" title="${esc(`${a.loggedIn === false ? 'Signed out — ' : ''}Claude account for agents, MCP and limits: ${alias ? `${alias}, ` : ''}${who} (${a.shownDir}) — ${a.sourceText}`)}">${icon('user')}<span>${esc(alias || who)}</span>${toolsOk ? `<i class="acc-ok" title="All tools ready">${icon('check')}</i>` : ''}▾</button>
      <div class="menu acc-menu">
        <div class="menu-title">Claude account for agents, MCP servers and limits</div>
        ${window.__csHost === 'desktop' ? `<button data-action="nav" data-name="start">${icon('users')}<span class="acc-row"><b>All accounts…</b><span class="muted small">the start screen: pick, add, name or remove one</span></span></button>` : ''}
        ${rows}
        ${a.source === 'setting' ? `<button data-action="set-account" data-dir="">${icon('refresh')}<span class="acc-row"><b>Automatic</b><span class="muted small">follow ctx-man / VS Code, else ~/.claude</span></span></button>` : `<div class="menu-note muted small">${icon('info')}Now: ${esc(a.sourceText)}</div>`}
      </div>
    </span>`;
  }

  /** The account's 5-hour and weekly windows, as the Claude Code status line shows them, one per row of the rail. */
  function limitsPanel(l: StoredLimits | null) {
    if (!l) return '';
    const win = (label: string, w: LimitWindow | undefined) =>
      w ? `<div class="lim" title="${esc(`${label === 'Session' ? '5-hour session' : 'Weekly'} limit: ${w.pct}% used${w.reset ? ' (window reset)' : w.resetsAt ? `, resets in ${resetIn(w.resetsAt)}` : ''}`)}"><b>${label}</b>${meter(w.pct)}<span class="lim-pct ${level(w.pct)}">${w.pct}%</span><span class="muted lim-reset">${w.resetsAt ? `↻ ${resetIn(w.resetsAt)}` : ''}</span></div>` : '';
    const when = l.at ? ago(new Date(l.at).toISOString()) : '';
    return `<div class="limits" title="${esc(`${l.source === 'statusline' ? 'From your Claude Code status line' : 'Reported to the agents'}, ${when}`)}">${win('Session', l.fiveHour)}${win('Week', l.sevenDay)}</div>`;
  }

  /** Permission prompts are urgent wherever you are; the task page shows its own, so skip there. */
  function renderGlobalPermissions() {
    const o = S.overview;
    const list = o ? o.permissions.filter((p) => !(S.route.name === 'task' && S.route.taskId === p.taskId)) : [];
    patch('global-permissions', list.length ? `<div class="perm-strip">${list.map(permissionCard).join('')}</div>` : '');
  }

  /** Characters of a tool's input (other than a command or a path) a permission card shows. */
  const PERM_INPUT = 300;
  /** What a card leaves out of a request, set apart from what it shows. */
  const cutMark = (n: string | number) => `<span class="cut" title="Not shown here">…+${n} chars</span>`;

  /**
   * The request as the agent made it. A long one comes cut, ending in "…+N chars" (the engine keeps 2000 characters of a
   * command; the card 300 of other input): the mark stands apart, so what you allow is plainly not all of it.
   */
  function permissionCard(p: PermissionRequest) {
    const command = String(field(p.input, 'command') || '');
    const cut = command.match(/…\+(\d+) chars$/);
    const json = JSON.stringify(p.input || {});
    const what = p.tool === 'Bash'
      ? `<code class="cmd">$ ${esc(cut ? command.slice(0, cut.index) : command)}${cut ? cutMark(cut[1]!) : ''}</code>${field(p.input, 'description') ? `<div class="muted small">${esc(field(p.input, 'description'))}</div>` : ''}`
      : field(p.input, 'file_path') ? `<code>${esc(field(p.input, 'file_path'))}</code>` : `<code>${esc(json.slice(0, PERM_INPUT))}${json.length > PERM_INPUT ? cutMark(json.length - PERM_INPUT) : ''}</code>`;
    return `<div class="perm-card">
      <div class="perm-head">${icon('shield')}<strong>${esc(p.agent)}${p.repo ? ` @ ${esc(p.repo)}` : ''}</strong><span class="muted">wants to use <b>${esc(p.tool)}</b> · ${esc(p.taskId)}</span></div>
      <div class="perm-body">${what}</div>
      <div class="perm-actions">
        <button class="btn primary sm" data-action="perm" data-id="${p.requestId}" data-allow="1">${icon('check')}Allow</button>
        <button class="btn sm" data-action="perm" data-id="${p.requestId}" data-allow="0">${icon('x')}Deny</button>
        <button class="btn ghost sm" data-action="perm-why" data-id="${p.requestId}">Deny with a reason…</button>
      </div>
    </div>`;
  }

  async function loadOverview() {
    const o = await call('overview');
    S.overview = o;
    renderNav();
    return o;
  }

  // ---------- shared bits ----------

  // Pipeline editor chips, shared by a task's pipeline and a scenario's agents in the composer. Each editor on
  // screen registers `{ names(), from(), save(names) }` under the id its row carries in `data-pipe`.
  const pipeEditors: Record<string, PipeEditor | undefined> = {};
  let pipeDrag: { id: string; name: string } | null = null;
  const outputLabel = (o: string) => (OUTPUT_INFO[o] || { label: o }).label;
  /** Whether an agent with this output can join a pipeline of this scenario. */
  const fitsScenario = (output: string, sc: string) => (sc === 'deliver' ? output !== 'readiness' && output !== 'audit' : output === sc);

  /** Where a code or tests agent runs: `repo` per repo, `repos` once across all; `runs` overrides the default. */
  const RUNS_SCOPE: Record<string, string> = { 'per-repo': 'repo', 'all-repos': 'repos' };
  const OUTPUT_SCOPE: Record<string, string> = { code: 'repo', tests: 'repos' };
  const scopeOf = (a: { scope?: string | undefined; runs?: string | undefined; output?: string | undefined }) => a.scope || RUNS_SCOPE[a.runs ?? ''] || OUTPUT_SCOPE[a.output ?? ''] || 'task';
  const SCOPE_LABEL: Record<string, string> = { repo: 'per repo', repos: 'all repos' };

  /**
   * `stages`: `[{ agent, output, color, scope?, runs?, enabled? }]`; the ones before `from` ran and stay put.
   * `runsToggle`: code and tests chips get a per repo / all repos switch. `extras(stage)`: more controls in a chip.
   */
  function pipeRowHtml(id: string, { stages, from = 0, choices = [], empty = 'No agents.', runsToggle = false, extras = null }: PipeRowOptions) {
    const chip = (st: PipeStage, i: number) => {
      const locked = i < from;
      const scope = scopeOf(st);
      const where = SCOPE_LABEL[scope];
      const toggle = runsToggle && !locked && where;
      const other = scope === 'repo' ? 'all-repos' : 'per-repo';
      const whereHtml = toggle
        ? `<button class="pipe-runs" data-action="pipe-runs" data-pipe="${id}" data-name="${esc(st.agent)}" data-runs="${other}" title="${esc(scope === 'repo' ? `Runs once per repo of the plan. Click to run ${st.agent} once across all repos` : `Runs once across all repos of the plan. Click to run ${st.agent} once per repo`)}">${esc(where)} ⇄</button>`
        : where ? ` · ${esc(where)}` : '';
      const kind = `${esc(outputLabel(st.output))}${toggle ? '' : whereHtml}${st.enabled === false ? ' · off' : ''}`;
      return `<span class="pipe-chip ${agentColor(st.color)} ${locked ? 'locked' : ''} ${st.enabled === false ? 'off' : ''}" ${locked ? '' : 'draggable="true"'} data-name="${esc(st.agent)}" title="${esc(locked ? `${st.agent} has run or is running, so it stays in place` : `${st.agent}: drag to move it${st.enabled === false ? '\nSwitched off in Agents, so it does not run' : ''}`)}">
        ${locked ? icon('check') : `<span class="pipe-grip">${icon('grip')}</span>`}<span class="adot"></span><span class="pipe-name">${esc(st.agent)}</span><span class="pipe-kind">${kind}</span>${toggle ? whereHtml : ''}${extras && !locked ? extras(st) : ''}
        ${locked ? '' : `<button class="pipe-x" data-action="pipe-remove" data-pipe="${id}" data-name="${esc(st.agent)}" title="Remove ${esc(st.agent)}">${icon('x')}</button>`}
      </span>`;
    };
    const add = choices.length
      ? `<span class="menu-wrap"><button class="pipe-add" data-action="eff-menu" title="Add an agent at the end">${icon('plus')}Add agent</button>
          <div class="menu">${choices.map((a) => `<button data-action="pipe-add" data-pipe="${id}" data-name="${esc(a.name)}" class="${agentColor(a.color)}" title="${esc(a.description || '')}"><span class="adot"></span><b>${esc(a.name)}</b><span class="muted small">${esc(outputLabel(a.output))}${a.enabled === false ? ' · off in Agents' : ''}</span></button>`).join('')}</div></span>`
      : '';
    return `<div class="pipe-row" data-pipe="${id}">${stages.map(chip).join('<span class="pipe-arrow">→</span>')}${stages.length ? '' : `<span class="muted small">${esc(empty)}</span>`}${add}</div>`;
  }

  /** After a scenario changed: the screen that shows scenarios draws them again. */
  function scRefresh() {
    if (S.route.name === 'scenarios') views.scenarios.render();
    else if (S.route.name === 'home') {
      views.home.renderAgentsChips();
      views.home.preview();
    }
  }

  /** A library this project uses: what it holds, its library.yaml, and Stop using. Agents and Scenarios pages. */
  /** "Move to plugin": a choice of the plugins that are there and on, and the button. Nothing when there is none. */
  function libraryMove(kind: 'agent' | 'scenario', id: string, libs: LibraryView[]) {
    // A plugin turned off would not load what moves into it.
    const there = libs.filter((l) => l.exists && !l.error && l.enabled);
    if (!there.length) return '';
    const options = there.map((l) => `<option value="${esc(l.file)}">${esc(l.label)}</option>`).join('');
    return `<span class="lib-move">${there.length > 1 ? `<select class="input sm" aria-label="Plugin">${options}</select>` : `<select class="input sm" hidden>${options}</select>`}<button class="btn ghost sm" data-action="to-library" data-kind="${kind}" data-id="${esc(id)}" title="Keep it in a plugin instead of this project's config.yaml">${icon('puzzle')}Move to ${there.length > 1 ? 'plugin' : esc(there[0]!.label)}</button></span>`;
  }

  /**
   * A scenario's ⋮ menu: its diagram to look at; with `list`, its agents to edit as chips in the panel over the tiles;
   * as a diagram to edit (your own and a library's; a built-in one as a copy, which leaves it as it is); with `use`, a
   * new task with it; with `remove`, Delete (never Deliver's).
   */
  function scenarioMenu(id: string, { use = false, list = false, remove = false }: { use?: boolean; list?: boolean; remove?: boolean } = {}) {
    const x = scInfo(id);
    const edit = x.custom
      ? `<button role="menuitem" data-action="nav-diagram" data-id="${esc(id)}">${icon('edit')}<span class="sc-text"><b>Edit as diagram</b><span class="muted small">Its steps on a canvas, with instructions per step</span></span></button>`
      : `<button role="menuitem" data-action="diagram-copy" data-id="${esc(id)}">${icon('edit')}<span class="sc-text"><b>Edit a copy as diagram</b><span class="muted small">${esc(`A new scenario with these steps; ${x.label} stays as it is`)}</span></span></button>`;
    return `<span class="menu-wrap sc-more"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="${esc(`More for ${x.label}`)}" title="More">${icon('kebab')}</button>
      <div class="menu sc-more-menu" role="menu">
        <button role="menuitem" data-action="sc-view-diagram" data-id="${esc(id)}">${icon('eye')}<span class="sc-text"><b>View as diagram</b><span class="muted small">Its steps, blocks and approvals on a canvas, to look at</span></span></button>
        ${list ? `<button role="menuitem" data-action="sc-edit" data-id="${esc(id)}">${icon('list')}<span class="sc-text"><b>Edit as list</b><span class="muted small">Its agents in order as chips, with their models and effort</span></span></button>` : ''}
        ${edit}
        ${use ? `<button role="menuitem" data-action="sc-use" data-id="${esc(id)}">${icon('play')}<span class="sc-text"><b>Use in a new task</b></span></button>` : ''}
        ${remove && id !== 'deliver' ? `<button role="menuitem" class="danger" data-action="sc-delete" data-id="${esc(id)}">${icon('trash')}<span class="sc-text"><b>Delete</b><span class="muted small">${x.custom ? 'Its agents stay' : 'Out of the menu; it can be brought back here'}</span></span></button>` : ''}
      </div></span>`;
  }

  // A new scenario's first agent: only then is it saved, so a stray "New scenario" leaves nothing in config.yaml.
  pipeEditors['scenario-draft'] = {
    names: () => [],
    from: () => 0,
    async save(names) {
      const d = S.ui.scDraft;
      if (!d) return false;
      const r = await attempt('saveScenario', { label: d.label, description: d.description || undefined, agents: names.map((name) => ({ name })) });
      if (!r) return false;
      S.ui.scDraft = null;
      S.ui.scEdit = r.id;
      persist();
      await loadOverview();
      scRefresh();
      toast(`${d.label} saved`, 'ok');
    },
    redraw: () => views.scenarios.render(),
  };

  // The agents of the scenario open on the Scenarios page.
  pipeEditors.scenario = {
    names: () => views.home.scenarioAgents(S.ui.scEdit ?? '').map((a) => a.name),
    from: () => 0,
    async save(names) {
      const sc = S.ui.scEdit ?? '';
      if (scInfo(sc).custom) {
        // Each agent keeps its own model and effort in the new order; an added one starts with the agent's settings.
        const def = views.scenarios.customDef(sc);
        const steps = Object.fromEntries(def.agents.map((st) => [st.name, st]));
        return views.scenarios.saveCustom({ ...def, agents: names.map((n) => steps[n] || { name: n }) });
      }
      const ok = sc === 'deliver' ? await attempt('setPipeline', { pipeline: names }) : await attempt('setScenario', { scenario: sc, agents: names });
      if (ok === undefined) return false;
      await loadOverview();
      scRefresh();
    },
    redraw: () => views.scenarios.render(),
    async setRuns(name, runs) {
      const a = okConfig()?.catalog.find((x) => x.name === name);
      // The output's own default is written as no setting at all.
      const value = a && scopeOf({ output: a.output }) === RUNS_SCOPE[runs] ? null : runs;
      if ((await attempt('updateAgent', { name, patch: { runs: value } })) === undefined) return;
      toast(`${name} now runs ${runs === 'per-repo' ? 'once per repo' : 'once across all repos'}`, 'ok');
      await loadOverview();
      scRefresh();
    },
  };

  async function pipeSave({ id, names, done }: PipeSaveArgs) {
    const ed = pipeEditors[id];
    if (!ed) return;
    if ((await ed.save(names)) !== false && done) toast(done, 'ok');
  }

  // Drag and drop within one row; a chip never lands before one that ran.
  const pipeDropAt = (e: DragEvent) => {
    const chip = e.target instanceof Element ? e.target.closest<HTMLElement>('.pipe-chip') : null;
    const row = chip && chip.closest<HTMLElement>('.pipe-row');
    if (!chip || !row || !pipeDrag || row.dataset.pipe !== pipeDrag.id || chip.dataset.name === pipeDrag.name) return null;
    const r = chip.getBoundingClientRect();
    return { chip, after: chip.classList.contains('locked') || e.clientX > r.left + r.width / 2 };
  };
  const pipeClearDrop = () => $$('.pipe-chip').forEach((c) => c.classList.remove('drop-before', 'drop-after'));
  document.addEventListener('dragstart', (e) => {
    const chip = e.target instanceof Element ? e.target.closest<HTMLElement>('.pipe-chip[draggable="true"]') : null;
    const row = chip && chip.closest<HTMLElement>('.pipe-row');
    if (!chip || !row) return;
    pipeDrag = { id: row.dataset.pipe ?? '', name: chip.dataset.name ?? '' };
    chip.classList.add('dragging');
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', pipeDrag.name);
  });
  document.addEventListener('dragend', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('.pipe-chip')) return;
    const id = pipeDrag && pipeDrag.id;
    pipeDrag = null;
    $$('.pipe-chip').forEach((c) => c.classList.remove('dragging'));
    pipeClearDrop();
    const ed = id ? pipeEditors[id] : undefined;
    if (ed && ed.redraw) ed.redraw();
  });
  document.addEventListener('dragover', (e) => {
    const at = pipeDropAt(e);
    if (!at) return;
    e.preventDefault();
    pipeClearDrop();
    at.chip.classList.add(at.after ? 'drop-after' : 'drop-before');
  });
  document.addEventListener('drop', (e) => {
    const at = pipeDropAt(e);
    if (!at || !pipeDrag) return;
    e.preventDefault();
    const { id, name } = pipeDrag;
    const ed = pipeEditors[id];
    if (!ed) return;
    const before = ed.names();
    const list = before.filter((n) => n !== name);
    const i = Math.max(list.indexOf(at.chip.dataset.name ?? '') + (at.after ? 1 : 0), ed.from());
    list.splice(i, 0, name);
    pipeDrag = null;
    pipeClearDrop();
    if (list.join() !== before.join()) pipeSave({ id, names: list, done: null });
  });

  // Task tabs are dragged into the order you want them in.
  let tabDrag: string | null = null;
  const tabDropAt = (e: DragEvent) => {
    const tab = e.target instanceof Element ? e.target.closest<HTMLElement>('.task-tab') : null;
    if (!tab || !tabDrag || tab.dataset.id === tabDrag) return null;
    const r = tab.getBoundingClientRect();
    return { tab, after: e.clientX > r.left + r.width / 2 };
  };
  const tabClearDrop = () => $$('.task-tab').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
  document.addEventListener('dragstart', (e) => {
    const tab = e.target instanceof Element ? e.target.closest<HTMLElement>('.task-tab') : null;
    if (!tab) return;
    tabDrag = tab.dataset.id ?? null;
    tab.classList.add('dragging');
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', tabDrag ?? '');
  });
  document.addEventListener('dragend', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('.task-tab')) return;
    tabDrag = null;
    $$('.task-tab').forEach((t) => t.classList.remove('dragging'));
    tabClearDrop();
  });
  document.addEventListener('dragover', (e) => {
    const at = tabDropAt(e);
    if (!at) return;
    e.preventDefault();
    tabClearDrop();
    at.tab.classList.add(at.after ? 'drop-after' : 'drop-before');
  });
  document.addEventListener('drop', (e) => {
    const at = tabDropAt(e);
    if (!at || !tabDrag) return;
    e.preventDefault();
    const moved = tabDrag;
    tabDrag = null;
    tabClearDrop();
    const before = tabIds(S.overview);
    const list = before.filter((id) => id !== moved);
    list.splice(list.indexOf(at.tab.dataset.id ?? '') + (at.after ? 1 : 0), 0, moved);
    if (list.join() !== before.join()) setTabs(list);
  });


  /**
   * Services that wait for your yes to run outside the sandbox: what each runs on your machine, why it waits (the
   * project's config names it, or the agents changed its files, with what they changed), and the button that lets them,
   * whose `data-action` is `action` (it carries `data-repo` when one repo's are shown).
   */
  function servicesWaitHtml(list: PendingService[], action: string, repo?: string) {
    const many = list.length > 1;
    const one = (w: PendingService) => `<li><b>${esc(w.repo)} · ${esc(w.name)}</b> runs <code>${esc(w.run)}</code>${w.stop ? `, stopped with <code>${esc(w.stop)}</code>` : ''}<div class="small">It waits because ${esc(w.reason)}.</div>${w.diff ? `<pre class="log small">${esc(w.diff)}</pre>` : ''}</li>`;
    return `<div class="banner warn svc-approve">${icon('shield')}<div class="grow"><b>The checks need ${many ? 'services that run' : 'a service that runs'} outside the sandbox</b><ul>${list.map(one).join('')}</ul><div class="small muted">${many ? 'They run' : 'It runs'} on your machine as you, with your files and network. Let ${many ? 'them' : 'it'} run once you have read what you let run; the same command with the same files is not asked about again.</div></div><div class="banner-actions"><button class="btn sm primary" data-action="${esc(action)}"${repo ? ` data-repo="${esc(repo)}"` : ''}>${icon('play')}Let ${many ? 'them' : 'it'} run and check again</button></div></div>`;
  }

  /** A finished task whose result you have not opened since: a dot, as an unread message has. */
  function newDot(t: Pick<Card, 'unseen'>) {
    return t.unseen ? '<span class="new-dot" role="img" aria-label="New result" title="Finished since you last opened it"></span>' : '';
  }

  /** What a task of another machine can be asked: its question answered, a stop, a resume. */
  const MACHINE_TONE: Record<string, string> = { waiting: 'warn', running: 'accent', elsewhere: 'accent', done: 'ok', failed: 'error', corrupt: 'error', stopped: 'muted', interrupted: 'warn', ready: 'muted' };
  const RESUMABLE_STATES = ['stopped', 'failed', 'interrupted', 'ready'];

  /** Your other machines (the desktop app's machines.yaml): each one's state, and its tasks, newest first. */
  function machinesHtml(machines: MachineView[] | null) {
    if (!machines || !machines.length) return '';
    const machine = (m: MachineView) => {
      const state =
        m.state === 'connected'
          ? `<span class="badge tone-ok">connected</span>`
          : m.state === 'connecting'
            ? `<span class="badge tone-muted">connecting…</span>`
            : `<span class="badge tone-error">unreachable</span>`;
      const why = m.state === 'unreachable' && m.error ? `<div class="small muted">${esc(m.error)}${m.retryAt ? ` · tries again at ${esc(clock(m.retryAt))}` : ''}</div>` : '';
      const task = (t: MachineTask) => {
        const attrs = `data-machine="${esc(m.name)}" data-task="${esc(t.taskId)}"`;
        const cp = t.checkpoint;
        const answer = cp
          ? `<details class="machine-question"><summary>${esc(cp.id)}: what it asks</summary><pre class="log small">${esc(cp.text)}</pre></details>
             <div class="row">${cp.options.map((o) => `<button class="btn sm" data-action="machine-answer" ${attrs} data-option="${esc(o)}">${esc(o)}</button>`).join('')}</div>`
          : '';
        const stop = ['running', 'elsewhere', 'waiting'].includes(t.state) ? `<button class="btn ghost sm" data-action="machine-stop" ${attrs}>${icon('pause')}Stop</button>` : '';
        const resume = RESUMABLE_STATES.includes(t.state) ? `<button class="btn ghost sm" data-action="machine-resume" ${attrs}>${icon('play')}Resume</button>` : '';
        return `<div class="machine-task card">
          <div class="row"><b class="grow">${esc(t.taskId)} · ${esc(t.title)}</b><span class="badge tone-${MACHINE_TONE[t.state] || 'muted'}">${esc(t.status)}</span><span class="muted small">${esc(ago(t.updatedAt))}</span>${stop}${resume}</div>
          ${answer}
        </div>`;
      };
      const list = m.tasks.length ? m.tasks.map(task).join('') : m.state === 'connected' ? '<p class="muted small">No tasks there yet.</p>' : '';
      return `<section class="group machine">
        <div class="group-head">${icon('server')}<span>${esc(m.name)}</span>${state}</div>
        ${why}${list}
      </section>`;
    };
    return `<h2 class="machines-title">Other machines</h2>${machines.map(machine).join('')}`;
  }

  function statusBadge(st: Pick<Status, 'key' | 'tone' | 'label'>, live: Live | null | undefined) {
    const spin = st.key === 'running' ? '<span class="pulse"></span>' : '';
    return `<span class="badge tone-${st.tone}">${spin}${esc(live && live.text && st.key === 'running' ? live.text : st.label)}</span>`;
  }

  function miniSteps(mini: { kind: string; agent: string | undefined; repo: string | undefined; label: string | undefined; status: string }[]) {
    return `<div class="mini">${mini
      .map((m) => `<span class="dot s-${m.status} ${m.kind === 'human' ? 'human' : ''}" title="${esc(`${stepName(m)} · ${m.status}`)}"></span>`)
      .join('')}</div>`;
  }

  function sourceChip(src: TaskSource | null | undefined) {
    if (!src) return '';
    const ic = src.kind === 'jira' ? 'jira' : src.kind === 'confluence' ? 'doc' : src.kind === 'text' ? 'text' : src.kind === 'pr' ? 'pr' : 'issue';
    if (src.url) return `<a class="chip link-chip" data-action="open-url" data-url="${esc(src.url)}" title="${esc(src.url)}">${icon(ic)}${esc(src.label)}</a>`;
    return `<span class="chip">${icon(ic)}${esc(src.label)}</span>`;
  }

  function outlineHtml(items: Chip[] | null | undefined, colors: Record<string, string | undefined> = {}) {
    if (!items || !items.length) return '<span class="muted">Only the ticket is written: every agent is off.</span>';
    return `<div class="outline">${items
      .map((o) => {
        if (o.kind === 'stage') return `<span class="ol-node ${agentColor(colors[o.agent ?? ''])}"><span class="adot"></span>${esc(o.agent)}${o.allRepos ? '<span class="ol-tag">all repos</span>' : ''}</span>`;
        if (o.kind === 'repo-block') return `<span class="ol-block"><span class="ol-tag">per repo</span>${(o.agents ?? []).map((a) => `<span class="ol-node ${agentColor(colors[a.agent])}"><span class="adot"></span>${esc(a.agent)}</span>`).join('<span class="ol-arrow">→</span>')}</span>`;
        if (o.kind === 'human') return `<span class="ol-human">${icon('user')}${esc(o.text)}</span>`;
        if (o.kind === 'loop-start') return `<span class="ol-loop">${icon('refresh')}${esc(o.text)}</span>`;
        if (o.kind === 'loop-end') return '';
        return `<span class="ol-finish">${esc(o.text)}</span>`;
      })
      .filter(Boolean)
      .join('<span class="ol-arrow">→</span>')}</div>`;
  }

  function mcpHealth() {
    const m = S.overview && S.overview.mcp;
    if (!m || !m.total) return '';
    const cls = m.problems ? 'bad' : m.connected === m.total ? 'ok' : 'warn';
    const text = m.checking && !m.connected && !m.problems ? 'checking…' : m.problems ? `${m.problems} of ${m.total} need attention` : `${m.connected}/${m.total} connected`;
    return `<span class="hi mcp-hi ${cls}" data-action="nav" data-name="mcp" role="button" tabindex="0" title="MCP servers"><span class="mcp-dot s-${m.problems ? 'failed' : m.connected === m.total ? 'connected' : 'installed'}"></span><b>MCP</b><span>${esc(text)}</span></span>`;
  }

  function healthLine(h: HealthSummary | null | undefined) {
    if (!h || h.checking) return `<div class="health">${'<span class="hi"><span class="spinner xs"></span>Checking tools…</span>'}</div>`;
    const item = ({ ok, label, text, action }: HealthItemArgs) => `<span class="hi ${ok ? 'ok' : 'bad'}" ${action ? `data-action="${action}" role="button" tabindex="0"` : ''} title="${esc(text || '')}">${icon(ok ? 'check' : 'alert')}<b>${label}</b>${text ? `<span>${esc(text)}</span>` : ''}</span>`;
    return `<div class="health">
      ${item({ ok: h.claude.ok, label: 'Claude Code', text: h.claude.ok ? h.claude.version : h.claude.error, action: h.claude.ok ? '' : 'nav-settings' })}
      ${h.account ? `<span class="hi">${icon('user')}<b>Account</b><span>${esc(h.account.email || h.account.label)}</span></span>` : ''}
      ${item({ ok: h.git.ok, label: 'Git', text: h.git.version })}
      ${item({ ok: h.gh.ok, label: 'GitHub CLI', text: h.gh.ok ? h.gh.account || h.gh.version : h.gh.error })}
      ${h.glab.installed ? item({ ok: h.glab.ok, label: 'GitLab CLI', text: h.glab.ok ? h.glab.account || h.glab.version : h.glab.error }) : ''}
      ${h.atlassian ? item({ ok: true, label: 'Jira', text: 'API token' }) : h.atlassianMcp ? item({ ok: true, label: 'Jira', text: `via MCP “${h.atlassianMcp}”` }) : ''}
      ${mcpHealth()}
      <button class="icon-btn" data-action="recheck" title="Check again">${icon('refresh')}</button>
    </div>`;
  }

  /** The first thing wrong with the tools, and the section that fixes it; null while checking or when all is well. */
  function healthProblem(h: HealthSummary | null | undefined): { text: string; section: string } | null {
    if (!h || h.checking) return null;
    if (!h.claude.ok) return { text: 'Claude Code is not ready', section: 'settings' };
    if (!h.git.ok) return { text: 'Git is not found', section: 'settings' };
    if (!h.gh.ok && !h.glab.ok) return { text: 'GitHub CLI is not ready', section: 'settings' };
    const m = S.overview && S.overview.mcp;
    if (m && m.problems) return { text: `MCP: ${m.problems} of ${m.total} need attention`, section: 'mcp' };
    return null;
  }

  /** The tools in one line of the rail; the Tasks page shows the full line only when something is wrong. */
  function railHealth(h: HealthSummary | null | undefined) {
    if (!h) return '';
    if (h.checking) return `<div class="rail-health"><span class="spinner xs"></span><span>Checking tools…</span></div>`;
    const p = healthProblem(h);
    if (!p) return ''; // the account row's check says so
    return `<button class="rail-health bad" data-action="nav" data-name="${p.section}">${icon('alert')}<span>${esc(p.text)}</span>${icon('chevron')}</button>`;
  }

  const homeHealth = (h: HealthSummary | null | undefined) => (healthProblem(h) ? healthLine(h) : '');

  /** "2 need you · 1 running · 3 finished today", or what to do when there is nothing yet. */
  function inboxSummary(tasks: Card[]) {
    const today = new Date().toDateString();
    const n = (g: string) => tasks.filter((t) => t.status.group === g).length;
    const done = tasks.filter((t) => t.status.group === 'done' && new Date(t.updatedAt).toDateString() === today).length;
    const parts = [n('attention') ? `${n('attention')} need you` : '', n('running') ? `${n('running')} running` : '', done ? `${done} finished today` : ''].filter(Boolean);
    return parts.length ? parts.join(' · ') : tasks.length ? 'Nothing waits for you' : 'Describe a task, or paste a Jira key or an issue link';
  }

  /** The finished tasks in one line of the Tasks page: they stay in the rail's tree, and the page lists them on request. */
  function finishedRow(tasks: Card[]) {
    const done = tasks.filter((t) => t.status.group === 'done');
    if (!done.length) return '';
    const today = new Date().toDateString();
    const n = done.filter((t) => new Date(t.updatedAt).toDateString() === today).length;
    const shown = Boolean(S.ui.showFinished);
    return `<div class="finished-row">
      <span class="tc-marker tone-ok" aria-hidden="true">${icon('check')}</span>
      <div class="grow"><b>${n ? `${n} finished today · ${done.length} in all` : `${plural(done.length, 'task')} finished`}</b><div class="muted small">Finished tasks stay in the side rail, under their epic, story or group.</div></div>
      <button class="btn ghost sm" data-action="show-finished" aria-expanded="${shown}">${icon('chevron', shown ? 'chev open' : 'chev')}${shown ? 'Hide finished' : 'Show finished'}</button>
    </div>`;
  }

  // ---------- home ----------

  const EXAMPLES = [
    'Add input validation to the signup form: email format, password ≥ 12 chars, show errors inline',
    'Fix: the orders list shows times in UTC instead of the user\'s time zone',
    'PROJ-123',
  ];

  const groupTicks = (id: string) => okConfig()?.groups.find((g) => g.id === id)?.defaultInstructions ?? [];
  /**
   * Puts the task being written into a group (or none): what the group it was in ticked (`before`) is unticked, what the
   * new one ticks is ticked; instructions ticked by hand stay.
   */
  function pickGroup(id: string, before: string[]) {
    const kept = S.draft.instructions.filter((x) => !before.includes(x));
    S.draft.group = id;
    S.draft.instructions = [...new Set([...kept, ...groupTicks(id)])];
    persist();
  }

  views.home = {
    detected: null,
    starting: false,
    startBranches: null,
    async enter(route) {
      if (route.compose !== undefined && route.compose !== '') S.draft.text = route.compose;
      if (route.scenario) S.draft.scenario = route.scenario;
      // Once: a reload must not put them back over what you typed or chose since.
      if (route.compose !== undefined || route.scenario) {
        const { compose: _compose, scenario: _scenario, ...rest } = route;
        S.route = rest;
        persist();
      }
      $('#view')!.innerHTML = `
        <div class="page home">
          <header class="page-head inbox-head"><div><h1>Tasks</h1><p class="lead" data-region="inbox-summary"></p></div></header>
          <div data-region="onboarding"></div>
          <section class="composer card" data-region-static="composer"></section>
          <div data-region="health"></div>
          <div data-region="tasks"></div>
          <div data-region="machines"></div>
        </div>`;
      await loadOverview();
      if (current !== views.home) return; // you went on to another screen meanwhile
      this.renderComposer();
      this.render();
      const ta = $<HTMLTextAreaElement>('#composer-text');
      if (ta && (route.compose !== undefined || !S.overview!.tasks.length)) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
      this.preview();
    },
    async refresh() {
      await loadOverview();
      this.render();
      this.renderAgentsChips();
      this.renderExtras();
    },
    // What an agent does now, on its card: the overview is not read again for it.
    onPush(msg) {
      if (msg.type !== 'live' || !S.overview) return;
      const card = S.overview.tasks.find((t) => t.taskId === msg.taskId);
      if (!card) return;
      card.live = msg.live;
      this.render();
    },
    render() {
      const o = S.overview;
      if (!o!.root) {
        patch('onboarding', window.__csHost === 'desktop'
          ? `<div class="empty-state">${icon('folder', 'big')}<h2>Choose a Claudestrator directory</h2><p>Claudestrator keeps its config, tasks and plans in a directory of its own, apart from the repositories it works on.</p><button class="btn primary" data-action="nav" data-name="settings">${icon('gear')}Open Settings</button></div>`
          : `<div class="empty-state">${icon('folder', 'big')}<h2>Open a folder</h2><p>Claudestrator works on the repositories of a workspace folder. Open the folder that holds your repos (or a single repo).</p></div>`);
        patch('tasks', '');
        return;
      }
      patch('onboarding', !o!.hasConfig ? `
        <div class="hero card">
          <div class="hero-icon">${icon('wand')}</div>
          <div class="hero-text">
            <h2>Set up ${esc(o!.rootName)} in a minute</h2>
            <p>Tell Claudestrator which repos the agents may change and which checks (lint, tests) must stay green. You can also skip this and just describe a task: the planner picks folders by name.</p>
          </div>
          <div class="hero-actions"><button class="btn primary" data-action="nav" data-name="setup">${icon('wand')}Set up workspace</button></div>
        </div>` : o!.config && !o!.config.ok ? `
        <div class="banner error">${icon('alert')}<div><b>The config has errors, so tasks cannot start.</b><ul>${o!.config.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>` : '');
      patch('inbox-summary', esc(inboxSummary(o!.tasks)));
      patch('health', homeHealth(o!.health));
      patch('tasks', this.tasksHtml(o!.tasks));
      patch('machines', machinesHtml(o!.machines));
    },
    tasksHtml(tasks) {
      if (!tasks.length) {
        return `<div class="empty-tasks">
          <div class="empty-illustration">${icon('bot', 'big')}</div>
          <h3>No tasks yet</h3>
          <p class="muted">Describe one above. A few to try:</p>
          <div class="examples">${EXAMPLES.map((e) => `<button class="example" data-action="example" data-text="${esc(e)}">${icon('sparkles')}${esc(e)}</button>`).join('')}</div>
        </div>`;
      }
      const groups = [
        { id: 'attention', title: 'Needs you', icon: 'bell', open: true },
        { id: 'running', title: 'Running', icon: 'activity', open: true },
        { id: 'stopped', title: 'Paused', icon: 'pause', open: true },
      ];
      const active = groups
        .map((g) => {
          const list = tasks.filter((t) => t.status.group === g.id);
          if (!list.length) return '';
          const collapsed = S.ui[`group-${g.id}`] === undefined ? !g.open : S.ui[`group-${g.id}`];
          return `<section class="group ${collapsed ? 'collapsed' : ''}">
            <button class="group-head" data-action="toggle-group" data-id="${g.id}">${icon('chevron', 'chev')}${icon(g.icon)}<span>${g.title}</span><span class="count">${list.length}</span></button>
            <div class="cards">${list.map(taskCard).join('')}</div>
          </section>`;
        })
        .join('');
      // The finished ones, newest first, under their row when asked for.
      const done = S.ui.showFinished ? tasks.filter((t) => t.status.group === 'done') : [];
      const shown = S.ui.showAllDone ? done : done.slice(0, 8);
      const more = shown.length < done.length ? `<button class="btn ghost sm more" data-action="show-all-done">Show ${done.length - shown.length} more</button>` : '';
      return `${active}${finishedRow(tasks)}${done.length ? `<div class="cards finished-cards">${shown.map(taskCard).join('')}${more}</div>` : ''}`;
    },
    renderComposer() {
      const o = S.overview;
      const disabled = !o!.root || (o!.config && !o!.config.ok);
      $('[data-region-static="composer"]')!.innerHTML = `
        <label class="sr-only" for="composer-text">What should the agents do?</label>
        <textarea id="composer-text" class="composer-text" rows="2" placeholder="${esc(scInfo(this.scenario()).placeholder)}" ${disabled ? 'disabled' : ''}>${esc(S.draft.text)}</textarea>
        <div class="composer-detect" data-region="detect"></div>
        <div class="composer-bar">
          <div class="scenarios" data-region="scenarios"></div>
          <div class="composer-extras" data-region="extras"></div>
          <div class="composer-actions">
            <span data-region="awake"></span>
            <span data-region="auto-switch"></span>
            <button class="btn primary" data-action="start" id="start-btn" ${disabled ? 'disabled' : ''}>${icon('play')}<span data-region="start-label">Start</span><kbd>⌘↵</kbd></button>
          </div>
        </div>
        <div data-region="extra-editor"></div>
        <div class="composer-row">
          <div class="agents-chips" data-region="agent-chips"></div>
        </div>
        <details class="composer-more" ${S.draft.key || S.draft.base ? 'open' : ''}>
          <summary>More options${S.draft.base ? ` <span class="chip mono">${icon('branch')}from ${esc(S.draft.base)}</span>` : ''}</summary>
          <div class="field-row">
            <label class="field"><span>Task key <span class="muted">(optional)</span></span><input id="composer-key" class="input" placeholder="e.g. PROJ-123, or any id" value="${esc(S.draft.key)}" spellcheck="false"></label>
            <p class="muted small">By default a Jira issue keeps its key, a Confluence page becomes DOC-&lt;id&gt; and a description gets a time-based id. Starting a task that already exists continues it.</p>
          </div>
          <div class="field-row">
            <label class="field"><span>Start from branch <span class="muted">(optional)</span></span><input id="composer-base" class="input mono" list="composer-base-list" placeholder="each repo's base (main)" value="${esc(S.draft.base)}" spellcheck="false" autocomplete="off"><datalist id="composer-base-list"></datalist></label>
            <p class="muted small">The task's branches start from it and its PRs go into it, in each repo where origin has it; the others start from their own base. The planner reads the code there, whatever is checked out. <code>--base release/2.x</code> in the text says the same.</p>
          </div>
        </details>`;
      this.loadStartBranches();
      this.renderAgentsChips();
      this.renderExtras();
      this.renderAwake();
      autosize($('#composer-text'));
    },
    /** The branches the start field offers, once per composer: origin's, as last fetched. */
    async loadStartBranches() {
      const list = $('#composer-base-list');
      if (!list) return;
      if (!this.startBranches) this.startBranches = await call('startBranches').catch(() => [] as string[]);
      list.innerHTML = this.startBranches.map((b) => `<option value="${esc(b)}"></option>`).join('');
    },
    /** The scenario the task will run: your pick (while it exists), else what the words suggest (from the last preview). */
    scenario() {
      const ids = this.scenarioIds();
      const picked = S.draft.scenario && S.draft.scenario !== 'auto' && ids.includes(S.draft.scenario) ? S.draft.scenario : null;
      return picked || (this.detected !== null && ids.includes(this.detected) ? this.detected : 'deliver');
    },
    /** Every scenario the menu offers: Deliver, the built-in reports not removed, then your own. */
    scenarioIds() {
      const c = okConfig();
      const removed = ((c && c.removedScenarios) || []).map((r) => r.id);
      return [...Object.keys(SCENARIO_INFO).filter((id) => !removed.includes(id)), ...((c && c.custom) || []).map((x) => x.id)];
    },
    /** A scenario's agents as the config lists them, switched-off ones included. */
    scenarioAgents(sc) {
      const c = okConfig();
      return c ? c.agents.filter((a) => (a.scenario || 'deliver') === sc) : [];
    },
    renderScenario() {
      const sc = this.scenario();
      const picked = S.draft.scenario && S.draft.scenario !== 'auto' && S.draft.scenario === sc;
      const auto = (id: string) => sc === id && !picked && id !== 'deliver';
      const info = scInfo(sc);
      // Only what to pick here; making, editing and deleting scenarios is the Scenarios page's. Each by its name; what it
      // does shows on its ⓘ, under the pointer or the keyboard's focus.
      patch(
        'scenarios',
        `<span class="menu-wrap sc-select">
          <button class="sc-current sc-${info.custom ? 'custom' : sc}" data-action="eff-menu" aria-haspopup="menu" title="${esc(`${info.hint}${auto(sc) ? '\n\nPicked from your words; choose another to change it.' : ''}`)}">${icon(info.icon)}${esc(info.label)}${auto(sc) ? '<span class="sc-auto">auto</span>' : ''}<span class="sc-caret">▾</span></button>
          <div class="menu sc-menu sc-names" role="menu">${this.scenarioIds()
            .map((id) => {
              const x = scInfo(id);
              return `<div class="sc-item ${sc === id ? 'current' : ''}">
                <button class="sc-pick" role="menuitemradio" aria-checked="${sc === id}" data-action="set-scenario" data-id="${esc(id)}">${icon(sc === id ? 'check' : x.icon)}<span class="sc-text"><b>${esc(x.label)}${auto(id) ? '<span class="sc-auto">auto</span>' : ''}</b></span></button>
                ${x.hint ? `<span class="sc-info" tabindex="0" aria-label="${esc(`What ${x.label} does`)}">${icon('info')}<span class="sc-tip" role="tooltip">${esc(x.hint)}</span></span>` : ''}
              </div>`;
            })
            .join('')}
            <div class="sc-foot">
              <button class="sc-manage" data-action="nav" data-name="scenarios" title="Agents and their order, models and effort, new ones, backup">${icon('edit')}Manage scenarios…</button>
            </div></div>
        </span>`
      );
      patch('auto-switch', info.kind === 'deliver' ? `<label class="switch" title="The plan goes straight to development, without waiting for your approval"><input type="checkbox" id="composer-auto" ${S.draft.auto ? 'checked' : ''}><span class="track"></span><span>Skip plan approval</span></label>` : '');
      patch('start-label', info.kind === 'readiness' ? 'Check' : info.kind === 'audit' ? 'Audit' : 'Start');
      const ta = $<HTMLTextAreaElement>('#composer-text');
      if (ta) ta.placeholder = info.placeholder;
    },
    renderAgentsChips() {
      const c = okConfig();
      this.renderScenario();
      if (!c) return patch('agent-chips', '');
      const sc = this.scenario();
      const enabled = c.agents.filter((a) => a.enabled && (a.scenario || 'deliver') === sc);
      const own = (a: AgentSummary) => S.draft.effort[a.name];
      const on = enabled.filter((a) => !S.draft.no.includes(a.name));
      const levels = new Set(on.map(own));
      const allLabel = !on.some(own) ? 'as configured' : levels.size === 1 ? [...levels][0] : 'mixed';
      const menu = ({ name, configured, current }: MenuArgs) => `<div class="menu eff-menu">
        <div class="menu-title">${name === '*' ? 'Effort for every agent of this task' : `Effort of ${esc(name)} for this task`}</div>
        <button data-action="set-effort" data-name="${esc(name)}" data-level="" class="${!current ? 'current' : ''}">${icon(!current ? 'check' : 'refresh')}${name === '*' ? 'As each agent is configured' : `As configured (${esc(configured || '…')})`}</button>
        ${EFFORT_LEVELS.map((l) => `<button data-action="set-effort" data-name="${esc(name)}" data-level="${l}" class="${current === l ? 'current' : ''}">${current === l ? icon('check') : '<span class="ic"></span>'}<span class="effort eff-${l}">${l}</span><span class="muted small">${EFFORT_HINTS[l]}</span></button>`).join('')}
      </div>`;
      patch(
        'agent-chips',
        `<span class="menu-wrap"><button class="btn ghost sm eff-all" data-action="eff-menu" title="Set the effort of every agent for this task">${icon('gauge')}Effort: <b>${esc(allLabel)}</b></button>${menu({ name: '*', configured: '', current: levels.size === 1 && on.some(own) ? [...levels][0] : '' })}</span>
        <span class="muted small chips-label">Agents</span>${enabled
          .map((a) => {
            const off = S.draft.no.includes(a.name);
            const override = own(a);
            const act = a.actual;
            const level = override || act.effort || a.effort;
            const isDefault = !override && !a.effort;
            const model = act.modelName || (a.model && a.model !== 'inherit' ? a.model : '');
            return `<span class="agent-chip ${agentColor(a.color)} ${off ? 'off' : ''}">
              <button class="ac-toggle" data-action="toggle-agent" data-name="${a.name}" title="${esc(`${a.description}\n\nModel: ${model || a.model}${a.model === 'inherit' ? ' (the default for your account)' : ''}\n${off ? 'Off for this task: click to turn on' : 'Click to skip this agent for this task'}`)}" aria-pressed="${!off}"><span class="adot"></span>${esc(a.name)}${model ? `<span class="chip-sub">${esc(model)}</span>` : ''}</button>
              <span class="menu-wrap"><button class="ac-eff ${override ? 'overridden' : ''} ${isDefault ? 'is-default' : ''} ${level ? `eff-${level}` : ''}" data-action="eff-menu" ${off ? 'disabled' : ''} title="${esc(override ? `Effort ${override} for this task (the agent is set to ${a.effort || `the default, ${act.defaultEffort || 'unknown'}`})` : `Runs at ${level || 'the model default'}${isDefault ? ` (the default of ${model || 'its model'} for your account)` : ' (set on the agent)'}. Click to change it for this task`)}">${esc(level || '…')}${override ? '<span class="ov-dot"></span>' : ''}▾</button>${menu({ name: a.name, configured: act.effort || a.effort, current: override })}</span>
            </span>`;
          })
          .join('')}`
      );
    },
    renderAwake() {
      patch('awake', awakeMenu({ scope: 'draft', choice: S.draft.awake }));
    },
    renderExtras() {
      const c = okConfig();
      if (!c) {
        patch('extras', '');
        patch('extra-editor', '');
        return;
      }
      const group = c.groups.find((g) => g.id === S.draft.group);
      const picked = c.instructions.filter((x) => S.draft.instructions.includes(x.id));
      const tools = ({ kind, id, label }: ToolsArgs) =>
        `<button class="icon-btn" data-action="extra-edit" data-kind="${kind}" data-id="${esc(id)}" title="Edit ${esc(label)}">${icon('edit')}</button><button class="icon-btn extra-del" data-action="extra-delete" data-kind="${kind}" data-id="${esc(id)}" title="Delete ${esc(label)}">${icon('trash')}</button>`;
      const groupItem = (g: TaskGroup) => `<div class="sc-item ${group === g ? 'current' : ''}">
          <button class="sc-pick" role="menuitemradio" aria-checked="${group === g}" data-action="set-group" data-id="${esc(g.id)}">${icon(group === g ? 'check' : 'folder')}<span class="sc-text"><b>${esc(g.label)}</b><span class="muted small">${GROUP_TYPES[g.type]}${g.jira ? ` · ${esc(g.jira)}` : ''}${g.instructions ? ' · with instructions' : ''}${g.defaultInstructions ? ` · ticks ${plural(g.defaultInstructions.length, 'instruction')}` : ''}</span></span></button>${tools({ kind: 'group', id: g.id, label: g.label })}
        </div>`;
      const instructionItem = (x: TaskInstruction) => {
        const on = picked.includes(x);
        return `<div class="sc-item ${on ? 'current' : ''}">
          <button class="sc-pick" role="menuitemcheckbox" aria-checked="${on}" data-action="toggle-instruction" data-id="${esc(x.id)}">${on ? icon('check') : '<span class="ic"></span>'}<span class="sc-text"><b>${esc(x.label)}</b><span class="muted small extra-text">${esc(x.text)}</span></span></button>${tools({ kind: 'instruction', id: x.id, label: x.label })}
        </div>`;
      };
      const instructionsLabel = !picked.length ? 'No instructions' : picked.length === 1 ? esc(picked[0]!.label) : `${picked.length} instructions`;
      // Picking happens in the menus; a new or changed one is written in the editor under them.
      patch(
        'extras',
        `<span class="menu-wrap extra-select group-select">
          <button class="sc-current ${group ? 'picked' : ''}" data-action="eff-menu" aria-haspopup="menu" title="${esc(group ? `${GROUP_TYPES[group.type]} ${group.label}${group.jira ? ` · Jira ${group.jira}` : ''}` : 'The epic, story or group this task belongs to')}">${icon('folder')}${group ? esc(group.label) : 'No group'}${group && group.jira ? `<span class="sc-auto">${esc(group.jira)}</span>` : ''}<span class="sc-caret">▾</span></button>
          <div class="menu sc-menu" role="menu">
            <div class="sc-item ${group ? '' : 'current'}"><button class="sc-pick" role="menuitemradio" aria-checked="${!group}" data-action="set-group" data-id="">${icon(group ? 'x' : 'check')}<span class="sc-text"><b>No group</b><span class="muted small">The task stands on its own</span></span></button></div>
            ${c.groups.map(groupItem).join('')}
            <div class="sc-foot"><button class="sc-manage" data-action="extra-new" data-kind="group">${icon('plus')}New group…<span class="muted small">an epic, a story or a group, with its Jira key if it has one</span></button></div>
          </div>
        </span>
        <span class="menu-wrap extra-select instructions-select">
          <button class="sc-current ${picked.length ? 'picked' : ''}" data-action="eff-menu" aria-haspopup="menu" title="${esc(picked.length ? `Every agent of the task follows: ${picked.map((x) => x.label).join(', ')}` : 'Instructions of your own every agent of the task follows')}">${icon('list')}${instructionsLabel}<span class="sc-caret">▾</span></button>
          <div class="menu sc-menu" role="menu">
            ${c.instructions.length ? c.instructions.map(instructionItem).join('') : '<div class="muted small extra-empty">None yet: write down what you keep telling the agents, then tick it for the tasks that need it.</div>'}
            <div class="sc-foot"><button class="sc-manage" data-action="extra-new" data-kind="instruction">${icon('plus')}New instruction…<span class="muted small">your own words, read by every agent of the task</span></button></div>
          </div>
        </span>`
      );
      patch('extra-editor', this.extraEditorHtml());
      autosize($('[data-key="extra-text"]'));
    },
    extraEditorHtml() {
      const e = S.ui.extraEdit;
      if (!e) return '';
      const group = e.kind === 'group';
      return `<div class="sc-editor extra-editor">
        <div class="sc-fields">
          ${group ? `<label class="field"><span>Type</span><select class="input" data-change="extra-type">${Object.entries(GROUP_TYPES).map(([v, l]) => `<option value="${v}" ${e.type === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
          <label class="field"><span>Name</span><input class="input" data-input="extra-field" data-field="label" data-key="extra-label" value="${esc(e.label)}" maxlength="80" placeholder="${group ? 'e.g. Checkout revamp' : 'e.g. No new dependencies'}"></label>
          ${group ? `<label class="field"><span>Jira key <span class="muted">(optional)</span></span><input class="input" data-input="extra-field" data-field="jira" data-key="extra-jira" value="${esc(e.jira)}" placeholder="e.g. PROJ-123" spellcheck="false"></label>` : ''}
          ${group ? `<label class="field" title="Its tasks start from this branch, and open their PRs into it, in each repo where origin has it; elsewhere from the repo's own base"><span>Base branch <span class="muted">(optional)</span></span><input class="input mono" data-input="extra-field" data-field="baseBranch" data-key="extra-base" value="${esc(e.baseBranch)}" placeholder="e.g. feat/checkout-revamp" spellcheck="false"></label>` : ''}
        </div>
        ${group
          ? `<div class="field"><span>Instructions it ticks <span class="muted">(when you pick the group; a task can still untick them)</span></span><div class="extra-defaults">${this.defaultsHtml(e.defaults)}</div></div>
            <label class="field"><span>Instructions for every task in it <span class="muted">(optional, your own words; every agent reads them as written, before the task's own)</span></span><textarea class="input autosize" rows="3" data-input="extra-field" data-field="text" data-key="extra-text" placeholder="e.g. All refund endpoints live under /v2/refunds; keep the old /orders responses unchanged.">${esc(e.text)}</textarea></label>`
          : `<label class="field"><span>Instruction <span class="muted">(every agent of the task reads it as written)</span></span><textarea class="input autosize" rows="3" data-input="extra-field" data-field="text" data-key="extra-text" placeholder="e.g. Do not add npm dependencies; use what the repo already has.">${esc(e.text)}</textarea></label>`}
        <div class="row"><button class="btn primary sm" data-action="extra-save">${icon('check')}${e.id ? 'Save' : group ? 'Add group' : 'Add instruction'}</button><button class="btn ghost sm" data-action="extra-cancel">${icon('x')}Cancel</button><span class="muted small">Saved to <code>.claudestrator/config.yaml</code>${e.id ? '; tasks already started keep what they had' : ''}.</span></div>
      </div>`;
    },
    defaultsHtml(ticked) {
      const all = okConfig()?.instructions ?? [];
      if (!all.length) return '<span class="muted small">No instructions yet: add them with <b>New instruction…</b> in the instructions menu.</span>';
      return all
        .map((x) => {
          const on = ticked.includes(x.id);
          return `<button class="chip ${on ? 'on' : ''}" data-action="extra-default" data-id="${esc(x.id)}" aria-pressed="${on}" title="${esc(x.text)}">${icon(on ? 'check' : 'plus')}${esc(x.label)}</button>`;
        })
        .join('');
    },
    preview() {
      debounce('preview', async () => {
        if (S.route.name !== 'home') return;
        const text = S.draft.text.trim();
        if (!text && !S.draft.key) return patch('detect', window.__csHost === 'telegram' ? '' : `<span class="muted small">${window.__csHost === 'desktop' ? 'Tip: File → New Task (⌘N, Ctrl+N elsewhere) brings you here from any screen.' : 'Tip: select text in an editor and run “Claudestrator: Start a Task from Selection”.'}</span>`);
        let p: Preview;
        try {
          p = await call('preview', { text: S.draft.text, auto: S.draft.auto, no: S.draft.no, key: S.draft.key || undefined, effort: S.draft.effort, scenario: S.draft.scenario, base: S.draft.base || undefined });
        } catch (e) {
          return patch('detect', `<span class="detect error">${icon('alert')}${esc(e instanceof Error ? e.message : String(e))}</span>`);
        }
        if (!p.ok) return patch('detect', `<span class="detect error">${icon('alert')}${esc(p.error)}</span>`);
        if (p.empty) {
          if (this.detected) {
            this.detected = null;
            this.renderAgentsChips();
          }
          return patch('detect', '');
        }
        const detected = p.scenarioDetected ? p.scenarioName : null;
        if (detected !== this.detected) {
          this.detected = detected;
          this.renderAgentsChips();
        }
        const colors = Object.fromEntries(((okConfig()?.agents) || []).map((a): [string, string | undefined] => [a.name, a.color]));
        const src = p.source;
        const kind =
          src.kind === 'jira'
            ? `${icon('jira')}Jira issue <b>${esc(src.key)}</b>${src.note ? ` <span class="muted">+ your note</span>` : ''}`
            : src.kind === 'confluence'
              ? `${icon('doc')}Confluence page <b>${esc(src.pageId)}</b>`
              : src.kind === 'github'
                ? `${icon('issue')}GitHub issue <b>${esc(`${src.repo}#${src.number}`)}</b>`
                : src.kind === 'gitlab'
                  ? `${icon('issue')}GitLab issue <b>${esc(`${src.project}#${src.number}`)}</b>`
                  : src.kind === 'linear'
                    ? `${icon('issue')}Linear issue <b>${esc(src.key)}</b>`
                    : src.kind === 'pr'
                      ? `${icon('pr')}${src.forge === 'gitlab' ? 'Merge request' : 'Pull request'} <b>${esc(`${src.project}${src.forge === 'gitlab' ? '!' : '#'}${src.number}`)}</b>`
                    : `${icon('text')}${p.scenario === 'audit' ? 'Audit scope in your words' : p.scenario === 'readiness' ? 'What to check, in your words' : 'Task described in your words'}`;
        const health = S.overview!.health;
        const ready = !health.checking;
        const needsAtlassian = (src.kind === 'jira' || src.kind === 'confluence') && !(ready && (health.atlassian || health.atlassianMcp));
        // What reads the issue or pull request: gh or glab under your login, Bitbucket's token, Linear's MCP server.
        const forge = src.kind === 'pr' ? src.forge : src.kind;
        const missing =
          !ready ? '' : forge === 'bitbucket' && !health.bitbucket ? `Bitbucket is not connected: <a data-action="nav" data-name="mcp" data-section="bitbucket">add its API token</a>` : forge === 'github' && !health.gh.ok ? `GitHub CLI is not ready (${esc(health.gh.error || 'gh')}): run <code>gh auth login</code>` : forge === 'gitlab' && !health.glab.ok ? `GitLab CLI is not ready (${esc(health.glab.error || 'glab')}): run <code>glab auth login</code>` : src.kind === 'linear' && !health.linearMcp ? `Linear is not connected: add its MCP server (<code>claude mcp add --transport http linear https://mcp.linear.app/mcp</code>) and <a data-action="nav" data-name="mcp">sign in</a>` : '';
        patch(
          'detect',
          `<div class="detect">
            <span class="detect-kind">${kind}</span>
            <span class="muted">→</span>
            <span class="chip mono">${esc(p.taskId)}</span>
            ${p.exists ? `<span class="badge tone-warn">continues the existing task</span>` : ''}
            ${p.scenario === 'readiness' && p.source.kind === 'text' && /\b[A-Z][A-Z0-9_]+-\d+\b/.test(S.draft.text) ? `<span class="detect warn">${icon('info')}Checked against your words only: name exactly one Jira issue to read it from Jira</span>` : ''}
            ${p.problem ? `<span class="detect error">${icon('alert')}${esc(p.problem)}</span>` : ''}
            ${needsAtlassian ? `<span class="detect warn">${icon('alert')}Jira/Confluence is not connected. <a data-action="nav" data-name="mcp">Sign in to Atlassian MCP</a> or <a data-action="nav" data-name="settings">add a token</a></span>` : ''}
            ${missing ? `<span class="detect warn">${icon('alert')}${missing}</span>` : ''}
            ${warnTip(p.warnings)}
          </div>
          <div class="detect-outline">${outlineHtml(p.outline, colors)}</div>`
        );
      }, 250);
    },
    async start() {
      // One start at a time: a second ⌘↵ while the first is on its way (the CLI is checked first, a dialog asks)
      // would start a description twice, as two tasks.
      if (this.starting) return;
      const text = S.draft.text.trim();
      if (!text && !S.draft.key) {
        $('#composer-text')?.focus();
        shake($('#composer-text'));
        return;
      }
      const btn = $<HTMLButtonElement>('#start-btn')!;
      btn.disabled = true;
      btn.classList.add('busy');
      this.starting = true;
      // Only what the config still has: a group or instruction deleted elsewhere is dropped, not an error.
      const c = okConfig();
      const group = c && c.groups.some((g) => g.id === S.draft.group) ? S.draft.group : undefined;
      const instructions = S.draft.instructions.filter((id) => c && c.instructions.some((x) => x.id === id));
      let r: Awaited<ReturnType<typeof attempt<'start'>>>;
      try {
        r = await attempt('start', { text: S.draft.text, auto: S.draft.auto, no: S.draft.no, key: S.draft.key || undefined, effort: S.draft.effort, scenario: this.scenario(), group, instructions, base: S.draft.base || undefined, ...(S.draft.awake && { awake: S.draft.awake }) });
      } finally {
        this.starting = false;
        btn.disabled = false;
        btn.classList.remove('busy');
      }
      if (!r) return;
      S.draft = { text: '', no: [], auto: false, key: '', effort: {}, scenario: 'auto', group: '', instructions: [], awake: null, base: '' };
      this.detected = null;
      persist();
      toast(r.created ? `Started ${r.taskId}` : `Continuing ${r.taskId}`, 'ok');
      go({ name: 'task', taskId: r.taskId });
    },
  };

  /** `2 critical · 1 high · …`, skipping zeros. */
  /**
   * A Loop's rule in words: when it stops and what its fix rounds fix. Without its own, no blocker or major, and
   * those are fixed (core/src/review-rules.ts).
   */
  function loopLimits(rule: Pick<LoopRule, 'until' | 'fix'> | undefined) {
    const until = (rule && rule.until) || { blocker: 0, major: 0 };
    const parts = (['blocker', 'major', 'minor'] as const).flatMap((sev) => {
      const n = until[sev];
      return n === undefined ? [] : [n === 0 ? `no ${sev}` : `at most ${n} ${sev}`];
    });
    const fix = (rule && rule.fix) || ['blocker', 'major'];
    return `${parts.length ? `until ${parts.join(', ')}` : 'one review, nothing counted'} · fixes ${fix.join(' and ')}`;
  }

  function sevCounts(counts: Record<string, number>) {
    return `<span class="sev-counts">${['critical', 'high', 'medium', 'low'].filter((s) => counts[s]).map((s) => `<span class="sev-n sev-${s}" title="${counts[s]} ${s}">${counts[s]} ${s}</span>`).join('')}</span>`;
  }

  function taskCard(t: Card) {
    const live = t.status.key === 'running' && t.live;
    let cta = '';
    if (t.status.key === 'waiting') cta = `<button class="btn primary sm" data-action="open-task" data-id="${t.taskId}">${icon('bell')}${esc(t.checkpoint?.id === 'approve-plan' ? 'Review plan' : t.checkpoint?.id === 'confirm-push' ? 'Review & push' : 'Decide')}</button>`;
    else if (t.status.resumable) cta = `<button class="btn sm" data-action="run" data-id="${t.taskId}">${icon('play')}${t.status.key === 'ready' && t.phase === 'intake' ? 'Start' : 'Resume'}</button>`;
    else if (t.status.key === 'running') cta = `<button class="btn ghost sm" data-action="stop" data-id="${t.taskId}">${icon('stop')}Stop</button>`;
    const prs = Object.entries(t.prs || {});
    return `<article class="task-card tone-${t.status.tone}" data-action="open-task" data-id="${t.taskId}" tabindex="0">
      <span class="tc-marker" aria-hidden="true">${icon(statusIcon(t))}</span>
      <div class="tc-main">
        <div class="tc-title">${esc(t.title)}${newDot(t)}</div>
        <div class="tc-meta">
          <span class="chip mono">${esc(t.taskId)}</span>
          ${scenarioChip(t.scenario, t.scenarioLabel)}
          ${groupChip(t.group)}
          ${statusBadge(t.status, t.live)}
          ${t.result && t.result.kind === 'audit' ? sevCounts(t.result.counts ?? {}) : ''}
          ${live && live.since ? `<span class="muted small" data-since="${live.since}"></span>` : ''}
          ${t.branch ? `<span class="muted small">${icon('branch')}${esc(t.branch)}</span>` : ''}
          ${t.cost ? `<span class="muted small">${money(t.cost)}</span>` : ''}
          <span class="muted small">${ago(t.updatedAt)}</span>
        </div>
        ${t.error ? `<div class="tc-error">${icon('alert')}${esc(t.error.message)}</div>` : t.checkpoint ? `<div class="tc-hint">${esc(t.checkpoint.hint)}</div>` : ''}
        ${miniSteps(t.mini)}
      </div>
      <div class="tc-side">
        ${prs.length ? prs.map(([r, u]) => `<a class="chip link-chip" data-action="open-url" data-url="${esc(u)}">${icon('pr')}${esc(r)}</a>`).join('') : ''}
        ${cta}
      </div>
    </article>`;
  }

  // ---------- setup wizard ----------

  views.scenarios = {
    libs: [],
    versions: null,
    diffs: {},
    async enter() {
      $('#view')!.innerHTML = '<div class="page scenarios-page" data-region="scenarios-page"></div>';
      await this.load();
    },
    async load() {
      const [, data, versions] = await Promise.all([loadOverview(), call('config'), S.ui.scVersions ? call('configSnapshots') : null]);
      this.libs = data.libraries;
      this.versions = versions;
      this.diffs = {};
      this.render();
    },
    versionsHtml() {
      if (!S.ui.scVersions || !this.versions) return '';
      const v = this.versions;
      const line = (l: DiffLine) => (l.kind === 'gap' ? `<div class="dl muted">… ${esc(l.text)}</div>` : `<div class="dl ${l.kind === 'same' ? '' : l.kind}">${l.kind === 'del' ? '-' : l.kind === 'add' ? '+' : ' '} ${esc(l.text)}</div>`);
      const row = (scope: 'project' | 'user', s: Snapshot) => {
        const diff = this.diffs[`${scope}/${s.name}`];
        return `<div class="snap-row"><span class="snap-when" title="${esc(s.name)}">${esc(new Date(s.at).toLocaleString())}</span><span class="muted small">${esc(ago(s.at))}</span>
          <span class="grow"></span>
          <button class="btn sm ghost" data-action="snap-diff" data-scope="${scope}" data-name="${esc(s.name)}" aria-expanded="${diff ? 'true' : 'false'}">${icon('eye')}Changes</button>
          <button class="btn sm" data-action="snap-restore" data-scope="${scope}" data-name="${esc(s.name)}">${icon('refresh')}Restore</button></div>
          ${diff ? (diff.length ? `<div class="diff snap-diff">${diff.map(line).join('')}</div>` : '<p class="muted small">The same as the config is now.</p>') : ''}`;
      };
      const part = ({ scope, label, list }: PartArgs) => (list.length ? `<h4 class="sc-list-head">${label}</h4>${list.map((s) => row(scope, s)).join('')}` : '');
      const none = !v.project.length && !v.user.length;
      return `<section class="card sc-versions">
          <div class="row"><h3 class="grow">${icon('clock')}Earlier versions of config.yaml</h3><button class="icon-btn" data-action="sc-versions" aria-label="Close">${icon('x')}</button></div>
          <p class="muted small">Kept as the dashboard changes the config: the version before a change, at most one every 15 minutes, the last 48. <b>Changes</b> shows what restoring one would change in the config as it is now; <b>Restore</b> puts the whole file back, keeping the one it replaces as a version too. This project's are in <code>config-snapshots</code> of its tasks' folder (Settings → Workspace), yours in <code>~/.claudestrator/config-snapshots</code>.</p>
          ${none ? '<p class="muted">None yet: the first is kept with the next change made here.</p>' : `${part({ scope: 'project', label: "This project's", list: v.project })}${part({ scope: 'user', label: 'Yours (all your projects)', list: v.user })}`}
        </section>`;
    },
    refresh() {
      return this.load();
    },
    onConfig() {
      void this.load();
    },
    render() {
      const o = S.overview;
      if (!o || !o.root) return void patch('scenarios-page', `<div class="empty-state">${icon('folder', 'big')}<h2>Open a folder first</h2></div>`);
      const c = okConfig();
      if (!c) {
        const errors = o.config && !o.config.ok ? o.config.errors : [];
        return void patch('scenarios-page', `<h1>${icon('wand')}Scenarios</h1><div class="banner error">${icon('alert')}<div><b>The config has errors, so scenarios cannot be shown.</b><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>`);
      }
      // A chip being dragged keeps its row until it is dropped.
      if (pipeDrag && pipeDrag.id === 'scenario') return;
      const origin = (id: string) => {
        const own = c.custom.find((x) => x.id === id);
        if (!own || own.source === 'built-in') return '<span class="chip small" title="Comes with Claudestrator">built-in</span>';
        const lib = own.source && own.source.startsWith('library:') ? own.source.slice('library:'.length) : '';
        return lib ? `<span class="chip small lib-chip" title="${esc(`From the plugin ${lib}`)}">${icon('folder')}${esc(lib)}</span>` : '<span class="chip small" title="Defined in this project\'s or your own config.yaml">yours</span>';
      };
      const ids = views.home.scenarioIds();
      // The panel over the tiles: a scenario's agents to edit (Edit as list in its menu), or a new one's first agent.
      if (S.ui.scEdit && !ids.includes(S.ui.scEdit)) S.ui.scEdit = null;
      const sel = S.ui.scDraft ? null : S.ui.scEdit ?? null;
      const tile = (id: string) => {
        const x = scInfo(id);
        const agents = views.home.scenarioAgents(id).filter((a) => a.enabled);
        const on = id === sel;
        return `<div class="sc-tile ${on ? 'selected' : ''}"${on ? ' aria-current="true"' : ''}>
          <div class="sc-tile-head">${icon(x.icon)}<b>${esc(x.label)}</b>${origin(id)}</div>
          <span class="muted small sc-tile-hint">${esc(x.hint)}</span>
          <span class="sc-entry-agents">${agents.length ? agents.map((a) => `<span class="${agentColor(a.color)}" title="${esc(a.name)}"><span class="adot"></span></span>`).join('') : ''}<span class="muted small">${agents.length ? plural(agents.length, 'agent') : 'no agents yet'}</span></span>
          ${scenarioMenu(id, { use: true, list: true, remove: true })}
        </div>`;
      };
      const detail = (id: string) => {
        const x = scInfo(id);
        return `<div class="sc-detail-head">
            <span class="sc-card-icon">${icon(x.icon)}</span>
            <div class="sc-card-title"><h2>${esc(x.label)}</h2>${origin(id)}<span class="muted small">${esc(x.hint)}</span></div>
            <div class="sc-card-actions">
              <button class="btn sm" data-action="sc-use" data-id="${esc(id)}" title="Start a task with ${esc(x.label)}">${icon('play')}Use in a new task</button>
              ${c.custom.find((sc) => sc.id === id)?.source === 'project' ? libraryMove('scenario', id, this.libs) : ''}
              ${scenarioMenu(id, { remove: true })}
              <button class="icon-btn" data-action="sc-close" aria-label="Close" title="Close (Esc)">${icon('x')}</button>
            </div>
          </div>
          ${this.editorHtml(id)}`;
      };
      const removed = c.removedScenarios || [];
      const panel = S.ui.scDraft ? this.draftHtml() : sel ? detail(sel) : '';
      patch(
        'scenarios-page',
        `<div class="page-head">
          <div><h1>${icon('wand')}Scenarios</h1>
          <p class="lead">What a task is for, and which agents do it in what order. Pick one in the task composer, or let your words pick it. ⋮ on a scenario shows it as a diagram and edits it.</p></div>
          <div class="row"><button class="btn ghost" data-action="open-config">${icon('edit')}config.yaml</button><button class="btn ghost" data-action="sc-versions" aria-expanded="${S.ui.scVersions ? 'true' : 'false'}" title="config.yaml as it was before the dashboard's last changes: see what changed, put one back">${icon('clock')}Earlier versions</button><button class="btn" data-action="backup-save" title="Save this project's agents, pipeline and scenarios to a file">${icon('download')}Save backup</button><button class="btn" data-action="backup-restore" title="Bring agents, pipeline and scenarios back from a backup file; ones with the same name are replaced">${icon('upload')}Restore</button><span class="menu-wrap split-btn"><button class="btn primary" data-action="sc-new">${icon('plus')}New scenario</button><button class="btn primary split-caret" data-action="eff-menu" aria-haspopup="menu" aria-label="New scenario as a list or a diagram">▾</button>
            <div class="menu sc-new-menu" role="menu">
              <button role="menuitem" data-action="sc-new">${icon('list')}<span class="sc-text"><b>List</b><span class="muted small">Agents in order, as chips. Approvals and the review loop are added from their outputs.</span></span></button>
              <button role="menuitem" data-action="nav-diagram">${icon('branch')}<span class="sc-text"><b>Diagram <span class="chip small">new</span></b><span class="muted small">Steps on a canvas: instructions per step, Parallel, Branch, Loop and You approve.</span></span></button>
            </div></span></div>
        </div>
        ${this.versionsHtml()}
        ${panel ? `<section class="card sc-detail sc-panel ${S.ui.scDraft ? 'sc-draft' : ''}">${panel}</section>` : ''}
        <div class="sc-tiles">${ids.map(tile).join('')}</div>
        ${removed.length ? `<div class="sc-removed"><h4 class="sc-list-head">Removed</h4>${removed.map((r) => { const label = SCENARIO_INFO[r.id]?.label ?? r.label; return `<button class="btn ghost sm" data-action="sc-restore" data-id="${esc(r.id)}" data-label="${esc(label)}" title="${esc(SCENARIO_INFO[r.id]?.hint ?? r.description ?? '')}">${icon('refresh')}Bring back ${esc(label)}</button>`; }).join('')}</div>` : ''}
        <p class="muted small">Saved to <code>.claudestrator/config.yaml</code>: new tasks run the new order, running tasks keep theirs (change those on the task screen). A change to a plugin's scenario is kept in this project's config; the plugin stays as it is. Plugins are added, turned off and removed on the <a data-action="nav" data-name="plugins">Plugins</a> page.</p>`
      );
    },
    draftHtml() {
      const d = S.ui.scDraft;
      const c = okConfig();
      if (!d || !c) return '';
      return `<div class="sc-detail-head">
            <span class="sc-card-icon">${icon('wand')}</span>
            <div class="sc-card-title"><h2>${esc(d.label)}</h2><span class="chip small">not saved yet</span><span class="muted small">It is saved to config.yaml when you add its first agent.</span></div>
            <div class="sc-card-actions"><button class="btn sm" data-action="sc-draft-cancel">${icon('x')}Cancel</button></div>
          </div>
          <div class="pipe-editor sc-editor">
            <div class="sc-fields">
              <label class="field"><span>Name</span><input class="input" data-change="scd-label" value="${esc(d.label)}" maxlength="60" placeholder="e.g. Hotfix"></label>
              <label class="field"><span>Description <span class="muted">(optional, shown in the menu)</span></span><input class="input" data-change="scd-desc" value="${esc(d.description)}" placeholder="e.g. Code and a quick review, no plan"></label>
            </div>
            <p class="muted small">Add the first agent: agents that change code make it end with draft PRs, readiness or audit agents make it a read-only report.</p>
            ${pipeRowHtml('scenario-draft', { stages: [], choices: c.catalog, empty: 'No agents yet.' })}
          </div>`;
    },
    editorHtml(sc) {
      const c = okConfig();
      if (!c) return '';
      const own = c.custom.find((x) => x.id === sc);
      const stages: PipeStage[] = views.home.scenarioAgents(sc).map((a) => ({ agent: a.name, output: a.output, runs: a.runs, color: a.color, enabled: a.enabled, model: a.model, effort: a.effort, ownModel: a.ownModel, ownEffort: a.ownEffort }));
      // An empty custom scenario takes any agent; after the first one, only agents of the same kind.
      const kind = own ? own.kind : sc;
      const choices = c.catalog.filter((a) => (!kind || fitsScenario(a.output, kind)) && !stages.some((st) => st.agent === a.name));
      const warnings = sc === 'deliver' ? c.pipelineWarnings || [] : [];
      const models = modelChoices(S.overview!.defaults);
      // A custom scenario sets each agent's model and effort for itself; empty means the agent's own setting.
      const extras: ((st: PipeStage) => string) | null = own
        ? (st) => {
            const known = models.some(([m]) => m === st.model);
            const modelOpts = [`<option value="">agent's model${st.ownModel ? '' : ` (${esc(st.model)})`}</option>`, ...models.filter(([m]) => m !== 'inherit').map(([m, l]) => `<option value="${esc(m)}" ${st.ownModel && m === st.model ? 'selected' : ''}>${esc(l)}</option>`), ...(st.ownModel && !known ? [`<option value="${esc(st.model)}" selected>${esc(st.model)}</option>`] : [])].join('');
            const effortOpts = [`<option value="">agent's effort${st.ownEffort ? '' : st.effort ? ` (${esc(st.effort)})` : ''}</option>`, ...EFFORT_LEVELS.map((l) => `<option value="${l}" ${st.ownEffort && l === st.effort ? 'selected' : ''}>${l}</option>`)].join('');
            return `<span class="pipe-sets"><select class="pipe-set ${st.ownModel ? 'own' : ''}" data-change="sc-model" data-name="${esc(st.agent)}" title="Model of ${esc(st.agent)} in this scenario" aria-label="Model">${modelOpts}</select><select class="pipe-set ${st.ownEffort ? 'own' : ''}" data-change="sc-effort" data-name="${esc(st.agent)}" title="Effort of ${esc(st.agent)} in this scenario" aria-label="Effort">${effortOpts}</select></span>`;
          }
        : null;
      return `<div class="pipe-editor sc-editor">
          <p class="muted small">Drag to reorder, ${icon('x')} to remove, <b>Add agent</b> to add${own ? '; pick a model and effort per agent for this scenario only' : ''}; <b>per repo ⇄ all repos</b> switches whether a code or tests agent runs once per repo or once across them.</p>
          ${own ? `<div class="sc-fields">
            <label class="field"><span>Name</span><input class="input" data-change="sc-label" value="${esc(own.label)}" maxlength="60" placeholder="e.g. Hotfix"></label>
            <label class="field"><span>Description <span class="muted">(optional, shown in the menu)</span></span><input class="input" data-change="sc-desc" value="${esc(own.description || '')}" placeholder="e.g. Code and a quick review, no plan"></label>
          </div>
          <p class="muted small">${own.kind === 'readiness' || own.kind === 'audit' ? `Read-only: its agents write ${own.kind === 'audit' ? 'an audit' : 'a readiness'} report, nothing in your repos changes.` : own.kind ? 'Its agents change code: the task ends with commits and draft PRs, like Deliver.' : 'Add the first agent: agents that change code make it end with draft PRs, readiness or audit agents make it a read-only report.'}</p>` : ''}
          ${pipeRowHtml('scenario', { stages, choices, runsToggle: true, extras, empty: own ? 'No agents yet: add the first one.' : 'No agents: add one, or tasks of this kind cannot start.' })}
          ${warnings.length ? `<div class="pipe-warn">${warnings.map((w) => `<div>${icon('alert')}${esc(w)}</div>`).join('')}</div>` : ''}
        </div>`;
    },
    /** A custom scenario as saveScenario takes it, with `change` applied to one agent's step. */
    customDef(id, change = {}) {
      const own = ((okConfig()?.custom) || []).find((x) => x.id === id);
      if (!own) throw new Error(`No scenario ${id}`);
      const agents = views.home.scenarioAgents(id).map((a) => {
        const step: ScenarioStep = { name: a.name };
        if (a.ownModel) step.model = a.model;
        if (a.ownEffort && a.effort) step.effort = a.effort;
        if (a.instructions) step.instructions = a.instructions;
        if (a.instructionsFile) step.instructionsFile = a.instructionsFile;
        return step;
      });
      return { id, label: own.label, description: own.description, agents, intake: own.intake, ...change };
    },
    async saveCustom(def, done) {
      if ((await attempt('saveScenario', def)) === undefined) return false;
      await loadOverview();
      scRefresh();
      if (done) toast(done, 'ok');
    },
  };

  views.setup = {
    repos: [],
    prefs: { language: 'English', gitMode: 'branch', map: false },
    async enter() {
      await loadOverview();
      if (current !== views.setup) return;
      const o = S.overview;
      if (!o!.root) return go({ name: 'home' });
      if (o!.hasConfig) {
        $('#view')!.innerHTML = `<div class="page narrow"><div class="empty-state">${icon('check', 'big ok')}<h2>${esc(o!.rootName)} is set up</h2><p>Change repos and checks, agents or settings any time.</p>
          <div class="row center"><button class="btn" data-action="nav" data-name="repos">${icon('repo')}Repos & checks</button><button class="btn" data-action="nav" data-name="agents">${icon('users')}Agents</button><button class="btn" data-action="nav" data-name="settings">${icon('gear')}Settings</button></div></div></div>`;
        return;
      }
      const detected = await call('detect');
      if (current !== views.setup) return;
      this.repos = detected.repos.map((r) => ({ ...r, on: true, gates: r.gates.map((g) => ({ ...g, on: true })) }));
      this.prefs = { language: 'English', gitMode: 'branch', map: this.repos.length > 1 };
      this.render();
    },
    render() {
      const o = S.overview;
      const h = o!.health;
      const repoRows = this.repos.length
        ? this.repos
            .map(
              (r, i) => `<div class="setup-repo ${r.on ? '' : 'off'}">
          <label class="sr-check"><input type="checkbox" data-change="setup-repo" data-i="${i}" ${r.on ? 'checked' : ''}></label>
          <div class="sr-main">
            <div class="sr-title"><input class="input inline" data-input="setup-name" data-i="${i}" value="${esc(r.name)}" spellcheck="false" aria-label="Repo name">${r.path !== r.name ? `<span class="muted mono small" title="${esc(r.dir || r.path)}">${esc(String(r.path).replace(/^\/Users\/[^/]+/, '~'))}</span>` : ''}${r.outside ? '<span class="chip small">outside the workspace</span>' : ''}${r.stack.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}${r.baseBranch ? `<span class="muted small">${icon('branch')}${esc(r.baseBranch)}</span>` : ''}</div>
            <div class="sr-gates">${r.gates.length ? r.gates.map((g, j) => `<button class="gate-chip ${g.on ? 'on' : ''}" data-action="setup-gate" data-i="${i}" data-j="${j}" title="${esc(g.cmd)}">${icon(g.on ? 'check' : 'x')}${esc(g.name)}<code>${esc(g.cmd)}</code></button>`).join('') : '<span class="muted small">No checks found. Add them later under Repos & checks.</span>'}</div>
          </div>
        </div>`
            )
            .join('')
        : `<div class="banner info">${icon('info')}<div>No git repositories found in ${esc(o!.rootName)}. Add them from anywhere on disk below, or continue: agents then work in folders named by the plan.</div></div>`;
      const tool = ({ ok, name, text, fix }: ToolArgs) => `<div class="tool-check ${ok ? 'ok' : 'bad'}">${icon(ok ? 'check' : 'alert')}<b>${name}</b><span>${esc(text || '')}</span>${!ok && fix ? `<span class="fix">${fix}</span>` : ''}</div>`;
      $('#view')!.innerHTML = `
        <div class="page narrow setup">
          <h1>${icon('wand')}Set up ${esc(o!.rootName)}</h1>
          <p class="lead">Three quick choices. Everything ends up in <code>.claudestrator/config.yaml</code>, which you can edit here later or commit for your team.</p>
          <section class="card step-card"><div class="step-no">1</div><div class="step-body">
            <h3>Tools</h3>
            ${h && !h.checking ? `${tool({ ok: h.claude.ok, name: 'Claude Code CLI', text: h.claude.ok ? h.claude.version : h.claude.error, fix: 'Install it from <a data-action="open-url" data-url="https://docs.claude.com/en/docs/claude-code/setup">docs.claude.com</a> or set its path in Settings.' })}
            ${tool({ ok: h.git.ok, name: 'Git', text: h.git.version })}
            ${tool({ ok: h.gh.ok, name: 'GitHub CLI', text: h.gh.ok ? `logged in${h.gh.account ? ` as ${h.gh.account}` : ''}` : h.gh.error, fix: 'Optional: needed only to open PRs and read GitHub issues. Run <code>gh auth login</code>.' })}
            ${tool({ ok: h.glab.ok, name: 'GitLab CLI', text: h.glab.ok ? `logged in${h.glab.account ? ` as ${h.glab.account}` : ''}` : h.glab.error, fix: 'Optional: needed only for repos and issues on GitLab. Run <code>glab auth login</code>.' })}` : '<div class="muted">Checking…</div>'}
          </div></section>
          <section class="card step-card"><div class="step-no">2</div><div class="step-body">
            <h3>Repositories agents may change</h3>
            <p class="muted small">Each check (gate) runs after an agent changes the repo. If one fails, the agent gets the output and fixes it.</p>
            <div class="setup-repos">${repoRows}</div>
            <div class="row"><button class="btn sm" data-action="setup-pick">${icon('folder')}Add a repository from disk…</button><span class="muted small">any folder on this laptop; a folder with several repos works too</span></div>
          </div></section>
          <section class="card step-card"><div class="step-no">3</div><div class="step-body">
            <h3>How agents work</h3>
            <div class="field-row">
              <label class="field"><span>Language of plans, reviews and PR descriptions</span>
                <select class="input" data-change="setup-lang">${o!.languages.map((l) => `<option ${l === this.prefs.language ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
            </div>
            <div class="radio-cards">
              <label class="radio-card ${this.prefs.gitMode === 'branch' ? 'on' : ''}"><input type="radio" name="gitmode" value="branch" data-change="setup-git" ${this.prefs.gitMode === 'branch' ? 'checked' : ''}><b>${icon('branch')}Branch in your checkout</b><span>Agents switch your repos to the task branch. Simple; your repos must be clean, one task at a time.</span></label>
              <label class="radio-card ${this.prefs.gitMode === 'worktree' ? 'on' : ''}"><input type="radio" name="gitmode" value="worktree" data-change="setup-git" ${this.prefs.gitMode === 'worktree' ? 'checked' : ''}><b>${icon('folder')}Separate worktree per task</b><span>Each task gets its own copy in its project's folder, out of your repos. Your checkouts are never touched; tasks can run in parallel.</span></label>
            </div>
            <label class="check-line"><input type="checkbox" data-change="setup-map" ${this.prefs.map ? 'checked' : ''}><span>Create a workspace map (<code>.claudestrator/workspace.md</code>) every agent reads first: what each repo is and the contracts between them</span></label>
          </div></section>
          <div class="setup-actions">
            <button class="btn ghost" data-action="go-home">Not now</button>
            <button class="btn primary lg" data-action="setup-create">${icon('check')}Create configuration</button>
          </div>
        </div>`;
    },
    async create() {
      const repos = this.repos.filter((r) => r.on).map((r) => ({ name: r.name, path: r.path, role: r.role, baseBranch: r.baseBranch, stack: r.stack, gates: r.gates.filter((g) => g.on).map(({ name, cmd }) => ({ name, cmd })) }));
      const r = await attempt('setup', { repos, language: this.prefs.language, gitMode: this.prefs.gitMode, map: this.prefs.map });
      if (!r) return;
      toast('Workspace is set up. Describe your first task.', 'ok');
      go({ name: 'home', compose: '' });
    },
  };

  // ---------- helpers for inputs ----------

  function autosize(ta: HTMLElement | null) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 320)}px`;
  }

  function shake(el: HTMLElement | null) {
    if (!el) return;
    el.classList.remove('shake');
    void el.offsetWidth;
    el.classList.add('shake');
  }

  // ---------- events ----------

  const closeMenus = () => $$('.menu-wrap.open').forEach((w) => w.classList.remove('open'));

  const actions: Record<string, ActionFn> = {
    nav: (el) => {
      setNavOpen(false);
      go({ name: el.dataset.name, ...(el.dataset.section && { section: el.dataset.section }) });
    },
    'toggle-nav': () => setNavOpen(!$('.shell')?.classList.contains('nav-open')),
    'toggle-rail': () => {
      S.ui.railCollapsed = !S.ui.railCollapsed;
      persist();
      setRailCollapsed(S.ui.railCollapsed);
    },
    'nav-settings': () => go({ name: 'settings' }),
    'go-home': () => {
      setNavOpen(false);
      go({ name: 'home' });
    },
    'claude-terminal': async () => {
      setNavOpen(false);
      if ((await attempt('claudeTerminal')) !== undefined) toast('Claude Code opened in a terminal, with Claudestrator in context', 'ok');
    },
    'new-task': () => {
      setNavOpen(false);
      if (S.route.name === 'home') return $('#composer-text')?.focus();
      go({ name: 'home', compose: '' });
    },
    'open-task': (el, e) => {
      const inner = e.target instanceof Element ? e.target.closest('a, button') : null;
      if (inner && inner !== el) return;
      setNavOpen(false);
      // ⌘-click (Ctrl elsewhere) opens it in a tab, as a browser opens a link: in every host, menu or not.
      const inTab = e instanceof MouseEvent && (e.metaKey || e.ctrlKey);
      go({ name: 'task', taskId: el.dataset.id, ...(inTab && { tab: true }) });
    },
    'close-tab': (el) => closeTab(el.dataset.id ?? ''),
    'draft-awake': (el) => {
      closeMenus();
      S.draft.awake = awakePick(el.dataset.minutes);
      persist();
      views.home.renderAwake();
    },
    'awake-install': async () => {
      closeMenus();
      if (await attempt('installAwake')) toast('Run the command in the terminal; the tool is looked for again when you close it', 'info');
    },
    'awake-check': async () => {
      const tool = await attempt('checkAwake');
      if (!tool) return;
      if (S.overview) S.overview.awake = tool;
      toast(tool.path ? `${tool.name} is installed` : `${tool.name} is still not found`, tool.path ? 'ok' : 'warn');
      await loadOverview();
      if (current && current.refresh) await current.refresh();
      else if (S.route.name === 'home') views.home.renderAwake();
    },
    run: async (el) => {
      await attempt('run', { taskId: el.dataset.id || S.route.taskId || '' });
    },
    stop: async (el) => {
      closeMenus();
      await attempt('stop', { taskId: el.dataset.id || S.route.taskId || '' }, 'Stopped. Resume any time; the step starts over.');
    },
    'tree-run': async (el) => {
      closeMenus();
      await attempt('run', { taskId: el.dataset.id || '' }, 'Running');
    },
    'open-url': (el) => call('openExternal', { url: el.dataset.url }),
    'open-config': () => attempt('openConfig', { which: 'project' }),
    recheck: async () => {
      patch('health', healthLine({ checking: true }));
      const h = await attempt('health', { refresh: true });
      if (h && S.overview) {
        S.overview.health = h;
        renderNav();
        if (S.route.name === 'home') patch('health', homeHealth(h));
        else if (current && current.load) current.load();
      }
    },
    example: (el) => {
      S.draft.text = el.dataset.text;
      persist();
      const ta = $<HTMLTextAreaElement>('#composer-text')!;
      ta.value = S.draft.text;
      autosize(ta);
      ta.focus();
      views.home.preview();
    },
    'eff-menu': (el) => {
      const wrap = el.closest('.menu-wrap');
      if (!wrap) return;
      const open = !wrap.classList.contains('open');
      closeMenus();
      wrap.classList.toggle('open', open);
    },
    'set-account': async (el) => {
      closeMenus();
      const a = await attempt('setAccount', { dir: el.dataset.dir });
      if (!a) return;
      toast(`Agents now run as ${a.email || a.label}`, 'ok');
      await loadOverview();
      if (current && current.refresh) current.refresh();
      if (current && current.load) current.load();
    },
    'claude-login': () => attempt('claudeLogin'),
    'open-account-menu': () => {
      const btn = $('.acc-btn');
      if (btn) btn.click();
    },
    'set-effort': (el) => {
      const { name, level } = el.dataset;
      const c = okConfig();
      if (name === '*') {
        S.draft.effort = level ? Object.fromEntries((c ? c.agents : []).filter((a) => a.enabled && !S.draft.no.includes(a.name)).map((a): [string, string] => [a.name, level])) : {};
      } else if (level) S.draft.effort = { ...S.draft.effort, [name]: level };
      else {
        const { [name]: _, ...rest } = S.draft.effort;
        S.draft.effort = rest;
      }
      persist();
      views.home.renderAgentsChips();
      views.home.preview();
    },
    'toggle-agent': (el) => {
      const n = el.dataset.name;
      S.draft.no = S.draft.no.includes(n) ? S.draft.no.filter((x) => x !== n) : [...S.draft.no, n];
      persist();
      views.home.renderAgentsChips();
      views.home.preview();
    },
    start: () => views.home.start(),
    'pipe-remove': (el) => {
      const { pipe, name } = el.dataset;
      const ed = pipeEditors[pipe];
      if (ed) pipeSave({ id: pipe, names: ed.names().filter((n) => n !== name), done: `${name} removed` });
    },
    'pipe-runs': (el) => {
      const { pipe, name, runs } = el.dataset;
      const ed = pipeEditors[pipe];
      if (ed && ed.setRuns) ed.setRuns(name, runs);
    },
    'pipe-add': (el) => {
      const { pipe, name } = el.dataset;
      el.closest('.menu-wrap')?.classList.remove('open');
      const ed = pipeEditors[pipe];
      if (ed) pipeSave({ id: pipe, names: [...ed.names(), name], done: `${name} added at the end` });
    },
    // Edit as list: the scenario's agents as chips, in the panel over the tiles.
    'sc-edit': (el) => {
      closeMenus();
      S.ui.scEdit = el.dataset.id;
      S.ui.scDraft = null;
      persist();
      views.scenarios.render();
      $('.sc-panel')?.scrollIntoView({ block: 'nearest' });
    },
    'sc-close': () => {
      S.ui.scEdit = null;
      S.ui.scDraft = null;
      persist();
      views.scenarios.render();
    },
    // From a scenario's card to the composer, with that scenario picked.
    'sc-use': (el) => {
      S.draft.scenario = el.dataset.id;
      persist();
      go({ name: 'home', compose: '' });
    },
    'set-scenario': (el) => {
      closeMenus();
      S.draft.scenario = el.dataset.id;
      persist();
      views.home.renderAgentsChips();
      views.home.preview();
    },
    // Groups and instructions, picked and written in the composer.
    'set-group': (el) => {
      closeMenus();
      pickGroup(el.dataset.id, groupTicks(S.draft.group));
      views.home.renderExtras();
    },
    // Ticking an instruction keeps its menu open, to tick more.
    'toggle-instruction': (el) => {
      const id = el.dataset.id;
      S.draft.instructions = S.draft.instructions.includes(id) ? S.draft.instructions.filter((x) => x !== id) : [...S.draft.instructions, id];
      persist();
      views.home.renderExtras();
      $('.instructions-select')?.classList.add('open');
    },
    'extra-new': (el) => {
      closeMenus();
      S.ui.extraEdit = { kind: el.dataset.kind === 'group' ? 'group' : 'instruction', type: 'epic', label: '', jira: '', text: '', defaults: [], baseBranch: '' };
      persist();
      views.home.renderExtras();
      $('[data-key="extra-label"]')?.focus();
    },
    'extra-edit': (el) => {
      closeMenus();
      const c = okConfig();
      const id = el.dataset.id;
      const g = el.dataset.kind === 'group' && c ? c.groups.find((x) => x.id === id) : undefined;
      const x = el.dataset.kind === 'instruction' && c ? c.instructions.find((y) => y.id === id) : undefined;
      if (g) S.ui.extraEdit = { kind: 'group', id, type: g.type, label: g.label, jira: g.jira ?? '', text: g.instructions ?? '', defaults: g.defaultInstructions ?? [], baseBranch: g.baseBranch ?? '' };
      else if (x) S.ui.extraEdit = { kind: 'instruction', id, type: 'epic', label: x.label, jira: '', text: x.text, defaults: [], baseBranch: '' };
      else return;
      persist();
      views.home.renderExtras();
      $('[data-key="extra-label"]')?.focus();
    },
    'extra-default': (el) => {
      const e = S.ui.extraEdit;
      if (!e) return;
      const id = el.dataset.id;
      S.ui.extraEdit = { ...e, defaults: e.defaults.includes(id) ? e.defaults.filter((x) => x !== id) : [...e.defaults, id] };
      persist();
      patch('extra-editor', views.home.extraEditorHtml());
    },
    'extra-cancel': () => {
      S.ui.extraEdit = null;
      persist();
      views.home.renderExtras();
    },
    // A saved one is picked for the task being written.
    'extra-save': async () => {
      const e = S.ui.extraEdit;
      if (!e) return;
      const r = e.kind === 'group' ? await attempt('saveGroup', { id: e.id, type: e.type, label: e.label, jira: e.jira || undefined, instructions: e.text, defaultInstructions: e.defaults, baseBranch: e.baseBranch || undefined }) : await attempt('saveInstruction', { id: e.id, label: e.label, text: e.text });
      if (!r) return;
      // What the draft's group ticked before the save: a saved group is picked with what it ticks now.
      const before = groupTicks(S.draft.group);
      S.ui.extraEdit = null;
      await loadOverview();
      if (e.kind === 'group') pickGroup(r.id, before);
      else if (!S.draft.instructions.includes(r.id)) S.draft.instructions = [...S.draft.instructions, r.id];
      persist();
      views.home.renderExtras();
      toast(`${e.label.trim()} ${e.id ? 'saved' : 'added'}`, 'ok');
    },
    'extra-delete': async (el) => {
      closeMenus();
      const id = el.dataset.id;
      const group = el.dataset.kind === 'group';
      const r = group ? await attempt('deleteGroup', { id }) : await attempt('deleteInstruction', { id });
      if (!r || !r.deleted) return;
      if (group && S.draft.group === id) S.draft.group = '';
      if (!group) S.draft.instructions = S.draft.instructions.filter((x) => x !== id);
      if (S.ui.extraEdit && S.ui.extraEdit.kind === (group ? 'group' : 'instruction') && S.ui.extraEdit.id === id) S.ui.extraEdit = null;
      persist();
      await loadOverview();
      views.home.renderExtras();
      toast('Deleted', 'ok');
    },
    // A new scenario starts as a draft on the Scenarios page, its name ready to type over; its first agent saves it.
    'sc-new': async () => {
      closeMenus();
      const labels = new Set(((okConfig()?.custom) || []).map((x) => x.label.toLowerCase()));
      let label = 'New scenario';
      for (let n = 2; labels.has(label.toLowerCase()); n++) label = `New scenario ${n}`;
      S.ui.scDraft = { label, description: '' };
      S.ui.scEdit = null;
      persist();
      if (S.route.name === 'scenarios') views.scenarios.render();
      else await go({ name: 'scenarios' });
      $('.sc-draft')?.scrollIntoView({ block: 'nearest' });
      const name = $<HTMLInputElement>('[data-change="scd-label"]');
      if (name) {
        name.focus();
        name.select();
      }
    },
    // A scenario as a diagram: the one in data-id, else a new one (what a diagram left unsaved is dropped).
    'nav-diagram': async (el) => {
      closeMenus();
      const id = el.dataset.id;
      if (!id) S.ui.diagram = null;
      await go({ name: 'scenario-diagram', ...(id && { scenario: id }) });
      if (!id) {
        const name = $<HTMLInputElement>('[data-input="dg-label"]');
        name?.focus();
        name?.select();
      }
    },
    // Any scenario's diagram, to look at: nothing on it changes.
    'sc-view-diagram': async (el) => {
      closeMenus();
      const id = el.dataset.id || '';
      await go({ name: 'scenario-diagram', scenario: id, view: true });
    },
    // A built-in scenario's steps as a new diagram: saved as a scenario of its own only on Save.
    'diagram-copy': async (el) => {
      closeMenus();
      const id = el.dataset.id || '';
      const c = okConfig();
      const labels = new Set(((c && c.custom) || []).map((x) => x.label.toLowerCase()));
      let label = `${scInfo(id).label} copy`;
      for (let n = 2; labels.has(label.toLowerCase()); n++) label = `${scInfo(id).label} copy ${n}`;
      const steps = views.home.scenarioAgents(id).map((a) => ({ name: a.name }));
      S.ui.diagram = { id: null, label, description: `A copy of ${scInfo(id).label}`, steps, intake: {}, dirty: true };
      await go({ name: 'scenario-diagram' });
    },
    'sc-draft-cancel': () => {
      S.ui.scDraft = null;
      persist();
      views.scenarios.render();
    },
    // Plugins (libraries), from the Plugins page: the page that is open shows the change.
    'lib-add': async () => {
      const r = await attempt('addLibrary');
      if (!r || !r.added) return;
      toast(`Plugin ${r.added} added`, 'ok');
      await loadOverview();
      if (current && current.onConfig) current.onConfig();
    },
    'lib-remove': async (el) => {
      const r = await attempt('removeLibrary', { file: el.dataset.file, scope: el.dataset.kind === 'user' ? 'user' : 'project' });
      if (!r || !r.removed) return;
      await loadOverview();
      if (current && current.onConfig) current.onConfig();
    },
    'lib-open': (el) => attempt('openFile', { file: el.dataset.file }),
    // An agent (Agents page) or a scenario (Scenarios page) of this project's config moves into a library.
    'to-library': async (el) => {
      const select = el.closest('.lib-move')?.querySelector<HTMLSelectElement>('select');
      if (!select || !select.value) return;
      const id = el.dataset.id;
      const r = await attempt('moveToLibrary', el.dataset.kind === 'scenario' ? { library: select.value, scenarios: [id] } : { library: select.value, agents: [id] });
      if (!r || !r.moved) return;
      toast(`Moved to ${select.selectedOptions[0]?.textContent || 'the library'}: ${[...r.scenarios, ...r.agents].join(', ')}`, 'ok');
      await loadOverview();
      if (current && current.onConfig) current.onConfig();
    },
    'sc-delete': async (el) => {
      closeMenus();
      const id = el.dataset.id;
      const label = scInfo(id).label;
      const r = await attempt('deleteScenario', { id });
      if (!r || !r.deleted) return;
      if (S.draft.scenario === id) S.draft.scenario = 'auto';
      if (S.ui.scEdit === id) S.ui.scEdit = null;
      persist();
      await loadOverview();
      scRefresh();
      toast(`${label} deleted`, 'ok');
    },
    'sc-restore': async (el) => {
      if ((await attempt('restoreScenario', { id: el.dataset.id })) === undefined) return;
      await loadOverview();
      scRefresh();
      toast(`${el.dataset.label} is back`, 'ok');
    },
    'backup-save': async () => {
      closeMenus();
      const r = await attempt('backupConfig');
      if (!r || !r.saved) return;
      const parts = [r.agents ? plural(r.agents, 'agent') : '', r.pipeline ? 'the pipeline' : '', r.scenarios ? plural(r.scenarios, 'scenario') : ''].filter(Boolean);
      toast(`${parts.join(', ')} saved to ${r.file!.split(/[\\/]/).pop()}`, 'ok');
    },
    'backup-restore': async () => {
      closeMenus();
      const r = await attempt('restoreConfigBackup');
      if (!r || r.cancelled) return;
      await loadOverview();
      if (current && current.onConfig) current.onConfig();
      if (S.route.name === 'home') {
        views.home.renderAgentsChips();
        views.home.preview();
      }
      const parts = [r.agents.length ? plural(r.agents.length, 'agent') : '', r.pipeline ? 'the pipeline' : '', r.scenarios.length ? plural(r.scenarios.length, 'scenario') : ''].filter(Boolean);
      const left = r.skipped.length ? `; left out: ${r.skipped.map((x) => x.id).join(', ')}` : '';
      toast(`Restored ${parts.join(', ')}${left}`, r.skipped.length ? 'warn' : 'ok');
    },
    'sc-versions': async () => {
      S.ui.scVersions = !S.ui.scVersions;
      persist();
      await views.scenarios.load();
    },
    'snap-diff': async (el) => {
      const v = views.scenarios;
      const scope = el.dataset.scope === 'user' ? 'user' : 'project';
      const key = `${scope}/${el.dataset.name}`;
      if (v.diffs[key]) delete v.diffs[key];
      else {
        const diff = await attempt('configSnapshotDiff', { scope, name: el.dataset.name || '' });
        if (diff === undefined) return;
        v.diffs[key] = diff;
      }
      v.render();
    },
    'snap-restore': async (el) => {
      const r = await attempt('restoreConfigSnapshot', { scope: el.dataset.scope === 'user' ? 'user' : 'project', name: el.dataset.name || '' });
      if (!r || !r.restored) return;
      await views.scenarios.load();
      toast('config.yaml is back as it was; the version it replaced is kept too', 'ok');
    },
    'toggle-group': (el) => {
      const id = el.dataset.id;
      const sec = el.closest('.group')!;
      const collapsed = !sec.classList.contains('collapsed');
      sec.classList.toggle('collapsed', collapsed);
      S.ui[`group-${id}`] = collapsed;
      persist();
    },
    'tasks-toggle': () => {
      // A folded rail has no room for the tree: Tasks opens its page, as its icon says.
      if (S.ui.railCollapsed && window.matchMedia('(min-width: 761px)').matches) return void go({ name: 'home' });
      S.ui.tasksOpen = !S.ui.tasksOpen;
      persist();
      renderNav();
    },
    'tree-section': (el) => {
      const key = el.dataset.key ?? '';
      S.ui.treeOpen = { ...S.ui.treeOpen, [key]: el.getAttribute('aria-expanded') !== 'true' };
      persist();
      renderNav();
    },
    'tree-done': (el) => {
      const key = el.dataset.key ?? '';
      S.ui.treeDone = { ...S.ui.treeDone, [key]: el.getAttribute('aria-expanded') !== 'true' };
      persist();
      renderNav();
    },
    'show-finished': () => {
      S.ui.showFinished = !S.ui.showFinished;
      persist();
      if (S.route.name === 'home') views.home.render();
    },
    'machine-answer': async (el) => {
      if (await attempt('machineAnswer', { machine: el.dataset.machine!, taskId: el.dataset.task!, option: el.dataset.option! }, `${el.dataset.task}: ${el.dataset.option}`)) refreshSoon();
    },
    'machine-stop': async (el) => {
      if (await attempt('machineStop', { machine: el.dataset.machine!, taskId: el.dataset.task! }, `${el.dataset.task} stopped`)) refreshSoon();
    },
    'machine-resume': async (el) => {
      if (await attempt('machineResume', { machine: el.dataset.machine!, taskId: el.dataset.task! }, `${el.dataset.task} goes on`)) refreshSoon();
    },
    'show-all-done': () => {
      S.ui.showAllDone = true;
      persist();
      views.home.render();
    },
    perm: async (el) => {
      await attempt('permission', { requestId: el.dataset.id, allow: el.dataset.allow === '1' });
      refreshSoon();
    },
    'perm-why': async (el) => {
      const card = el.closest<HTMLElement>('.perm-card')!;
      if ($('.perm-why', card)) return;
      card.insertAdjacentHTML('beforeend', `<div class="perm-why"><input class="input" placeholder="Tell the agent why, or what to do instead" data-key="why-${el.dataset.id}"><button class="btn sm" data-action="perm-why-send" data-id="${el.dataset.id}">Deny</button></div>`);
      $('.perm-why input', card)!.focus();
    },
    'perm-why-send': async (el) => {
      const msg = $<HTMLInputElement>('.perm-why input', el.closest<HTMLElement>('.perm-card')!)!.value.trim();
      await attempt('permission', { requestId: el.dataset.id, allow: false, message: msg || undefined });
      refreshSoon();
    },
    'copy-code': (el) => {
      const code = el.closest('.code')!.querySelector('code')!.textContent ?? '';
      call('copy', { text: code }).then(() => toast('Copied', 'ok'));
    },
    'setup-gate': (el) => {
      const g = views.setup.repos[+el.dataset.i]!.gates[+el.dataset.j]!;
      g.on = !g.on;
      views.setup.render();
    },
    'setup-create': () => views.setup.create(),
    'setup-pick': async () => {
      const res = await attempt('pickRepos', { forSetup: true });
      if (!res) return;
      const known = new Set(views.setup.repos.map((r) => r.dir));
      const names = new Set(views.setup.repos.map((r) => r.name));
      for (const r of res.repos) {
        if (known.has(r.dir)) continue;
        let name = r.name;
        for (let n = 2; names.has(name); n++) name = `${r.name}-${n}`;
        names.add(name);
        views.setup.repos.push({ ...r, name, on: true, gates: r.gates.map((g) => ({ ...g, on: true })) });
      }
      if (res.notRepos.length) toast(`Not a git repository: ${res.notRepos.join(', ')}`, 'warn');
      views.setup.render();
    },
  };

  // The scenario open in the Scenarios page's editor: its name, description, and each agent's model and effort in it.
  const scChange = (change: Partial<CustomDef>, done?: string) => views.scenarios.saveCustom(views.scenarios.customDef(S.ui.scEdit ?? '', change), done);
  const scStep = (el: FieldEl, key: 'model' | 'effort') => {
    const def = views.scenarios.customDef(S.ui.scEdit ?? '');
    const agents = def.agents.map((st) => {
      if (st.name !== el.dataset.name) return st;
      const next: ScenarioStep = { ...st };
      if (key === 'model') {
        if (el.value) next.model = el.value;
        else delete next.model;
      } else {
        const level = asEffort(el.value);
        if (level) next.effort = level;
        else delete next.effort;
      }
      return next;
    });
    return scChange({ agents }, `${el.dataset.name}: ${el.value ? `${key} ${el.value}` : `the agent's own ${key}`} in ${def.label}`);
  };

  const changes: Record<string, FieldFn> = {
    // The phone: another folder open in Claudestrator on the computer (the page signs in to it).
    'phone-workspace': (el) => window.__csSwitchWorkspace?.(el.value),
    'draft-awake-hours': (el) => {
      const choice = awakeHours(el.value);
      if (!choice) return;
      S.draft.awake = choice;
      persist();
      closeMenus();
      views.home.renderAwake();
    },
    'extra-type': (el) => {
      if (S.ui.extraEdit) S.ui.extraEdit = { ...S.ui.extraEdit, type: asGroupType(el.value) };
      persist();
    },
    'scd-label': (el) => {
      const d = S.ui.scDraft;
      if (!d) return;
      if (!el.value.trim()) {
        el.value = d.label;
        return toast('A scenario needs a name', 'warn');
      }
      S.ui.scDraft = { ...d, label: el.value.trim() };
      persist();
      const title = $('.sc-draft .sc-card-title h2');
      if (title) title.textContent = el.value.trim();
    },
    'scd-desc': (el) => {
      const d = S.ui.scDraft;
      if (!d) return;
      S.ui.scDraft = { ...d, description: el.value.trim() };
      persist();
    },
    'sc-label': (el) => {
      if (!el.value.trim()) {
        el.value = views.scenarios.customDef(S.ui.scEdit ?? '').label;
        return toast('A scenario needs a name', 'warn');
      }
      scChange({ label: el.value.trim() }, 'Renamed');
    },
    'sc-desc': (el) => scChange({ description: el.value.trim() || undefined }),
    'sc-model': (el) => scStep(el, 'model'),
    'sc-effort': (el) => scStep(el, 'effort'),
    'setup-repo': (el) => {
      views.setup.repos[+el.dataset.i]!.on = el.checked;
      views.setup.render();
    },
    'setup-lang': (el) => (views.setup.prefs.language = el.value),
    'setup-git': (el) => {
      views.setup.prefs.gitMode = el.value === 'worktree' ? 'worktree' : 'branch';
      views.setup.render();
    },
    'setup-map': (el) => (views.setup.prefs.map = el.checked),
  };
  const inputs: Record<string, FieldFn> = {
    'extra-field': (el) => {
      const e = S.ui.extraEdit;
      const f = el.dataset.field;
      if (e && (f === 'label' || f === 'jira' || f === 'text' || f === 'baseBranch')) S.ui.extraEdit = { ...e, [f]: el.value };
      persist();
    },
    'setup-name': (el) => (views.setup.repos[+el.dataset.i]!.name = el.value.trim()),
    'tree-filter': (el) => {
      S.ui.treeFilter = el.value;
      persist();
      renderNav();
    },
  };

  /**
   * Text cut short (an ellipsis or clamped lines; not a box that scrolls) shows in full on hover: the browser's tooltip, unless a tooltip around it
   * already says it. The title is set while the text is cut and taken back once it fits.
   */
  document.addEventListener('mouseover', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || el.children.length > 2) return;
    const css = getComputedStyle(el);
    const clamped = css.webkitLineClamp !== 'none' && css.webkitLineClamp !== '';
    if (css.textOverflow !== 'ellipsis' && !clamped && el.dataset.autoTitle === undefined) return;
    const text = (el.textContent ?? '').trim();
    const cut = el.scrollWidth > el.clientWidth + 1 || (clamped && el.scrollHeight > el.clientHeight + 1);
    if (el.dataset.autoTitle !== undefined) {
      if (!cut) {
        el.removeAttribute('title');
        delete el.dataset.autoTitle;
      }
      return;
    }
    if (!cut || !text || el.title) return;
    const around = el.parentElement?.closest<HTMLElement>('[title]');
    if (around && around.title.includes(text)) return;
    el.title = text;
    el.dataset.autoTitle = '';
  });

  /** A warnings chip near the right edge opens its list moved left, as far as it takes to stay in view. */
  const placeWarnTip = (e: Event) => {
    const body = e.target instanceof Element ? e.target.closest('.warn-tip')?.querySelector<HTMLElement>('.warn-tip-body') : null;
    if (!body) return;
    body.style.left = '';
    const over = body.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) body.style.left = `${-over}px`;
  };
  document.addEventListener('mouseover', placeWarnTip);
  document.addEventListener('focusin', placeWarnTip);

  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    // A click outside an open menu closes it.
    for (const w of $$('.menu-wrap.open')) if (!w.contains(target)) w.classList.remove('open');
    const link = target && target.closest<HTMLElement>('a[data-href]');
    if (link) {
      e.preventDefault();
      call('openExternal', { url: link.dataset.href ?? '' });
      return;
    }
    const el = target && target.closest<ActionEl>('[data-action]');
    if (!el) return;
    const fn = actions[el.dataset.action] || (current && current.actions && current.actions[el.dataset.action]);
    if (fn) {
      e.preventDefault();
      fn(el, e);
    }
  });
  document.addEventListener('keydown', (e) => {
    const t = e.target instanceof HTMLElement ? e.target : null;
    // A link has no href of its own (nothing navigates the page itself): Enter on a focused one opens it, as a click does.
    if (e.key === 'Enter' && t && t.matches('a[data-href]')) {
      e.preventDefault();
      call('openExternal', { url: t.dataset.href ?? '' });
      return;
    }
    if (e.key === 'Escape' && $('.shell.nav-open')) {
      setNavOpen(false);
      $<HTMLElement>('.topbar [data-action="toggle-nav"]')?.focus();
      return;
    }
    // The panel over the scenario tiles closes on Esc, once no menu is open and no field is being typed in.
    if (e.key === 'Escape' && S.route.name === 'scenarios' && (S.ui.scEdit || S.ui.scDraft) && !$('.menu-wrap.open') && !(t && t.matches('input, textarea, select'))) {
      S.ui.scEdit = null;
      S.ui.scDraft = null;
      persist();
      views.scenarios.render();
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && t && t.matches('[data-action][tabindex], [role="button"]') && !t.matches('button, a, input, textarea, select')) {
      e.preventDefault();
      t.click();
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.repeat) {
      if (t && (t.id === 'composer-text' || t.id === 'composer-key' || t.id === 'composer-base')) {
        e.preventDefault();
        views.home.start();
      } else if (current && current.onSubmit) current.onSubmit(e);
    }
  });
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    const f = t as FieldEl;
    if (t.id === 'composer-text') {
      S.draft.text = f.value;
      persist();
      autosize(t);
      views.home.preview();
      return;
    }
    if (t.id === 'composer-key') {
      S.draft.key = f.value.trim();
      persist();
      views.home.preview();
      return;
    }
    if (t.id === 'composer-base') {
      S.draft.base = f.value.trim();
      persist();
      views.home.preview();
      return;
    }
    if (t.matches('textarea.autosize')) autosize(t);
    const key = t.dataset.input;
    const fn = key && (inputs[key] || (current && current.inputs && current.inputs[key]));
    if (fn) fn(f, e);
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    const f = t as FieldEl;
    if (t.id === 'composer-auto') {
      S.draft.auto = f.checked;
      persist();
      views.home.preview();
      return;
    }
    const key = t.dataset.change;
    const fn = key && (changes[key] || (current && current.changes && current.changes[key]));
    if (fn) fn(f, e);
  });

  function refreshSoon() {
    debounce('refresh', async () => {
      if (current && current.refresh) await current.refresh();
      else await loadOverview();
    }, 150);
  }

  /**
   * The page's sounds, made here rather than loaded: two short soft tones for a question waiting for you, a rising pair
   * for a finished task. A browser lets a page play only after you have clicked or typed in it once, so the audio starts
   * with your first click or key; a sound before that is skipped, never queued.
   */
  let audio: AudioContext | null = null;
  const startAudio = () => {
    if (!audio && typeof AudioContext !== 'undefined') audio = new AudioContext();
    if (audio && audio.state === 'suspended') void audio.resume();
  };
  window.addEventListener('pointerdown', startAudio, { capture: true });
  window.addEventListener('keydown', startAudio, { capture: true });
  const TONES: Record<SoundKind, [number, number][]> = { needsYou: [[880, 0], [880, 0.18]], done: [[660, 0], [990, 0.14]] };
  function playSound(kind: SoundKind) {
    if (!audio || audio.state !== 'running') return;
    const t0 = audio.currentTime + 0.02;
    for (const [freq, at] of TONES[kind]) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + at);
      gain.gain.linearRampToValueAtTime(0.08, t0 + at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.14);
      osc.connect(gain).connect(audio.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.15);
    }
  }

  /** Whether the page asked the host where to start and went there; a screen sent before that waits in `early`. */
  let booted = false;
  let early: Route | null = null;

  window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
    const msg = event.data;
    switch (msg.type) {
      case 'res': {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(Object.assign(new Error(msg.error), { code: msg.code, blocked: msg.blocked }));
        return;
      }
      case 'navigate':
        // Before the page booted, the screen to start on: the boot's own route is older.
        if (booted) go(msg.route);
        else early = msg.route;
        return;
      case 'changed':
        refreshSoon();
        return;
      case 'config':
        if (current && current.onConfig) current.onConfig();
        else refreshSoon();
        return;
      case 'toast': {
        const taskId = msg.taskId;
        if (!(S.route.name === 'task' && S.route.taskId === taskId)) toast(`${taskId ? `${taskId}: ` : ''}${msg.text}`, msg.kind, taskId ? { label: 'Open', run: () => go({ name: 'task', taskId }) } : undefined);
        return;
      }
      case 'permission':
      case 'permissionDone':
        loadOverview().then(() => current && current.onPermission && current.onPermission());
        return;
      case 'sound':
        playSound(msg.kind);
        return;
      case 'output':
      case 'live':
        if (current && current.onPush) current.onPush(msg);
        return;
      default: {
        // A new host message must be handled above; the compiler says so here.
        const unhandled: never = msg;
        return unhandled;
      }
    }
  });

  // Live durations ("2m 13s") tick without re-rendering anything else.
  setInterval(() => tick(), 1000);

  window.CS = { vscode, LOGO, PHONE, phoneMay, allowed, accountKey, call, attempt, toast, icon, esc, md, $, $$, ago, clock, dur, money, fmtTokens, resetIn, meter, level, EFFORT_LABEL, effortTag, size, plural, warnTip, stepName, OUTPUT_INFO, SCENARIO_INFO, scInfo, modelChoices, scenarioChip, groupChip, sevCounts, loopLimits, agentColor, S, views, pipeRowHtml, libraryMove, pipeEditors, pipeDragging: () => Boolean(pipeDrag), go, patch, debounce, persist, statusBadge, miniSteps, sourceChip, outlineHtml, permissionCard, servicesWaitHtml, loadOverview, autosize, shake, refreshSoon, awakeMenu, awakePick, awakeHours, closeMenus, actions, changes, inputs,
    // Called by the last script to load (config.js) once every view is registered.
    boot: async () => {
      renderShell();
      const boot = await call('boot');
      booted = true;
      go(early || boot.route || S.route || { name: 'home' });
    },
  };
})();
