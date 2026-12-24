// Home: the composer a task starts from (its words, scenario, agents, group and instructions, how long the computer
// stays awake) and the tasks under it. Registers `views.home` on window.CS (app.js).

interface HomeView extends View {
  /** The scenario the last preview detected in the words, or null. */
  detected: string | null;
  /** Counts the previews asked for: the answer to an older one is not drawn over a newer one's. */
  previews: number;
  /** Whether a start is on its way to the extension. */
  starting: boolean;
  render(): void;
  tasksHtml(tasks: Card[]): string;
  /** The plugins of the catalog, for the first day; null before they are read. */
  apps: CatalogPluginView[] | null;
  loadApps(): Promise<void>;
  firstDay(): string;
  renderComposer(): void;
  scenario(): string;
  /** The scenario you picked, while it exists; null leaves it to the words. */
  pickedScenario(): string | null;
  scenarioIds(): string[];
  scenarioAgents(sc: string): AgentSummary[];
  renderScenario(): void;
  /** The composer's menus and files, drawn from the draft. */
  draw(): void;
  reposMenu(repos: string[]): string;
  /** The repos the draft may change: the ones ticked, or every configured one. */
  draftRepos(): string[];
  limited(): { repos?: string[] };
  effortMenu(c: { agents: AgentSummary[] }): string;
  /** The files that go with the task: kept while the page is open, not with the draft. */
  files: (AttachedFile & { size: number })[];
  attachButton(): string;
  renderFiles(): void;
  attach(files: Iterable<File>): Promise<void>;
  preview(): void;
  /** Makes the task; `later`: saved, to be started by hand. */
  start(later?: boolean): Promise<void>;
}

interface EffortItem {
  level: string;
  text: string;
  hint: string;
}

// Merged into the Views of globals.d.ts: the compiler sees `views.home` as a HomeView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  home: HomeView;
}

