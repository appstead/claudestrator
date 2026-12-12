// A plugin's page: served by the plugin's own backend, shown in a frame that is told the dashboard's theme and may ask
// to open a link outside or a task. Registers `views['plugin-page']` on window.CS (app.js).

(function () {
  const { call, icon, esc, $, views, patch, S, go } = window.CS;

  /**
   * The tokens a plugin's page is told, so that it looks like the dashboard: sent as it loads and again when the
   * editor's theme changes, with the theme's kind.
   */
  const THEME_TOKENS = ['bg-app', 'bg-surface', 'bg-raised', 'bg-hover', 'bg-selected', 'code-bg', 'text-primary', 'text-secondary', 'text-link', 'text-on-accent', 'border-default', 'border-strong', 'border-focus', 'accent-default', 'accent-hover', 'button-secondary-bg', 'button-secondary-fg', 'button-secondary-hover', 'input-bg', 'input-fg', 'input-border', 'menu-bg', 'menu-fg', 'menu-selected-bg', 'menu-selected-fg', 'hue-run', 'hue-ok', 'hue-warn', 'hue-err', 'hue-blue', 'hue-green', 'hue-purple', 'hue-orange'];

  function pluginTheme(): { kind: 'dark' | 'light' | 'high-contrast'; tokens: Record<string, string> } {
    const css = getComputedStyle(document.body);
    const b = document.body.classList;
    const kind = b.contains('vscode-high-contrast') || b.contains('vscode-high-contrast-light') ? 'high-contrast' : b.contains('vscode-light') ? 'light' : 'dark';
    return { kind, tokens: Object.fromEntries(THEME_TOKENS.map((t) => [t, css.getPropertyValue(`--cs-${t}`).trim()])) };
  }

  /** What a plugin's page may ask of the dashboard, read from its message: open a link outside, or open a task. */
  function pluginAsk(data: unknown): { url: string } | { taskId: string } | null {
    if (data === null || typeof data !== 'object') return null;
    const { type, url, taskId } = data as { type?: unknown; url?: unknown; taskId?: unknown };
    if (type === 'claudestrator:open-url' && typeof url === 'string' && /^https?:\/\//i.test(url)) return { url };
    if (type === 'claudestrator:open-task' && typeof taskId === 'string' && /^[\w.-]{1,200}$/.test(taskId)) return { taskId };
    return null;
  }

  function approveHtml(a: { plugin: string; dir: string; script: string; args: string[] }, file: string): string {
    return `<div class="card plugin-approve">
      <h2>${icon('shield')}${esc(a.plugin)} needs to run its program</h2>
      <p>Its pages are served by a program of the plugin's own, run on this machine as you, with the editor's Node:</p>
      <pre class="mono small">${esc([a.script, ...a.args].join(' '))}</pre>
      <p class="muted small">from ${esc(a.dir)}</p>
      <p class="small">It can do what you can on this machine. Allow it only for a plugin you trust. You are asked again if the plugin changes what it runs.</p>
      <div class="row"><button class="btn primary" data-action="allow-plugin-backend" data-file="${esc(file)}">${icon('play')}Allow and open</button><button class="btn" data-action="nav" data-name="plugins">Back to Plugins</button></div>
    </div>`;
  }

  /** The frame, its origin, and what listens to it while the page is on screen. */
  let pluginFrame: { el: HTMLIFrameElement; origin: string; stop: () => void } | null = null;

  views['plugin-page'] = {
    async enter(route) {
      const file = route.plugin ?? '';
      const page = route.page ?? '';
      $('#view')!.innerHTML = `<div class="plugin-page" data-region="plugin-page"><div class="loading"><div class="spinner"></div></div></div>`;
      const r = await call('pluginPage', { file, page });
      // Left for another screen while its backend started.
      if (S.route !== route) return;
      if ('approve' in r) {
        patch('plugin-page', approveHtml(r.approve, file));
        return;
      }
      const menu = S.overview?.pluginMenus.find((m) => m.file === file);
      const link = menu && menu.pages.find((p) => p.page === page);
      const origin = new URL(r.url).origin;
      patch('plugin-page', `<iframe class="plugin-frame" src="${esc(r.url)}" title="${esc(menu && link ? `${link.title} · ${menu.plugin}` : 'Plugin page')}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"></iframe>`);
      const el = $<HTMLIFrameElement>('.plugin-frame');
      if (!el) return;
      const theme = () => el.contentWindow?.postMessage({ type: 'claudestrator:theme', ...pluginTheme() }, origin);
      // Only its own frame, from where it was opened, is heard.
      const onMessage = (e: MessageEvent) => {
        if (e.source !== el.contentWindow || e.origin !== origin) return;
        if (e.data && (e.data as { type?: unknown }).type === 'claudestrator:ready') return theme();
        const ask = pluginAsk(e.data);
        if (!ask) return;
        if ('url' in ask) void call('openExternal', { url: ask.url });
        else void go({ name: 'task', taskId: ask.taskId });
      };
      window.addEventListener('message', onMessage);
      el.addEventListener('load', theme);
      const watch = new MutationObserver(theme);
      watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      pluginFrame = { el, origin, stop: () => (window.removeEventListener('message', onMessage), watch.disconnect()) };
    },
    leave() {
      pluginFrame?.stop();
      pluginFrame = null;
    },
    actions: {
      'allow-plugin-backend': async (el) => {
        await call('allowPluginBackend', { file: el.dataset.file ?? '' });
        await go(S.route);
      },
    },
  };
})();
