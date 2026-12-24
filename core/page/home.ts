// Home: the composer a task starts from (its words, scenario, agents, group and instructions, how long the computer
// stays awake) and the tasks under it. Registers `views.home` on window.CS (app.js).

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
  moreOpen(): boolean;
  renderMore(): void;
  renderExtras(): void;
  extraEditorHtml(): string;
  /** The instructions a group can tick, as toggles; `ticked` are on. */
  defaultsHtml(ticked: string[]): string;
  preview(): void;
  start(): Promise<void>;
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

// Merged into the Views of globals.d.ts: the compiler sees `views.home` as a HomeView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  home: HomeView;
}

(function () {
  const { $, EFFORT_LEVELS, GROUP_TYPES, S, SCENARIO_INFO, agentColor, ago, attempt, autosize, awakeMenu, call, clock, closeTab, debounce, esc, go, homeHealth, icon, loadOverview, miniSteps, money, newDot, okConfig, onScreen, outlineHtml, patch, persist, plural, scInfo, sevCounts, shake, statusMark, toast, views, warnTip } = window.CS;

  const EXAMPLES = [
    'Add input validation to the signup form: email format, password ≥ 12 chars, show errors inline',
    'Fix: the orders list shows times in UTC instead of the user\'s time zone',
    'PROJ-123',
  ];

  const EFFORT_HINTS: Record<string, string> = { low: 'fastest, cheapest', medium: 'balanced', high: 'thorough', xhigh: 'very thorough', max: 'deepest, slowest' };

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
    return tasks.length ? 'Nothing waits for you' : 'What should be done first?';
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

  function taskCard(t: Card) {
    const live = t.status.key === 'running' ? t.live : null;
    let cta = '';
    if (t.status.key === 'waiting') cta = `<button class="btn you" data-action="open-task" data-id="${t.taskId}">${esc(t.checkpoint?.id === 'approve-plan' ? 'Read the plan' : t.checkpoint?.id === 'confirm-push' ? 'Review and push' : 'Decide')}</button>`;
    else if (t.status.resumable) cta = `<button class="btn" data-action="run" data-id="${t.taskId}">${icon('play')}${t.status.key === 'ready' && t.phase === 'intake' ? 'Start' : 'Resume'}</button>`;
    else if (t.status.key === 'running' || t.status.key === 'queued') cta = `<button class="btn ghost" data-action="stop" data-id="${t.taskId}">${icon('stop')}Stop</button>`;
    const prs = Object.entries(t.prs || {});
    // One line says how it is; the rest is what tells it from another task.
    const line = t.error ? `<div class="tc-error">${icon('alert')}${esc(t.error.message)}</div>` : `<div class="tc-line">${esc(t.queued ? `Queued: ${t.queued}` : t.checkpoint ? t.checkpoint.hint : live ? live.text : t.status.label)}</div>`;
    const facts = [
      `<span class="mono">${esc(t.taskId)}</span>`,
      t.group ? esc(t.group.jira || t.group.label) : '',
      t.scenario && t.scenario !== 'deliver' ? esc(t.scenarioLabel || scInfo(t.scenario).label) : '',
      t.branch ? esc(t.branch) : '',
      t.cost ? money(t.cost) : '',
      live && live.since ? `<span data-since="${live.since}"></span>` : ago(t.updatedAt),
    ].filter(Boolean);
    return `<article class="task-card tone-${t.status.tone}" data-action="open-task" data-id="${t.taskId}" tabindex="0">
      <div class="tc-main">
        <div class="tc-title">${statusMark(t)}<span class="tt-title">${esc(t.title)}</span>${newDot(t)}</div>
        ${line}
        <div class="tc-meta">${miniSteps(t.mini)}${t.result && t.result.kind === 'audit' ? sevCounts(t.result.counts ?? {}) : ''}<span class="tc-facts">${facts.join(' · ')}</span></div>
      </div>
      <div class="tc-side">
        ${prs.length ? prs.map(([r, u]) => `<a class="chip link-chip" data-action="open-url" data-url="${esc(u)}">${icon('pr')}${esc(r)}</a>`).join('') : ''}
        ${cta}
      </div>
    </article>`;
  }

  views.home = {
    detected: null,
    starting: false,
    startBranches: null,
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
        <div class="page home">
          <header class="page-head inbox-head"><h1 data-region="home-title"></h1></header>
          <div data-region="onboarding"></div>
          <section class="composer card" data-region-static="composer"></section>
          <div data-region="health"></div>
          <div data-region="tasks"></div>
          <div data-region="machines"></div>
        </div>`;
      await loadOverview();
      if (!onScreen(views.home)) return; // you went on to another screen meanwhile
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
      patch('home-title', esc(homeTitle(o!.tasks)));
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
        { id: 'attention', title: 'Your turn', open: true },
        { id: 'running', title: 'Working now', open: true },
        { id: 'stopped', title: 'Paused', open: true },
      ];
      const active = groups
        .map((g) => {
          const list = tasks.filter((t) => t.status.group === g.id);
          if (!list.length) return '';
          const collapsed = S.ui[`group-${g.id}`] === undefined ? !g.open : S.ui[`group-${g.id}`];
          return `<section class="group ${collapsed ? 'collapsed' : ''}">
            <button class="group-head" data-action="toggle-group" data-id="${g.id}"><span>${g.title}</span><span class="count">${list.length}</span>${icon('chevron', 'chev')}</button>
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
          <div data-region="effort-all"></div>
          <div data-region="more-button"></div>
          <div class="composer-actions">
            <button class="btn primary" data-action="start" id="start-btn" ${disabled ? 'disabled' : ''}>${icon('play')}<span data-region="start-label">Start</span><kbd>⌘↵</kbd></button>
          </div>
        </div>
        <div data-region="extra-editor"></div>
        <div class="composer-more" id="composer-more" ${this.moreOpen() ? '' : 'hidden'}>
          <div class="composer-row">
            <div class="composer-extras" data-region="instructions"></div>
            <span data-region="awake"></span>
            <span data-region="auto-switch"></span>
          </div>
          <div class="agents-chips" data-region="agent-chips"></div>
          <div class="field-row">
            <label class="field"><span>Task key <span class="muted">(optional)</span></span><input id="composer-key" class="input" placeholder="e.g. PROJ-123, or any id" value="${esc(S.draft.key)}" spellcheck="false"></label>
            <p class="muted small">By default a Jira issue keeps its key, a Confluence page becomes DOC-&lt;id&gt; and a description gets a time-based id. Starting a task that already exists continues it.</p>
          </div>
          <div class="field-row">
            <label class="field"><span>Start from branch <span class="muted">(optional)</span></span><input id="composer-base" class="input mono" list="composer-base-list" placeholder="each repo's base (main)" value="${esc(S.draft.base)}" spellcheck="false" autocomplete="off"><datalist id="composer-base-list"></datalist></label>
            <p class="muted small">The task's branches start from it and its PRs go into it, in each repo where origin has it; the others start from their own base. The planner reads the code there, whatever is checked out. <code>--base release/2.x</code> in the text says the same.</p>
          </div>
        </div>`;
      this.loadStartBranches();
      this.renderAgentsChips();
      this.renderExtras();
      this.renderAwake();
      autosize($('#composer-text'));
    },
    /** The rest of the options shows when you ask for it, and while a key or a branch is typed there. */
    moreOpen() {
      return Boolean(S.ui.composerMore || S.draft.key || S.draft.base);
    },
    /** The button of the rest of the options, with how many of them are set while they are out of sight. */
    renderMore() {
      const open = this.moreOpen();
      const d = S.draft;
      const set = d.instructions.length + (d.auto ? 1 : 0) + d.no.length + (d.awake ? 1 : 0);
      patch('more-button', `<button class="btn ghost more-options" data-action="composer-more" aria-expanded="${open}" aria-controls="composer-more" title="Instructions, agents, plan approval, task key, start branch">${icon('sliders')}${set && !open ? `<span class="nb run" title="${plural(set, 'option')} set">${set}</span>` : ''}</button>`);
      $('#composer-more')?.toggleAttribute('hidden', !open);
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
      if (!c) {
        patch('effort-all', '');
        patch('agent-chips', '');
        return;
      }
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
        'effort-all',
        `<span class="menu-wrap"><button class="sc-current eff-all" data-action="eff-menu" title="Set the effort of every agent for this task">${icon('gauge')}Effort: <b>${esc(allLabel)}</b><span class="sc-caret">▾</span></button>${menu({ name: '*', configured: '', current: levels.size === 1 && on.some(own) ? [...levels][0] : '' })}</span>`
      );
      this.renderMore();
      patch(
        'agent-chips',
        `<span class="muted small chips-label">Agents</span>${enabled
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
      this.renderMore();
    },
    renderExtras() {
      const c = okConfig();
      if (!c) {
        patch('extras', '');
        patch('instructions', '');
        patch('extra-editor', '');
        return;
      }
      const group = c.groups.find((g) => g.id === S.draft.group);
      const picked = c.instructions.filter((x) => S.draft.instructions.includes(x.id));
      const tools = ({ kind, id, label }: ToolsArgs) =>
        `<button class="icon-btn" data-action="extra-edit" data-kind="${kind}" data-id="${esc(id)}" title="Edit ${esc(label)}">${icon('edit')}</button><button class="icon-btn extra-del" data-action="extra-delete" data-kind="${kind}" data-id="${esc(id)}" title="Delete ${esc(label)}">${icon('trash')}</button>`;
      const groupItem = (g: TaskGroup) => `<div class="sc-item ${group === g ? 'current' : ''}">
          <button class="sc-pick" role="menuitemradio" aria-checked="${group === g}" data-action="set-group" data-id="${esc(g.id)}">${icon(group === g ? 'check' : 'folder')}<span class="sc-text"><b>${esc(g.label)}</b><span class="muted small">${GROUP_TYPES[g.type]}${g.jira ? ` · ${esc(g.jira)}` : ''}${g.instructions ? ' · with instructions' : ''}${g.defaultInstructions ? ` · ticks ${plural(g.defaultInstructions.length, 'instruction')}` : ''}${g.oneBranch ? ' · one branch' : ''}</span></span></button>${tools({ kind: 'group', id: g.id, label: g.label })}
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
        </span>`
      );
      patch(
        'instructions',
        `<span class="menu-wrap extra-select instructions-select">
          <button class="sc-current ${picked.length ? 'picked' : ''}" data-action="eff-menu" aria-haspopup="menu" title="${esc(picked.length ? `Every agent of the task follows: ${picked.map((x) => x.label).join(', ')}` : 'Instructions of your own every agent of the task follows')}">${icon('list')}${instructionsLabel}<span class="sc-caret">▾</span></button>
          <div class="menu sc-menu" role="menu">
            ${c.instructions.length ? c.instructions.map(instructionItem).join('') : '<div class="muted small extra-empty">None yet: write down what you keep telling the agents, then tick it for the tasks that need it.</div>'}
            <div class="sc-foot"><button class="sc-manage" data-action="extra-new" data-kind="instruction">${icon('plus')}New instruction…<span class="muted small">your own words, read by every agent of the task</span></button></div>
          </div>
        </span>`
      );
      this.renderMore();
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
        ${group ? `<label class="check-line"><input type="checkbox" data-change="extra-one-branch" ${e.oneBranch ? 'checked' : ''}><span><b>One branch for the group.</b> Its tasks run one after another on one branch, each adding its commit, with one PR per repo for them all. Off: each task has a branch and PRs of its own.</span></label>` : ''}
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
      if (S.draft.closes) closeTab(S.draft.closes);
      S.draft = { text: '', no: [], auto: false, key: '', effort: {}, scenario: 'auto', group: '', instructions: [], awake: null, base: '', closes: '' };
      this.detected = null;
      persist();
      toast(r.created ? `Started ${r.taskId}` : `Continuing ${r.taskId}`, 'ok');
      go({ name: 'task', taskId: r.taskId });
    },
  };
})();
