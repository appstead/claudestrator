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
  prefs: { language: string; gitMode: GitMode; map: boolean };
  render(): void;
  create(): Promise<void>;
}

interface ToolArgs {
  ok: boolean | undefined;
  name: string;
  text: string | undefined;
  fix?: string | undefined;
}

// Merged into the Views of globals.d.ts: the compiler sees `views.setup` as a SetupView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  setup: SetupView;
}

(function () {
  const { $, S, attempt, call, esc, go, icon, loadOverview, onScreen, toast, views } = window.CS;

  views.setup = {
    repos: [],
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
      this.repos = detected.repos.map((r) => ({ ...r, on: true, gates: r.gates.map((g) => ({ ...g, on: true })) }));
      this.prefs = { language: 'English', gitMode: 'branch', map: this.repos.length > 1 };
      this.render();
    },
    render() {
      const o = S.overview;
      const h = o!.health;
      const repoRows = this.repos.length
        ? this.repos
            .map(
              (r, i) => `<div class="setup-repo ${r.on ? '' : 'off'}">
          <label class="sr-check"><input type="checkbox" data-change="setup-repo" data-i="${i}" ${r.on ? 'checked' : ''}></label>
          <div class="sr-main">
            <div class="sr-title"><input class="input inline" data-input="setup-name" data-i="${i}" value="${esc(r.name)}" spellcheck="false" aria-label="Repo name">${r.path !== r.name ? `<span class="muted mono small" title="${esc(r.dir || r.path)}">${esc(String(r.path).replace(/^\/Users\/[^/]+/, '~'))}</span>` : ''}${r.outside ? '<span class="chip small">outside the workspace</span>' : ''}${r.stack.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}${r.baseBranch ? `<span class="muted small">${icon('branch')}${esc(r.baseBranch)}</span>` : ''}</div>
            <div class="sr-gates">${r.gates.length ? r.gates.map((g, j) => `<button class="gate-chip ${g.on ? 'on' : ''}" data-action="setup-gate" data-i="${i}" data-j="${j}" title="${esc(g.cmd)}">${icon(g.on ? 'check' : 'x')}${esc(g.name)}<code>${esc(g.cmd)}</code></button>`).join('') : '<span class="muted small">No checks found. Add them later under Repos & checks.</span>'}</div>
          </div>
        </div>`
            )
            .join('')
        : `<div class="banner info">${icon('info')}<div>No git repositories found in ${esc(o!.rootName)}. Add them from anywhere on disk below, or continue: agents then work in folders named by the plan.</div></div>`;
      const tool = ({ ok, name, text, fix }: ToolArgs) => `<div class="tool-check ${ok ? 'ok' : 'bad'}">${icon(ok ? 'check' : 'alert')}<b>${name}</b><span>${esc(text || '')}</span>${!ok && fix ? `<span class="fix">${fix}</span>` : ''}</div>`;
      $('#view')!.innerHTML = `
        <div class="page narrow setup">
          <h1>${icon('wand')}Set up ${esc(o!.rootName)}</h1>
          <p class="lead">Three quick choices. Everything ends up in <code>.claudestrator/config.yaml</code>, which you can edit here later or commit for your team.</p>
          <section class="card step-card"><div class="step-no">1</div><div class="step-body">
            <h3>Tools</h3>
            ${h && !h.checking ? `${tool({ ok: h.claude.ok, name: 'Claude Code CLI', text: h.claude.ok ? h.claude.version : h.claude.error, fix: 'Install it from <a data-action="open-url" data-url="https://docs.claude.com/en/docs/claude-code/setup">docs.claude.com</a> or set its path in Settings.' })}
            ${tool({ ok: h.git.ok, name: 'Git', text: h.git.version })}
            ${tool({ ok: h.gh.ok, name: 'GitHub CLI', text: h.gh.ok ? `logged in${h.gh.account ? ` as ${h.gh.account}` : ''}` : h.gh.error, fix: 'Optional: needed only to open PRs and read GitHub issues. Run <code>gh auth login</code>.' })}
            ${tool({ ok: h.glab.ok, name: 'GitLab CLI', text: h.glab.ok ? `logged in${h.glab.account ? ` as ${h.glab.account}` : ''}` : h.glab.error, fix: 'Optional: needed only for repos and issues on GitLab. Run <code>glab auth login</code>.' })}` : '<div class="muted">Checking…</div>'}
          </div></section>
          <section class="card step-card"><div class="step-no">2</div><div class="step-body">
            <h3>Repositories agents may change</h3>
            <p class="muted small">Each check (gate) runs after an agent changes the repo. If one fails, the agent gets the output and fixes it.</p>
            <div class="setup-repos">${repoRows}</div>
            <div class="row"><button class="btn sm" data-action="setup-pick">${icon('folder')}Add a repository from disk…</button><span class="muted small">any folder on this laptop; a folder with several repos works too</span></div>
          </div></section>
          <section class="card step-card"><div class="step-no">3</div><div class="step-body">
            <h3>How agents work</h3>
            <div class="field-row">
              <label class="field"><span>Language of plans, reviews and PR descriptions</span>
                <select class="input" data-change="setup-lang">${o!.languages.map((l) => `<option ${l === this.prefs.language ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
            </div>
            <div class="radio-cards">
              <label class="radio-card ${this.prefs.gitMode === 'branch' ? 'on' : ''}"><input type="radio" name="gitmode" value="branch" data-change="setup-git" ${this.prefs.gitMode === 'branch' ? 'checked' : ''}><b>${icon('branch')}Branch in your checkout</b><span>Agents switch your repos to the task branch. Simple; your repos must be clean, one task at a time.</span></label>
              <label class="radio-card ${this.prefs.gitMode === 'worktree' ? 'on' : ''}"><input type="radio" name="gitmode" value="worktree" data-change="setup-git" ${this.prefs.gitMode === 'worktree' ? 'checked' : ''}><b>${icon('folder')}Separate worktree per task</b><span>Each task gets its own copy in its project's folder, out of your repos. Your checkouts are never touched; tasks can run in parallel.</span></label>
            </div>
            <label class="check-line"><input type="checkbox" data-change="setup-map" ${this.prefs.map ? 'checked' : ''}><span>Create a workspace map (<code>.claudestrator/workspace.md</code>) every agent reads first: what each repo is and the contracts between them</span></label>
          </div></section>
          <div class="setup-actions">
            <button class="btn ghost" data-action="go-home">Not now</button>
            <button class="btn primary lg" data-action="setup-create">${icon('check')}Create configuration</button>
          </div>
        </div>`;
    },
    async create() {
      const repos = this.repos.filter((r) => r.on).map((r) => ({ name: r.name, path: r.path, role: r.role, baseBranch: r.baseBranch, stack: r.stack, gates: r.gates.filter((g) => g.on).map(({ name, cmd }) => ({ name, cmd })) }));
      const r = await attempt('setup', { repos, language: this.prefs.language, gitMode: this.prefs.gitMode, map: this.prefs.map });
      if (!r) return;
      toast('Workspace is set up. Describe your first task.', 'ok');
      go({ name: 'home', compose: '' });
    },
  };
})();
