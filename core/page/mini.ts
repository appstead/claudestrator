// The phone's own screens (the Telegram Mini App; no other host loads this): the bar along the bottom, the button that
// starts a task, Apps with what each has for you, and Setup. Telegram draws the header over the page: its Back leads
// out of a task to where you were. Registers `views.apps`, `views.app` and `views.more` on window.CS (app.js).

(function () {
  const { S, SETUP, accountFoot, esc, go, hexOf, icon, loadOverview, menuMark, newsBadge, okConfig, patch, plural, views, $ } = window.CS;

  const TABS = [
    { name: 'home', label: 'Home', icon: 'home' },
    { name: 'tasks', label: 'Tasks', icon: 'layers' },
    { name: 'apps', label: 'Apps', icon: 'grid' },
    { name: 'more', label: 'Setup', icon: 'sliders' },
  ];
  /** The tab a screen belongs to; a task, and one being written, have none. */
  const tabOf = (name: string): string | null => (TABS.some((t) => t.name === name) ? name : name === 'app' ? 'apps' : SETUP.some((s) => s.name === name) || name === 'scenario-diagram' ? 'more' : null);
  /** The tab you were last on: a task is left for it. */
  let last = 'home';

  const back = window.Telegram?.WebApp?.BackButton;
  back?.onClick(() => void go({ name: S.route.name === 'scenario-diagram' ? 'scenarios' : tabOf(S.route.name) ?? last }));

  /** Telegram's own header and the edges it draws take the page's colours. */
  function paint(): void {
    const tg = window.Telegram?.WebApp;
    if (!tg) return;
    const ground = (token: string): string | null => {
      const probe = document.createElement('i');
      probe.style.color = `var(${token})`;
      document.body.append(probe);
      const colour = hexOf(getComputedStyle(probe).color);
      probe.remove();
      return colour;
    };
    const frame = ground('--cs-bg-frame');
    const app = ground('--cs-bg-app');
    if (frame) tg.setHeaderColor?.(frame);
    if (frame) tg.setBottomBarColor?.(frame);
    if (app) tg.setBackgroundColor?.(app);
  }
  new MutationObserver(paint).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  new MutationObserver(paint).observe(document.documentElement, { attributes: true, attributeFilter: ['data-colors', 'style'] });

  /** The bar and the button over it: on a tab's own screen; a task's answers have the foot of its screen to themselves. */
  window.CS.drawPhone = () => {
    const here = S.route.name;
    const tab = tabOf(here);
    if (tab) last = tab;
    if (tab === here) back?.hide();
    else back?.show();
    $('.shell')?.classList.toggle('phone-inner', !tab);
    const o = S.overview;
    const waiting = o ? o.tasks.filter((t) => t.status.group === 'attention').length : 0;
    // Counted as the page counts tasks: how many apps wait for you, not how much each has.
    const asking = o ? Object.values(o.pluginNews).filter((n) => n.tone === 'you' && n.count).length : 0;
    const badge = (n: number): string => (n ? `<span class="nb you">${n}</span>` : '');
    patch('phone-nav', tab
      ? `${TABS.map((t) => `<button class="${t.name === tab ? 'active' : ''}" data-action="nav" data-name="${t.name}"${t.name === tab ? ' aria-current="page"' : ''}><span class="pn-icon">${icon(t.icon)}${badge(t.name === 'home' ? waiting : t.name === 'apps' ? asking : 0)}</span>${t.label}</button>`).join('')}`
      : '');
    patch('phone-new', here === 'home' || here === 'tasks' ? `<button class="phone-fab" data-action="new-task" aria-label="New task">${icon('plus')}</button>` : '');
  };

  const screen = (title: string, region: string): void => {
    $('#view')!.innerHTML = `<div class="page"><h1>${esc(title)}</h1><div data-region="${region}"></div></div>`;
  };

  function appsHtml(): string {
    const menus = S.overview?.pluginMenus ?? [];
    if (!menus.length) return `<p class="muted">No plugin here has pages. Add one in Plugins, on the computer.</p>`;
    return `<div class="phone-list">${menus.map((m) => {
      const n = S.overview!.pluginNews[m.file];
      return `<button class="phone-row" data-action="phone-app" data-file="${esc(m.file)}">${menuMark(m)}<span class="grow"><b>${esc(m.title)}</b><span>${esc((n?.tone === 'you' && n.items[0]?.title) || n?.title || 'Nothing new')}</span></span>${newsBadge(m.file)}${icon('chevron')}</button>`;
    }).join('')}</div>`;
  }

  views.apps = {
    async enter() {
      screen('Apps', 'phone-apps');
      await this.refresh!();
    },
    async refresh() {
      await loadOverview();
      patch('phone-apps', appsHtml());
    },
    actions: {
      'phone-app': (el) => go({ name: 'app', plugin: el.dataset.file }),
    },
  };

  /** What an app has for you. Its pages run on the computer, and are open there only. */
  function appHtml(file: string): string {
    const m = S.overview?.pluginMenus.find((x) => x.file === file);
    if (!m) return '<p class="muted">This app is not here any more.</p>';
    const n = S.overview!.pluginNews[file];
    const more = n ? n.count - n.items.length : 0;
    return `${n ? `<h2>${esc(n.title)}</h2><ul class="phone-news">${n.items.map((i) => `<li><b>${esc(i.title)}</b><span>${esc(i.text ?? '')}</span></li>`).join('')}</ul>${more > 0 ? `<p class="muted">And ${more} more.</p>` : ''}` : '<p class="muted">Nothing new.</p>'}
      <p class="phone-note">${icon('info')}<span>${esc(m.title)} opens in Claudestrator on the computer: ${esc(m.pages.map((p) => p.title).join(', '))}.</span></p>`;
  }

  views.app = {
    async enter(route) {
      screen(S.overview?.pluginMenus.find((m) => m.file === route.plugin)?.title ?? 'App', 'phone-app');
      await this.refresh!();
    },
    async refresh() {
      await loadOverview();
      patch('phone-app', appHtml(S.route.plugin ?? ''));
    },
  };

  function moreHtml(): string {
    const ws = window.__csWorkspaces;
    const c = okConfig();
    const about: Record<string, string> = {
      agents: c ? plural(c.agents.length, 'agent') : 'Who works on a task',
      scenarios: 'How a task goes',
      plugins: 'What is installed',
    };
    const folder = ws && ws.list.length > 1
      ? `<label class="phone-folder"><span>Folder on the computer</span><select class="input" data-change="phone-workspace">${ws.list.map((w) => `<option value="${esc(w.id)}" ${w.id === ws.current ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>`
      : '';
    const rows = SETUP.map((s) => `<button class="phone-row" data-action="nav" data-name="${s.name}">${icon(s.icon)}<span class="grow"><b>${esc(s.label)}</b><span>${esc(about[s.name] ?? '')}</span></span>${icon('chevron')}</button>`);
    return `${folder}<div class="phone-list">${rows.join('')}</div><p class="muted small">Here you look at them. They are changed on the computer.</p><div class="phone-account">${accountFoot(S.overview)}</div>`;
  }

  views.more = {
    async enter() {
      screen('Setup', 'phone-more');
      await this.refresh!();
    },
    async refresh() {
      await loadOverview();
      patch('phone-more', moreHtml());
    },
    changes: {
      'phone-workspace': (el) => window.__csSwitchWorkspace?.(el.value),
    },
  };
})();
