// New task: the same draft as Home's composer, with every option a task has: its scenario, who plays and at what model
// and effort, the repos it may change, its group, your instructions, and what happens while it runs. Registers
// `views.newtask` on window.CS (app.js).

interface NewTaskView extends View {
  /** The branches the start field offers, once read. */
  startBranches: string[] | null;
  loadStartBranches(): Promise<void>;
  /** Draws every option from the draft. */
  draw(): void;
  scenarioCards(): string;
  who(agents: AgentSummary[]): string;
  group(groups: TaskGroup[]): string;
  tell(instructions: TaskInstruction[]): string;
  whileItRuns(delivers: boolean): string;
  extraEditorHtml(): string;
  /** The instructions a group can tick, as toggles; `ticked` are on. */
  defaultsHtml(ticked: string[]): string;
}

interface OptionRow {
  title: string;
  sub?: string;
  body: string;
}

// Merged into the Views of globals.d.ts: the compiler sees `views.newtask` as a NewTaskView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  newtask: NewTaskView;
}

(function () {
  const { $, EFFORT_HINT, EFFORT_LEVELS, GROUP_TYPES, S, SCENARIO_INFO, agentAv, autosize, awakeMenu, call, esc, icon, loadOverview, modelChoices, okConfig, onScreen, patch, persist, pickRepo, plural, scInfo, views } = window.CS;

  /** What a built-in scenario does, in a few words. */
  const SCENARIO_LINE: Record<string, string> = { deliver: 'Plan, code, tests, review, pull requests', readiness: 'Is the ticket really done?', audit: 'A report, no changes' };

  const START_LABEL: Record<string, string> = { readiness: 'Start the check', audit: 'Start the audit' };

  const row = ({ title, sub = '', body }: OptionRow) => `<section class="nt-row"><div class="nt-label"><h2>${title}</h2>${sub ? `<span>${sub}</span>` : ''}</div><div class="nt-body">${body}</div></section>`;

  const tick = ({ on, label, attrs, title = '' }: { on: boolean; label: string; attrs: string; title?: string }) =>
    `<label class="nt-tick" title="${esc(title)}"><input type="checkbox" ${attrs} ${on ? 'checked' : ''}><span>${esc(label)}</span></label>`;

  /** An agent's menu stays open while you pick its model, then its effort. */
  function reopen(name: string) {
    $(`.nt-agent .menu-wrap[data-agent="${CSS.escape(name)}"]`)?.classList.add('open');
  }

  views.newtask = {
    startBranches: null,
    async enter(route) {
      if (route.compose) Object.assign(S.draft, { text: route.compose, closes: route.closes ?? '' });
      if (route.scenario) S.draft.scenario = route.scenario;
      if (route.compose !== undefined || route.scenario) {
        S.route = { name: 'newtask' };
        persist();
      }
      await loadOverview();
      if (!onScreen(views.newtask)) return; // you went on to another screen meanwhile
      const c = S.overview!.config;
      const disabled = !S.overview!.root || (c && !c.ok) ? 'disabled' : '';
      $('#view')!.innerHTML = `
        <div class="nt">
          <div class="nt-page">
            <h1>New task</h1>
            <section class="composer card">
              <label class="sr-only" for="composer-text">What should the agents do?</label>
              <textarea id="composer-text" class="composer-text" rows="2" placeholder="${esc(scInfo(views.home.scenario()).placeholder)}" ${disabled}>${esc(S.draft.text)}</textarea>
              <div class="nt-attached"><div class="composer-detect" data-region="detect"></div><div class="composer-files" data-region="files"></div>${views.home.attachButton()}</div>
            </section>
            <div data-region="nt-config"></div>
            <div data-region="nt-scenario"></div>
            <div data-region="nt-who"></div>
            ${row({
              title: 'Where',
              sub: '<span data-region="nt-where-sub"></span>',
              body: `<div class="nt-ticks" data-region="nt-repos"></div>
                <label class="nt-base" title="The task's branches start from it and its PRs go into it, in each repo where origin has it; the others start from their own base. The planner reads the code there, whatever is checked out."><span class="muted">Branch off</span><span class="nt-branch">${icon('branch')}<input id="composer-base" class="input" list="composer-base-list" placeholder="each repo's own" value="${esc(S.draft.base)}" spellcheck="false" autocomplete="off"></span><datalist id="composer-base-list"></datalist></label>`,
            })}
            <div data-region="nt-group"></div>
            <div data-region="extra-group"></div>
            <div data-region="nt-tell"></div>
            <div data-region="extra-instruction"></div>
            <div data-region="nt-run"></div>
            ${row({
              title: 'Task key',
              sub: 'What it is known by',
              body: `<input id="composer-key" class="input nt-key" placeholder="Chosen for you" value="${esc(S.draft.key)}" spellcheck="false" aria-label="Task key"><span class="muted small">A Jira issue keeps its key. The key of a task that exists continues it.</span>`,
            })}
          </div>
          <footer class="nt-foot"><div>
            <span class="muted grow" data-region="nt-budget"></span>
            <button class="btn ghost" data-action="save-draft" ${disabled}>Save as a draft</button>
            <button class="btn primary" data-action="start" id="start-btn" title="⌘↵" ${disabled}>${icon('play')}<span data-region="start-label">Start the task</span></button>
          </div></footer>
        </div>`;
      const ta = $<HTMLTextAreaElement>('#composer-text')!;
      autosize(ta);
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      this.draw();
      views.home.preview();
      void this.loadStartBranches();
    },
    async refresh() {
      await loadOverview();
      this.draw();
    },
    draw() {
      views.home.renderFiles();
      const o = S.overview!;
      const c = okConfig();
      patch('nt-config', !o.root
        ? `<div class="banner warn">${icon('folder')}<div><b>Open the folder that holds your repositories first.</b></div></div>`
        : o.config && !o.config.ok
          ? `<div class="banner error">${icon('alert')}<div><b>The config has errors, so tasks cannot start.</b><ul>${o.config.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>`
          : '');
      const info = scInfo(views.home.scenario());
      const delivers = info.kind === 'deliver';
      patch('start-label', START_LABEL[info.kind] ?? 'Start the task');
      if (!c) return;
      patch('nt-scenario', row({ title: 'Scenario', sub: 'What happens, step by step', body: this.scenarioCards() }));
      const seen = new Set<string>();
      const agents = views.home.scenarioAgents(views.home.scenario()).filter((a) => a.enabled && !seen.has(a.name) && seen.add(a.name));
      patch('nt-who', row({ title: 'Who plays', sub: 'Only for this task', body: this.who(agents) }));
      patch('nt-where-sub', delivers ? 'Repositories it may change' : 'Repositories it reads');
      const on = views.home.draftRepos();
      patch('nt-repos', c.repos.length ? c.repos.map((r) => tick({ on: on.includes(r), label: r, attrs: `data-change="draft-repo" data-name="${esc(r)}"` })).join('') : `<span class="muted">Any repository in the folder. <a data-action="nav" data-name="repos">Add them</a> to choose.</span>`);
      patch('nt-group', row({ title: 'Group', sub: 'An epic or a folder', body: this.group(c.groups) }));
      patch('nt-tell', row({ title: 'Also tell everyone', sub: 'What you keep repeating', body: this.tell(c.instructions) }));
      const editing = S.ui.extraEdit?.kind;
      patch('extra-group', editing === 'group' ? this.extraEditorHtml() : '');
      patch('extra-instruction', editing === 'instruction' ? this.extraEditorHtml() : '');
      autosize($('[data-key="extra-text"]'));
      patch('nt-run', row({ title: 'While it runs', body: this.whileItRuns(delivers) }));
      patch('nt-budget', c.budgetUsd ? `It pauses at $${c.budgetUsd} and asks you.` : 'It has no budget: its cost never pauses it.');
    },
    scenarioCards() {
      const sc = views.home.scenario();
      const picked = S.draft.scenario === sc;
      const ids = views.home.scenarioIds();
      // The built-in three, and the one picked when it is another; the rest are in the menu.
      const first = ids.filter((id) => SCENARIO_INFO[id]);
      const cards = first.includes(sc) ? first : [...first.slice(0, 2), sc];
      const rest = ids.filter((id) => !cards.includes(id));
      const card = (id: string) => {
        const x = scInfo(id);
        const on = id === sc;
        return `<button class="nt-card" role="radio" aria-checked="${on}" data-action="set-scenario" data-id="${esc(id)}" title="${esc(x.hint)}"><b>${icon(x.icon)}${esc(x.label)}${on && !picked && id !== 'deliver' ? '<span class="sc-auto" title="Picked from your words">auto</span>' : ''}</b><span>${esc(SCENARIO_LINE[id] ?? x.hint)}</span></button>`;
      };
      const item = (id: string) => {
        const x = scInfo(id);
        return `<div class="sc-item"><button class="sc-pick" data-action="set-scenario" data-id="${esc(id)}">${icon(x.icon)}<span class="sc-text"><b>${esc(x.label)}</b><span class="muted small extra-text">${esc(x.hint)}</span></span></button></div>`;
      };
      return `<div class="nt-cards" role="radiogroup" aria-label="Scenario">${cards.map(card).join('')}</div>
        <span class="menu-wrap sc-select"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="Other scenarios" title="Other scenarios">${icon('dots')}</button>
          <div class="menu sc-menu" role="menu">${rest.map(item).join('')}<div class="sc-foot"><button class="sc-manage" data-action="nav" data-name="scenarios">${icon('edit')}Manage scenarios…</button></div></div></span>`;
    },
    who(agents) {
      if (!agents.length) return `<span class="muted">Nobody is on in this scenario. <a data-action="nav" data-name="agents">Agents</a></span>`;
      const models = modelChoices(S.overview!.defaults).filter(([v]) => v !== 'inherit');
      const item = ({ action, name, value, on, text, hint = '' }: { action: string; name: string; value: string; on: boolean; text: string; hint?: string }) =>
        `<button role="menuitemradio" aria-checked="${on}" data-action="${action}" data-name="${esc(name)}" data-level="${esc(value)}" class="${on ? 'current' : ''}">${on ? icon('check') : '<span class="ic"></span>'}<b>${esc(text)}</b>${hint ? `<span class="muted small">${esc(hint)}</span>` : ''}</button>`;
      const one = (a: AgentSummary) => {
        const off = S.draft.no.includes(a.name);
        const model = S.draft.model[a.name];
        const effort = S.draft.effort[a.name];
        const usual = { model: a.actual.modelName || a.model, effort: a.actual.effort || a.effort || '' };
        const modelName = model ? models.find(([v]) => v === model)?.[1] ?? model : usual.model;
        const now = [modelName, effort || usual.effort].filter(Boolean).join(', ');
        const menu = `<div class="menu nt-menu" role="menu">
          <div class="menu-title">Model</div>
          ${item({ action: 'set-model', name: a.name, value: '', on: !model, text: 'As configured', hint: usual.model })}
          ${models.map(([v, l]) => item({ action: 'set-model', name: a.name, value: v, on: model === v, text: l })).join('')}
          <div class="menu-title">Effort</div>
          ${item({ action: 'set-effort', name: a.name, value: '', on: !effort, text: 'As configured', hint: usual.effort })}
          ${EFFORT_LEVELS.map((l) => item({ action: 'set-effort', name: a.name, value: l, on: effort === l, text: l, hint: EFFORT_HINT[l] ?? '' })).join('')}
        </div>`;
        return `<div class="nt-agent ${off ? 'off' : ''}">
          ${agentAv(a)}<span class="nt-name" title="${esc(a.description)}">${esc(a.name)}</span>
          <span class="menu-wrap" data-agent="${esc(a.name)}"><button class="nt-select ${model || effort ? 'picked' : ''}" data-action="eff-menu" aria-haspopup="menu" aria-label="${esc(`Model and effort of ${a.name}: ${now}`)}" ${off ? 'disabled' : ''}><span>${esc(now || 'As configured')}</span>${icon('chevron')}</button>${menu}</span>
          <label class="switch" title="${esc(off ? `${a.name} sits this task out` : `${a.name} takes part`)}"><input type="checkbox" data-change="draft-agent" data-name="${esc(a.name)}" ${off ? '' : 'checked'} aria-label="${esc(`${a.name} takes part`)}"><span class="track"></span></label>
        </div>`;
      };
      return `<div class="nt-agents" style="--rows:${Math.ceil(agents.length / 2)}">${agents.map(one).join('')}</div>`;
    },
    group(groups) {
      const group = groups.find((g) => g.id === S.draft.group);
      const tools = (g: TaskGroup) =>
        `<button class="icon-btn" data-action="extra-edit" data-kind="group" data-id="${esc(g.id)}" title="Edit ${esc(g.label)}">${icon('edit')}</button><button class="icon-btn extra-del" data-action="extra-delete" data-kind="group" data-id="${esc(g.id)}" title="Delete ${esc(g.label)}">${icon('trash')}</button>`;
      const item = (g: TaskGroup) => `<div class="sc-item ${group === g ? 'current' : ''}">
          <button class="sc-pick" role="menuitemradio" aria-checked="${group === g}" data-action="set-group" data-id="${esc(g.id)}">${icon(group === g ? 'check' : 'folder')}<span class="sc-text"><b>${esc(g.label)}</b><span class="muted small">${GROUP_TYPES[g.type]}${g.jira ? ` · ${esc(g.jira)}` : ''}${g.instructions ? ' · with instructions' : ''}${g.defaultInstructions ? ` · ticks ${plural(g.defaultInstructions.length, 'instruction')}` : ''}${g.oneBranch ? ' · one branch' : ''}</span></span></button>${tools(g)}
        </div>`;
      const adds = [group?.instructions || group?.defaultInstructions?.length ? 'Its instructions are added by themselves' : '', group?.oneBranch ? 'Its tasks share one branch' : ''].filter(Boolean).join(' · ');
      return `<span class="menu-wrap extra-select group-select">
          <button class="nt-select" data-action="eff-menu" aria-haspopup="menu">${icon('folder')}<span>${group ? esc(group.label) : 'No group'}</span>${group?.jira ? `<span class="muted">${esc(group.jira)}</span>` : ''}${icon('chevron')}</button>
          <div class="menu sc-menu" role="menu">
            <div class="sc-item ${group ? '' : 'current'}"><button class="sc-pick" role="menuitemradio" aria-checked="${!group}" data-action="set-group" data-id="">${group ? '<span class="ic"></span>' : icon('check')}<span class="sc-text"><b>No group</b><span class="muted small">The task stands on its own</span></span></button></div>
            ${groups.map(item).join('')}
            <div class="sc-foot"><button class="sc-manage" data-action="extra-new" data-kind="group">${icon('plus')}New group…<span class="muted small">an epic, a story or a group, with its Jira key if it has one</span></button></div>
          </div>
        </span>${adds ? `<span class="muted">${adds}</span>` : ''}`;
    },
    tell(instructions) {
      const one = (x: TaskInstruction) => `<span class="nt-said">${tick({ on: S.draft.instructions.includes(x.id), label: x.label, title: x.text, attrs: `data-change="draft-instruction" data-id="${esc(x.id)}"` })}<button class="icon-btn" data-action="extra-edit" data-kind="instruction" data-id="${esc(x.id)}" aria-label="${esc(`Edit ${x.label}`)}" title="Edit">${icon('edit')}</button></span>`;
      return `<div class="nt-ticks">${instructions.length ? instructions.map(one).join('') : '<span class="muted">Write down what you keep telling the agents, then tick it for the tasks that need it.</span>'}</div>
        <button class="btn ghost sm" data-action="extra-new" data-kind="instruction">${icon('plus')}New</button>`;
    },
    whileItRuns(delivers) {
      const awake = S.draft.awake;
      const tool = S.overview!.awake;
      const wake = `<label class="switch"><input type="checkbox" data-change="draft-stay-awake" ${awake ? 'checked' : ''}><span class="track"></span><span>Keep this computer awake</span></label>${awake || (tool && !tool.path) ? awakeMenu({ scope: 'draft', choice: awake }) : ''}`;
      return `<div class="nt-ticks">${wake}${delivers ? `<label class="switch" title="The plan goes straight to development, without waiting for you"><input type="checkbox" id="composer-auto" ${S.draft.auto ? 'checked' : ''}><span class="track"></span><span>Skip my approval of the plan</span></label>` : ''}</div>`;
    },
    /** The branches the start field offers: origin's, as last fetched. */
    async loadStartBranches() {
      if (!this.startBranches) this.startBranches = await call('startBranches').catch(() => [] as string[]);
      const list = $('#composer-base-list');
      if (list) list.innerHTML = this.startBranches.map((b) => `<option value="${esc(b)}"></option>`).join('');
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
        <div class="row"><button class="btn primary sm" data-action="extra-save">${icon('check')}${e.id ? 'Save' : group ? 'Add group' : 'Add instruction'}</button><button class="btn ghost sm" data-action="extra-cancel">Cancel</button>${e.id && !group ? `<button class="btn ghost sm" data-action="extra-delete" data-kind="instruction" data-id="${esc(e.id)}">${icon('trash')}Delete</button>` : ''}<span class="muted small">Saved to <code>.claudestrator/config.yaml</code>${e.id ? '; tasks already started keep what they had' : ''}.</span></div>
      </div>`;
    },
    defaultsHtml(ticked) {
      const all = okConfig()?.instructions ?? [];
      if (!all.length) return '<span class="muted small">No instructions yet: add them with <b>New</b> beside “Also tell everyone”.</span>';
      return all
        .map((x) => {
          const on = ticked.includes(x.id);
          return `<button class="chip ${on ? 'on' : ''}" data-action="extra-default" data-id="${esc(x.id)}" aria-pressed="${on}" title="${esc(x.text)}">${icon(on ? 'check' : 'plus')}${esc(x.label)}</button>`;
        })
        .join('');
    },
    actions: {
      'set-model': (el) => {
        const { name, level } = el.dataset;
        const { [name]: _, ...rest } = S.draft.model;
        S.draft.model = level ? { ...rest, [name]: level } : rest;
        persist();
        views.newtask.draw();
        reopen(name);
      },
      'save-draft': () => views.home.start(true),
    },
    changes: {
      'draft-agent': (el) => {
        const { name } = el.dataset;
        S.draft.no = el.checked ? S.draft.no.filter((x) => x !== name) : [...S.draft.no, name];
        persist();
        views.newtask.draw();
        views.home.preview();
      },
      'draft-repo': (el) => {
        pickRepo(el.dataset.name);
        // The last one stays ticked: nothing changed in the draft, so the box is put back by hand.
        el.checked = views.home.draftRepos().includes(el.dataset.name);
      },
      'draft-instruction': (el) => {
        const { id } = el.dataset;
        S.draft.instructions = el.checked ? [...S.draft.instructions, id] : S.draft.instructions.filter((x) => x !== id);
        persist();
      },
      'draft-stay-awake': (el) => {
        S.draft.awake = el.checked ? { minutes: null } : null;
        persist();
        views.newtask.draw();
      },
    },
  };
})();
