// All tasks: every task of the workspace in one list, by status and by group (`views.tasks`); and the search over the
// tasks, the plugins' pages and what can be done, opened from the rail or with `/`.

interface TasksView extends View {
  /** What the list is narrowed to by its field. */
  find: string;
  render(): void;
}

/** A group of rows of the list; `key` says which is folded. */
interface TaskRows {
  key: string;
  label: string;
  icon: string;
  jira?: string | undefined;
  tasks: Card[];
}

/** One thing the search found, and what Enter on it does. */
interface Found {
  group: 'Tasks' | 'In your apps' | 'Do';
  mark: string;
  text: string;
  note?: string;
  run(): void;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  tasks: TasksView;
}

(function () {
  const { $, $$, PHONE, S, SETUP, SECTION_LOOK, actions, ago, esc, go, icon, loadOverview, menuMark, miniSteps, money, newDot, okConfig, onScreen, patch, persist, plural, scInfo, statusMark, taskActions, taskMenu, views } = window.CS;

  type StatusGroup = Exclude<NonNullable<UiState['tasksShow']>, 'all'>;
  const FILTERS: readonly (readonly [StatusGroup | 'all', string])[] = [
    ['all', 'Everything'],
    ['attention', 'Your turn'],
    ['running', 'Working'],
    ['stopped', 'Paused'],
    ['done', 'Finished'],
  ];
  const STATUS_ICON: Record<StatusGroup, string> = { attention: 'hand', running: 'activity', stopped: 'circle-pause', done: 'circle-check' };

  /** A task's words: what a search looks in. */
  const wordsOf = (t: Card) => `${t.title} ${t.taskId} ${t.group ? `${t.group.jira ?? ''} ${t.group.label}` : ''} ${t.branch ?? ''} ${(t.repos ?? []).join(' ')}`.toLowerCase();
  /** Whether every word looked for is among those. */
  const matches = (words: string, find: string) => find.toLowerCase().split(/\s+/).every((w) => words.includes(w));

  /** A pull request as people say it: `api #398`. */
  const prName = ([repo, url]: [string, string]) => {
    const n = /\/(\d+)\/?$/.exec(url)?.[1];
    return n ? `${repo} #${n}` : repo;
  };

  /** What a task is at, in a line: what it waits for or does, or what came of it. */
  function taskState(t: Card): string {
    if (t.error) return t.error.message || t.status.label;
    if (t.queued) return `queued: ${t.queued}`;
    if (t.checkpoint) return t.checkpoint.id === 'approve-plan' ? 'plan waits for you' : t.checkpoint.id === 'confirm-push' ? 'confirm the push' : t.checkpoint.title || t.status.label;
    if (t.status.key === 'running' && t.live) return t.live.text;
    const r = t.result;
    if (r && r.total !== undefined) return `${r.met ?? 0} of ${r.total} criteria met`;
    const prs = Object.entries(t.prs ?? {}).map(prName);
    return prs.length ? prs.join(', ') : t.status.label;
  }

  function taskRow(t: Card, showGroup: boolean) {
    const live = t.status.key === 'running' ? t.live : null;
    const about = [showGroup && (t.group ? t.group.label : 'Ungrouped'), t.scenario && t.scenario !== 'deliver' && (t.scenarioLabel || scInfo(t.scenario).label), taskState(t)].filter(Boolean).join(' · ');
    return `<div class="tl-row tone-${t.status.tone}">
      <button class="tl-open" data-action="open-task" data-id="${esc(t.taskId)}" data-vscode-context="${taskMenu(t)}">${statusMark(t)}<span class="tl-text"><b>${esc(t.title)}${newDot(t)}</b><span class="${t.error ? 'st-bad' : ''}">${esc(about)}</span></span>
        ${miniSteps(t.mini ?? [])}
        <span class="tl-when">${live?.since ? `<span data-since="${live.since}"></span>` : esc(ago(t.updatedAt))}</span>
        <span class="tl-cost">${t.cost ? money(t.cost) : ''}</span></button>
      ${taskActions(t)}
    </div>`;
  }

  /** The rows by what they are grouped by: as the rail has them (the active ones, then by epic, story and group), by status, or all in one. */
  function grouped(tasks: Card[]): TaskRows[] {
    const by = S.ui.tasksBy ?? 'group';
    if (by === 'status') return FILTERS.flatMap(([id, label]) => (id === 'all' ? [] : [{ key: `status:${id}`, label, icon: STATUS_ICON[id], tasks: tasks.filter((t) => t.status.group === id) }]));
    if (by === 'none') return [{ key: 'none', label: '', icon: '', tasks: [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }];
    const byId = new Map(tasks.map((t) => [t.taskId, t]));
    return S.overview!.sections.map((s) => ({ key: s.key, label: s.label, jira: s.jira, icon: s.kind === 'active' ? 'activity' : SECTION_LOOK[s.kind].icon, tasks: s.taskIds.flatMap((id) => byId.get(id) ?? []) }));
  }

  function rowsHtml(g: TaskRows) {
    if (!g.tasks.length) return '';
    const folded = Boolean(g.label) && S.ui.tasksFolded?.[g.key] === true && !views.tasks.find;
    const rows = folded ? '' : g.tasks.map((t) => taskRow(t, /^(active|none|status:.*)$/.test(g.key))).join('');
    const head = g.label ? `<h2><button class="tl-head" data-action="fold-rows" data-key="${esc(g.key)}" aria-expanded="${!folded}">${icon('chevron', 'chev')}${icon(g.icon)}<span>${esc(g.label)}</span>${g.jira ? `<code>${esc(g.jira)}</code>` : ''}<span class="tl-count">${g.tasks.length}</span></button></h2>` : '';
    return `<section class="tl-group">${head}${rows}</section>`;
  }

  views.tasks = {
    find: '',
    async enter() {
      this.find = '';
      $('#view')!.innerHTML = `<div class="page tasks-page">
        <header class="page-head"><h1>All tasks</h1><div class="tl-tools">
          <label class="tl-find">${icon('search')}<input class="input" type="search" placeholder="Find a task" aria-label="Find a task" data-input="find-task"></label>
          <select class="input" aria-label="Group the tasks" data-change="tasks-by">${[['group', 'Grouped by epic'], ['status', 'Grouped by status'], ['none', 'Newest first']].map(([v, label]) => `<option value="${v}" ${(S.ui.tasksBy ?? 'group') === v ? 'selected' : ''}>${label}</option>`).join('')}</select>
          ${PHONE ? '' : `<button class="btn" data-action="claude-terminal" title="Claude Code in a terminal, with Claudestrator in context">${icon('terminal')}Terminal task</button>`}
        </div></header>
        <div data-region="tasks-filter"></div>
        <div data-region="tasks-list"></div>
      </div>`;
      await loadOverview();
      if (onScreen(this)) this.render();
    },
    async refresh() {
      await loadOverview();
      this.render();
    },
    onPush(msg) {
      const card = msg.type === 'live' && S.overview?.tasks.find((t) => t.taskId === msg.taskId);
      if (!card) return;
      card.live = msg.live;
      this.render();
    },
    render() {
      const all = S.overview?.tasks ?? [];
      const found = this.find ? all.filter((t) => matches(wordsOf(t), this.find)) : all;
      const of = (id: StatusGroup | 'all') => (id === 'all' ? found : found.filter((t) => t.status.group === id));
      const now = S.ui.tasksShow ?? 'all';
      patch('tasks-filter', `<div class="segmented tl-filter" role="group" aria-label="Which tasks">${FILTERS.map(([id, label]) => `<button data-action="show-tasks" data-id="${id}" aria-pressed="${id === now}">${label}<span>${of(id).length}</span></button>`).join('')}</div>`);
      const list = of(now);
      const none = !all.length ? 'Tasks you start show here.' : this.find ? `No task matches “${this.find}”.` : 'None now.';
      patch('tasks-list', list.length ? grouped(list).map(rowsHtml).join('') : `<p class="tl-none">${esc(none)}</p>`);
    },
    actions: {
      'show-tasks': (el) => {
        S.ui.tasksShow = FILTERS.find(([id]) => id === el.dataset.id)?.[0] ?? 'all';
        persist();
        views.tasks.render();
      },
      'fold-rows': (el) => {
        S.ui.tasksFolded = { ...S.ui.tasksFolded, [el.dataset.key]: el.getAttribute('aria-expanded') === 'true' };
        persist();
        views.tasks.render();
      },
    },
    changes: {
      'tasks-by': (el) => {
        S.ui.tasksBy = el.value === 'status' || el.value === 'none' ? el.value : 'group';
        persist();
        views.tasks.render();
      },
    },
    inputs: {
      'find-task': (el) => {
        views.tasks.find = el.value.trim();
        views.tasks.render();
      },
    },
  };

  // ---------- search ----------

  /** How many tasks the search lists: the rest are a word more away. */
  const MOST = 6;

  /** What the words find; without words, the tasks still going and where to go. */
  function lookFor(find: string): Found[] {
    const o = S.overview;
    if (!o) return [];
    const has = (words: string) => matches(words.toLowerCase(), find);
    const tasks = o.tasks
      .filter((t) => (find ? matches(wordsOf(t), find) : t.status.group !== 'done'))
      .slice(0, MOST)
      .map((t): Found => ({ group: 'Tasks', mark: `<span class="tone-${t.status.tone}">${statusMark(t)}</span>`, text: t.title, note: t.status.group === 'done' ? ago(t.updatedAt) : taskState(t), run: () => void go({ name: 'task', taskId: t.taskId }) }));
    // What the apps have for you is found by its words; without words only the pages are there to go to.
    const news = (PHONE || !find ? [] : o.pluginMenus).flatMap((m) => (o.pluginNews[m.file]?.items ?? []).filter((i) => has(`${i.title} ${i.text ?? ''}`)).map((i): Found => ({ group: 'In your apps', mark: menuMark(m), text: i.title, note: i.text || m.title, run: () => void go({ name: 'plugin-page', plugin: m.file, page: i.page, ...(i.id && { item: i.id }) }) })));
    const pages = (PHONE ? [] : o.pluginMenus).flatMap((m) => m.pages.filter((p) => has(`${m.title} ${p.title}`)).map((p): Found => ({ group: 'In your apps', mark: menuMark(m), text: p.title, note: m.title, run: () => void go({ name: 'plugin-page', plugin: m.file, page: p.page }) })));
    const start: Found[] = find ? [{ group: 'Do', mark: icon('play'), text: `Start a task: “${find}”`, run: () => void go({ name: 'home', compose: find }) }] : [];
    const scenarios = !find || !okConfig() ? [] : views.home.scenarioIds().flatMap((id): Found[] => {
      const { label, icon: mark } = scInfo(id);
      return has(label) ? [{ group: 'Do', mark: icon(mark), text: label, note: 'scenario', run: () => void go({ name: 'home', scenario: id }) }] : [];
    });
    const places = [{ name: 'home', label: 'Home', icon: 'home' }, { name: 'tasks', label: 'All tasks', icon: 'layers' }, ...SETUP.map((s) => ({ ...s, note: 'Setup' }))]
      .filter((p) => has(p.label))
      .map((p): Found => ({ group: 'Do', mark: icon(p.icon), text: p.label, ...('note' in p && { note: 'Setup' }), run: () => void go({ name: p.name }) }));
    return [...tasks, ...news, ...pages, ...start, ...scenarios, ...places];
  }

  let box: HTMLDialogElement | null = null;
  let found: Found[] = [];
  let at = 0;

  function drawFound() {
    if (!box) return;
    const rows = found.map((f, i) => {
      const head = f.group === found[i - 1]?.group ? '' : `<div class="sr-group" role="presentation">${f.group}</div>`;
      return `${head}<div class="sr-row" role="option" id="sr-${i}" aria-selected="${i === at}" data-action="search-run" data-i="${i}">${f.mark}<span class="sr-text">${esc(f.text)}</span>${f.note ? `<span class="sr-note">${esc(f.note)}</span>` : ''}</div>`;
    });
    $('.sr-list', box)!.innerHTML = rows.join('') || '<p class="tl-none">Nothing found.</p>';
    const input = $('input', box)!;
    if (found.length) input.setAttribute('aria-activedescendant', `sr-${at}`);
    else input.removeAttribute('aria-activedescendant');
    $(`#sr-${at}`, box)?.scrollIntoView({ block: 'nearest' });
  }

  function runFound(i: number) {
    const f = found[i];
    box?.close();
    f?.run();
  }

  function openSearch() {
    if (box) return;
    box = document.createElement('dialog');
    box.className = 'search-box';
    box.setAttribute('aria-label', 'Search');
    box.innerHTML = `<label class="sr-field">${icon('search')}<input type="search" placeholder="Search tasks, apps and what to do" aria-label="Search" role="combobox" aria-expanded="true" aria-controls="sr-list" autocomplete="off" spellcheck="false" data-input="search"><kbd>esc</kbd></label><div class="sr-list" id="sr-list" role="listbox" aria-label="Found"></div>`;
    box.addEventListener('close', () => {
      box?.remove();
      box = null;
    });
    // A press on the page around it: the dialog itself is only the box.
    box.addEventListener('pointerdown', (e) => {
      if (e.target === box) box?.close();
    });
    box.addEventListener('keydown', (e) => {
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (step && found.length) {
        e.preventDefault();
        at = (at + step + found.length) % found.length;
        drawFound();
      } else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        runFound(at);
      }
    });
    document.body.append(box);
    box.showModal();
    found = lookFor('');
    at = 0;
    drawFound();
  }

  actions['open-search'] = openSearch;
  actions['search-run'] = (el) => runFound(Number(el.dataset.i));
  window.CS.inputs.search = (el) => {
    found = lookFor(el.value.trim());
    at = 0;
    drawFound();
  };
  // `/` as on many sites. ⌘K only in the desktop app: in an editor it starts a chord of the editor's own.
  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]');
    const slash = e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey;
    const k = e.key === 'k' && (e.metaKey || e.ctrlKey) && window.__csHost === 'desktop';
    if ((!slash && !k) || S.route.name === 'start' || $$('dialog[open]').length) return;
    e.preventDefault();
    openSearch();
  });

  // ---------- what is new ----------

  /** The bell's menu: the tasks that wait for you, then those that finished since you last looked. */
  function newsMenu(o: Overview): string {
    const waits = o.tasks.filter((t) => t.status.group === 'attention');
    const fresh = o.tasks.filter((t) => t.status.group === 'done' && t.unseen);
    const row = (t: Card) => `<button class="tone-${t.status.tone}" data-action="open-task" data-id="${esc(t.taskId)}">${statusMark(t)}<span class="acc-row"><b>${esc(t.title)}</b><span class="muted small">${esc(t.status.group === 'done' ? `Finished ${ago(t.updatedAt)}` : taskState(t))}</span></span></button>`;
    const label = [waits.length ? `${plural(waits.length, 'task')} need you` : '', fresh.length ? `${plural(fresh.length, 'task')} finished` : ''].filter(Boolean).join(', ') || 'Nothing new';
    return `<span class="menu-wrap bar-news"><button class="icon-btn" data-action="eff-menu" aria-label="${esc(`What is new: ${label}`)}" title="${esc(label)}">${icon('bell')}${waits.length ? '<span class="news-dot you"></span>' : fresh.length ? '<span class="news-dot"></span>' : ''}</button><div class="menu">${[...waits, ...fresh].slice(0, 12).map(row).join('') || '<div class="menu-empty muted small">Nothing waits for you, and nothing finished since you last looked.</div>'}</div></span>`;
  }
  window.CS.newsMenu = newsMenu;
})();
