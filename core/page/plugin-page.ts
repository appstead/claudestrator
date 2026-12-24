// A plugin's page: served by the plugin's own backend, shown in a frame under a header the dashboard draws for every
// plugin alike (its picture, its pages as tabs, the controls the page names). The frame is told the dashboard's theme,
// may ask to open a link outside, a task or another of its pages, says what is still to set up, and passes on the
// shortcuts pressed in it. Registers `views['plugin-page']` on
// window.CS (app.js).

(function () {
  const { call, icon, esc, $, views, patch, S, go, save, loadOverview, menuMark } = window.CS;

  /**
   * The tokens a plugin's page is told, so that it looks like the dashboard: sent as it loads and again when the
   * editor's theme or the dashboard's colours change, with the theme's kind.
   */
  const THEME_TOKENS = ['bg-app', 'bg-surface', 'bg-raised', 'bg-hover', 'bg-selected', 'code-bg', 'text-primary', 'text-secondary', 'text-tertiary', 'text-link', 'text-on-accent', 'border-default', 'border-strong', 'border-focus', 'accent-default', 'accent-hover', 'button-secondary-bg', 'button-secondary-fg', 'button-secondary-hover', 'input-bg', 'input-fg', 'input-border', 'menu-bg', 'menu-fg', 'menu-selected-bg', 'menu-selected-fg', 'you', 'you-on', 'hue-run', 'hue-ok', 'hue-warn', 'hue-err', 'hue-blue', 'hue-green', 'hue-purple', 'hue-pink', 'hue-orange'];

  /**
   * A token's colour as every plugin's page takes one: a hex or rgb(a). A mix (`color-mix(…)`) is worked out here, by
   * the browser, which gives it as `color(srgb …)`.
   */
  function plainColour(token: string): string {
    const value = getComputedStyle(document.body).getPropertyValue(token).trim();
    if (!value || value.startsWith('#')) return value;
    const probe = document.createElement('i');
    probe.style.color = value;
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    const [r, g, b, a = 1] = /^color\(srgb /.test(colour) ? (colour.slice(11).match(/[\d.e-]+/g) ?? []).map(Number) : [];
    if (r === undefined || g === undefined || b === undefined) return colour;
    return `rgba(${[r, g, b].map((v) => Math.round(v * 255)).join(', ')}, ${a})`;
  }

  function pluginTheme(): { kind: 'dark' | 'light' | 'high-contrast'; tokens: Record<string, string> } {
    const b = document.body.classList;
    const kind = b.contains('vscode-high-contrast') || b.contains('vscode-high-contrast-light') ? 'high-contrast' : b.contains('vscode-light') ? 'light' : 'dark';
    return { kind, tokens: Object.fromEntries(THEME_TOKENS.map((t) => [t, plainColour(`--cs-${t}`)])) };
  }

  /** What a plugin's page may ask of the dashboard, read from its message: open a link outside, a task, or a page of its own. */
  function pluginAsk(data: unknown): { url: string } | { taskId: string } | { page: string } | null {
    if (data === null || typeof data !== 'object') return null;
    const { type, url, taskId, page } = data as { type?: unknown; url?: unknown; taskId?: unknown; page?: unknown };
    if (type === 'claudestrator:open-url' && typeof url === 'string' && /^https?:\/\//i.test(url)) return { url };
    if (type === 'claudestrator:open-task' && typeof taskId === 'string' && /^[\w.-]{1,200}$/.test(taskId)) return { taskId };
    if (type === 'claudestrator:open-page' && typeof page === 'string') return { page };
    return null;
  }

  // ---------- the header's controls, and what is left to set up: said by the page as data, drawn here ----------

  interface BarOption {
    id: string;
    label: string;
    on: boolean;
  }
  type BarItem = { id: string; label: string; title: string; icon: string; disabled: boolean } & ({ kind: 'button'; primary: boolean; busy: boolean } | { kind: 'menu'; options: BarOption[] } | { kind: 'search'; value: string });

  interface SetupStep {
    title: string;
    text: string;
    state: 'done' | 'now' | 'later';
    action: { id: string; label: string } | null;
  }
  interface AppSetup {
    title: string;
    text: string;
    steps: SetupStep[];
    /** Other ways, under the steps. */
    actions: { id: string; label: string; icon: string }[];
  }

  const recordOf = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  const words = (v: unknown, most = 200): string => (typeof v === 'string' ? v.slice(0, most) : '');
  const listOf = (v: unknown, most: number): Record<string, unknown>[] => (Array.isArray(v) ? v.slice(0, most).map(recordOf) : []);
  const idOf = (v: unknown): string => (typeof v === 'string' && v.length <= 300 ? v : '');

  /** The controls a page puts at the right of the header (`claudestrator:bar`), as many as fit there. */
  function barOf(data: unknown): BarItem[] {
    return listOf(recordOf(data).items, 6).flatMap((r): BarItem[] => {
      const own = { id: idOf(r.id), label: words(r.label, 80), title: words(r.title), icon: words(r.icon, 40), disabled: r.disabled === true };
      if (!own.id || (!own.label && !own.title)) return [];
      if (r.kind === 'button') return [{ ...own, kind: 'button', primary: r.primary === true, busy: r.busy === true }];
      if (r.kind === 'search') return [{ ...own, kind: 'search', value: words(r.value) }];
      if (r.kind === 'menu') return [{ ...own, kind: 'menu', options: listOf(r.options, 200).map((o) => ({ id: idOf(o.id), label: words(o.label), on: o.on === true })).filter((o) => o.label) }];
      return [];
    });
  }

  /** What a page says is left before it works (`claudestrator:setup`); null once nothing is. */
  function setupOf(data: unknown): AppSetup | null {
    const r = recordOf(recordOf(data).setup);
    const title = words(r.title);
    if (!title) return null;
    const steps = listOf(r.steps, 8).map((s): SetupStep => {
      const a = recordOf(s.action);
      return { title: words(s.title), text: words(s.text, 400), state: s.state === 'done' || s.state === 'now' ? s.state : 'later', action: idOf(a.id) && words(a.label, 40) ? { id: idOf(a.id), label: words(a.label, 40) } : null };
    });
    const actions = listOf(r.actions, 4).map((a) => ({ id: idOf(a.id), label: words(a.label, 60), icon: words(a.icon, 40) })).filter((a) => a.id && a.label);
    return { title, text: words(r.text, 400), steps, actions };
  }

  function barItem(b: BarItem): string {
    const tip = esc(b.title || b.label);
    const off = b.disabled ? ' disabled' : '';
    if (b.kind === 'search') return `<label class="app-search">${icon('search')}<input type="search" data-input="app-bar" data-id="${esc(b.id)}" value="${esc(b.value)}" placeholder="${esc(b.label)}" aria-label="${tip}"></label>`;
    if (b.kind === 'menu') {
      const rows = b.options.map((o) => `<button role="menuitemradio" aria-checked="${o.on}" data-action="app-bar" data-id="${esc(b.id)}" data-value="${esc(o.id)}"><span class="menu-check">${o.on ? icon('check') : ''}</span>${esc(o.label)}</button>`).join('');
      return `<span class="menu-wrap" data-key="app-${esc(b.id)}"><button class="btn ghost" data-action="toggle-menu" aria-haspopup="menu" aria-expanded="false" title="${tip}"${off}>${b.icon ? icon(b.icon) : ''}<span class="app-menu-label">${esc(b.label)}</span>${icon('chevron', 'sc-caret')}</button><div class="menu right" role="menu">${rows}</div></span>`;
    }
    const mark = b.icon ? icon(b.icon, b.busy ? 'turning' : '') : '';
    return b.label
      ? `<button class="btn ${b.primary ? 'primary' : ''}" data-action="app-bar" data-id="${esc(b.id)}" title="${tip}"${off}>${mark}${esc(b.label)}</button>`
      : `<button class="icon-btn" data-action="app-bar" data-id="${esc(b.id)}" aria-label="${tip}" title="${tip}"${off}>${mark || icon('ellipsis')}</button>`;
  }

  const menuOf = (file: string): PluginMenu | undefined => S.overview?.pluginMenus.find((m) => m.file === file);

  /** The header over a plugin's page. Without its frame (to allow, to set up) it has neither tabs nor controls. */
  function headHtml(bare: boolean): string {
    const file = S.route.plugin ?? '';
    const m = menuOf(file);
    if (!m) return '';
    const tab = (p: PluginMenu['pages'][number]): string => `<button class="tab ${p.page === S.route.page ? 'active' : ''}" data-action="plugin-page" data-file="${esc(file)}" data-page="${esc(p.page)}"${p.page === S.route.page ? ' aria-current="page"' : ''}>${esc(p.title)}</button>`;
    return `${menuMark(m)}<h1>${esc(m.title)}</h1>
      ${bare || m.pages.length < 2 ? '' : `<nav class="tabs app-pages" aria-label="${esc(`Pages of ${m.title}`)}">${m.pages.map(tab).join('')}</nav>`}
      <span class="grow"></span>
      ${bare ? '' : bar.map(barItem).join('')}
      <button class="icon-btn" data-action="app-settings" data-file="${esc(file)}" aria-label="${esc(`Settings of ${m.title}`)}" title="${esc(`Settings of ${m.title}`)}">${icon('gear')}</button>`;
  }

  /** A key pressed in a plugin's page, as the editor reads one. */
  interface PluginKey {
    key: string;
    code: string;
    keyCode: number;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    repeat: boolean;
  }

  /**
   * A shortcut pressed in a plugin's page, read from its message: the editor never sees a key pressed in a frame of
   * another origin. Only one with Ctrl, Cmd or Alt, or a function key, and not one the page's own text acts on (copy,
   * paste, cut, undo, redo, select all): typing stays the page's.
   */
  function pluginKey(data: unknown): PluginKey | null {
    if (data === null || typeof data !== 'object') return null;
    const d = data as Record<string, unknown>;
    if (d.type !== 'claudestrator:keydown' || typeof d.key !== 'string' || d.key.length > 32 || typeof d.code !== 'string' || d.code.length > 32) return null;
    const keyCode = typeof d.keyCode === 'number' && Number.isInteger(d.keyCode) && d.keyCode >= 0 && d.keyCode < 256 ? d.keyCode : 0;
    const k: PluginKey = { key: d.key, code: d.code, keyCode, ctrlKey: d.ctrlKey === true, metaKey: d.metaKey === true, altKey: d.altKey === true, shiftKey: d.shiftKey === true, repeat: d.repeat === true };
    if (!k.ctrlKey && !k.metaKey && !k.altKey && !/^F\d{1,2}$/.test(k.key)) return null;
    if ((k.ctrlKey || k.metaKey) && !k.altKey && /^[acvxyz]$/i.test(k.key)) return null;
    return k;
  }

  /**
   * The shortcut pressed again on this window, where the editor's webview listens for the keys pressed in it: its
   * keybindings act as they do on any other screen.
   */
  function pressKey(k: PluginKey): void {
    const ev = new KeyboardEvent('keydown', { key: k.key, code: k.code, ctrlKey: k.ctrlKey, metaKey: k.metaKey, altKey: k.altKey, shiftKey: k.shiftKey, repeat: k.repeat, bubbles: true, cancelable: true });
    // Not part of KeyboardEventInit everywhere, and what the editor reads a key by.
    Object.defineProperty(ev, 'keyCode', { value: k.keyCode });
    window.dispatchEvent(ev);
  }

  const STEP_ICON = { done: 'circle-check', now: 'circle-dashed', later: 'circle-dashed' };

  /** What is left before the plugin works, step by step, with its log and a way to turn it off. */
  function setupHtml(a: AppSetup, file: string): string {
    const m = menuOf(file);
    const step = (s: SetupStep): string => `<li class="s-${s.state}">${icon(STEP_ICON[s.state])}<div class="grow"><b>${esc(s.title)}</b><span class="muted small">${esc(s.text)}</span></div>${s.action ? `<button class="btn primary" data-action="app-setup" data-id="${esc(s.action.id)}">${esc(s.action.label)}</button>` : ''}</li>`;
    return `<div class="app-setup">
      <div class="app-setup-head">${m ? menuMark(m) : ''}<div><h2>${esc(a.title)}</h2><p class="muted">${esc(a.text)}</p></div></div>
      <ol>${a.steps.map(step).join('')}</ol>
      <div class="app-setup-foot">${a.actions.map((x) => `<button class="btn ghost" data-action="app-setup" data-id="${esc(x.id)}">${x.icon ? icon(x.icon) : ''}${esc(x.label)}</button>`).join('')}
        <button class="btn ghost" data-action="app-log" data-file="${esc(file)}">${icon('terminal')}Show its log</button><span class="grow"></span>
        <button class="btn ghost" data-action="app-off" data-file="${esc(file)}">Turn this app off</button></div>
      <div data-region="app-log"></div>
    </div>`;
  }

  /** Before the plugin's program may run: what it is, in full, and your yes. */
  function approveSetup(a: { plugin: string; dir: string; script: string; args: string[] }, title: string): AppSetup {
    return {
      title: `${title} needs one more step`,
      text: 'Its pages are served by a program of its own. Allow it once, and they show here.',
      steps: [
        { title: 'The plugin is installed', text: `${a.plugin}, in ${a.dir}`, state: 'done', action: null },
        { title: 'Let it run its program', text: `${[a.script, ...a.args].join(' ')}, with the editor's Node, as you: it can do what you can on this machine. Allow it only for a plugin you trust. You are asked again when the program changes.`, state: 'now', action: { id: 'allow', label: 'Allow and open' } },
      ],
      actions: [],
    };
  }

  /** What the page on screen put in the header. */
  let bar: BarItem[] = [];
  /** What it said is left to set up; the frame waits behind it. */
  let setup: AppSetup | null = null;

  /** The frame, its origin, and what listens to it while the page is on screen. */
  let pluginFrame: { el: HTMLIFrameElement; origin: string; stop: () => void } | null = null;
  const tell = (m: Record<string, unknown>): void => void (pluginFrame && pluginFrame.el.contentWindow?.postMessage(m, pluginFrame.origin));

  function draw(file: string): void {
    patch('app-head', headHtml(!pluginFrame || setup !== null));
    patch('app-setup', setup ? setupHtml(setup, file) : '');
    pluginFrame?.el.classList.toggle('hidden', setup !== null);
  }

  views['plugin-page'] = {
    async enter(route) {
      const file = route.plugin ?? '';
      const page = route.page ?? '';
      bar = [];
      setup = null;
      $('#view')!.innerHTML = `<div class="plugin-page"><header class="app-head" data-region="app-head"></header><div class="app-body" data-region="app-setup"></div><div class="app-frame" data-region="plugin-page"><div class="loading"><div class="spinner"></div></div></div></div>`;
      draw(file);
      const menu = menuOf(file);
      let r: PluginPageOpen;
      try {
        r = await call('pluginPage', { file, page, ...(route.item && { item: route.item }) });
      } catch (e) {
        if (S.route !== route) return;
        patch('plugin-page', '');
        setup = { title: `${menu?.title ?? 'The plugin'} did not start`, text: e instanceof Error ? e.message : String(e), steps: [], actions: [{ id: 'again', label: 'Try again', icon: 'refresh' }] };
        return draw(file);
      }
      // Left for another screen while its backend started.
      if (S.route !== route) return;
      if ('approve' in r) {
        patch('plugin-page', '');
        setup = approveSetup(r.approve, menu?.title ?? r.approve.plugin);
        return draw(file);
      }
      const link = menu && menu.pages.find((p) => p.page === page);
      const origin = new URL(r.url).origin;
      patch('plugin-page', `<iframe class="plugin-frame" src="${esc(r.url)}" title="${esc(menu && link ? `${link.title} · ${menu.plugin}` : 'Plugin page')}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"></iframe>`);
      const el = $<HTMLIFrameElement>('.plugin-frame');
      if (!el) return;
      const theme = () => el.contentWindow?.postMessage({ type: 'claudestrator:theme', ...pluginTheme() }, origin);
      // Only its own frame, from where it was opened, is heard.
      const onMessage = (e: MessageEvent) => {
        if (e.source !== el.contentWindow || e.origin !== origin) return;
        const type = recordOf(e.data).type;
        if (type === 'claudestrator:ready') return theme();
        if (type === 'claudestrator:bar') {
          bar = barOf(e.data);
          return draw(file);
        }
        if (type === 'claudestrator:setup') {
          setup = setupOf(e.data);
          return draw(file);
        }
        // You did something in it: what it has for you is read again.
        if (type === 'claudestrator:news') return void call('pluginNews', { file }).catch(() => undefined);
        const key = pluginKey(e.data);
        if (key) return pressKey(key);
        const ask = pluginAsk(e.data);
        if (!ask) return;
        if ('url' in ask) void call('openExternal', { url: ask.url });
        else if ('taskId' in ask) void go({ name: 'task', taskId: ask.taskId });
        else if (menuOf(file)?.pages.some((p) => p.page === ask.page)) void go({ name: 'plugin-page', plugin: file, page: ask.page });
      };
      window.addEventListener('message', onMessage);
      el.addEventListener('load', theme);
      const watch = new MutationObserver(theme);
      watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-colors', 'data-buttons', 'style'] });
      pluginFrame = { el, origin, stop: () => (window.removeEventListener('message', onMessage), watch.disconnect()) };
      draw(file);
    },
    /** The plugins' pictures came, or the rail's names changed. */
    refresh() {
      draw(S.route.plugin ?? '');
    },
    leave() {
      pluginFrame?.stop();
      pluginFrame = null;
    },
    inputs: {
      'app-bar': (el) => {
        const item = bar.find((b) => b.id === el.dataset.id);
        if (item?.kind === 'search') item.value = el.value;
        tell({ type: 'claudestrator:bar-used', id: el.dataset.id ?? '', value: el.value });
      },
    },
    actions: {
      'app-bar': (el) => tell({ type: 'claudestrator:bar-used', id: el.dataset.id ?? '', ...(el.dataset.value !== undefined && { value: el.dataset.value }) }),
      'app-setup': async (el) => {
        // The page's own steps are its to do; without a frame they are the dashboard's.
        if (pluginFrame) return tell({ type: 'claudestrator:setup-used', id: el.dataset.id ?? '' });
        if (el.dataset.id === 'allow') await call('allowPluginBackend', { file: S.route.plugin ?? '' });
        await go(S.route);
      },
      'app-settings': (el) => {
        S.ui.pluginsOpen = { ...S.ui.pluginsOpen, [el.dataset.file ?? '']: true };
        return go({ name: 'plugins' });
      },
      'app-log': async (el) => {
        const { text } = await call('pluginLog', { file: el.dataset.file ?? '' });
        patch('app-log', text ? `<pre class="mono small app-log" tabindex="0">${esc(text)}</pre>` : '<p class="muted small">It wrote nothing yet.</p>');
      },
      'app-off': async (el) => {
        const file = el.dataset.file ?? '';
        const m = menuOf(file);
        if (!m || !(await save({ method: 'setLibraryEnabled', params: { file, scope: m.scope, enabled: false }, ok: `${m.title} is off. Turn it on again in Plugins.` }))) return;
        await go({ name: 'home' });
        await loadOverview();
      },
    },
  };
})();
