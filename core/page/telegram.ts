// The dashboard on the phone, inside Telegram (a Mini App): what the page was written for (`acquireVsCodeApi()`, the
// editor's theme variables, its body class), answered by the page server on the computer (core/src/remote/server.ts)
// through a tunnel. Runs first in <body>, after Telegram's script and before the page's own. It signs in with what
// Telegram signed (`initData`); until the server lets it in, the page's requests wait.
(() => {
  window.__csHost = 'telegram';
  const tg = window.Telegram?.WebApp;
  const STATE_KEY = 'claudestrator.state';

  // ---------- the theme: Telegram's colours under the names the page reads (core/page/app.css) ----------

  function theme(): void {
    const p = tg ? tg.themeParams : {};
    const dark = tg ? tg.colorScheme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    const c = (key: string, fallback: string): string => p[key] || fallback;
    const bg = c('bg_color', dark ? '#17212b' : '#ffffff');
    const text = c('text_color', dark ? '#f5f5f5' : '#000000');
    const hint = c('hint_color', dark ? '#708499' : '#999999');
    const secondary = c('secondary_bg_color', dark ? '#232e3c' : '#f1f1f1');
    const section = c('section_bg_color', secondary);
    const border = c('section_separator_color', dark ? '#2f3b48' : '#e0e0e0');
    const button = c('button_color', dark ? '#5288c1' : '#2481cc');
    const danger = c('destructive_text_color', '#ec3942');
    const vars: Record<string, string> = {
      'font-family': '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif',
      'font-size': '14px',
      'editor-font-family': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      foreground: text,
      descriptionForeground: hint,
      'editor-background': bg,
      'sideBar-background': secondary,
      'editorWidget-background': section,
      'panel-border': border,
      'list-hoverBackground': secondary,
      focusBorder: button,
      'textLink-foreground': c('link_color', button),
      'button-background': button,
      'button-foreground': c('button_text_color', '#ffffff'),
      'button-hoverBackground': button,
      'button-secondaryBackground': secondary,
      'button-secondaryForeground': text,
      'button-secondaryHoverBackground': secondary,
      'input-background': secondary,
      'input-foreground': text,
      'input-border': border,
      'textCodeBlock-background': secondary,
      'menu-background': section,
      'menu-foreground': text,
      'menu-selectionBackground': secondary,
      'menu-selectionForeground': text,
      'notifications-background': section,
      'notifications-foreground': text,
      errorForeground: danger,
      'charts-red': danger,
      'charts-blue': '#3794ff',
      'charts-green': '#4caf50',
      'charts-yellow': '#d6a20b',
      'charts-purple': '#9c6ade',
      'charts-orange': '#e07b39',
      'testing-iconPassed': '#4caf50',
      'editorWarning-foreground': '#d6a20b',
    };
    const root = document.documentElement.style;
    for (const [name, value] of Object.entries(vars)) root.setProperty(`--vscode-${name}`, value);
    document.body.classList.remove('vscode-dark', 'vscode-light');
    document.body.classList.add(dark ? 'vscode-dark' : 'vscode-light', 'cs-phone');
    tg?.setBackgroundColor?.(bg);
    tg?.setHeaderColor?.(bg);
  }

  theme();
  if (tg) {
    tg.onEvent('themeChanged', theme);
    tg.ready();
    tg.expand();
    // Scrolling a long transcript up must not close the app.
    tg.disableVerticalSwipes?.();
  }

  // ---------- the session ----------

  /** Says why the page cannot be shown: the page's own scripts never get an answer, so this stays. */
  function cannot(text: string): void {
    const app = document.getElementById('app');
    if (app) app.innerHTML = `<div class="empty" style="padding: 32px 20px; text-align: center">${window.escapeHtml ? window.escapeHtml(text) : text.replace(/[<>&]/g, '')}</div>`;
  }

  /** ngrok's free plan answers a browser with its warning page unless a request says to skip it; others ignore it. */
  const HEADERS = { 'content-type': 'application/json', 'ngrok-skip-browser-warning': '1' };

  /** The page's messages to the server, held until it has a session. */
  const waiting: unknown[] = [];
  let session: string | null = null;

  const answer = (id: number, error?: string): void => void window.dispatchEvent(new MessageEvent('message', { data: error ? { type: 'res', id, ok: false, error } : { type: 'res', id, ok: true, data: null } }));

  /** What the phone does itself: a link opens in its browser, a copy goes to its clipboard. True when it was one. */
  function here(message: unknown): boolean {
    if (typeof message !== 'object' || message === null) return false;
    const m = message as { type?: unknown; id?: unknown; method?: unknown; params?: { url?: unknown; text?: unknown } };
    if (m.type !== 'req' || typeof m.id !== 'number') return false;
    const id = m.id;
    if (m.method === 'openExternal' && typeof m.params?.url === 'string' && /^https?:\/\//.test(m.params.url)) {
      if (tg) tg.openLink(m.params.url);
      else window.open(m.params.url, '_blank', 'noopener');
      answer(id);
      return true;
    }
    if (m.method === 'copy' && typeof m.params?.text === 'string') {
      navigator.clipboard.writeText(m.params.text).then(() => answer(id), () => answer(id, 'The phone did not let the page copy it'));
      return true;
    }
    return false;
  }

  const send = (message: unknown): void => {
    if (here(message)) return;
    if (!session) return void waiting.push(message);
    void fetch('/rpc', { method: 'POST', headers: { ...HEADERS, 'x-cs-session': session }, body: JSON.stringify(message) }).then((res) => {
      // The session ended (12 hours, or the computer's Claudestrator restarted): a new one, from the start.
      if (res.status === 401) location.reload();
    });
  };

  function listen(token: string): void {
    const events = new EventSource(`/events?s=${encodeURIComponent(token)}`);
    events.onmessage = (e: MessageEvent<string>) => window.dispatchEvent(new MessageEvent('message', { data: JSON.parse(e.data) as unknown }));
    // A dropped stream reconnects by itself; one the server refused (the session is gone) does not.
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) location.reload();
    };
  }

  async function signIn(): Promise<void> {
    if (!tg || !tg.initData) return cannot('Open this from your Claudestrator bot in Telegram: its menu button, or /open.');
    const query = new URLSearchParams(location.search);
    const task = query.get('task') || tg.initDataUnsafe.start_param || '';
    const workspace = query.get('ws') || '';
    let res: Response;
    try {
      res = await fetch('/auth', { method: 'POST', headers: HEADERS, body: JSON.stringify({ initData: tg.initData, ...(task && { task }), ...(workspace && { workspace }) }) });
    } catch {
      return cannot('Claudestrator on your computer is not reachable. Is it running, and the computer awake?');
    }
    const body = (await res.json().catch(() => null)) as { token?: unknown; error?: unknown; workspace?: unknown; workspaces?: unknown } | null;
    if (!res.ok || !body || typeof body.token !== 'string') return cannot(body && typeof body.error === 'string' ? body.error : 'Claudestrator did not let this page in.');
    session = body.token;
    // The folders open on the computer: the page offers to switch between them.
    const list = Array.isArray(body.workspaces) ? body.workspaces.filter((w): w is { id: string; name: string } => typeof w === 'object' && w !== null && typeof (w as { id?: unknown }).id === 'string' && typeof (w as { name?: unknown }).name === 'string') : [];
    if (typeof body.workspace === 'string') window.__csWorkspaces = { current: body.workspace, list: list.map((w) => ({ id: w.id, name: w.name })) };
    listen(session);
    for (const message of waiting.splice(0)) send(message);
  }

  (window as unknown as { acquireVsCodeApi: typeof acquireVsCodeApi }).acquireVsCodeApi = () => ({
    postMessage: send,
    getState: () => {
      try {
        const s = sessionStorage.getItem(STATE_KEY);
        return s ? (JSON.parse(s) as PersistedState) : undefined;
      } catch {
        return undefined;
      }
    },
    setState: (state: PersistedState) => {
      try {
        sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
      } catch {
        // a full or blocked storage: the state is not kept across a reload
      }
    },
  });

  // Another folder: the page of it, signed in anew. The hash is Telegram's launch data: it stays.
  window.__csSwitchWorkspace = (id: string) => location.replace(`/?${new URLSearchParams({ ws: id }).toString()}${location.hash}`);

  void signIn();
})();
