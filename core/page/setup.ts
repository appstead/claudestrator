// Setup: the wizard that writes a workspace's first config.yaml from the repos found in it. Registers `views.setup` on
// window.CS (app.js).

/** A repo of the setup wizard: what was found, plus whether it is ticked and which of its checks are. */
interface SetupRepo extends Omit<FoundRepo, 'gates'> {
  on: boolean;
  outside?: boolean;
  gates: (SuggestedGate & { on: boolean })[];
}

interface SetupView extends View {
  repos: SetupRepo[];
  /** The plugins of the catalog this project has not, and the ones picked. */
  apps: CatalogPluginView[];
  picked: Set<string>;
  toggleApp(name: string): void;
  prefs: { language: string; gitMode: GitMode; map: boolean };
  render(): void;
  create(): Promise<void>;
}

// Merged into the Views of globals.d.ts: the compiler sees `views.setup` as a SetupView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  setup: SetupView;
}

(function () {
  const { $, LOGO, S, agentAv, attempt, call, esc, go, icon, loadOverview, onScreen, patch, plural, tilde, toast, views } = window.CS;

  /** A repo with no commit for this long is offered unticked. */
  const STALE_MS = 365 * 24 * 3600 * 1000;
  const yearsSince = (iso: string | null): number => (iso ? Math.floor((Date.now() - Date.parse(iso)) / STALE_MS) : 0);

  /** The way of a task in a picture: a plan, code in two repos side by side, a review. */
  const wayHtml = (): string => {
    const box = (output: string, label: string, cls = '') => `<span class="fr-box ${cls}">${agentAv({ output, color: { plan: 'blue', code: 'green', verdict: 'orange' }[output] })}<b>${label}</b>${cls === 'done' ? icon('check') : ''}</span>`;
    return `<div class="fr-way" aria-hidden="true">${box('plan', 'Plan', 'done')}<span class="fr-pair">${box('code', 'api', 'on')}${box('code', 'web', 'on')}</span>${box('verdict', 'Review', 'later')}</div>`;
  };

  /** What is found of the tools, in a line: what is missing comes with how to get it. */
  function toolsHtml(h: HealthSummary | null | undefined): { ok: boolean; title: string; text: string } {
    if (!h || h.checking) return { ok: false, title: 'Looking for Claude Code', text: 'Checking the tools…' };
    const fix = {
      claude: 'Install it from <a data-action="open-url" data-url="https://docs.claude.com/en/docs/claude-code/setup">docs.claude.com</a> or set its path in Settings.',
      git: 'Agents work in git repositories: install it first.',
    };
    if (!h.claude.ok) return { ok: false, title: 'Claude Code is not ready', text: `${esc(h.claude.error || '')}. ${fix.claude}` };
    if (!h.git.ok) return { ok: false, title: 'Git is not found', text: fix.git };
    const who = S.overview?.account.email || S.overview?.account.label || '';
    const forges = [
      h.gh.ok ? `GitHub CLI${h.gh.account ? ` as ${esc(h.gh.account)}` : ''}` : '',
      h.glab.ok ? `GitLab CLI${h.glab.account ? ` as ${esc(h.glab.account)}` : ''}` : '',
    ].filter(Boolean);
    const lacks = [
      h.gh.ok ? '' : 'To open pull requests on GitHub, run <code>gh auth login</code>.',
      h.glab.ok || !h.glab.installed ? '' : 'For GitLab, run <code>glab auth login</code>.',
    ].filter(Boolean);
    return { ok: true, title: 'Claude Code is ready', text: [`${who ? `Signed in as ${esc(who)}. ` : ''}${['Git', ...forges].join(' and ')} ${forges.length ? 'are' : 'is'} here too.`, ...lacks].join(' ') };
  }

  views.setup = {
    repos: [],
    apps: [],
    picked: new Set(),
    prefs: { language: 'English', gitMode: 'branch', map: false },
    async enter() {
      await loadOverview();
      if (!onScreen(views.setup)) return;
      const o = S.overview;
      if (!o!.root) return go({ name: 'home' });
      if (o!.hasConfig) {
        $('#view')!.innerHTML = `<div class="page narrow"><div class="empty-state">${icon('check', 'big ok')}<h2>${esc(o!.rootName)} is set up</h2><p>Change repos and checks, agents or settings any time.</p>
          <div class="row center"><button class="btn" data-action="nav" data-name="repos">${icon('repo')}Repos & checks</button><button class="btn" data-action="nav" data-name="agents">${icon('users')}Agents</button><button class="btn" data-action="nav" data-name="settings">${icon('gear')}Settings</button></div></div></div>`;
        return;
      }
      const detected = await call('detect');
      if (!onScreen(views.setup)) return;
      this.repos = detected.repos.map((r) => ({ ...r, on: !yearsSince(r.lastCommit), gates: r.gates.map((g) => ({ ...g, on: true })) }));
      this.prefs = { language: 'English', gitMode: 'branch', map: this.repos.length > 1 };
      this.picked = new Set();
      $('#view')!.innerHTML = `<div class="first-run"><section class="fr-pitch"><span class="logo">${LOGO}</span><h1>Give a task to a team, not to a chat</h1><p>One agent plans, others write code in each repository, others review. You approve the plan and the push.</p>${wayHtml()}</section><section class="fr-steps" data-region="setup"></section></div>`;
      this.render();
      const catalog = await call('pluginCatalog').catch(() => null);
      if (!onScreen(views.setup)) return;
      this.apps = (catalog?.plugins ?? []).filter((p) => p.installed !== 'listed');
      this.render();
    },
    toggleApp(name) {
      if (!this.picked.delete(name)) this.picked.add(name);
      this.render();
    },
    refresh() {
      this.render();
    },
    render() {
      const o = S.overview!;
      if (o.hasConfig) return;
      const step = ({ mark, title, text, body = '' }: { mark: string; title: string; text: string; body?: string }) => `<div class="fr-step">${mark}<div class="grow"><h2>${title}</h2><p>${text}</p>${body}</div></div>`;
      const n = (k: number) => `<span class="fr-no">${k}</span>`;
      const tools = toolsHtml(o.health);
      const repo = (r: SetupRepo, i: number) => {
        const on = r.gates.filter((g) => g.on).map((g) => g.name);
        const old = yearsSince(r.lastCommit);
        const what = old ? `last commit ${plural(old, 'year')} ago` : [r.stack[0], on.length ? `checks: ${on.join(', ')}` : 'no checks'].filter(Boolean).join(', ');
        return `<div class="fr-repo ${r.on ? '' : 'off'}"><input type="checkbox" class="tick" data-change="setup-repo" data-i="${i}" aria-label="Agents may change ${esc(r.name)}" ${r.on ? 'checked' : ''}>
          <details data-key="repo-${esc(r.dir)}"><summary><b>${esc(r.name)}</b><span>${esc(what)}</span>${icon('chevron', 'chev')}</summary>
            <label class="field"><span>Name</span><input class="input sm" data-input="setup-name" data-i="${i}" value="${esc(r.name)}" spellcheck="false"></label>
            <p class="muted small"><span class="mono">${esc(tilde(r.dir))}</span>${r.baseBranch ? `, from ${esc(r.baseBranch)}` : ''}</p>
            <div class="fr-gates">${r.gates.length ? r.gates.map((g, j) => `<button class="gate-chip ${g.on ? 'on' : ''}" data-action="setup-gate" data-i="${i}" data-j="${j}" aria-pressed="${g.on}">${icon(g.on ? 'check' : 'x')}${esc(g.name)}<code>${esc(g.cmd)}</code></button>`).join('') : '<span class="muted small">No checks found. Add them later under Repos & checks.</span>'}</div>
          </details></div>`;
      };
      const app = (p: CatalogPluginView) => `<button class="fr-app" role="checkbox" aria-checked="${this.picked.has(p.name)}" data-action="setup-app" data-name="${esc(p.name)}" title="${esc(p.description)}">${window.CS.pluginIcon({ name: p.title, icon: p.icon })}<span class="tick-mark" aria-hidden="true">${icon('check')}</span><b>${esc(p.title)}</b></button>`;
      const { language, gitMode, map } = this.prefs;
      const way = (value: GitMode, ic: string, title: string, text: string) => `<label class="radio-card ${gitMode === value ? 'on' : ''}"><input type="radio" name="gitmode" value="${value}" data-change="setup-git" ${gitMode === value ? 'checked' : ''}><b>${icon(ic)}${title}</b><span>${text}</span></label>`;
      patch('setup', `<h1>Set up ${esc(o.rootName)}</h1>
        ${step({ mark: tools.ok ? `<span class="fr-no ok">${icon('check')}</span>` : n(1), title: tools.title, text: tools.text })}
        ${step({ mark: n(2), title: 'Which repositories may agents change?', text: this.repos.length ? 'Found in this folder. Their checks run after an agent changes them.' : `No git repositories in ${esc(o.rootName)}. Add one, or go on: agents then work in the folders the plan names.`, body: `<div class="fr-repos">${this.repos.map(repo).join('')}</div><button class="btn ghost sm" data-action="setup-pick">${icon('plus')}Add one from elsewhere</button>` })}
        ${this.apps.length ? step({ mark: n(3), title: 'What do you work with?', text: 'Each one adds an app to your rail. You can do it later.', body: `<div class="fr-apps">${this.apps.map(app).join('')}</div>` }) : ''}
        <details class="fr-more" data-key="how"><summary>${icon('chevron', 'chev')}How agents work</summary>
          <label class="field"><span>Language of plans, reviews and pull requests</span><select class="input" data-change="setup-lang">${o.languages.map((l) => `<option ${l === language ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
          <div class="radio-cards">${way('branch', 'branch', 'In your checkout', 'Agents switch your repositories to the task’s branch. They must be clean, one task at a time.')}${way('worktree', 'folder', 'In a copy of its own', 'Each task gets its own copies, out of your repositories. Tasks can run side by side.')}</div>
          <label class="check-line"><input type="checkbox" data-change="setup-map" ${map ? 'checked' : ''}><span>Make a workspace map every agent reads first: what each repository is and how they talk (<code>.claudestrator/workspace.md</code>)</span></label>
        </details>
        <div class="fr-do"><button class="btn primary lg" data-action="setup-create">Open the workspace</button><button class="btn ghost lg" data-action="setup-skip">Skip</button></div>`);
    },
    async create() {
      const repos = this.repos.filter((r) => r.on).map((r) => ({ name: r.name, path: r.path, role: r.role, baseBranch: r.baseBranch, stack: r.stack, gates: r.gates.filter((g) => g.on).map(({ name, cmd }) => ({ name, cmd })) }));
      const r = await attempt('setup', { repos, language: this.prefs.language, gitMode: this.prefs.gitMode, map: this.prefs.map });
      if (!r) return;
      // Each is asked about in the host's own dialog: what it clones and runs, and who gets it.
      for (const name of this.picked) await window.CS.installPlugin('catalog', name);
      toast('Workspace is set up. Describe your first task.', 'ok');
      go({ name: 'home', compose: '' });
    },
  };
})();