(function () {
  const { $, EFFORT_LEVELS, PHONE, S, SCENARIO_INFO, ago, attempt, autosize, call, clock, closeTab, debounce, drawDraft, dropScreen, emptyDraft, esc, go, homeHealth, icon, loadOverview, miniSteps, money, newDot, okConfig, onScreen, outlineHtml, patch, persist, plural, scInfo, sevCounts, shake, size, toast, views, warnTip } = window.CS;

  /** What to begin with, the first day: a scenario, in words of its own. */
  const IDEAS = [
    { id: 'audit', title: 'Audit a repository', text: 'A report of bugs and risks. Nothing is changed.' },
    { id: 'pr-review', title: 'Review a pull request', text: 'Reviewers read it, you pick what to fix.' },
    { id: 'cover-tests', title: 'Add missing tests', text: 'For the part of the code you name.' },
  ];

  /** An effort in a word, for a whole task. */
  const EFFORT_WORDS: Record<string, string> = { low: 'Fast', medium: 'Balanced', high: 'Thorough', xhigh: 'Very thorough', max: 'Deepest' };

  /** As the host takes them (core/src/attachments.ts). */
  const MAX_FILES = 10;
  const MAX_FILE_BYTES = 10 * 1024 * 1024;

  /** A file's bytes in base64, as a message to the host may carry them. */
  const readBase64 = (f: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
      reader.onerror = () => reject(reader.error ?? new Error('not read'));
      reader.readAsDataURL(f);
    });

  // The phone & machines page (phone.ts) lists a machine's tasks the same way.
  window.CS.machineTasks = machineTasks;

  /** What a task of another machine can be asked: its question answered, a stop, a resume. */
  const MACHINE_TONE: Record<string, string> = { waiting: 'warn', running: 'accent', elsewhere: 'accent', queued: 'muted', done: 'ok', failed: 'error', corrupt: 'error', stopped: 'muted', interrupted: 'warn', ready: 'muted' };

  const RESUMABLE_STATES = ['stopped', 'failed', 'interrupted', 'ready'];

  /** The tasks of another machine, newest first, with what each can be asked. */
  function machineTasks(m: MachineView) {
    const task = (t: MachineTask) => {
      const attrs = `data-machine="${esc(m.name)}" data-task="${esc(t.taskId)}"`;
      const cp = t.checkpoint;
      const answer = cp
        ? `<details class="machine-question"><summary>${esc(cp.id)}: what it asks</summary><pre class="log small">${esc(cp.text)}</pre></details>
           <div class="row">${cp.options.map((o) => `<button class="btn sm" data-action="machine-answer" ${attrs} data-option="${esc(o)}">${esc(o)}</button>`).join('')}</div>`
        : '';
      const stop = ['running', 'elsewhere', 'waiting'].includes(t.state) ? `<button class="btn ghost sm" data-action="machine-stop" ${attrs}>${icon('pause')}Stop</button>` : '';
      const resume = RESUMABLE_STATES.includes(t.state) && !t.offeredTo ? `<button class="btn ghost sm" data-action="machine-resume" ${attrs}>${icon('play')}Resume</button>` : '';
      const take = !['done', 'handed', 'corrupt'].includes(t.state) ? `<button class="btn ghost sm" data-action="machine-take" ${attrs} title="It is stopped there and goes on here">${icon('download')}Bring here</button>` : '';
      const offered = t.offeredTo ? `<span class="badge tone-accent" title="It comes to ${esc(t.offeredTo)} as soon as Claudestrator there reaches ${esc(m.name)}">to ${esc(t.offeredTo)}</span>` : '';
      return `<div class="machine-task card">
        <div class="row"><b class="grow">${esc(t.taskId)} · ${esc(t.title)}</b>${offered}<span class="badge tone-${MACHINE_TONE[t.state] || 'muted'}">${esc(t.status)}</span><span class="muted small">${esc(ago(t.updatedAt))}</span>${stop}${resume}${take}</div>
        ${answer}
      </div>`;
    };
    return m.tasks.length ? m.tasks.map(task).join('') : m.state === 'connected' ? '<p class="muted small">No tasks there yet.</p>' : '';
  }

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
      return `<section class="group machine">
        <div class="group-head">${icon('server')}<span>${esc(m.name)}</span>${state}</div>
        ${why}${machineTasks(m)}
      </section>`;
    };
    return `<h2 class="machines-title">Other machines</h2>${machines.map(machine).join('')}`;
  }

  const COUNT_WORDS = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

  /** The page's title: how many tasks wait for you, else what goes on. */
  function homeTitle(tasks: Card[]) {
    const n = (g: string) => tasks.filter((t) => t.status.group === g).length;
    const count = (k: number) => `${COUNT_WORDS[k] ?? k} ${k === 1 ? 'task is' : 'tasks are'}`;
    if (n('attention')) return `${count(n('attention'))} waiting for you`;
    if (n('running')) return `${count(n('running'))} being worked on`;
    return tasks.length ? 'Nothing waits for you' : 'What should the team do first?';
  }

  /** The finished tasks in one line of Home: All tasks lists them. */
  function finishedRow(tasks: Card[]) {
    const done = tasks.filter((t) => t.status.group === 'done');
    if (!done.length) return '';
    const today = new Date().toDateString();
    const n = done.filter((t) => new Date(t.updatedAt).toDateString() === today).length;
    return `<div class="finished-row">
      <span class="tc-marker tone-ok" aria-hidden="true">${icon('check')}</span>
      <div class="grow"><b>${n ? `${n} finished today · ${done.length} in all` : `${plural(done.length, 'task')} finished`}</b></div>
      <button class="btn ghost sm" data-action="see-finished">See them${icon('chevron')}</button>
    </div>`;
  }

  function taskCard(t: Card) {
    const live = t.status.key === 'running' ? t.live : null;
    let cta = '';
    if (t.status.key === 'waiting') cta = `<button class="btn you" data-action="open-task" data-id="${t.taskId}">${esc(t.checkpoint?.id === 'approve-plan' ? 'Read the plan' : t.checkpoint?.id === 'confirm-push' ? 'Review and push' : 'Decide')}</button>`;
    else if (t.status.resumable) cta = `<button class="btn" data-action="run" data-id="${t.taskId}">${icon('play')}${t.status.key === 'ready' && t.phase === 'intake' ? 'Start' : 'Resume'}</button>`;
    else if (t.status.key === 'running' || t.status.key === 'queued') cta = `<button class="btn ghost" data-action="stop" data-id="${t.taskId}">${icon('stop')}Stop</button>${t.status.key === 'running' ? `<button class="btn" data-action="open-task" data-id="${t.taskId}">Watch</button>` : ''}`;
    const prs = Object.entries(t.prs || {});
    // One line says how it is; the rest is what tells it from another task.
    const line = t.error ? `<div class="tc-error">${icon('alert')}${esc(t.error.message)}</div>` : `<div class="tc-line">${esc(t.queued ? `Queued: ${t.queued}` : t.checkpoint ? t.checkpoint.hint : live ? live.text : t.status.label)}</div>`;
    const facts = [
      // Its ticket or branch names it; its own id does when it has neither.
      t.group?.jira || t.branch ? '' : `<span class="mono">${esc(t.taskId)}</span>`,
      t.group ? esc(t.group.jira || t.group.label) : '',
      t.scenario && t.scenario !== 'deliver' ? esc(t.scenarioLabel || scInfo(t.scenario).label) : '',
      t.branch ? esc(t.branch) : '',
      t.cost ? money(t.cost) : '',
      live && live.since ? `<span data-since="${live.since}"></span>` : ago(t.updatedAt),
    ].filter(Boolean);
    return `<article class="task-card tone-${t.status.tone}" data-action="open-task" data-id="${t.taskId}" tabindex="0">
      <div class="tc-main">
        <div class="tc-title"><span class="tt-title">${esc(t.title)}</span>${newDot(t)}</div>
        ${line}
        <div class="tc-meta">${miniSteps(t.mini)}${t.result && t.result.kind === 'audit' ? sevCounts(t.result.counts ?? {}) : ''}<span class="tc-facts">${facts.join(' · ')}</span></div>
      </div>
      <div class="tc-side">
        ${prs.length ? prs.map(([r, u]) => `<a class="chip link-chip" data-action="open-url" data-url="${esc(u)}">${icon('pr')}${esc(r)}</a>`).join('') : ''}
        ${cta}
      </div>
    </article>`;
  }

  /**
   * What the plugins have for you: an app each, with the first of it. A narrow panel shows one row an app, whose button
   * opens the first thing.
   */
  function appsHtml(o: Overview): string {
    const app = (m: PluginMenu): string => {
      const n = o.pluginNews[m.file];
      if (!n) return '';
      const open = (page: string, id = ''): string => `data-action="plugin-page" data-file="${esc(m.file)}" data-page="${esc(page)}"${id && ` data-id="${esc(id)}"`}`;
      const first = n.items[0];
      const at = first ? open(first.page, n.items.length === 1 ? first.id : '') : open(m.pages[0]!.page);
      const sub = n.items.map((i) => i.title).join(', ');
      const rows = n.items.slice(0, 2).map((i) => `<li><div class="grow"><b>${esc(i.title)}</b><span>${esc(i.text ?? '')}</span></div><button class="btn sm" ${open(i.page, i.id)}>${esc(i.action || 'Open')}</button></li>`);
      return `<section class="home-app"><button class="home-app-head" ${open(first?.page ?? m.pages[0]!.page)}>${window.CS.menuMark(m)}<span class="grow"><b>${esc(n.title)}</b><span class="home-app-sub">${esc(sub || m.title)}</span></span>${icon('chevron', 'chev')}</button>
        <button class="btn sm home-app-open" ${at}>${esc((n.items.length === 1 && first!.action) || 'Open')}</button>${rows.length ? `<ul>${rows.join('')}</ul>` : ''}</section>`;
    };
    const apps = PHONE ? '' : o.pluginMenus.map(app).join('');
    return apps && `<h2>From your apps</h2>${apps}`;
  }

  views.home = {
    detected: null,
    previews: 0,
    starting: false,
    async enter(route) {
      if (route.compose) Object.assign(S.draft, { text: route.compose, closes: route.closes ?? '' });
      if (route.scenario) S.draft.scenario = route.scenario;
      // Once: a reload must not put them back over what you typed or chose since.
      if (route.compose !== undefined || route.scenario) {
        const { compose: _compose, scenario: _scenario, closes: _closes, ...rest } = route;
        S.route = rest;
        persist();
      }
      $('#view')!.innerHTML = `
        <div class="home-split"><div class="page home">
          <header class="page-head inbox-head"><h1 data-region="home-title"></h1><p class="home-sub">Say it in your own words. You approve the plan before any code is written, and the push before anything leaves this machine.</p></header>
          <div data-region="onboarding"></div>
          <section class="composer card" data-region-static="composer"></section>
          <div data-region="health"></div>
          <div data-region="tasks"></div>
          <div data-region="machines"></div>
        </div><aside class="home-apps" data-region="home-apps" aria-label="From your apps"></aside></div>`;
      await loadOverview();
      if (!onScreen(views.home)) return; // you went on to another screen meanwhile
      // The first time in a folder: what agents may change there is asked before the first task.
      const o = S.overview!;
      if (o.root && !o.hasConfig && !o.tasks.length && !PHONE && !S.ui.setupSkipped && route.compose === undefined && !S.draft.text) return go({ name: 'setup' });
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
      this.draw();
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
        <div class="finished-row home-unset"><div class="grow"><b>${esc(o!.rootName)} is not set up</b><div class="muted small">Agents find its folders by name, and no checks run after them.</div></div>${PHONE ? '' : `<button class="btn" data-action="nav" data-name="setup">Set it up</button>`}</div>` : o!.config && !o!.config.ok ? `
        <div class="banner error">${icon('alert')}<div><b>The config has errors, so tasks cannot start.</b><ul>${o!.config.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>` : '');
      $('.page.home')?.classList.toggle('first-day', !o!.tasks.length);
      patch('home-title', esc(homeTitle(o!.tasks)));
      patch('health', homeHealth(o!.health));
      patch('tasks', this.tasksHtml(o!.tasks));
      patch('machines', machinesHtml(o!.machines));
      patch('home-apps', appsHtml(o!));
    },
    apps: null,
    async loadApps() {
      if (this.apps || PHONE) return;
      this.apps = [];
      const got = await call('pluginCatalog').catch(() => null);
      this.apps = got?.plugins ?? null;
      if (this.apps && onScreen(views.home)) this.render();
    },
    /** What to begin with, and what else can be brought in, while there are no tasks. */
    firstDay() {
      const known = this.scenarioIds();
      const ideas = IDEAS.filter((x) => known.includes(x.id)).map((x) => `<button class="idea" data-action="idea" data-id="${x.id}">${icon(scInfo(x.id).icon)}<b>${x.title}</b><span>${x.text}</span></button>`);
      const apps = (this.apps ?? []).filter((p) => p.installed !== 'listed').map((p) => `<li>${window.CS.pluginIcon({ name: p.title, icon: p.icon })}<div class="grow"><b>${esc(p.title)}</b><span>${esc(p.description)}</span></div><button class="btn sm" data-action="app-add" data-name="${esc(p.name)}">Add</button></li>`);
      return `<p class="ideas-lead">Or begin with something small</p><div class="ideas">${ideas.join('')}</div>
        ${apps.length ? `<h2 class="bring">Bring in what you already use</h2><p class="muted small">Each one becomes an app in the rail.</p><ul class="bring-list">${apps.join('')}</ul>` : ''}`;
    },
    tasksHtml(tasks) {
      if (!tasks.length) {
        void this.loadApps();
        return this.firstDay();
      }
      const groups = [
        { id: 'attention', title: 'Your turn', open: true },
        { id: 'running', title: 'Working now', open: true },
        { id: 'stopped', title: 'Paused', open: true },
      ];
      const active = groups
        .map((g) => {
          const list = tasks.filter((t) => t.status.group === g.id);
          if (!list.length) return '';
          const collapsed = S.ui[`group-${g.id}`] === undefined ? !g.open : S.ui[`group-${g.id}`];
          return `<section class="group g-${g.id} ${collapsed ? 'collapsed' : ''}">
            <button class="group-head" data-action="toggle-group" data-id="${g.id}"><span>${g.title}</span>${collapsed ? `<span class="count">${list.length}</span>` : ''}${icon('chevron', 'chev')}</button>
            <div class="cards">${list.map(taskCard).join('')}</div>
          </section>`;
        })
        .join('');
      return `${active}${finishedRow(tasks)}`;
    },
    renderComposer() {
      const o = S.overview;
      const disabled = !o!.root || (o!.config && !o!.config.ok);
      $('[data-region-static="composer"]')!.innerHTML = `
        <label class="sr-only" for="composer-text">What should the agents do?</label>
        <textarea id="composer-text" class="composer-text" rows="2" placeholder="${esc(scInfo(this.scenario()).placeholder)}" ${disabled ? 'disabled' : ''}>${esc(S.draft.text)}</textarea>
        <div class="composer-detect" data-region="detect"></div>
        <div class="composer-files" data-region="files"></div>
        <div class="composer-bar">
          <div class="scenarios" data-region="scenarios"></div>
          <div data-region="repos"></div>
          <div data-region="effort-all"></div>
          <div data-region="more-button"></div>
          <div class="composer-actions">
            ${this.attachButton()}
            <button class="btn primary" data-action="start" id="start-btn" title="⌘↵" ${disabled ? 'disabled' : ''}>${icon('play')}<span data-region="start-label">Start</span></button>
          </div>
        </div>`;
      this.draw();
      autosize($('#composer-text'));
    },
    /** What the composer shows of the draft beside its words: the scenario, the repos, the effort, its files, and how much else is set. */
    draw() {
      this.renderScenario();
      this.renderFiles();
      const c = okConfig();
      patch('repos', c && c.repos.length > 1 ? this.reposMenu(c.repos) : '');
      patch('effort-all', c ? this.effortMenu(c) : '');
      const d = S.draft;
      const set = d.instructions.length + d.no.length + Object.keys(d.model).length + [d.group, d.auto, d.awake, d.key, d.base].filter(Boolean).length;
      patch('more-button', `<button class="btn ghost more-options" data-action="nav" data-name="newtask" aria-label="Every option of this task" title="Every option of this task: who plays, group, instructions, start branch, plan approval">${icon('dots')}${set ? `<span class="nb run" title="${plural(set, 'more option')} set">${set}</span>` : ''}</button>`);
    },
    /** The repos the task may change: all of them, or the ones ticked. */
    reposMenu(repos) {
      const on = this.draftRepos();
      const label = on.length === repos.length ? 'All repos' : on.length < 3 ? on.join(', ') : `${on.length} of ${repos.length} repos`;
      const item = (r: string) => `<button class="sc-pick" role="menuitemcheckbox" aria-checked="${on.includes(r)}" data-action="toggle-repo" data-name="${esc(r)}">${on.includes(r) ? icon('check') : '<span class="ic"></span>'}<span class="sc-text"><b>${esc(r)}</b></span></button>`;
      return `<span class="menu-wrap extra-select repos-select">
        <button class="sc-current" data-action="eff-menu" aria-haspopup="menu" title="The repositories this task may change">${icon('repo')}${esc(label)}${icon('chevron', 'sc-caret')}</button>
        <div class="menu sc-menu" role="menu"><div class="menu-title">The task may change</div>${repos.map((r) => `<div class="sc-item">${item(r)}</div>`).join('')}</div>
      </span>`;
    },
    draftRepos() {
      const all = okConfig()?.repos ?? [];
      const kept = all.filter((r) => S.draft.repos.includes(r));
      return kept.length ? kept : all;
    },
    /** One effort for every agent of the task; each its own is on the New task screen. */
    effortMenu(c) {
      const own = (a: AgentSummary) => S.draft.effort[a.name];
      const on = c.agents.filter((a) => a.enabled && (a.scenario || 'deliver') === this.scenario() && !S.draft.no.includes(a.name));
      const levels = new Set(on.map(own));
      const one = levels.size === 1 ? [...levels][0] ?? '' : null;
      const label = one === null ? 'Mixed effort' : one ? EFFORT_WORDS[one] ?? one : 'Usual effort';
      const item = ({ level, text, hint }: EffortItem) => `<button role="menuitemradio" aria-checked="${one === level}" data-action="set-effort" data-name="*" data-level="${level}" class="${one === level ? 'current' : ''}">${one === level ? icon('check') : '<span class="ic"></span>'}<b>${text}</b><span class="muted small">${hint}</span></button>`;
      return `<span class="menu-wrap"><button class="sc-current eff-all" data-action="eff-menu" aria-haspopup="menu" title="How hard every agent of this task thinks">${icon('gauge')}${esc(label)}${icon('chevron', 'sc-caret')}</button>
        <div class="menu eff-menu" role="menu"><div class="menu-title">Effort of every agent of this task</div>
          ${item({ level: '', text: 'Usual', hint: 'as each agent is set' })}
          ${EFFORT_LEVELS.map((l) => item({ level: l, text: EFFORT_WORDS[l] ?? l, hint: l })).join('')}
        </div></span>`;
    },
    // ---------- the files that go with the task ----------
    files: [],
    /** On the phone there is none: what it sends is kept small. */
    attachButton() {
      return PHONE ? '' : `<button class="icon-btn" data-action="attach" aria-label="Attach files" title="Attach files: a screenshot, a log. You can also paste or drop them here.">${icon('clip')}</button><input type="file" id="attach-input" data-change="attach-picked" multiple hidden>`;
    },
    renderFiles() {
      patch('files', this.files.map((f, i) => `<span class="chip file-chip" title="${esc(`${f.name} · ${size(f.size)}`)}">${icon(/\.(png|jpe?g|gif|webp|svg)$/i.test(f.name) ? 'image' : 'doc')}<span class="file-name">${esc(f.name)}</span><button data-action="detach" data-i="${i}" aria-label="${esc(`Remove ${f.name}`)}" title="Remove">${icon('x')}</button></span>`).join(''));
    },
    async attach(list) {
      if (PHONE) return;
      for (const f of list) {
        if (this.files.length >= MAX_FILES) return toast(`At most ${MAX_FILES} files go with a task`, 'warn');
        if (!f.size || f.size > MAX_FILE_BYTES) {
          toast(`${f.name} ${f.size ? `is larger than ${size(MAX_FILE_BYTES)}` : 'is empty'}`, 'warn');
          continue;
        }
        const data = await readBase64(f).catch(() => '');
        if (data) this.files.push({ name: f.name || 'file', size: f.size, data });
        else toast(`${f.name} could not be read`, 'error');
        this.renderFiles();
      }
    },
    /** The scenario the composer shows: your pick, else what the words suggest (from the last preview). */
    scenario() {
      return this.pickedScenario() || (this.detected !== null && this.scenarioIds().includes(this.detected) ? this.detected : 'deliver');
    },
    pickedScenario() {
      return S.draft.scenario && S.draft.scenario !== 'auto' && this.scenarioIds().includes(S.draft.scenario) ? S.draft.scenario : null;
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
          <button class="sc-current sc-${info.custom ? 'custom' : sc}" data-action="eff-menu" aria-haspopup="menu" title="${esc(`${info.hint}${auto(sc) ? '\n\nPicked from your words; choose another to change it.' : ''}`)}">${icon(info.icon)}${esc(info.label)}${auto(sc) ? '<span class="sc-auto">auto</span>' : ''}${icon('chevron', 'sc-caret')}</button>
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
      patch('start-label', info.kind === 'readiness' ? 'Check' : info.kind === 'audit' ? 'Audit' : 'Start');
      const ta = $<HTMLTextAreaElement>('#composer-text');
      if (ta) ta.placeholder = info.placeholder;
    },
    preview() {
      debounce('preview', async () => {
        const full = S.route.name === 'newtask';
        if (S.route.name !== 'home' && !full) return;
        const text = S.draft.text.trim();
        const asked = ++this.previews;
        if (!text && !S.draft.key) return patch('detect', '');
        let p: Preview;
        try {
          p = await call('preview', { text: S.draft.text, auto: S.draft.auto, no: S.draft.no, key: S.draft.key || undefined, effort: S.draft.effort, scenario: S.draft.scenario, base: S.draft.base || undefined, ...this.limited() });
        } catch (e) {
          if (asked !== this.previews) return;
          return patch('detect', `<span class="detect error">${icon('alert')}${esc(e instanceof Error ? e.message : String(e))}</span>`);
        }
        if (asked !== this.previews) return;
        if (!p.ok) return patch('detect', `<span class="detect error">${icon('alert')}${esc(p.error)}</span>`);
        if (p.empty) {
          if (this.detected) {
            this.detected = null;
            drawDraft();
          }
          return patch('detect', '');
        }
        const detected = p.scenarioDetected ? p.scenarioName : null;
        if (detected !== this.detected) {
          this.detected = detected;
          drawDraft();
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
          ${full ? '' : `<div class="detect-outline">${outlineHtml(p.outline, colors)}</div>`}`
        );
      }, 250);
    },
    /** What a draft kept to some repos says of them. */
    limited() {
      const all = okConfig()?.repos ?? [];
      const on = this.draftRepos();
      return on.length && on.length < all.length ? { repos: on } : {};
    },
    async start(later = false) {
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
        // Only your pick is sent: the last preview may be of other words, and the engine reads the ones it gets.
        const scenario = this.pickedScenario() ?? undefined;
        const model = Object.fromEntries(Object.entries(S.draft.model).filter(([name]) => c && c.agents.some((a) => a.name === name)));
        r = await attempt('start', { text: S.draft.text, auto: S.draft.auto, no: S.draft.no, key: S.draft.key || undefined, effort: S.draft.effort, scenario, group, instructions, base: S.draft.base || undefined, model, ...this.limited(), ...(this.files.length && { files: this.files.map(({ name, data }) => ({ name, data })) }), ...(S.draft.awake && { awake: S.draft.awake }), ...(later && { later }) });
      } finally {
        this.starting = false;
        btn.disabled = false;
        btn.classList.remove('busy');
      }
      if (!r) return;
      if (S.draft.closes) closeTab(S.draft.closes);
      S.draft = emptyDraft();
      this.files = [];
      dropScreen('newtask');
      this.detected = null;
      persist();
      if (later) {
        toast(`${r.taskId} is saved. Start it when you are ready.`, 'ok');
        return void go({ name: 'home' });
      }
      toast(r.created ? `Started ${r.taskId}` : `Continuing ${r.taskId}`, 'ok');
      void go({ name: 'task', taskId: r.taskId });
    },
  };
})();
