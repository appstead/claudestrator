// Claudestrator dashboard: core (rpc, state, router, rendering helpers) and the shell.
// Views live in home.js, tasks.js, scenarios.js, setup.js, task.js, diagram.js (with the diagram-*.js before it), start.js and
// config.js and register themselves on window.CS.views.
// Rendering: each view renders named regions; live updates re-render only regions whose HTML changed,
// and keep focus and caret, so typing is never interrupted.
interface TreeHalfArgs {
  key: string;
  label: string;
  count: number;
  /** How many of its tasks wait for you. */
  waiting?: number;
  filter: string;
  body: string;
  /** A button beside the heading. */
  side?: string;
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

  async function save<M extends keyof Rpc>({ method, params, ok = 'Saved' }: SaveArgs<M>): Promise<boolean> {
    return (await attempt(method, params, ok)) !== undefined;
  }

  function errorsHtml(errors: readonly string[]): string {
    return `<div class="banner error">${icon('alert')}<div class="grow"><b>The config has errors:</b><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><div class="banner-actions"><button class="btn sm" data-action="open-config">Open config.yaml</button></div></div>`;
  }

  // ---------- icons (lucide-style strokes) ----------

  const ICONS: Record<string, string> = {
    home: 'M3 10.5 12 3l9 7.5V21a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z',
    plus: 'M12 5v14M5 12h14',
    download: 'M12 3v12m0 0-4-4m4 4 4-4M5 21h14',
    star: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z',
    upload: 'M12 15V3m0 0L8 7m4-4 4 4M5 21h14',
    play: 'M7 4.5v15l12-7.5z',
    stop: 'M6 6h12v12H6z',
    stronger: 'M12 21V9m0 0-5 5m5-5 5 5M5 3h14',
    onward: 'M5 5v14l9-7zM19 5v14',
    pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
    check: 'M20 6 9 17l-5-5',
    x: 'M18 6 6 18M6 6l12 12',
    hand: 'M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15',
    loader: 'M12 2v4M16.2 7.8l2.9-2.9M18 12h4M16.2 16.2l2.9 2.9M12 18v4M4.9 19.1l2.9-2.9M2 12h4M4.9 4.9l2.9 2.9',
    'circle-check': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M16 9l-5.5 5.5L8 12',
    'circle-x': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M15 9l-6 6M9 9l6 6',
    'circle-alert': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 8v4M12 16h.01',
    ticket: 'M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2ZM13 5v2M13 17v2M13 11v2',
    phone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2M12 18h.01',
    laptop: 'M4 5h16v11H4zM2 20h20',
    merge: 'M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6M6 21V9a9 9 0 0 0 9 9',
    'circle-pause': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M10 15V9M14 15V9',
    'circle-dashed': 'M10.1 2.18a10 10 0 0 1 3.8 0M13.9 21.82a10 10 0 0 1-3.8 0M17.61 3.72a10 10 0 0 1 2.69 2.7M2.18 13.9a10 10 0 0 1 0-3.8M20.28 17.61a10 10 0 0 1-2.7 2.69M21.82 10.1a10 10 0 0 1 0 3.8M3.72 6.39a10 10 0 0 1 2.7-2.69M6.39 20.28a10 10 0 0 1-2.69-2.7',
    map: 'M14.1 5.55a2 2 0 0 0 1.8 0l3.65-1.83A1 1 0 0 1 21 4.62v12.76a1 1 0 0 1-.55.9l-4.56 2.27a2 2 0 0 1-1.78 0l-4.22-2.1a2 2 0 0 0-1.78 0l-3.66 1.83A1 1 0 0 1 3 19.38V6.62a1 1 0 0 1 .55-.9l4.56-2.27a2 2 0 0 1 1.78 0zM15 5.76v15M9 3.24v15',
    code: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
    flask: 'M14 2v6a2 2 0 0 0 .24.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.76-2.96l5.51-10.08A2 2 0 0 0 10 8V2M6.45 15h11.1M8.5 2h7',
    review: 'M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M18.94 12.33a1 1 0 0 0 0-.66 7.5 7.5 0 0 0-13.88 0 1 1 0 0 0 0 .66 7.5 7.5 0 0 0 13.88 0',
    sliders: 'M10 5H3M12 19H3M14 3v4M16 17v4M21 12h-9M21 19h-5M21 5h-7M8 10v4M8 12H3',
    grid: 'M4 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1M15 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1M15 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1M4 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1',
    layers: 'M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83zM2 12.5l9.17 4.17a2 2 0 0 0 1.66 0L22 12.5M2 17.5l9.17 4.17a2 2 0 0 0 1.66 0L22 17.5',
    'list-filter': 'M3 6h18M7 12h10M10 18h4',
    bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0',
    alert: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
    info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 16v-4M12 8h.01',
    git: 'M10.6 2.6a2 2 0 0 1 2.8 0l8 8a2 2 0 0 1 0 2.8l-8 8a2 2 0 0 1-2.8 0l-8-8a2 2 0 0 1 0-2.8zM8.5 7.5l3 3M12 11v5M12 11l3.5-3.5',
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
    cloud: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z',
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
    chevrons: 'M7 15l5 5 5-5M7 9l5-5 5 5',
    back: 'M19 12H5M12 19l-7-7 7-7',
    sparkles: 'M12 3l1.9 5.8L20 10.7l-6.1 1.9L12 18.5l-1.9-5.9L4 10.7l6.1-1.9zM19 3v4M21 5h-4',
    message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 6v6l4 2',
    dollar: 'M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6',
    jira: 'M11.5 2 4 9.5l3.5 3.5L15 5.5zM12.5 22l7.5-7.5-3.5-3.5L9 18.5z',
    doc: 'M4 4h16v16H4zM8 8h8M8 12h8M8 16h5',
    issue: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
    text: 'M17 6H3M21 12H3M15 18H3',
    undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
    redo: 'm15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
    clip: 'M16 6l-8.4 8.6a2 2 0 0 0 2.8 2.8l8.4-8.6a4 4 0 1 0-5.6-5.6l-8.4 8.5a6 6 0 1 0 8.5 8.5l8.4-8.5',
    image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2M9 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4M21 15l-3.1-3.1a2 2 0 0 0-2.8 0L6 21',
    dots: 'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2',
    kebab: 'M12 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M12 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2',
    link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
    inbox: 'M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
    zap: 'M13 2 3 14h9l-1 8 10-12h-9z',
    list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    kanban: 'M5 3v14M12 3v8M19 3v18',
    menu: 'M4 6h16M4 12h16M4 18h16',
    'way-across': 'M3 5h5v14H3zM16 5h5v14h-5zM8 12h8',
    'way-down': 'M5 3h14v5H5zM5 16h14v5H5zM12 8v8',
    'sidebar-left': 'M4 4h16v16H4zM9 4v16',
    'sidebar-right': 'M4 4h16v16H4zM15 4v16',
    activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
    server: 'M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01',
    gauge: 'M12 14l4-4M3.34 19a10 10 0 1 1 17.32 0',
    help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01',
    expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
    shrink: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
    'arrow-up': 'M12 19V5M5 12l7-7 7 7',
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
  /** A path as you would write it: your home folder as `~`. */
  const tilde = (dir: string) => dir.replace(/^(\/Users|\/home)\/[^/]+/, '~');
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
  const EFFORT_LABEL: Record<string, string> = { '': 'Default effort', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
  const EFFORT_HINT: Record<string, string> = { '': 'the model\'s default', low: 'fastest, cheapest', medium: 'balanced', high: 'thorough', xhigh: 'very thorough', max: 'deepest, slowest' };
  const ALL_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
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
    deliver: { label: 'Deliver', icon: 'pr', hint: 'Plan → your approval → code and tests per repo → review → draft PRs', placeholder: 'Describe a task, or paste a Jira key, an issue, or a link to one' },
    readiness: { label: 'Check readiness', icon: 'checklist', hint: 'Finds the work for a ticket and checks every acceptance criterion. Changes nothing.', placeholder: 'Paste a Jira key or an issue link (Jira, GitHub, GitLab, Linear), e.g. “PROJ-123 check it is ready and every acceptance criterion is met”, or describe what should be done…' },
    audit: { label: 'Audit', icon: 'search', hint: 'Looks for bugs, bottlenecks, performance and security issues; a report rated critical / high / medium / low. Changes nothing.', placeholder: 'What to audit, e.g. “Audit the api repo: bottlenecks, performance, bugs” — or leave it general…' },
  };
  /**
   * A scenario's label, icon, hint and placeholder, built-in or your own. `kind` is what it runs as: a custom scenario
   * delivers when its agents change code and makes a report when they write one.
   */
  /** The scenarios of agents of its own that come with Claudestrator. */
  const BUILTIN_ICON: Record<string, string> = { investigate: 'beaker', 'cover-tests': 'flask', 'pr-review': 'review', refactor: 'refresh' };
  /** What the built-in ones that need something of their own ask for. */
  const BUILTIN_ASKS: Record<string, string> = { 'pr-review': 'Paste a link to a pull request', 'cover-tests': 'Which part of the code needs tests?' };
  function scInfo(id: string): ScenarioInfo & { kind: string; custom?: true } {
    const builtin = SCENARIO_INFO[id];
    if (builtin) return { ...builtin, kind: id };
    const c = (okConfig()?.custom ?? []).find((x) => x.id === id);
    const kind = (c && c.kind) || 'deliver';
    const what = ({ deliver: 'ends with draft PRs', readiness: 'read-only, ends with a readiness report', audit: 'read-only, ends with an audit report' } as Record<string, string>)[kind];
    return { label: c ? c.label : id, icon: (c?.source === 'built-in' && BUILTIN_ICON[id]) || 'wand', hint: c && c.description ? `${c.description} (${what})` : `Your scenario: ${what}`, placeholder: (c?.source === 'built-in' && BUILTIN_ASKS[id]) || SCENARIO_INFO[kind]!.placeholder, kind, custom: true };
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
  /** An agent's picture says what it produces, in the agent's colour. */
  const OUTPUT_ICON: Record<string, string> = { plan: 'map', code: 'code', tests: 'flask', verdict: 'review', readiness: 'checklist', audit: 'search' };
  const agentAv = (a: { output: string; color?: string | undefined }, size = '') => `<span class="score-av ${size} ${agentColor(a.color)}">${icon(OUTPUT_ICON[a.output] ?? 'bot')}</span>`;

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
  const emptyDraft = (): Draft => ({ text: '', no: [], auto: false, key: '', effort: {}, model: {}, repos: [], scenario: 'auto', group: '', instructions: [], awake: null, base: '', closes: '' });
  const S: AppState = {
    route: saved.route || { name: 'home' },
    overview: null,
    draft: { ...emptyDraft(), ...(saved.draft || {}) },
    ui: saved.ui || {},
  };
  /** The config when it is valid; the dashboard offers nothing to change in a broken one. */
  const okConfig = () => {
    const c = S.overview && S.overview.config;
    return c && c.ok ? c : null;
  };
  /** Draws the options of the task being written on the screen that shows them. */
  function drawDraft() {
    if (S.route.name === 'newtask') views.newtask.draw();
    else if (S.route.name === 'home') views.home.draw();
  }
  /** A repo in or out of the draft; every one ticked is no limit, and the last one stays. */
  function pickRepo(name: string) {
    const all = okConfig()?.repos ?? [];
    const on = views.home.draftRepos();
    const next = all.filter((r) => (r === name ? !on.includes(r) : on.includes(r)));
    if (!next.length) toast('A task needs at least one repository', 'warn');
    else S.draft.repos = next.length === all.length ? [] : next;
    persist();
    drawDraft();
    views.home.preview();
  }
  const persist = () => vscode.setState({ route: S.route, draft: S.draft, ui: S.ui });

  // Each script registers its screens here (config.ts and task.ts add theirs before the page boots).
  const views = {} as Views;
  let current: View | null = null;

  /** Scenarios opens on the diagram of the one picked, unless you left it on the list, or something else is open in it. */
  function scenariosRoute(route: Route): Route {
    if (route.name !== 'scenarios' || S.ui.scForm === 'list' || S.ui.scDraft || S.ui.scVersions || !okConfig()) return route;
    const ids = views.home.scenarioIds();
    const id = S.ui.scEdit && ids.includes(S.ui.scEdit) ? S.ui.scEdit : ids[0];
    return id ? { name: 'scenario-diagram', scenario: id, view: true } : route;
  }

  async function go({ tab, ...to }: Route) {
    const route = scenariosRoute(to);
    if (current && current.leave) current.leave();
    // "Open in Tab": the task gets its tab, then shows like any other.
    if (tab && route.taskId) openTab(route.taskId);
    if (setupSection(route) && !setupSection(S.route)) beforeSetup = S.route;
    S.route = route;
    keepScreen(route);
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
  const IDENTITY = ['key', 'action', 'id', 'name', 'tab', 'option', 'file', 'path', 'url'];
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
    'approve-services': 'approveServices', 'repo-approve-services': 'approveServices',
    'machine-answer': 'machineAnswer', 'machine-stop': 'machineStop', 'machine-resume': 'machineResume', 'machine-take': 'machineTake', handoff: 'handoffTask',
    'agent-set': 'updateAgent', 'agent-instructions': 'editInstructions', 'agent-reset': 'resetAgent', 'dg-open-editor': 'editStepInstructions',
    'agent-up': 'setPipeline', 'agent-down': 'setPipeline', 'agent-add': 'setPipeline', 'agent-remove': 'setPipeline',
    'agent-add-scenario': 'setScenario', 'agent-remove-scenario': 'setScenario',
    'agent-new-open': 'newAgent', 'agent-create': 'newAgent', 'dg-create': 'newAgent', 'dg-create-save': 'newAgent',
    'sc-new': 'saveScenario', 'sc-edit': 'saveScenario', 'dg-save': 'saveScenario', 'sc-delete': 'deleteScenario', 'sc-restore': 'restoreScenario',
    'extra-new': 'saveGroup', 'extra-edit': 'saveGroup', 'extra-save': 'saveGroup', 'extra-delete': 'deleteGroup',
    'to-library': 'moveToLibrary', 'lib-add': 'addLibrary', 'lib-remove': 'removeLibrary',
    'plugin-details': 'pluginDetails', 'plugin-install': 'installPlugin', 'plugin-install-url': 'installPlugin', 'plugin-update': 'updatePlugin',
    'plugin-setting-reset': 'resetPluginSetting', 'plugin-review': 'startReviews',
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

  /**
   * Markup as this page puts it on screen: without the controls it may not ask for (`allowed`), and with its links in
   * reach of Tab. They have no href (nothing navigates the page itself), so the browser gives them no focus of its own.
   */
  const drawable = (html: string): string => allowed(html).replace(/<a (?=[^>]*\bdata-(?:action|href)=)(?![^>]*\btabindex=)/g, '<a tabindex="0" role="link" ');

  /**
   * What is typed in a field with a `data-draft` and not saved yet, by that name: a region drawn anew gives it back to
   * the field (`patch`). It is kept here only, in no region's HTML and no stored state: it may be a token.
   */
  const typed = new Map<string, string>();
  /** A region is being drawn: Chrome tells of a change of the focused field it takes away, half typed as it is. */
  let drawing = false;
  /** Forgets what is typed in the fields whose draft's name starts so; the ones on screen show what they were drawn with. */
  function dropTyped(prefix: string) {
    for (const name of [...typed.keys()]) if (name.startsWith(prefix)) typed.delete(name);
    for (const f of $$<HTMLInputElement>(`[data-draft^="${CSS.escape(prefix)}"]`)) f.value = f.defaultValue;
  }

  /** Replaces a region's content only when it changed; keeps the focused element, its caret, what is typed in a `data-draft` field, the open menu and each open `details` with a `data-key`. */
  function patch(name: string | HTMLElement, markup: string) {
    const el = typeof name === 'string' ? $(`[data-region="${name}"]`) : name;
    if (!el) return false;
    const html = drawable(markup);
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
    const unfolded = new Set($$<HTMLDetailsElement>('details[data-key]', el).filter((d) => d.open).map((d) => d.dataset.key));
    drawing = true;
    el.innerHTML = html;
    drawing = false;
    rendered.set(el, html);
    tick(el);
    for (const f of $$<HTMLInputElement>('[data-draft]', el)) {
      const text = typed.get(f.dataset.draft!);
      if (text !== undefined) f.value = text;
    }
    if (open.size) for (const w of $$('.menu-wrap', el)) if (open.has(opener(w))) w.classList.add('open');
    for (const d of $$<HTMLDetailsElement>('details[data-key]', el)) if (unfolded.has(d.dataset.key)) d.open = true;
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

  /** Home, where the rail starts. */
  const HOME = { name: 'home', label: 'Home', icon: 'home' };
  /**
   * What sets the work up: one entry of the rail (Setup), which gives the rail to these sections, by group. The phone
   * (the Telegram Mini App) has the agents, the scenarios and the plugins; the repos, the integrations and the settings
   * are the computer's.
   */
  const SETUP = [
    { name: 'agents', label: 'Agents', icon: 'users', group: 'Team', phone: true },
    { name: 'scenarios', label: 'Scenarios', icon: 'wand', group: 'Team', phone: true },
    { name: 'repos', label: 'Repos & checks', icon: 'repo', group: 'Work', phone: false },
    { name: 'plugins', label: 'Plugins', icon: 'puzzle', group: 'Work', phone: true },
    { name: 'mcp', label: 'Integrations', icon: 'plug', group: 'Work', phone: false },
    { name: 'phone', label: 'Phone & machines', icon: 'phone', group: 'Claudestrator', phone: false },
    { name: 'settings', label: 'Settings', icon: 'gear', group: 'Claudestrator', phone: false },
  ].filter((n) => n.phone || window.__csHost !== 'telegram');
  /** The section of Setup a screen belongs to: its own, or the one it was opened from. */
  const setupSection = (route: Route) => {
    const name = route.name === 'scenario-diagram' ? 'scenarios' : route.name === 'sync' ? 'repos' : route.name;
    return SETUP.find((n) => n.name === name);
  };
  /** The screen Setup was opened from: its back button returns there. */
  let beforeSetup: Route = { name: 'home' };

  /**
   * The side rail holds New task, Home, the plugins' pages, the tasks, Setup and the account. A narrow panel (an editor beside it, a
   * JetBrains tool window) hides it behind the menu button of a slim top bar, and opens it as a sheet.
   */
  function renderShell() {
    const app = $('#app')!;
    if (!$('.shell', app)) {
      app.innerHTML = drawable(`
        <div class="shell">
          <aside class="rail" id="rail" aria-label="Claudestrator">
            <div class="rail-head">
              <span class="menu-wrap brand-wrap" data-region="workspace"></span>
              <button class="rail-back" data-action="leave-setup" aria-label="Back from Setup" data-tip="Back from Setup" data-tip-when="rail-collapsed">${icon('back')}<span>Setup</span></button>
              <button class="icon-btn rail-fold" data-action="toggle-rail" aria-controls="rail" data-region="rail-fold"></button>
              <button class="icon-btn rail-close" data-action="toggle-nav" aria-label="Close the menu" title="Close the menu">${icon('x')}</button>
            </div>
            <div class="rail-new-row">
              <button class="btn primary rail-new" data-action="new-task" data-tip="New task (⌘⌥N)" data-tip-when="rail-collapsed">${icon('plus')}<span>New task</span></button>
              <button class="btn rail-search" data-action="open-search" aria-label="Search" title="Search (/)">${icon('search')}</button>
            </div>
            <nav class="nav" data-region="nav" aria-label="Sections"></nav>
            <div class="rail-foot" data-region="rail-foot"></div>
            <div class="rail-grip" role="separator" aria-orientation="vertical" aria-controls="rail" aria-label="Width of the sidebar" tabindex="0" title="Drag to resize, double-click to reset"></div>
          </aside>
          <div class="rail-scrim" data-action="toggle-nav"></div>
          <div class="workarea">
            <header class="topbar">
              <button class="icon-btn" data-action="toggle-nav" aria-label="Open the menu" aria-controls="rail" aria-expanded="false" title="Menu">${icon('menu')}</button>
              <span class="topbar-title" data-region="topbar-title"></span>
              <button class="icon-btn" data-action="open-search" aria-label="Search" title="Search (/)">${icon('search')}</button>
              <button class="btn primary bar-new" data-action="new-task" aria-label="New task" title="New task (⌘⌥N)">${icon('plus')}</button>
            </header>
            <div data-region="open-tabs"></div>
            <div data-region="global-alerts"></div>
            <div data-region="global-permissions"></div>
            <main id="view"></main>
          </div>
          ${PHONE ? '<div data-region="phone-new"></div><nav class="phone-nav" data-region="phone-nav" aria-label="Sections"></nav>' : ''}
        </div>`);
    }
    setRailCollapsed(S.ui.railCollapsed === true);
    setRailWidth(S.ui.railWidth);
    // As they were last, until the overview says: no flash of another palette on a reload.
    const look = S.ui.look ?? LOOK;
    wearLook(look);
    drawTheme();
    $('.shell', app)!.classList.toggle('in-setup', Boolean(setupSection(S.route)));
    renderNav();
  }

  /** How the page looks until you choose (DEFAULT_LOOK in src/colors.ts): drawn before the overview says, and what Reset brings back. */
  const LOOK: PageLook = { colors: 'plum', themeColor: '#49629c', buttonColor: '', theme: 'auto' };
  /** The palettes whose buttons have a colour, until you pick one of your own. */
  const PALETTE_BUTTONS: Partial<Record<PageLook['colors'], string>> = { midnight: '#57ff97' };
  /** Draws the page's palette and its buttons. */
  function wearLook(look: PageLook) {
    setColors(look);
    setButtons(look.buttonColor || (PALETTE_BUTTONS[look.colors] ?? ''));
  }
  /** The page's palette (app.css). The desktop app has no editor theme to follow; its own grey stands in. */
  function setColors({ colors, themeColor }: Pick<PageLook, 'colors' | 'themeColor'>) {
    const { style, dataset } = document.documentElement;
    dataset.colors = colors === 'editor' && window.__csHost ? 'graphite' : colors;
    if (colors !== 'custom') return;
    const { hue, strength } = shadeOf(themeColor);
    style.setProperty('--cs-own-hue', String(hue));
    style.setProperty('--cs-own-strength', `${strength}%`);
  }

  /** Whether the system is dark, for `theme: system`. */
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  /**
   * Draws the page dark or light as `claudestrator.theme` says: over the class the host puts on <body>, whose own
   * theme it keeps in `data-vscode-theme-kind`. High contrast, the editor's own colours and the phone stay the host's.
   */
  function drawTheme() {
    const { classList, dataset } = document.body;
    const host = dataset.vscodeThemeKind ?? '';
    if (PHONE || !/^vscode-(dark|light)$/.test(host)) return;
    const { theme, colors } = S.ui.look ?? LOOK;
    const own = theme === 'system' ? (systemDark.matches ? 'dark' : 'light') : theme;
    const want = colors === 'editor' || own === 'auto' ? host : `vscode-${own}`;
    if (classList.contains(want)) return;
    classList.remove('vscode-dark', 'vscode-light');
    classList.add(want);
  }

  /** What a picked colour gives the page's greys (app.css, `data-colors="custom"`): its hue, and how much of it. */
  function shadeOf(hex: string): { hue: number; strength: number } {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    if (!d) return { hue: 0, strength: 0 };
    const turn = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    // Its saturation up to what still leaves text and the status colours readable on it.
    return { hue: Math.round(turn * 60), strength: Math.round(Math.min(40, (d / (1 - Math.abs(max + min - 1))) * 100)) };
  }

  /** A colour as typed: `#3d7eff`, `61, 126, 255` or `rgb(61, 126, 255)`. As #rrggbb, or null when it is none. */
  function hexOf(text: string): string | null {
    const hex = /^#?([0-9a-f]{6})$/i.exec(text.trim());
    if (hex) return `#${hex[1]!.toLowerCase()}`;
    const rgb = /^(?:rgb\()?\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)?$/i.exec(text.trim())?.slice(1).map(Number);
    return rgb && rgb.every((v) => v <= 255) ? `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}` : null;
  }
  /** What goes with a button's colour: the text on it, white or black, whichever reads better, and its shade under the pointer. */
  function buttonLook(hex: string): { on: string; hover: string } {
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const dark = 1.05 / (light + 0.05) >= (light + 0.05) / 0.05;
    // Away from its text, so that it reads no worse.
    const hover = rgb.map((v) => Math.round(dark ? v * 0.86 : v + (255 - v) * 0.2).toString(16).padStart(2, '0')).join('');
    return { on: dark ? '#ffffff' : '#000000', hover: `#${hover}` };
  }
  /** Draws every button in your colour, or in the palette's when there is none (app.css, `data-buttons`). */
  function setButtons(hex: string) {
    const { style, dataset } = document.documentElement;
    if (hex) {
      const { on, hover } = buttonLook(hex);
      style.setProperty('--cs-button', hex);
      style.setProperty('--cs-button-on', on);
      style.setProperty('--cs-button-hover', hover);
      dataset.buttons = hex;
    } else {
      for (const p of ['', '-on', '-hover']) style.removeProperty(`--cs-button${p}`);
      delete dataset.buttons;
    }
  }

  /** How wide the rail may be drawn by its edge; the page beside it keeps its room whatever this says (app.css). */
  const RAIL = { min: 200, max: 520 };
  /** Sets the rail's width in pixels; without one it has its own. */
  function setRailWidth(width?: number) {
    S.ui.railWidth = width === undefined ? undefined : Math.round(Math.min(RAIL.max, Math.max(RAIL.min, width)));
    const shell = $('.shell');
    if (S.ui.railWidth === undefined) shell?.style.removeProperty('--cs-rail');
    else shell?.style.setProperty('--cs-rail', `${S.ui.railWidth}px`);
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

  /** A panel beside the editor or a phone: the rail is a sheet over the page (app.css, the same width). */
  const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;

  /**
   * The tooltip of an element with `data-tip`, shown at once beside it and over everything (fixed, so no scrolling box
   * cuts it): to its right in the rail, under it with `data-tip-below`, else to its left. `data-tip-when="rail-collapsed"`:
   * only while the rail is folded, where the element's own label is hidden.
   */
  let tipEl: HTMLElement | null = null;
  function showTip(el: HTMLElement) {
    const text = el.dataset.tip;
    const folded = Boolean($('.shell.rail-collapsed')) && !isNarrow();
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

  interface NavItemArgs {
    label: string;
    icon: string;
    /** On screen now. */
    on: boolean;
    /** What a click does (`data-action` and what it needs). */
    attrs: string;
    badge?: string;
    /** What the badge counts, in words. */
    counts?: string[];
  }

  const onPluginPage = (m: PluginMenu, page: string) => S.route.name === 'plugin-page' && S.route.plugin === m.file && S.route.page === page;

  /** What a plugin has for you, as a count: coral when it is your turn, blue while it works. */
  function newsBadge(file: string): string {
    const n = S.overview?.pluginNews[file];
    return n?.count ? `<span class="nb ${n.tone === 'plain' ? '' : n.tone}" title="${esc(n.title)}">${n.count}</span>` : '';
  }

  /**
   * A plugin (Git): opens at the page you were last on, its pages listed under it while it is open. Folded, the rail
   * shows its picture alone, and the pages are the tabs of its header.
   */
  function menuItem(m: PluginMenu) {
    const here = m.pages.some((p) => onPluginPage(m, p.page));
    const page = (S.ui.screenTabs ?? []).find((t) => t.route.plugin === m.file)?.route.page ?? m.pages[0]!.page;
    const alone = here && m.pages.length < 2;
    const tip = [m.title, S.overview?.pluginNews[m.file]?.title].filter(Boolean).join(' · ');
    const head = `<button class="nav-item nav-menu ${here ? 'open' : ''} ${alone ? 'active' : ''}" data-action="plugin-page" data-plugin="${esc(m.plugin)}" data-file="${esc(m.file)}" data-page="${esc(page)}"${alone ? ' aria-current="page"' : ''} aria-label="${esc(tip)}" data-tip="${esc(tip)}" data-tip-when="rail-collapsed">${menuMark(m)}<span class="nav-label">${esc(m.title)}</span>${newsBadge(m.file)}</button>`;
    if (!here || alone) return head;
    const pages = m.pages.map((p) => {
      const on = onPluginPage(m, p.page);
      return `<button class="nav-item nav-sub ${on ? 'active' : ''}" data-action="plugin-page" data-file="${esc(m.file)}" data-page="${esc(p.page)}"${on ? ' aria-current="page"' : ''}><span class="nav-label">${esc(p.title)}</span></button>`;
    });
    return `${head}${pages.join('')}`;
  }

  const wholeWindow = (o: Overview | null): boolean => S.route.name === 'start' || (S.route.name === 'setup' && !o?.hasConfig);

  /** The folder the rail works in, over a menu of what is about the whole of it. */
  function workspaceMenu(o: Overview): string {
    const name = o.root ? o.rootName || o.root : 'No folder open';
    const repos = okConfig()?.repos.length ?? 0;
    const what = !o.root ? '' : o.rootIsRepo ? 'A git repository' : o.hasConfig && repos ? plural(repos, 'repository', 'repositories') : 'Not set up yet';
    return `<button class="brand" data-action="eff-menu" aria-haspopup="menu" data-tip="${esc(name)}" data-tip-when="rail-collapsed"${o.root ? ` title="${esc(o.root)}"` : ''}>
        <span class="logo" aria-hidden="true">${LOGO}</span><span class="brand-text"><b class="brand-name">${esc(name)}</b>${what ? `<span class="brand-what">${what}</span>` : ''}</span>${icon('chevrons', 'chev')}</button>
      <div class="menu brand-menu" role="menu">${o.root ? `<div class="menu-title mono">${esc(tilde(o.root))}</div>` : ''}
        ${o.root ? `<button data-action="nav" data-name="${o.hasConfig ? 'repos' : 'setup'}">${icon('repo')}${o.hasConfig ? 'Repos & checks' : 'Set it up'}</button>
        <button data-action="claude-terminal" title="${esc(TERMINAL_HINT)}">${icon('terminal')}Claude Code in a terminal</button>` : ''}
        <button data-action="pick-workspace">${icon('folder')}Work in another folder…</button>
      </div>`;
  }

  /** The plugins' pictures, by their library file: read once for the plugins the rail shows. */
  let pictures: Record<string, string> = {};
  let picturesOf = '';
  async function loadPictures(menus: PluginMenu[]): Promise<void> {
    const files = menus.map((m) => m.file).sort().join('\n');
    if (files === picturesOf) return;
    picturesOf = files;
    const states = files ? await call('pluginStates').catch(() => null) : {};
    // Not read (the host was busy starting): the next look at the overview asks again.
    if (!states) return void (picturesOf = '');
    pictures = Object.fromEntries(Object.entries(states).flatMap(([file, s]) => (s.icon && /^data:image\//.test(s.icon) ? [[file, s.icon]] : [])));
    renderNav();
    // Home's news and the plugin's own header show them too.
    if (['home', 'plugin-page', 'apps'].includes(S.route.name)) void current?.refresh?.();
  }
  /** A plugin's picture in the rail and on its tab; one without it shows its menu's icon. */
  const menuMark = (m: PluginMenu): string => (pictures[m.file] ? `<img class="app-pic" src="${pictures[m.file]}" alt="">` : icon(m.icon || 'puzzle'));

  function renderNav() {
    const o = S.overview;
    const attention = o ? o.tasks.filter((t) => t.status.group === 'attention').length : 0;
    const running = o ? o.tasks.filter((t) => t.status.group === 'running').length : 0;
    const here = setupSection(S.route);
    const problems = o?.mcp?.problems ?? 0;
    /** An item of the rail. Folded, the rail shows its icon alone: its tooltip names it, with what its badge counts. */
    const item = ({ label, icon: ic, on, attrs, badge = '', counts = [] }: NavItemArgs) => {
      const tip = [label, ...counts.filter(Boolean)].join(' · ');
      return `<button class="nav-item ${on ? 'active' : ''}" ${attrs}${on ? ' aria-current="page"' : ''} aria-label="${esc(tip)}" data-tip="${esc(tip)}" data-tip-when="rail-collapsed">${icon(ic)}<span class="nav-label">${esc(label)}</span>${badge}</button>`;
    };
    const menus = o ? o.pluginMenus : [];
    if (here) {
      const groups = [...new Set(SETUP.map((n) => n.group))];
      const section = (n: (typeof SETUP)[number]) => {
        const mcp = n.name === 'mcp' && o?.mcp?.total ? o.mcp : null;
        const badge = !mcp ? '' : problems ? `<span class="nb warn" title="${plural(problems, 'server')} with a problem">${problems}</span>` : mcp.connected === mcp.total ? '<span class="mcp-dot s-connected" title="All connected"></span>' : '<span class="mcp-dot s-installed" title="Not checked yet"></span>';
        return item({ ...n, on: n === here, attrs: `data-action="nav" data-name="${n.name}"`, badge, counts: [mcp && problems ? `${plural(problems, 'server')} with a problem` : ''] });
      };
      patch('nav', `${groups.map((g) => `<div class="rail-label">${g}</div>${SETUP.filter((n) => n.group === g).map(section).join('')}`).join('')}<p class="rail-note">Saved to this workspace's config.yaml. New tasks use it, running ones keep theirs.</p>`);
    } else {
      const home = item({
        ...HOME,
        on: S.route.name === 'home',
        attrs: 'data-action="nav" data-name="home"',
        badge: attention ? `<span class="nb you" title="${plural(attention, 'task')} need you">${attention}</span>` : '',
        counts: [attention ? `${attention} need you` : '', running ? `${running} running` : ''],
      });
      const all = item({ label: 'All tasks', icon: 'layers', on: S.route.name === 'tasks', attrs: 'data-action="nav" data-name="tasks"' });
      const setup = item({ label: 'Setup', icon: 'sliders', on: false, attrs: 'data-action="open-setup"', badge: problems ? `<span class="nb warn" title="${plural(problems, 'MCP server')} with a problem">${problems}</span>` : '', counts: [problems ? `${plural(problems, 'MCP server')} with a problem` : ''] });
      const apps = menus.length ? `<div class="rail-label"><span class="grow">Apps</span><button class="icon-btn" data-action="nav" data-name="plugins" aria-label="Add a plugin" title="Add a plugin">${icon('plus')}</button></div>${menus.map(menuItem).join('')}` : '';
      patch('nav', `${home}${all}${apps}${taskTree(o)}<div class="rail-setup">${setup}</div>`);
    }
    const shownMenu = menus.find((m) => m.pages.some((p) => onPluginPage(m, p.page)));
    const shownPage = shownMenu && shownMenu.pages.find((p) => onPluginPage(shownMenu, p.page));
    patch('topbar-title', esc(shownMenu && shownPage ? `${shownMenu.title} · ${shownPage.title}` : here ? here.label : o?.rootName || 'Claudestrator'));
    // Start (choosing the account) and the first run are the whole window: no rail, no top bar.
    $('.shell')!.classList.toggle('bare', wholeWindow(o));
    patch('workspace', o ? workspaceMenu(o) : '');
    if (PHONE) window.CS.drawPhone();
    patch('open-tabs', taskTabs(o));
    patch('rail-foot', `${railHealth(o && o.health)}${accountFoot(o)}`);
    renderGlobalPermissions();
    const a = o && o.account;
    patch('global-alerts', a && a.loggedIn === false ? `<div class="perm-strip"><div class="banner error">${icon('alert')}<div class="grow"><b>Claude Code is signed out for ${esc(a.email || a.label)}</b> <span class="muted small">(${esc(tilde(a.shownDir))})</span><div class="small">Agents cannot run under this account. Sign in again, or switch to a signed-in account.</div></div><div class="banner-actions"><button class="btn sm primary" data-action="claude-login">${icon('user')}Sign in</button><button class="btn sm" data-action="open-account-menu">Switch account</button></div></div></div>` : '');
  }

  /** What a section's header shows per kind, as the sidebar tree in VS Code does. */
  const SECTION_LOOK: Record<Exclude<TaskSection['kind'], 'active'>, { prefix: string; icon: string }> = {
    epic: { prefix: 'Epic', icon: 'zap' },
    story: { prefix: 'Story', icon: 'file' },
    group: { prefix: 'Group', icon: 'folder' },
    ungrouped: { prefix: '', icon: 'inbox' },
  };
  /** A checkpoint in a word, beside a task waiting at it. */
  const CHECKPOINT_WORD: Record<string, string> = { 'approve-plan': 'plan', 'confirm-push': 'push', 'gate-failure': 'red' };

  /** The task's status as one mark, told by its shape as well as its colour: the cards, the rail and the tabs draw the same. */
  function statusMark(t: Card) {
    const s = t.status;
    if (s.group === 'running' && s.key !== 'queued') return icon('loader', 'turning');
    return icon(s.key === 'queued' ? 'circle-dashed' : s.tone === 'ok' ? 'circle-check' : s.tone === 'error' ? 'circle-x' : s.tone === 'you' ? 'hand' : s.group === 'attention' ? 'alert' : s.group === 'stopped' ? 'circle-pause' : 'circle-check');
  }

  /**
   * What VS Code's menu on a task of the rail gets (`webview/context` in package.json): the same items as the sidebar
   * tree's, by the same status. JetBrains has no such menu.
   */
  const taskMenu = (t: Card) => esc(JSON.stringify({ webviewSection: 'task', taskId: t.taskId, taskStatus: t.status.key, taskResumable: t.status.resumable, preventDefaultContextMenuItems: true }));

  /** The phone (the Telegram Mini App, telegram.ts): no editor around the page, no right-click menu. */
  const PHONE = window.__csHost === 'telegram';

  /** The key a click is held with to open a task in a tab: ⌘ on a Mac, Ctrl elsewhere. */
  const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

  /** A task in the rail's tree: its status icon, its title, and what it is at in a word or a time. */
  function treeTask(t: Card) {
    const on = S.route.name === 'task' && S.route.taskId === t.taskId;
    const since = t.status.key === 'running' && t.live && t.live.since;
    const hint = since ? `<span data-since="${since}"></span>` : t.status.group === 'done' ? esc(ago(t.updatedAt)) : t.status.group === 'attention' ? esc((t.checkpoint && CHECKPOINT_WORD[t.checkpoint.id]) || t.status.label) : '';
    return `<button class="tree-task tone-${t.status.tone} ${on ? 'active' : ''}" data-action="open-task" data-id="${esc(t.taskId)}" data-vscode-context="${taskMenu(t)}" title="${esc(`${t.title} · ${t.taskId} · ${t.status.label}\n${t.group ? `${groupName(t.group)}\n` : ''}${MOD}-click: open in a tab`)}"${on ? ' aria-current="page"' : ''}>${statusMark(t)}<span class="tt-title">${esc(t.title)}</span>${newDot(t)}${hint ? `<span class="tt-hint">${hint}</span>` : ''}</button>`;
  }

  /**
   * What can be done with a task, under its "…": open it, run or stop it, return it to the machine it came from, delete
   * it. The phone, which has no right-click menu and no tabs, has it in the rail too.
   */
  function taskActions(t: Card) {
    const id = esc(t.taskId);
    const running = t.status.key === 'running' || t.status.key === 'queued';
    const here = !['done', 'handed', 'corrupt'].includes(t.status.key);
    const back = t.handingTo
      ? `<div class="menu-note muted small">${icon('send')}Waits for ${esc(t.handingTo)} to take it</div>`
      : t.cameFrom && here
        ? `<button data-action="tree-return" data-id="${id}" data-to="${esc(t.cameFrom)}">${icon('send')}Return to ${esc(t.cameFrom)}</button>`
        : '';
    return `<span class="menu-wrap tree-task-menu"><button class="icon-btn" data-action="eff-menu" aria-label="${esc(`What to do with ${t.title}`)}" title="More">${icon('dots')}</button>
      <div class="menu">
        <button data-action="open-task" data-id="${id}">${icon('ext')}Open task</button>
        ${PHONE ? '' : `<button data-action="open-in-tab" data-id="${id}">${icon('plus')}Open in a tab</button>`}
        ${t.status.resumable && !t.handingTo ? `<button data-action="tree-run" data-id="${id}">${icon('play')}Run / resume task</button>` : ''}
        ${running ? `<button data-action="stop" data-id="${id}">${icon('stop')}Stop task</button>` : ''}
        ${back}
        <button class="danger" data-action="tree-delete" data-id="${id}">${icon('trash')}Delete task</button>
      </div></span>`;
  }

  /** A task's group in words: `Story CP-12 · Round state`. */
  const groupName = (g: NonNullable<Card['group']>) => [`${SECTION_LOOK[g.type].prefix} ${g.jira || g.label}`, g.jira && g.label].filter(Boolean).join(' · ');

  /**
   * A half of the rail's tree, Active or Finished, under a heading that folds it: folded until you open it. Folded, it
   * still says how many tasks it holds and how many of them wait for you. A filter opens it.
   */
  function treeHalf({ key, label, count, waiting = 0, filter, body, side = '' }: TreeHalfArgs) {
    const open = Boolean(filter) || S.ui.treeOpen?.[key] === true;
    const you = waiting && !open ? `<span class="nb you" title="${plural(waiting, 'task')} need you">${waiting}</span>` : '';
    const head = `<button class="tree-sec tree-half" data-action="tree-section" data-key="${esc(key)}" aria-expanded="${open}">${icon('chevron', 'chev')}<span class="ts-name">${esc(label)}</span>${you}<span class="ts-count">${count}</span></button>`;
    return `<div class="tree-group half"><div class="tree-half-row">${head}${side}</div>${open ? body : ''}</div>`;
  }

  /** Beside Active: the field that narrows the rail's tasks. */
  const filterButton = () => `<button class="icon-btn" data-action="tree-search" aria-label="Filter the tasks" aria-pressed="${S.ui.treeSearch === true}" title="Filter the tasks">${icon('list-filter')}</button>`;

  /**
   * One section of the tree: open while it holds unfinished tasks (or the one on screen) unless folded by hand. A filter
   * opens every section that has a match.
   */
  function treeSection({ s, byId, filter }: TreeSectionArgs) {
    const all = s.taskIds.flatMap((id) => byId.get(id) ?? []);
    // A filter that names the section (its Jira key or label) keeps all of it; else the tasks it names, by their group too.
    const named = filter && `${s.jira ?? ''} ${s.label}`.toLowerCase().includes(filter);
    const cards = filter && !named ? all.filter((c) => `${c.title} ${c.taskId} ${c.group ? `${c.group.jira ?? ''} ${c.group.label}` : ''}`.toLowerCase().includes(filter)) : all;
    if (!cards.length) return '';
    const here = S.route.name === 'task' ? S.route.taskId : undefined;
    if (s.kind === 'active') return treeHalf({ side: filterButton(), key: s.key, label: s.label, count: all.length, waiting: all.filter((c) => c.status.group === 'attention').length, filter, body: `<div class="tree-items">${cards.map(treeTask).join('')}</div>` });
    const open = filter ? true : (S.ui.treeOpen?.[s.key] ?? cards.some((c) => c.status.group !== 'done' || c.taskId === here));
    const look = SECTION_LOOK[s.kind];
    const name = !look.prefix ? s.label : `${look.prefix} ${s.jira || s.label}`;
    const needs = all.some((c) => c.status.group === 'attention');
    const head = `<button class="tree-sec" data-action="tree-section" data-key="${esc(s.key)}" aria-expanded="${open}" title="${esc(`${name}${s.jira ? ` · ${s.label}` : ''} · ${plural(all.length, 'task')}`)}">${icon(look.icon, 'kind')}<span class="ts-name">${esc(name)}</span>${s.jira ? `<span class="ts-label">${esc(s.label)}</span>` : ''}${needs && !open ? `<span class="ts-dot" title="A task here needs you"></span>` : ''}${icon('chevron', 'chev')}<span class="ts-count">${all.length}</span></button>`;
    if (!open) return `<div class="tree-group">${head}</div>`;
    return `<div class="tree-group open">${head}<div class="tree-items">${cards.map(treeTask).join('')}</div></div>`;
  }

  /** The tasks of the rail: the active ones, then the finished by epic, story and group, as the sidebar tree in VS Code lists them. */
  function taskTree(o: Overview | null) {
    if (!o || !o.root) return '';
    const byId = new Map(o.tasks.map((t) => [t.taskId, t]));
    const filter = (S.ui.treeSearch ? S.ui.treeFilter ?? '' : '').trim().toLowerCase();
    const drawn = (sections: TaskSection[]) => sections.map((s) => treeSection({ s, byId, filter })).join('');
    const active = drawn(o.sections.filter((s) => s.kind === 'active'));
    const groups = o.sections.filter((s) => s.kind !== 'active');
    const listed = drawn(groups);
    const finished = listed && treeHalf({ key: 'finished', label: 'Finished', count: groups.reduce((n, s) => n + s.taskIds.length, 0), filter, body: listed });
    const search = S.ui.treeSearch ? `<input id="tree-filter" class="input sm tree-filter" type="search" placeholder="Find a task" aria-label="Find a task" data-input="tree-filter" value="${esc(S.ui.treeFilter ?? '')}">` : '';
    const none = filter ? 'No task matches' : 'Tasks you start show here until they finish.';
    return `<div class="tree-sections">${search}${active || (filter && finished ? '' : treeHalf({ side: filterButton(), key: 'active', label: 'Active', count: 0, filter, body: `<p class="rail-note">${none}</p>` }))}${finished}</div>`;
  }

  // ---------- task tabs ----------

  /** When the page loaded: a task made before it was not started under your eyes. */
  const LOADED_AT = Date.now();
  /** A task made without a run (a ticket's sub-task) that you have not started. */
  const notStarted = (t: Card) => t.status.key === 'ready' && t.phase === 'intake';

  /**
   * The tasks that started between two reads of the overview, from the composer, a command or the CLI alike: each gets a
   * tab. One that only goes on (an answer, a resume) does not, so a tab you closed stays closed. The phone has no tabs.
   */
  function startedSince(before: Overview | null, now: Overview): string[] {
    if (PHONE || !before || before.root !== now.root) return [];
    const was = new Map(before.tasks.map((t) => [t.taskId, t]));
    return now.tasks
      .filter((t) => {
        if (t.status.group === 'done' || notStarted(t)) return false;
        const old = was.get(t.taskId);
        return old ? notStarted(old) : Date.parse(t.createdAt) >= LOADED_AT;
      })
      .map((t) => t.taskId);
  }

  /**
   * The tasks with a tab: each one started, and those you opened in one ("Open in Tab" on a task's menu, a ⌘-click). They
   * stay one click away over every screen, in the order you drag them to, until you close them. A task deleted since
   * loses its tab.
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

  /** What a tab says when hovered: the title whole, then what the task is and where it is at, a line each. */
  function tabTip(t: Card): string {
    const scenario = t.scenarioLabel || (t.scenario && scInfo(t.scenario).label);
    return [
      t.title,
      `${t.taskId} · ${t.status.label}`,
      scenario && `Scenario: ${scenario}`,
      t.group && groupName(t.group),
      t.repos?.length && `Repos: ${t.repos.join(', ')}`,
      t.branch && `Branch: ${t.branch}`,
    ].filter(Boolean).join('\n');
  }

  function taskTab(t: Card) {
    const on = S.route.name === 'task' && S.route.taskId === t.taskId;
    return `<div class="task-tab tone-${t.status.tone} ${on ? 'active' : ''}" draggable="true" data-id="${esc(t.taskId)}">
      <button class="tab-open" data-action="open-task" data-id="${esc(t.taskId)}" data-vscode-context="${taskMenu(t)}" title="${esc(tabTip(t))}"${on ? ' aria-current="page"' : ''}>${statusMark(t)}<span class="tab-title">${esc(t.title)}</span></button>
      <button class="tab-x" data-action="close-tab" data-id="${esc(t.taskId)}" aria-label="${esc(`Close the tab of ${t.title}`)}" title="Close">${icon('x')}</button>
    </div>`;
  }

  /** What a screen's tab is known by: Setup has one for all its sections, a plugin one for its pages, a task being written its own; the rest have none. */
  const screenKey = (route: Route) => (setupSection(route) ? 'setup' : route.name === 'newtask' ? 'newtask' : route.name === 'plugin-page' ? `plugin:${route.plugin}` : null);

  /** Setup, the plugins and a new task open in a tab beside the tasks', at the page you were last on, until you close it. */
  function keepScreen(route: Route) {
    const key = screenKey(route);
    if (!key || PHONE) return;
    // A new task's words are in the draft: its tab must not bring back the ones it opened with.
    // Nor an app the item it was opened at.
    const { item: _item, ...page } = route;
    const tab = { key, route: key === 'newtask' ? { name: 'newtask' } : page };
    const tabs = S.ui.screenTabs ?? [];
    S.ui.screenTabs = tabs.some((t) => t.key === key) ? tabs.map((t) => (t.key === key ? tab : t)) : [...tabs, tab];
  }

  const dropScreen = (key: string) => {
    S.ui.screenTabs = S.ui.screenTabs?.filter((t) => t.key !== key);
    persist();
  };

  function closeScreen(key: string) {
    dropScreen(key);
    if (screenKey(S.route) !== key) return renderNav();
    void go(key === 'setup' && screenKey(beforeSetup) !== 'setup' ? beforeSetup : { name: 'home' });
  }

  function screenTab({ key, route }: ScreenTab, o: Overview) {
    const menu = o.pluginMenus.find((m) => m.file === route.plugin);
    // A plugin taken away takes its tab along.
    const own = key === 'setup' ? { label: 'Setup', icon: 'sliders' } : key === 'newtask' ? { label: 'New task', icon: 'plus' } : null;
    if (!own && !menu) return '';
    const label = menu ? menu.title : own!.label;
    const on = screenKey(S.route) === key;
    return `<div class="screen-tab ${on ? 'active' : ''}">
      <button class="tab-open" data-action="open-screen" data-key="${esc(key)}"${on ? ' aria-current="page"' : ''}>${menu ? menuMark(menu) : icon(own!.icon)}<span class="tab-title">${esc(label)}</span></button>
      <button class="tab-x" data-action="close-screen" data-key="${esc(key)}" aria-label="${esc(`Close the tab of ${label}`)}" title="Close">${icon('x')}</button>
    </div>`;
  }

  /** The bar over every screen: Home, the tasks with a tab, Setup and the plugins open; then a terminal, the phone and what is new. */
  function taskTabs(o: Overview | null) {
    if (!o || wholeWindow(o)) return '';
    const byId = new Map(o.tasks.map((t) => [t.taskId, t]));
    const tabs = tabIds(o).flatMap((id) => {
      const t = byId.get(id);
      return t ? [taskTab(t)] : [];
    });
    const home = S.route.name === 'home';
    return `<div class="tabs-bar ${tabs.length ? '' : 'empty'}">
      <button class="tab-home ${home ? 'active' : ''}" data-action="go-home" aria-label="Home" title="Home"${home ? ' aria-current="page"' : ''}>${icon('home')}</button>
      <nav class="task-tabs" aria-label="Task tabs">${tabs.join('')}${(S.ui.screenTabs ?? []).map((t) => screenTab(t, o)).join('')}</nav>
      ${PHONE ? '' : `<button class="icon-btn bar-terminal" data-action="claude-terminal" aria-label="Claude Code in a terminal" title="${esc(TERMINAL_HINT)}">${icon('terminal')}</button><button class="icon-btn bar-phone" data-action="nav" data-name="phone" aria-label="Your phone and other machines" title="Your phone and other machines">${icon('phone')}</button>${window.CS.newsMenu(o)}`}
    </div>`;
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
      <button class="sc-current awake-btn ${choice ? 'picked' : ''} ${choice && !ready ? 'bad' : ''}" data-action="eff-menu" aria-haspopup="menu" title="${esc(tip)}">${icon(choice && !ready ? 'alert' : 'coffee')}${esc(label)}${icon('chevron', 'sc-caret')}</button>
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
        return `<button data-action="set-account" data-dir="${esc(x.dir)}" class="${x.current ? 'current' : ''}">${x.current ? icon('check') : '<span class="ic"></span>'}<span class="acc-row"><b>${esc(xAlias || x.email || x.label)}${x.loggedIn === false ? ' <span class="badge tone-error">signed out</span>' : ''}</b><span class="muted small">${xAlias ? `${esc(x.email || x.label)} · ` : ''}${esc(x.label)} · ${esc(tilde(x.dir))}</span></span></button>`;
      })
      .join('');
    return `<span class="menu-wrap acc-wrap">
      <button class="acc-btn ${a.loggedIn === false ? 'signed-out' : ''}" data-action="eff-menu" title="${esc(`${a.loggedIn === false ? 'Signed out — ' : ''}Claude account for agents, MCP and limits: ${alias ? `${alias}, ` : ''}${who} (${a.shownDir}) — ${a.sourceText}`)}"><b class="acc-initials" aria-hidden="true">${esc((alias || who).slice(0, 2).toUpperCase())}</b><span>${esc(alias || who)}</span>${toolsOk ? `<i class="acc-ok" title="All tools ready">${icon('check')}</i>` : ''}${icon('chevron', 'chev')}</button>
      <div class="menu acc-menu">
        <div class="menu-title">Claude account for agents, MCP servers and limits</div>
        ${window.__csHost === 'desktop' ? `<button data-action="nav" data-name="start">${icon('users')}<span class="acc-row"><b>All accounts…</b><span class="muted small">the start screen: pick, add, name or remove one</span></span></button>` : ''}
        ${rows}
        ${a.source === 'setting' ? `<button data-action="set-account" data-dir="">${icon('refresh')}<span class="acc-row"><b>Automatic</b><span class="muted small">follow ctx-man / VS Code, else ~/.claude</span></span></button>` : `<div class="menu-note muted small">${icon('info')}Now: ${esc(a.sourceText)}</div>`}
      </div>
    </span>`;
  }

  /** The account, and what is left of its limits. */
  const accountFoot = (o: Overview | null): string => `${accountSwitcher(o, Boolean(o && o.health && !o.health.checking && !healthProblem(o.health)))}${limitsPanel(o && o.limits)}`;

  /** The account's 5-hour and weekly windows in the rail's last line; when each resets is on hover. */
  function limitsPanel(l: StoredLimits | null) {
    if (!l) return '';
    const when = l.at ? ago(new Date(l.at).toISOString()) : '';
    const from = `${l.source === 'statusline' ? 'From your Claude Code status line' : 'Reported to the agents'}, ${when}`;
    const win = ({ name, unit, w }: LimitArgs) => {
      if (!w) return '';
      const resets = w.reset ? ' (window reset)' : w.resetsAt ? `, resets in ${resetIn(w.resetsAt)}` : '';
      return `<span class="lim" title="${esc(`${name} limit: ${w.pct}% used${resets}\n${from}`)}">${meter(w.pct)}<span class="lim-pct ${level(w.pct)}">${w.pct}% ${unit}</span></span>`;
    };
    return `<div class="limits">${win({ name: '5-hour session', unit: '5h', w: l.fiveHour })}${win({ name: 'Weekly', unit: 'wk', w: l.sevenDay })}</div>`;
  }

  interface LimitArgs {
    name: string;
    unit: string;
    w: LimitWindow | undefined;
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

  /** The draft of why a request is denied: there from "Deny with a reason…" until the request is answered. */
  const whyOf = (requestId: string | undefined) => `why:${requestId}`;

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
      ${typed.has(whyOf(p.requestId)) ? `<div class="perm-why"><input class="input" placeholder="Tell the agent why, or what to do instead" aria-label="Why not" data-draft="${whyOf(p.requestId)}" data-key="${whyOf(p.requestId)}"><button class="btn sm" data-action="perm-why-send" data-id="${p.requestId}">Deny</button></div>` : ''}
    </div>`;
  }

  async function loadOverview() {
    const o = await call('overview');
    const started = startedSince(S.overview, o);
    S.overview = o;
    const look: PageLook = { colors: o.colors, themeColor: o.themeColor, buttonColor: o.buttonColor, theme: o.theme };
    wearLook(look);
    if (JSON.stringify(S.ui.look) !== JSON.stringify(look)) {
      S.ui.look = look;
      persist();
    }
    drawTheme();
    void loadPictures(o.pluginMenus);
    if (started.length) {
      S.ui.taskTabs = [...new Set([...tabIds(o), ...started])];
      persist();
    }
    renderNav();
    return o;
  }

  // ---------- shared bits ----------

  // Pipeline editor chips, shared by a task's pipeline and a scenario's agents in the composer. Each editor on
  // screen registers `{ names(), from(), save(names) }` under the id its row carries in `data-pipe`.
  const pipeEditors: Record<string, PipeEditor | undefined> = {};
  let pipeDrag: { id: string; name: string } | null = null;
  const outputLabel = (o: string) => (OUTPUT_INFO[o] || { label: o }).label;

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
    else if (S.route.name === 'scenario-diagram' && S.route.view) void go({ name: 'scenarios' });
    else if (S.route.name === 'home') {
      drawDraft();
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

  // The rail's edge: dragged to a width, set by the arrow keys when focused, reset by a double-click.
  const gripOf = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('.rail-grip') : null);
  const railNow = () => $('#rail')!.getBoundingClientRect().width;
  document.addEventListener('pointerdown', (e) => {
    const grip = gripOf(e);
    if (!grip || e.button !== 0) return;
    e.preventDefault();
    // What is under the pointer stays the edge, wherever on it the press was; over a plugin's frame too.
    const from = railNow() - e.clientX;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('dragging');
    const move = (m: PointerEvent) => setRailWidth(from + m.clientX);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', () => {
      grip.removeEventListener('pointermove', move);
      grip.classList.remove('dragging');
      persist();
    }, { once: true });
  });
  document.addEventListener('dblclick', (e) => {
    if (!gripOf(e)) return;
    setRailWidth();
    persist();
  });
  document.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0;
    if (!step || !gripOf(e)) return;
    e.preventDefault();
    setRailWidth(railNow() + step);
    persist();
  });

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

  function statusBadge(st: Pick<Status, 'key' | 'tone' | 'label'>, live: Live | null | undefined) {
    const spin = st.key === 'running' ? '<span class="pulse"></span>' : '';
    return `<span class="badge tone-${st.tone}">${spin}${esc(live && live.text && st.key === 'running' ? live.text : st.label)}</span>`;
  }

  /** A task's steps as a row of marks; one agent at work in several repos at once has its marks over one another. */
  function miniSteps(mini: { kind: string; agent: string | undefined; repo: string | undefined; label: string | undefined; status: string }[]) {
    const dot = (m: (typeof mini)[number]) => `<span class="dot s-${m.status} ${m.kind === 'human' ? 'human' : ''}" title="${esc(`${stepName(m)} · ${m.status}`)}"></span>`;
    const lanes: (typeof mini)[] = [];
    for (const m of mini) {
      const lane = lanes.at(-1);
      if (m.repo && lane && lane.length < 3 && lane[0]!.agent === m.agent && lane.every((x) => x.repo && x.repo !== m.repo)) lane.push(m);
      else lanes.push([m]);
    }
    return `<div class="mini">${lanes.map((l) => (l.length > 1 ? `<span class="at-once">${l.map(dot).join('')}</span>` : dot(l[0]!))).join('')}</div>`;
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
    if (!h.gh.ok && !h.glab.ok) return { text: 'GitHub CLI is not ready', section: 'mcp' };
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

  // ---------- home ----------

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

  /** `2 critical · 1 high · …`, skipping zeros. */
  function sevCounts(counts: Record<string, number>) {
    return `<span class="sev-counts">${['critical', 'high', 'medium', 'low'].filter((s) => counts[s]).map((s) => `<span class="sev-n sev-${s}" title="${counts[s]} ${s}">${counts[s]} ${s}</span>`).join('')}</span>`;
  }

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
      if (S.route.name === 'newtask') return $('#composer-text')?.focus();
      void go({ name: 'newtask' });
    },
    'open-task': (el, e) => {
      const inner = e.target instanceof Element ? e.target.closest('a, button') : null;
      if (inner && inner !== el) return;
      setNavOpen(false);
      // ⌘-click (Ctrl elsewhere) opens it in a tab, as a browser opens a link: in every host, menu or not.
      const inTab = e instanceof MouseEvent && (e.metaKey || e.ctrlKey);
      go({ name: 'task', taskId: el.dataset.id, ...(inTab && { tab: true }) });
    },
    'open-in-tab': (el) => void go({ name: 'task', taskId: el.dataset.id, tab: true }),
    'close-tab': (el) => closeTab(el.dataset.id ?? ''),
    'open-screen': (el) => {
      const tab = S.ui.screenTabs?.find((t) => t.key === el.dataset.key);
      if (tab) void go(tab.route);
    },
    'close-screen': (el) => closeScreen(el.dataset.key ?? ''),
    'draft-awake': (el) => {
      closeMenus();
      S.draft.awake = awakePick(el.dataset.minutes);
      persist();
      drawDraft();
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
      else drawDraft();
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
    'tree-return': async (el) => {
      closeMenus();
      const r = await attempt('offerTask', { taskId: el.dataset.id || '' });
      if (r) toast(`Stopped here: it goes on at ${r.to} as soon as Claudestrator there reaches this machine`, 'ok');
      refreshSoon();
    },
    'tree-delete': async (el) => {
      closeMenus();
      const taskId = el.dataset.id || '';
      const r = await attempt('deleteTask', { taskId });
      if (!r || !r.deleted) return;
      toast(`Deleted ${taskId}`, 'ok');
      if (S.route.name === 'task' && S.route.taskId === taskId) go({ name: 'home' });
      else refreshSoon();
    },
    'open-url': (el) => call('openExternal', { url: el.dataset.url }),
    'plugin-page': (el) => go({ name: 'plugin-page', plugin: el.dataset.file ?? '', page: el.dataset.page ?? '', ...(el.dataset.id && { item: el.dataset.id }) }),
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
    'pick-workspace': async () => {
      closeMenus();
      const dir = await attempt('pickWorkspace');
      if (!dir) return;
      toast(`${window.__csHost === 'desktop' ? 'Claudestrator directory' : 'Workspace'}: ${dir}`, 'ok');
      await loadOverview();
      current?.load?.();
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
      drawDraft();
      // One agent's menu stays open: its model is picked there too.
      if (name !== '*') $(`.nt-agent .menu-wrap[data-agent="${CSS.escape(name)}"]`)?.classList.add('open');
      views.home.preview();
    },
    // The menu stays open, to tick more.
    'toggle-repo': (el) => {
      pickRepo(el.dataset.name);
      $('.repos-select')?.classList.add('open');
    },
    attach: () => $('#attach-input')?.click(),
    detach: (el) => {
      views.home.files.splice(Number(el.dataset.i), 1);
      views.home.renderFiles();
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
    // A scenario picked in the list, shown as you left the last one: its diagram or its agents as chips.
    'sc-open': async (el) => {
      S.ui.scEdit = el.dataset.id;
      S.ui.scDraft = null;
      S.ui.scVersions = false;
      await go({ name: 'scenarios' });
    },
    'sc-edit': async (el) => {
      closeMenus();
      S.ui.scEdit = el.dataset.id;
      S.ui.scForm = 'list';
      S.ui.scDraft = null;
      S.ui.scVersions = false;
      await go({ name: 'scenarios' });
    },
    // From a scenario's card to the composer, with that scenario picked.
    'sc-use': (el) => {
      void go({ name: 'newtask', scenario: el.dataset.id });
    },
    'set-scenario': (el) => {
      closeMenus();
      S.draft.scenario = el.dataset.id;
      persist();
      drawDraft();
      views.home.preview();
    },
    // Groups and instructions, picked and written in the composer.
    'set-group': (el) => {
      closeMenus();
      pickGroup(el.dataset.id, groupTicks(S.draft.group));
      drawDraft();
    },
    'extra-new': (el) => {
      closeMenus();
      S.ui.extraEdit = { kind: el.dataset.kind === 'group' ? 'group' : 'instruction', type: 'epic', label: '', jira: '', text: '', defaults: [], baseBranch: '', oneBranch: false };
      persist();
      drawDraft();
      $('[data-key="extra-label"]')?.focus();
    },
    'extra-edit': (el) => {
      closeMenus();
      const c = okConfig();
      const id = el.dataset.id;
      const g = el.dataset.kind === 'group' && c ? c.groups.find((x) => x.id === id) : undefined;
      const x = el.dataset.kind === 'instruction' && c ? c.instructions.find((y) => y.id === id) : undefined;
      if (g) S.ui.extraEdit = { kind: 'group', id, type: g.type, label: g.label, jira: g.jira ?? '', text: g.instructions ?? '', defaults: g.defaultInstructions ?? [], baseBranch: g.baseBranch ?? '', oneBranch: g.oneBranch ?? false };
      else if (x) S.ui.extraEdit = { kind: 'instruction', id, type: 'epic', label: x.label, jira: '', text: x.text, defaults: [], baseBranch: '', oneBranch: false };
      else return;
      persist();
      drawDraft();
      $('[data-key="extra-label"]')?.focus();
    },
    'extra-default': (el) => {
      const e = S.ui.extraEdit;
      if (!e) return;
      const id = el.dataset.id;
      S.ui.extraEdit = { ...e, defaults: e.defaults.includes(id) ? e.defaults.filter((x) => x !== id) : [...e.defaults, id] };
      persist();
      drawDraft();
    },
    'extra-cancel': () => {
      S.ui.extraEdit = null;
      persist();
      drawDraft();
    },
    // A saved one is picked for the task being written.
    'extra-save': async () => {
      const e = S.ui.extraEdit;
      if (!e) return;
      const r = e.kind === 'group' ? await attempt('saveGroup', { id: e.id, type: e.type, label: e.label, jira: e.jira || undefined, instructions: e.text, defaultInstructions: e.defaults, baseBranch: e.baseBranch || undefined, oneBranch: e.oneBranch }) : await attempt('saveInstruction', { id: e.id, label: e.label, text: e.text });
      if (!r) return;
      // What the draft's group ticked before the save: a saved group is picked with what it ticks now.
      const before = groupTicks(S.draft.group);
      S.ui.extraEdit = null;
      await loadOverview();
      if (e.kind === 'group') pickGroup(r.id, before);
      else if (!S.draft.instructions.includes(r.id)) S.draft.instructions = [...S.draft.instructions, r.id];
      persist();
      drawDraft();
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
      drawDraft();
      toast('Deleted', 'ok');
    },
    // A new scenario starts as a draft on the Scenarios page, its name ready to type over; its first agent saves it.
    'sc-new': async () => {
      closeMenus();
      const labels = new Set(((okConfig()?.custom) || []).map((x) => x.label.toLowerCase()));
      let label = 'New scenario';
      for (let n = 2; labels.has(label.toLowerCase()); n++) label = `New scenario ${n}`;
      S.ui.scDraft = { label, description: '' };
      S.ui.scVersions = false;
      await go({ name: 'scenarios' });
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
      S.ui.scEdit = el.dataset.id;
      S.ui.scForm = 'diagram';
      S.ui.scDraft = null;
      S.ui.scVersions = false;
      await go({ name: 'scenario-diagram', scenario: el.dataset.id || '', view: true });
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
    'sc-draft-cancel': async () => {
      S.ui.scDraft = null;
      await go({ name: 'scenarios' });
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
        drawDraft();
        views.home.preview();
      }
      const parts = [r.agents.length ? plural(r.agents.length, 'agent') : '', r.pipeline ? 'the pipeline' : '', r.scenarios.length ? plural(r.scenarios.length, 'scenario') : ''].filter(Boolean);
      const left = r.skipped.length ? `; left out: ${r.skipped.map((x) => x.id).join(', ')}` : '';
      toast(`Restored ${parts.join(', ')}${left}`, r.skipped.length ? 'warn' : 'ok');
    },
    'sc-versions': async () => {
      closeMenus();
      S.ui.scVersions = !S.ui.scVersions;
      S.ui.scDraft = null;
      await go({ name: 'scenarios' });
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
    /** Setup takes the rail; a narrow panel, whose rail is a sheet over the page, keeps it open to pick a section. */
    'open-setup': () => {
      void go({ name: SETUP[0]!.name });
      if (isNarrow()) setNavOpen(true);
    },
    'leave-setup': () => {
      void go(beforeSetup);
      if (isNarrow()) setNavOpen(true);
    },
    'tree-search': () => {
      S.ui.treeSearch = !S.ui.treeSearch;
      if (!S.ui.treeSearch) S.ui.treeFilter = '';
      persist();
      renderNav();
      $<HTMLInputElement>('#tree-filter')?.focus();
    },
    'tree-section': (el) => {
      const key = el.dataset.key ?? '';
      S.ui.treeOpen = { ...S.ui.treeOpen, [key]: el.getAttribute('aria-expanded') !== 'true' };
      persist();
      renderNav();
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
    'machine-take': async (el) => {
      const taskId = el.dataset.task!;
      const r = await attempt('machineTake', { machine: el.dataset.machine!, taskId });
      if (r) toast(r.goesOn ? `${taskId} is here and goes on` : `${taskId} is here, stopped`, 'ok');
      refreshSoon();
    },
    'see-finished': () => {
      S.ui.tasksShow = 'done';
      void go({ name: 'tasks' });
    },
    perm: async (el) => {
      await attempt('permission', { requestId: el.dataset.id, allow: el.dataset.allow === '1' });
      refreshSoon();
    },
    'perm-why': (el) => {
      const why = whyOf(el.dataset.id);
      if (!typed.has(why)) typed.set(why, '');
      // The task's own screen draws its requests itself.
      if (el.closest('.task-page')) views.task.render();
      else renderGlobalPermissions();
      $(`[data-draft="${CSS.escape(why)}"]`)?.focus();
    },
    'perm-why-send': async (el) => {
      const why = whyOf(el.dataset.id);
      const message = typed.get(why)?.trim() || undefined;
      // Not sent (the phone lost its tunnel): the reason stays for another try.
      if ((await attempt('permission', { requestId: el.dataset.id, allow: false, message })) !== undefined) typed.delete(why);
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
    'setup-app': (el) => views.setup.toggleApp(el.dataset.name ?? ''),
    'setup-skip': () => {
      S.ui.setupSkipped = true;
      persist();
      return go({ name: 'home' });
    },
    'app-add': async (el) => {
      if (!(await window.CS.installPlugin('catalog', el.dataset.name ?? ''))) return;
      views.home.apps = null;
      current?.refresh?.();
    },
    idea: (el) => {
      S.draft.scenario = el.dataset.id;
      persist();
      drawDraft();
      $('#composer-text')?.focus();
    },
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
    'attach-picked': async (el) => {
      const picked = [...((el as unknown as HTMLInputElement).files ?? [])];
      el.value = '';
      await views.home.attach(picked);
    },
    // The phone: another folder open in Claudestrator on the computer (the page signs in to it).
    'draft-awake-hours': (el) => {
      const choice = awakeHours(el.value);
      if (!choice) return;
      S.draft.awake = choice;
      persist();
      closeMenus();
      drawDraft();
    },
    'extra-type': (el) => {
      if (S.ui.extraEdit) S.ui.extraEdit = { ...S.ui.extraEdit, type: asGroupType(el.value) };
      persist();
    },
    'extra-one-branch': (el) => {
      if (S.ui.extraEdit) S.ui.extraEdit = { ...S.ui.extraEdit, oneBranch: el.checked };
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
      const title = $('.sc-draft h2');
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
    // A link has no href of its own (nothing navigates the page itself): Enter on a focused one does what a click does.
    if (e.key === 'Enter' && t && t.matches('a[data-href], a[data-action]')) {
      e.preventDefault();
      t.click();
      return;
    }
    if (e.key === 'Escape' && $('.shell.nav-open')) {
      setNavOpen(false);
      $<HTMLElement>('.topbar [data-action="toggle-nav"]')?.focus();
      return;
    }
    // An agent's settings that slid over the list close on Esc.
    if (e.key === 'Escape' && $('.split-side.open .side-x')?.checkVisibility() && !$('.menu-wrap.open') && !(t && t.matches('input, textarea, select'))) {
      $<HTMLElement>('.split-side.open .side-x')!.click();
      return;
    }
    if (e.key === 'Escape' && S.route.name === 'scenarios' && (S.ui.scVersions || S.ui.scDraft) && !$('.menu-wrap.open') && !(t && t.matches('input, textarea, select'))) {
      S.ui.scVersions = false;
      S.ui.scDraft = null;
      void go({ name: 'scenarios' });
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
  /** Files pasted or dropped on a screen with a composer go with the task. */
  const composing = () => S.route.name === 'home' || S.route.name === 'newtask';
  document.addEventListener('paste', (e) => {
    const files = e.clipboardData?.files;
    if (!composing() || !files?.length) return;
    e.preventDefault();
    void views.home.attach(files);
  });
  document.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    // Any other screen takes none: the browser of a host that lets it would open the file in the page's place.
    if (!composing()) e.dataTransfer.dropEffect = 'none';
  });
  document.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (!composing() || !files?.length) return;
    e.preventDefault();
    void views.home.attach(files);
  });
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    const f = t as FieldEl;
    if (t.dataset.draft) typed.set(t.dataset.draft, f.value);
    if (t.id === 'composer-text') {
      S.draft.text = f.value;
      // Emptied, it is another task's text now.
      if (!f.value.trim()) S.draft.closes = '';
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
    if (t.dataset.draft) {
      if (drawing) return;
      // Saved from here on: a field without a `data-change` waits for its form's Save.
      if (t.dataset.change) typed.delete(t.dataset.draft);
    }
    const key = t.dataset.change;
    const fn = key && (changes[key] || (current && current.changes && current.changes[key]));
    if (fn) fn(f, e);
  });

  // A field drawn anew while you typed in it has not changed for the browser, which tells of no change when you leave it.
  document.addEventListener('focusout', (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && !drawing && t.dataset.change && t.dataset.draft && typed.has(t.dataset.draft)) t.dispatchEvent(new Event('change', { bubbles: true }));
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

  /**
   * A message the host posted, narrowed from what arrived; null for anything else. The host posts from outside the
   * page (VS Code from a window of its webview's that is not always the page's parent) or, in JCEF, the desktop app
   * and the phone, dispatches it with no source. A window inside the page, a plugin's page in its frame or a frame of
   * that, is not heard here: it has its own channel (`plugin-page`).
   */
  function fromHost(source: unknown, data: unknown): HostMessage | null {
    if (source !== null && insidePage(source)) return null;
    if (typeof data !== 'object' || data === null) return null;
    const m = data as Record<string, unknown>;
    const str = (k: string): boolean => typeof m[k] === 'string';
    const obj = (k: string): boolean => typeof m[k] === 'object' && m[k] !== null;
    const fits: Record<string, () => boolean> = {
      res: () => typeof m.id === 'number' && typeof m.ok === 'boolean' && (m.ok === true || str('error')),
      navigate: () => obj('route') && typeof (m.route as Record<string, unknown>).name === 'string',
      changed: () => true,
      config: () => true,
      toast: () => str('kind') && str('text') && (m.taskId === undefined || str('taskId')),
      permission: () => obj('request'),
      permissionDone: () => str('requestId'),
      sound: () => str('kind'),
      output: () => str('taskId') && str('key') && obj('item'),
      live: () => str('taskId') && (m.live === null || obj('live')),
    };
    const type = m.type;
    return typeof type === 'string' && Object.hasOwn(fits, type) && fits[type]!() ? (data as HostMessage) : null;
  }
  /** Whether a window is the page's own or one framed in it, at any depth: its parents lead to this window. */
  function insidePage(source: unknown): boolean {
    try {
      let w = source as Window;
      for (let depth = 0; depth < 32; depth++) {
        if (w === window) return true;
        const up = w.parent;
        if (!up || up === w) return false;
        w = up;
      }
      return true;
    } catch {
      // A window whose parent cannot even be asked is no one's we know: not heard.
      return true;
    }
  }
  // (end of fromHost)

  /** Whether the page asked the host where to start and went there; a screen sent before that waits in `early`. */
  let booted = false;
  let early: Route | null = null;

  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    const msg = fromHost(event.source, event.data);
    if (!msg) return;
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
        if (msg.type === 'permissionDone') typed.delete(whyOf(msg.requestId));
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

  window.CS = { LOOK, PALETTE_BUTTONS, hexOf, setColors, setButtons, closeTab, vscode, LOGO, PHONE, phoneMay, drawable, dropTyped, accountKey, call, attempt, save, errorsHtml, toast, icon, esc, md, $, $$, ago, clock, dur, tilde, money, fmtTokens, resetIn, meter, level, EFFORT_LABEL, EFFORT_HINT, ALL_EFFORTS, effortTag, size, plural, warnTip, stepName, OUTPUT_INFO, SCENARIO_INFO, scInfo, modelChoices, scenarioChip, groupChip, sevCounts, loopLimits, agentColor, agentAv, OUTPUT_ICON, S, views, pipeRowHtml, libraryMove, pipeEditors, pipeDragging: (id?: string) => pipeDrag !== null && (id === undefined || pipeDrag.id === id), go, patch, debounce, persist, statusBadge, miniSteps, sourceChip, outlineHtml, permissionCard, servicesWaitHtml, loadOverview, machineTasks: () => '', installPlugin: async () => false, pluginIcon: () => '', menuMark, newsBadge, accountFoot, drawPhone: () => {}, newsMenu: () => '', SETUP, SECTION_LOOK, taskActions, taskMenu, autosize, shake, refreshSoon, awakeMenu, awakePick, awakeHours, closeMenus, drawDraft, pickRepo, dropScreen, emptyDraft, actions, changes, inputs,
    EFFORT_LEVELS, GROUP_TYPES, okConfig, statusMark, newDot, homeHealth, scRefresh,
    onScreen: (v: View) => current === v,
    // Called by the last script to load (config.js) once every view is registered.
    boot: async () => {
      renderShell();
      new MutationObserver(drawTheme).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-kind'] });
      systemDark.addEventListener('change', drawTheme);
      const boot = await call('boot');
      booted = true;
      go(early || boot.route || S.route || { name: 'home' });
    },
  };
})();
