// The task screen: what needs you (checkpoint, permissions, errors), the step timeline, the agent's live
// output with a message box, the activity feed, files, ticket and plan.

interface TaskView extends View {
  load(first?: boolean): Promise<void>;
  loadTranscript(): Promise<void>;
  render(): void;
  refresh(): Promise<void>;
}

// Merges into `Views` of globals.d.ts, which is where the shell reads this screen.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  task: TaskView;
}

interface ChoiceArgs {
  value: string;
  label: string;
  extra?: string | undefined;
}

interface TabArgs {
  id: string;
  label: string;
  ic: string;
  count?: number | undefined;
}

interface FlowArmArgs {
  nodes: FlowNode[];
  label: string;
  taken: boolean;
}

interface SideArgs {
  text: unknown;
  cls: string;
  mark: string;
}

interface FixReviewTextArgs {
  d: TaskScreen;
  review: NonNullable<CheckpointContext['review']>;
  items: ReviewItemView[];
}

(function () {
  const { allowed, call, attempt, toast, icon, esc, md, $, $$, ago, clock, dur, money, size, plural, stepName, agentColor, OUTPUT_ICON, S, views, go, patch, persist, statusBadge, sourceChip, permissionCard, servicesWaitHtml, autosize, shake, fmtTokens, meter, level, effortTag, scenarioChip, groupChip, sevCounts, loopLimits, SCENARIO_INFO, pipeRowHtml, pipeEditors, pipeDragging, modelChoices, EFFORT_LABEL, awakeMenu, awakePick, awakeHours, closeMenus, PHONE } = window.CS;

  type ReadinessResult = Extract<TaskResult, { kind: 'readiness' }>;
  type AuditResult = Extract<TaskResult, { kind: 'audit' }>;
  type ToolResult = Extract<TranscriptItem, { type: 'tool_result' }>;

  interface CpOption {
    label: string;
    kind: 'primary' | 'secondary' | 'ghost' | 'warn';
    icon: string;
    feedback?: 'required' | 'optional';
    hint?: string;
  }
  interface CpUi {
    title: string;
    lead: string;
    options: Record<string, CpOption>;
    placeholder?: string;
  }

  const CP_UI: Record<string, CpUi> = {
    'approve-step': {
      title: 'Your approval',
      lead: 'The scenario waits for you here. Read what the step did, then let the task go on, or have the step run again with what to change.',
      options: {
        approve: { label: 'Approve and go on', kind: 'primary', icon: 'check' },
        retry: { label: 'Run it again', kind: 'secondary', icon: 'refresh', feedback: 'required' },
        stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' },
      },
      placeholder: 'What the step should do differently, e.g. "also cover the refund endpoint"',
    },
    'approve-plan': {
      title: 'Review the plan',
      lead: 'Nothing has changed in your repos yet. Approve the plan to start development, or tell the planner what to change.',
      options: {
        approve: { label: 'Approve plan', kind: 'primary', icon: 'check' },
        'approve-post': { label: 'Approve & post to Jira', kind: 'secondary', icon: 'jira' },
        change: { label: 'Request changes', kind: 'secondary', icon: 'edit', feedback: 'required' },
        stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' },
      },
      placeholder: 'What should the planner change? e.g. "Keep the API backwards compatible; add the field as optional"',
    },
    'gate-failure': {
      title: 'Checks are still red',
      lead: 'The agent tried to fix the failing checks but they stayed red. Let it try again (with a hint), or continue and the failure is noted in the PR.',
      options: {
        retry: { label: 'Let the agent fix it', kind: 'primary', icon: 'refresh', feedback: 'optional' },
        continue: { label: 'Continue with red checks', kind: 'warn', icon: 'alert' },
        stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' },
      },
      placeholder: 'A hint for the agent (optional), e.g. "the snapshot needs updating"',
    },
    'agent-failure': {
      title: 'An agent stopped early',
      lead: 'The step ended before the agent handed in a usable report. Retry it, optionally with guidance.',
      options: { retry: { label: 'Retry this step', kind: 'primary', icon: 'refresh', feedback: 'optional' }, stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' } },
      placeholder: 'Guidance for the retry (optional)',
    },
    'review-limit': {
      title: 'Review rounds used up',
      lead: 'The reviewer still has blocking findings after the last fix round.',
      options: {
        retry: { label: 'One more fix round', kind: 'primary', icon: 'refresh', feedback: 'optional' },
        continue: { label: 'Accept and continue', kind: 'secondary', icon: 'check', hint: 'Open findings go into the PR description.' },
        stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' },
      },
      placeholder: 'Priorities for the fix round (optional)',
    },
    'protected-changes': {
      title: "Apply the agent's changes to the repo's settings?",
      lead: "No agent writes Claude Code's or VS Code's settings (.claude/, .mcp.json, .vscode/): their hooks, permissions, MCP servers and tasks run outside the sandbox. The agent's changes to them are below. Applied, they go into the task's branch, where the review and the question before the push show them.",
      options: {
        apply: { label: 'Apply the changes', kind: 'primary', icon: 'check' },
        retry: { label: 'Let the agent write them', kind: 'secondary', icon: 'refresh', feedback: 'optional', hint: 'Runs the step again, to make what it tried with a command with its file tools.' },
        skip: { label: 'Leave them out', kind: 'secondary', icon: 'x', hint: 'The task goes on without them; make them yourself if they are needed.' },
        stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' },
      },
      placeholder: 'For a retry (optional), e.g. "take .claude/rules/forms.md as it is on origin/feat/checkout-revamp"',
    },
    'hook-failure': {
      title: 'A git hook rejected the commit',
      lead: 'Fix what the hook complains about (for example run the formatter in that repo), then retry.',
      options: { retry: { label: 'Retry the commit', kind: 'primary', icon: 'refresh' }, stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' } },
    },
    split: {
      title: 'The ticket has sub-tasks',
      lead: 'Work on the ticket you gave, or have its sub-tasks become tasks of their own too: they are listed under Active in the side rail, not started, and you start each when you want it. Nothing runs until you choose.',
      options: {
        continue: { label: 'Only this ticket', kind: 'primary', icon: 'play', hint: 'This task works on the whole ticket; no task is made for its sub-tasks.' },
        both: { label: 'This ticket and its sub-tasks', kind: 'secondary', icon: 'plus', hint: 'The sub-tasks become tasks, and this task works on the whole ticket too.' },
        close: { label: 'Only its sub-tasks', kind: 'secondary', icon: 'check', hint: 'The sub-tasks become tasks and do the work; this task closes.' },
      },
    },
    'confirm-push': {
      title: 'Push and open draft PRs?',
      lead: 'Everything is committed locally on the task branch. Nothing leaves your machine until you choose.',
      options: {
        push: { label: 'Push & open draft PRs', kind: 'primary', icon: 'pr' },
        'push-comment': { label: 'Push, open PRs & comment in Jira', kind: 'secondary', icon: 'jira' },
        local: { label: 'Keep it local', kind: 'secondary', icon: 'commit', hint: 'Branches and commits stay; push them yourself later.' },
      },
    },
    'post-review': {
      title: 'Post the review to the pull request?',
      lead: 'The reviewers are done. Below is what would be posted: comments on the lines the pull request changed, and one summary with the rest. Nothing is posted until you choose.',
      options: {
        post: { label: 'Post the review', kind: 'primary', icon: 'pr' },
        skip: { label: 'Finish without posting', kind: 'secondary', icon: 'check', hint: 'The review stays here, in the steps and their reports.' },
      },
    },
  };


  /** What the screen remembers between refreshes. */
  const T: {
    taskId: string;
    d: TaskScreen | null;
    tab: string;
    viewKey: string | null;
    follow: boolean;
    /** What the transcript as loaded holds of the items pushed around its read. */
    edge: LoadedEdge | null;
    /** Transcript loads started: only the latest one's reply is shown. */
    loads: number;
    /** Whether a transcript is on its way; pushed items wait for it in `held`. */
    loading: boolean;
    held: TranscriptItem[];
    /** The message each step of the task is writing, followed from the screen's start, the step on screen or not. */
    live: LiveTexts;
    cpKey: string | null;
    feedback: string;
    /** Audit findings shown: 'all' or one severity. */
    sev: string;
    /** Your answers to the open questions of the plan on screen (asked at `at`), by question: what you picked, your words. */
    answers: { at: string | null; byQ: Record<number, { pick: string; text: string }> };
    /** The pull requests you ticked or unticked for a review, by link; the rest are as `reviewPicked` has them. */
    prPick: Record<string, boolean>;
    /** Whether the reviews of the ticked pull requests are being started. */
    reviewing: boolean;
    /** Where each repo of a queued task would start, and could, once asked for its worktrees' pickers. */
    starts: RepoStart[] | null;
    /** The repos another start branch is picked for. */
    bases: Record<string, string>;
    /** The room the screen has, in px, and what watches it. */
    width: number;
    resized: ResizeObserver | null;
  } = {
    taskId: '',
    d: null,
    tab: 'output',
    viewKey: null,
    follow: true,
    edge: null,
    loads: 0,
    loading: false,
    held: [],
    live: window.liveTexts(),
    cpKey: null,
    feedback: '',
    sev: 'all',
    answers: { at: null, byQ: {} },
    prPick: {},
    reviewing: false,
    starts: null,
    bases: {},
    width: 1104,
    resized: null,
  };

  const VERDICT_UI: Record<string, { label: string; icon: string; tone: string; lead: string }> = {
    ready: { label: 'Ready', icon: 'check', tone: 'ok', lead: 'Every acceptance criterion is met, with evidence in the code.' },
    not_ready: { label: 'Not ready', icon: 'x', tone: 'error', lead: 'Some criteria are not met, or a gap blocks the release.' },
    needs_check: { label: 'Needs a human check', icon: 'eye', tone: 'warn', lead: 'What the code can show is done; some criteria can only be verified by hand.' },
  };
  const CRITERION_UI: Record<string, { label: string; icon: string }> = { met: { label: 'met', icon: 'check' }, partial: { label: 'partial', icon: 'alert' }, not_met: { label: 'not met', icon: 'x' }, unverifiable: { label: 'check by hand', icon: 'eye' } };
  const SEVERITIES = ['critical', 'high', 'medium', 'low'];
  const COMMENT_WHAT: Record<string, string> = { plan: 'the plan', prs: 'the PR links', report: 'the report' };
  /** The built-in scenario that reviews a pull request (config-builtin.ts). */
  const PR_REVIEW = 'pr-review';

  /** A field of untyped JSON, such as the input of a tool call. */
  const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

  /** What the retry after approved services tells the agent: nothing of its work was wrong. */
  const SERVICES_APPROVED = 'Nothing of your work was wrong: the checks could not run, because a service they need waited for the user to let it run outside the sandbox, and the user has now. Change nothing for this; hand in your report as it was, and the checks run again.';

  const FIX_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

  /**
   * The two terminals a button opens Claude Code in, each with the model and effort its caret picked (remembered in
   * `S.ui`): "Fix in chat" for a failure, on the account's defaults until you pick; "Fix in terminal" after a pull
   * request's review, on Opus at high effort until you pick.
   */
  const FIX_KINDS = {
    failure: {
      action: 'fix-in-chat', label: 'Fix in chat', go: 'Open the chat', cls: 'fix', ui: ['fixModel', 'fixEffort'], model: 'inherit', effort: '',
      title: 'Open Claude Code in a terminal with this failure, in the repo it is in, to find and fix its cause. Then retry here.',
    },
    review: {
      action: 'fix-review-terminal', label: 'Fix in terminal', go: 'Open the terminal', cls: 'review-fix', ui: ['reviewFixModel', 'reviewFixEffort'], model: 'opus', effort: 'high',
      title: "Open Claude Code in a terminal, in the pull request's worktree, to fix what the review found and push it to the pull request's branch. Then review it again.",
    },
  } as const;
  type FixKind = keyof typeof FIX_KINDS;
  interface FixButtonArgs {
    size: 'sm' | '';
    kind?: FixKind;
    title?: string;
  }
  /** The review's button while the review still asks whether to post it: one click finishes it too. */
  const REVIEW_FIX_NOW = "Finish the review without posting it, and open Claude Code in a terminal, in the pull request's worktree, to fix the ticked findings and push them to the pull request's branch.";
  const fixModel = (kind: FixKind = 'failure') => (S.ui[FIX_KINDS[kind].ui[0]] as string | undefined) || FIX_KINDS[kind].model;
  const fixEffort = (kind: FixKind = 'failure') => {
    const v = S.ui[FIX_KINDS[kind].ui[1]] as string | undefined;
    return FIX_EFFORTS.find((e) => e === (v ?? FIX_KINDS[kind].effort));
  };
  /** What the button says it runs with: nothing for the account's defaults. */
  const fixPick = (kind: FixKind = 'failure') => [fixModel(kind) === 'inherit' ? '' : fixModel(kind), fixEffort(kind) || ''].filter(Boolean).join(' · ');

  /**
   * Opens Claude Code in a terminal: with the failure shown next to it ("Fix in chat"), or with what a pull request's
   * review found. The caret picks the model and effort it runs with; the pick is remembered for the next time. `size`
   * matches the buttons next to it (`sm` in a banner); `title` says what a click does where it does more than open it.
   */
  function fixButton({ size, kind = 'failure', title = FIX_KINDS[kind].title }: FixButtonArgs) {
    const k = FIX_KINDS[kind];
    const model = fixModel(kind);
    const effort = fixEffort(kind) || '';
    const btn = size ? `btn ${size}` : 'btn';
    const models = modelChoices(S.overview && S.overview.defaults);
    if (!models.some(([v]) => v === model)) models.push([model, model]);
    return `<span class="menu-wrap fix-wrap">
      <span class="split-btn"><button class="${btn}" data-action="${k.action}" title="${esc(title)}">${icon('sparkles')}${k.label}<span class="${k.cls}-pick muted">${esc(fixPick(kind))}</span></button><button class="${btn} split-caret" data-action="eff-menu" title="Model and effort for the fix" aria-label="Model and effort">▾</button></span>
      <div class="menu fix-menu">
        <div class="menu-title">Claude Code fixes it with</div>
        <label class="field"><span>Model</span><select class="input" data-change="${k.cls}-model">${models.map(([v, l]) => `<option value="${esc(v)}" ${v === model ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <label class="field"><span>Effort</span><select class="input" data-change="${k.cls}-effort"><option value="" ${effort ? '' : 'selected'}>${esc(EFFORT_LABEL['']!)}</option>${FIX_EFFORTS.map((e) => `<option value="${e}" ${e === effort ? 'selected' : ''}>${esc(EFFORT_LABEL[e]!)}</option>`).join('')}</select></label>
        <button data-action="${k.action}">${icon('terminal')}${k.go}</button>
      </div>
    </span>`;
  }

  /** The pick changed: every such Fix button says so, without drawing the checkpoint again (that would drop what you typed). */
  const showFixPick = (kind: FixKind = 'failure') => {
    for (const el of $$(`.${FIX_KINDS[kind].cls}-pick`)) el.textContent = fixPick(kind);
  };

  /** A pick of the model or effort a Fix button runs with, kept for the next time. */
  const pickFix = (kind: FixKind, which: 0 | 1, value: string) => {
    S.ui[FIX_KINDS[kind].ui[which]] = value;
    persist();
    showFixPick(kind);
  };

  const colors = () => Object.fromEntries(((S.overview && S.overview.config && S.overview.config.ok && S.overview.config.agents) || []).map((a) => [a.name, a.color]));

  /** The findings of the review on screen you unticked, by id. */
  const untickedFindings = () => $$<HTMLInputElement>('.rv-pick').filter((c) => !c.checked).map((c) => c.dataset.id ?? '').filter(Boolean);

  /** Finishes a review without posting it, for its findings to be fixed: whether it did. */
  const finishToFix = async (at: string): Promise<boolean> => {
    const omit = untickedFindings();
    if (!$$<HTMLInputElement>('.rv-pick').some((c) => c.checked)) {
      toast('Tick the findings to fix', 'warn');
      return false;
    }
    const buttons = $$<HTMLButtonElement>('.checkpoint button');
    buttons.forEach((b) => (b.disabled = true));
    const ok = (await attempt('answer', { taskId: T.taskId, checkpointId: 'post-review', option: 'skip', at, ...(omit.length && { omit }) })) !== undefined;
    buttons.forEach((b) => (b.disabled = false));
    if (ok) views.task.refresh();
    return ok;
  };

  const sendMessage = async () => {
    const ta = $<HTMLTextAreaElement>('#msg-text')!;
    const text = ta.value.trim();
    if (!text) return shake(ta);
    const r = await attempt('message', { taskId: T.taskId, text });
    if (r !== undefined) {
      ta.value = '';
      autosize(ta);
    }
  };

  views.task = {
    async enter(route) {
      Object.assign(T, { taskId: route.taskId ?? '', d: null, viewKey: null, follow: true, edge: null, loading: false, held: [], live: window.liveTexts(), cpKey: null, sev: 'all', tab: S.ui.taskTab || 'output', prPick: {}, reviewing: false, starts: null, bases: {} });
      $('#view')!.innerHTML = `
        <div class="page task-page">
          <button class="back" data-action="go-home">${icon('back')}All tasks</button>
          <div data-region="task-header"></div>
          <nav class="task-way" aria-label="The task's steps" data-region="task-way"></nav>
          <div data-region="task-alerts"></div>
          <div data-region="task-perms"></div>
          <div class="task-layout">
            <div class="task-work">
              <div data-region="task-checkpoint"></div>
              <div data-region="task-result"></div>
              <div data-region="task-pipeline"></div>
              <div class="task-main">
                <div class="tabs" data-region="task-tabs"></div>
                <div class="tab-body" data-tab="output">
                  <div class="transcript-head" data-region="transcript-head"></div>
                  <div class="transcript" id="transcript"></div>
                  <div data-region="message-box"></div>
                </div>
                <div class="tab-body" data-tab="activity" data-region="tab-activity"></div>
                <div class="tab-body" data-tab="files" data-region="tab-files"></div>
                <div class="tab-body" data-tab="ticket" data-region="tab-ticket"></div>
                <div class="tab-body" data-tab="flow" data-region="tab-flow"></div>
              </div>
            </div>
            <aside class="task-aside" data-region="task-aside"></aside>
          </div>
        </div>`;
      T.width = $('.task-page')?.clientWidth ?? T.width;
      // The way is laid out by the room it has: a window resized, the rail folded.
      T.resized = new ResizeObserver(([e]) => {
        const width = Math.round(e!.contentRect.width);
        if (!width || width === T.width) return;
        T.width = width;
        if (T.d) drawWay(T.d);
      });
      T.resized.observe($('.task-page')!);
      if (!S.overview) await window.CS.loadOverview();
      await this.load(true);
      if (route.focus === 'checkpoint') {
        const cp = $('.checkpoint');
        if (cp) cp.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
    leave() {
      T.resized?.disconnect();
      T.taskId = '';
    },
    async refresh() {
      await window.CS.loadOverview();
      await this.load(false);
    },
    onConfig() {
      this.refresh();
    },
    onPermission() {
      this.load(false);
    },
    async load(first) {
      let d: TaskScreen;
      try {
        d = await call('task', { taskId: T.taskId });
      } catch (e) {
        // The task is gone (deleted elsewhere): its screen has nothing left to show.
        if ((e as { code?: string }).code === 'no_task' && S.route.name === 'task' && S.route.taskId === T.taskId) {
          toast(e instanceof Error ? e.message : String(e), 'warn');
          go({ name: 'home' });
          return;
        }
        if (first) throw e;
        toast(e instanceof Error ? e.message : String(e), 'error');
        return;
      }
      if (S.route.name !== 'task' || S.route.taskId !== d.taskId) return;
      T.d = d;
      const liveKey = d.live && d.live.key;
      const agentSteps = d.steps.filter((s) => s.key);
      let want = T.viewKey;
      if (T.follow && liveKey) want = liveKey;
      if (!want || !agentSteps.some((s) => s.key === want)) want = (agentSteps.find((s) => s.status === 'running') ?? agentSteps[agentSteps.length - 1])?.key ?? null;
      const switched = want !== T.viewKey;
      T.viewKey = want;
      this.render();
      if (!d.canUseWorktree) Object.assign(T, { starts: null, bases: {} });
      else if (!T.starts) void loadStarts();
      if (switched || first) await this.loadTranscript();
    },
    async loadTranscript() {
      const key = T.viewKey;
      const n = ++T.loads;
      T.held = [];
      if (!key) {
        T.loading = false;
        T.edge = null;
        $('#transcript')!.innerHTML = emptyTranscript(T.d!);
        return;
      }
      // What is pushed meanwhile waits: it may be in the transcript too, and would otherwise show twice, or be wiped.
      T.loading = true;
      let items: TranscriptItem[];
      try {
        items = await call('transcript', { taskId: T.taskId, key });
      } finally {
        if (n === T.loads) T.loading = false;
      }
      if (key !== T.viewKey || n !== T.loads) return;
      T.edge = window.loadedEdge(items);
      const el = $('#transcript')!;
      el.innerHTML = items.length ? allowed(renderItems(items)) : `<div class="t-empty">${icon('clock')}Waiting for the agent's first words…</div>`;
      // The message its agent is writing, from its start (pieces are not in the transcript).
      if (T.live.writing(key) !== undefined) drawLive(el, true);
      const held = T.held;
      T.held = [];
      for (const item of held) appendItem(item);
      scrollTranscript(true);
    },
    render() {
      const d = T.d!;
      patch('task-header', headerHtml(d));
      drawWay(d);
      patch('task-alerts', alertsHtml(d));
      patch('task-perms', d.permissions.length ? `<div class="perm-strip">${d.permissions.map(permissionCard).join('')}</div>` : '');
      const cpKey = d.checkpointFull ? `${d.checkpointFull.id}@${d.checkpointFull.at}:${d.status.key}` : null;
      if (cpKey !== T.cpKey) {
        T.cpKey = cpKey;
        T.feedback = '';
        patch('task-checkpoint', d.checkpointFull ? checkpointHtml(d) : '');
      }
      patch('task-result', outcomeHtml(d));
      // A re-render would drop the chip being dragged.
      if (!pipeDragging()) patch('task-pipeline', pipelineHtml(d));
      patch('task-tabs', tabsHtml(d));
      for (const el of $$('.tab-body')) el.classList.toggle('active', el.dataset.tab === T.tab);
      patch('transcript-head', transcriptHead(d));
      patch('message-box', messageBox(d));
      if (T.tab === 'activity') patch('tab-activity', activityHtml(d));
      if (T.tab === 'files') patch('tab-files', filesHtml(d));
      if (T.tab === 'ticket') patch('tab-ticket', ticketHtml(d));
      if (T.tab === 'flow') patch('tab-flow', flowHtml(d));
      patch('task-aside', asideHtml(d));
    },
    onPush(msg) {
      if (msg.taskId !== T.taskId) return;
      if (msg.type === 'output') {
        if (msg.item.type === 'usage') {
          if (T.d) {
            T.d.liveUsage = { ...msg.item, key: msg.key };
            patch('transcript-head', transcriptHead(T.d));
          }
          return;
        }
        T.live.take(msg.key, msg.item);
        if (msg.key === T.viewKey) showItem(msg.item);
        else if (T.follow && T.d && (!T.d.live || T.d.live.key !== msg.key)) this.load(false);
      } else if (msg.type === 'live') {
        if (T.d) {
          T.d.live = msg.live;
          patch('transcript-head', transcriptHead(T.d));
          patch('task-header', headerHtml(T.d));
        }
        if (msg.live && msg.live.key && T.follow && msg.live.key !== T.viewKey) this.load(false);
      }
    },
    onSubmit(e) {
      if (!(e.target instanceof HTMLElement)) return;
      if (e.target.id === 'msg-text') {
        sendMessage();
        return;
      }
      if (e.target.id === 'cp-feedback') {
        const cp = T.d && T.d.checkpointFull;
        const ui = cp ? cpUi(cp) : undefined;
        const option = cp && ui ? submitOption(cp, ui) : undefined;
        const btn = option !== undefined ? $(`.checkpoint [data-option="${option}"]`) : null;
        if (btn) btn.click();
      }
    },
    actions: {
      'use-worktree': async () => {
        await attempt('useWorktree', { taskId: T.taskId, ...(Object.keys(T.bases).length && { bases: T.bases }) }, 'Started in its own worktree');
      },
      'task-awake': async (el) => {
        closeMenus();
        if (await attempt('setAwake', { taskId: T.taskId, awake: awakePick(el.dataset.minutes) })) await views.task.load(false);
      },
      'select-step': (el) => {
        const key = el.dataset.key;
        if (!key) return;
        T.viewKey = key;
        T.follow = Boolean(T.d!.live && T.d!.live.key === key);
        T.tab = 'output';
        S.ui.taskTab = 'output';
        persist();
        views.task.render();
        views.task.loadTranscript();
      },
      follow: () => {
        T.follow = true;
        views.task.load(false).then(() => views.task.loadTranscript());
      },
      tab: (el) => {
        T.tab = el.dataset.tab;
        S.ui.taskTab = T.tab;
        persist();
        views.task.render();
      },
      answer: async (el) => {
        const option = el.dataset.option;
        const checkpointId = T.d!.checkpointFull!.id;
        const spec = cpUi(T.d!.checkpointFull!).options[option];
        const ta = $<HTMLTextAreaElement>('#cp-feedback');
        const words = ta ? ta.value.trim() : '';
        // A revision of the plan carries your answers to its questions, when you gave other ones or it waits for them.
        const answers = checkpointId === 'approve-plan' && option === 'change' ? planAnswers(T.d!) : null;
        const withAnswers = Boolean(answers && (answers.changed || T.d!.plan!.openQuestions.some((q) => q.blocking === true)));
        const feedback = [withAnswers ? answers!.text : '', words].filter(Boolean).join('\n\n');
        if (spec?.feedback === 'required' && !feedback) {
          ta!.focus();
          shake(ta);
          toast('Write what should change first', 'warn');
          return;
        }
        closeMenus();
        $$<HTMLButtonElement>('.checkpoint button').forEach((b) => (b.disabled = true));
        el.classList.add('busy');
        // Posting a review: the findings you unticked stay out of it.
        const omit = checkpointId === 'post-review' && option === 'post' ? untickedFindings() : [];
        const ok = await attempt('answer', { taskId: T.taskId, checkpointId, option, feedback: spec?.feedback ? feedback || undefined : undefined, at: T.d!.checkpointFull!.at, ...(omit.length && { omit }) });
        $$<HTMLButtonElement>('.checkpoint button').forEach((b) => (b.disabled = false));
        el.classList.remove('busy');
        if (ok !== undefined) {
          T.follow = true;
          toast(option === 'stop' ? 'Task stopped. The question waits for you when you resume.' : 'Got it, continuing…', 'ok');
          views.task.refresh();
        }
      },
      // The work an answer leaves for a task of its own, as a delivery task to start.
      'q-new-task': (el) => {
        const d = T.d!;
        const i = Number(el.dataset.q);
        const q = d.plan && d.plan.openQuestions[i];
        if (!q || !q.followUp) return;
        const answer = answerOf(q, T.answers.byQ[i]);
        go({ name: 'home', scenario: 'deliver', compose: `${q.followUp}\n\nLeft out of ${d.taskId} (${d.title}) by its plan.\nThe question there: ${q.question}\nIts answer: ${answer.text}` });
      },
      'send-message': sendMessage,
      'open-artifact': (el) => attempt('openFile', { taskId: T.taskId, file: el.dataset.file, preview: el.dataset.preview === '1' }),
      'open-path': (el) => attempt('openFile', { file: el.dataset.path }),
      'open-diff': () => attempt('openDiff', { taskId: T.taskId }),
      'open-repo': (el) => attempt('openRepo', { taskId: T.taskId, repo: el.dataset.repo }),
      reveal: () => attempt('revealTask', { taskId: T.taskId }),
      handoff: async (el) => {
        el.closest('.menu-wrap')?.classList.remove('open');
        const machine = el.dataset.machine!;
        const taskId = T.taskId!;
        if (handing.has(taskId)) return;
        handing.set(taskId, machine);
        views.task.refresh();
        try {
          const r = await attempt('handoffTask', { taskId, machine });
          if (r && r.problem) toast(`${taskId} is on ${machine}, stopped: it could not be resumed there (${r.problem}). Resume it from Tasks, under Other machines.`, 'error');
          else if (r) toast(r.goesOn ? `${taskId} goes on at ${machine}` : `${taskId} is on ${machine}, stopped: resume it from Tasks, under Other machines`, 'ok');
        } finally {
          handing.delete(taskId);
          // You may have left its screen meanwhile.
          if (T.taskId === taskId) views.task.refresh();
        }
      },
      'delete-task': async () => {
        const r = await attempt('deleteTask', { taskId: T.taskId });
        if (r && r.deleted) {
          toast(`Deleted ${T.taskId}`, 'ok');
          go({ name: 'home' });
        }
      },
      cleanup: async () => {
        const r = await attempt('cleanup', { taskId: T.taskId });
        if (r) toast(r.map((x) => `${x.repo}: ${x.status}`).join(', ') || 'No worktrees', 'ok');
      },
      'resume-terminal': (el) => attempt('resumeTerminal', { taskId: T.taskId, key: el.dataset.key }),
      'copy-id': () => call('copy', { text: T.taskId }).then(() => toast('Task id copied', 'ok')),
      'toggle-tool': (el) => el.closest('.tool')?.classList.toggle('open'),
      'task-menu': (el) => el.closest('.menu-wrap')?.classList.toggle('open'),
      'settings-atlassian': () => go({ name: 'mcp' }),
      'post-report': async (el) => {
        el.disabled = true;
        el.classList.add('busy');
        const r = await attempt('postReport', { taskId: T.taskId });
        el.disabled = false;
        el.classList.remove('busy');
        if (r) toast(r.ok ? `Posted on ${T.d!.source!.label}` : `Not posted: ${r.error}`, r.ok ? 'ok' : 'error');
        views.task.load(false);
      },
      'retry-comment': async (el) => {
        el.disabled = true;
        el.classList.add('busy');
        const r = await attempt('retryComment', { taskId: T.taskId, seq: Number(el.dataset.seq) });
        if (r) toast(r.ok ? `Commented on ${T.d!.source!.label}` : `Still not posted: ${r.error}`, r.ok ? 'ok' : 'error');
        views.task.load(false);
      },
      'sev-filter': (el) => {
        T.sev = el.dataset.sev;
        patch('task-result', outcomeHtml(T.d!));
      },
      'pipe-toggle': () => {
        S.ui.pipeEdit = !S.ui.pipeEdit;
        persist();
        views.task.render();
      },
      'to-checkpoint': () => $('.checkpoint')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      'turn-way': async () => {
        const o = S.overview!;
        const was = o.taskWay;
        o.taskWay = was === 'down' ? 'across' : 'down';
        views.task.render();
        if ((await attempt('updateSetting', { key: 'taskWay', value: o.taskWay })) !== undefined) return;
        o.taskWay = was;
        views.task.render();
      },
      'toggle-steps': () => {
        S.ui.stepsOpen = !S.ui.stepsOpen;
        persist();
        views.task.render();
      },
      'fix-in-chat': async (el) => {
        el.closest('.menu-wrap')?.classList.remove('open');
        const effort = fixEffort();
        const r = await attempt('fixInChat', { taskId: T.taskId, model: fixModel(), ...(effort && { effort }) });
        if (r !== undefined) toast('Claude Code opened in a terminal with this failure. Retry here once it is fixed.', 'ok');
      },
      'show-terminal': (el) => void attempt('showTerminal', { id: el.dataset.id || '' }),
      // The agent's work stands: only the checks could not run. Its retry is told so, and hands its report in again.
      'approve-services': async (el) => {
        const cp = T.d && T.d.checkpointFull;
        if (!cp || cp.id !== 'gate-failure') return;
        el.classList.add('busy');
        const approved = await attempt('approveServices', { taskId: T.taskId });
        const ok = approved !== undefined && (await attempt('answer', { taskId: T.taskId, checkpointId: cp.id, option: 'retry', feedback: SERVICES_APPROVED, at: cp.at })) !== undefined;
        el.classList.remove('busy');
        if (!ok) return;
        T.follow = true;
        toast('Approved: the checks run again with the services', 'ok');
        views.task.refresh();
      },
      why: () => {
        S.ui.whyOpen = !S.ui.whyOpen;
        if (!T.d) return;
        patch('task-header', headerHtml(T.d));
        patch('task-alerts', alertsHtml(T.d));
      },
      'fix-gaps': () => {
        const r = T.d!.result;
        // A check that is over has done its work once its gaps have a task; one that still waits for you stays open.
        if (r && r.kind === 'readiness') go({ name: 'home', scenario: 'deliver', compose: fixGapsText(T.d!, r), ...(T.d!.status.group === 'done' && { closes: T.taskId }) });
      },
      // The findings you ticked, as a delivery task on the pull request's branch; this review still waits for its answer.
      'fix-review': () => {
        const review = T.d!.checkpointContext && T.d!.checkpointContext.review;
        if (!review) return;
        const ticked = $$<HTMLInputElement>('.rv-pick').filter((c) => c.checked).map((c) => c.dataset.id ?? '');
        const items = review.items.filter((i) => ticked.includes(i.id));
        if (!items.length) return toast('Tick the findings the task should fix', 'warn');
        go({ name: 'home', scenario: 'deliver', compose: fixReviewText({ d: T.d!, review, items }) });
      },
      // A PR review task for each pull request ticked, one after another: one that cannot start leaves the others to.
      'review-prs': async () => {
        const d = T.d!;
        const urls = Object.values(d.prs || {}).filter(reviewPicked);
        if (!urls.length) return toast('Tick the pull requests to review', 'warn');
        T.reviewing = true;
        patch('task-result', outcomeHtml(d));
        const started: string[] = [];
        try {
          for (const url of urls) {
            const r = await attempt('start', { text: url, scenario: PR_REVIEW, ...(d.group && { groupOf: d.taskId }) });
            if (r) started.push(r.taskId);
          }
        } finally {
          T.reviewing = false;
        }
        if (started.length) {
          T.prPick = {};
          toast(started.length === 1 ? `Started ${started[0]}` : `Started ${started.length} reviews: ${started.join(', ')}`, 'ok');
          await window.CS.loadOverview();
        }
        if (T.d === d) views.task.render();
      },
      // The pull request reviewed once more, as it is now: a task of its own (this one is finished), opened.
      'review-again': async (el) => {
        const d = T.d!;
        const url = d.source && d.source.kind === 'pr' ? d.source.url : undefined;
        if (!url) return;
        el.disabled = true;
        el.classList.add('busy');
        const r = await attempt('start', { text: url, scenario: PR_REVIEW, ...(d.group && { groupOf: d.taskId }) });
        el.disabled = false;
        el.classList.remove('busy');
        if (!r) return;
        toast(r.created ? `Started ${r.taskId}` : `Continuing ${r.taskId}`, 'ok');
        go({ name: 'task', taskId: r.taskId });
      },
      // While the review still asks whether to post it, this finishes it first, with the findings you unticked left out.
      'fix-review-terminal': async (el) => {
        el.closest('.menu-wrap')?.classList.remove('open');
        const cp = T.d && T.d.checkpointFull;
        if (cp && cp.id === 'post-review' && !(await finishToFix(cp.at))) return;
        const effort = fixEffort('review');
        const r = await attempt('fixReview', { taskId: T.taskId, model: fixModel('review'), ...(effort && { effort }) });
        if (r !== undefined) toast('Claude Code opened in a terminal with what the review found. Once it has pushed, review the pull request again.', 'ok');
      },
      'refine-plan': async () => {
        closeMenus();
        const r = await attempt('refinePlan', { taskId: T.taskId });
        if (r !== undefined) toast('Claude Code opened in a terminal with the plan. Once it is as you want it, approve it here.', 'ok');
      },
      'fix-finding': (el) => {
        const r = T.d!.result;
        const f = r && r.kind === 'audit' ? r.findings[Number(el.dataset.i)] : undefined;
        if (f) go({ name: 'home', scenario: 'deliver', compose: fixFindingText(f) });
      },
    },
    changes: {
      'worktree-base': (el) => {
        const repo = el.dataset.repo!;
        const { [repo]: _, ...others } = T.bases;
        // Left where it would start anyway, a repo is not a pick: its plan may still name another.
        T.bases = T.starts?.some((s) => s.repo === repo && s.base === el.value) ? others : { ...others, [repo]: el.value };
      },
      'task-awake-hours': async (el) => {
        const awake = awakeHours(el.value);
        if (!awake) return;
        closeMenus();
        if (await attempt('setAwake', { taskId: T.taskId, awake })) await views.task.load(false);
      },
      'fix-model': (el) => pickFix('failure', 0, el.value),
      'fix-effort': (el) => pickFix('failure', 1, el.value),
      'review-fix-model': (el) => pickFix('review', 0, el.value),
      'review-fix-effort': (el) => pickFix('review', 1, el.value),
      'prr-pick': (el) => {
        const url = el.dataset.url;
        if (!url || !T.d) return;
        T.prPick[url] = el.checked;
        patch('task-result', outcomeHtml(T.d));
      },
      'q-pick': (el) => {
        const i = Number(el.dataset.q);
        T.answers.byQ[i] = { pick: el.value, text: (T.answers.byQ[i] && T.answers.byQ[i]!.text) || '' };
        redrawCheckpoint();
        if (el.value === 'own') $<HTMLInputElement>(`#q-own-${i}`)?.focus();
      },
    },
    inputs: {
      // Writing your own answer picks it; the buttons change only when that changes what is answered.
      'q-own': (el) => {
        const i = Number(el.dataset.q);
        const was = T.answers.byQ[i];
        const before = was ? was.pick === 'own' && Boolean(was.text.trim()) : false;
        T.answers.byQ[i] = { pick: 'own', text: el.value };
        if (!was || was.pick !== 'own' || before !== Boolean(el.value.trim())) redrawCheckpoint();
      },
      'cp-feedback': (el) => {
        T.feedback = el.value;
        const hint = $('#cp-kbd');
        const cp = T.d && T.d.checkpointFull;
        const ui = cp ? cpUi(cp) : undefined;
        const option = cp && ui ? submitOption(cp, ui) : undefined;
        if (hint && ui) hint.textContent = (option !== undefined && ui.options[option]?.label) || '';
      },
    },
  };

  /** A checkpoint's wording. An agent that said it cannot go on is not one that stopped early. */
  function cpUi(cp: NonNullable<TaskScreen['checkpointFull']>): CpUi {
    const ui = CP_UI[cp.id]!;
    // A pull request's fixes go to its own branch: no pull request is opened.
    if (cp.id === 'confirm-push' && T.d && T.d.source && T.d.source.kind === 'pr') {
      return {
        ...ui,
        title: cp.reason ? 'Push the fixes to a pull request that is not yours?' : 'Push the fixes to the pull request?',
        lead: `${cp.reason ? `It is not yours: ${cp.reason}. Its checks did not run here. ` : ''}The fix rounds' changes are committed on the task's branch, on top of the commit the review read. Push sends them to the pull request's branch, and only if nobody pushed there since. Nothing leaves your machine until you choose.`,
        options: { push: { label: 'Push to the pull request', kind: 'primary', icon: 'pr' }, local: { label: 'Keep it local', kind: 'secondary', icon: 'commit', hint: "The fixes stay on the task's branch; push them yourself later." } },
      };
    }
    // The engine puts a note under a hook's output when the sandbox refused it something: no formatter fixes that.
    if (cp.id === 'hook-failure' && /run in the sandbox \(policy\.sandbox\)/.test(cp.reason || '')) {
      return { ...ui, title: 'The sandbox refused the git hook something', lead: 'The hook runs in the sandbox, like the checks, and was refused what the note under its output names. No change to the code fixes that: allow it in Settings → Safety, or change the hook, then retry the commit.' };
    }
    if (cp.id !== 'agent-failure') return ui;
    const blocked = cp.blocked ? { title: "The agent can't go on", lead: 'It reported what stops it (below), could not settle it when asked to, and stopped there rather than work around it. A retry runs into the same thing until its cause changes: fix that first (the plan, the branch, the sandbox in Settings → Safety), or tell the agent what to do instead.' } : {};
    return { ...ui, ...blocked };
  }

  /**
   * What ⌘↵ in the feedback box answers: the primary option, but with words in the box the option that takes them
   * (Request changes, not Approve plan, which would start development and drop them).
   */
  function submitOption(cp: { options: string[] }, ui: CpUi): string | undefined {
    const primary = cp.options.find((o) => ui.options[o]?.kind === 'primary');
    if (!T.feedback.trim()) return primary;
    const takes = (o: string): boolean => Boolean(ui.options[o]?.feedback);
    return primary !== undefined && takes(primary) ? primary : cp.options.find(takes);
  }

  // ---------- header, alerts, aside ----------

  /** The tasks on their way to another machine, and which: stopping and sending one takes a while. */
  const handing = new Map<string, string>();

  /** Hands the task to one of your other machines, at whatever it is doing; a finished one has nothing left to go on with. */
  function handoffHtml(d: TaskScreen) {
    const machines = (S.overview && S.overview.machines) || [];
    const to = handing.get(d.taskId);
    if (to) return `<button class="btn" disabled><span class="spinner xs"></span>Handing to ${esc(to)}…</button>`;
    if (!machines.length || d.handoffPending || ['done', 'handed', 'corrupt'].includes(d.status.key)) return '';
    const button = (m: (typeof machines)[number], cls: string) => `<button${cls} data-action="handoff" data-machine="${esc(m.name)}"${m.state === 'connected' ? ' title="It goes on there, from where it is now"' : ' disabled title="This machine is not reachable now"'}>${icon('send')}Hand to ${esc(m.name)}</button>`;
    if (machines.length === 1) return button(machines[0]!, ' class="btn"');
    return `<div class="menu-wrap"><button class="btn" data-action="task-menu" title="It goes on at another machine, from where it is now">${icon('send')}Hand to…</button><div class="menu">${machines.map((m) => button(m, '')).join('')}</div></div>`;
  }

  function headerHtml(d: TaskScreen) {
    const k = d.status.key;
    const canResume = d.status.resumable;
    const live = k === 'running' ? d.live : null;
    // The duration is the ticker's to draw (`data-since`): in the HTML it would change the header, and close its menu, at every push.
    const since = live ? live.since : undefined;
    return `<header class="task-header">
      <div class="th-main">
        <h1 class="th-title">${esc(d.title)}</h1>
        <div class="th-meta">
          <button class="chip mono" data-action="copy-id" title="Copy task id">${esc(d.taskId)}</button>
          ${sourceChip(d.source)}
          ${scenarioChip(d.scenario, d.scenarioLabel)}
          ${groupChip(d.group)}
          ${k === 'waiting' || k === 'running' ? '' : statusBadge(d.status, d.live)}
          ${d.why.length ? `<button class="chip why-toggle" data-action="why" aria-expanded="${S.ui.whyOpen ? 'true' : 'false'}" title="What it waits for, what holds it back, and what a Resume would run into">${icon('info')}Why?</button>` : ''}
          ${since ? `<span class="muted small">${icon('clock')}<span data-since="${since}"></span></span>` : ''}
          ${d.branch ? `<span class="chip">${icon('branch')}${esc(d.branch)}</span>` : ''}
          ${d.cost ? `<span class="chip" title="Spent by this task's agents so far">${icon('dollar')}${money(d.cost).slice(1)}</span>` : ''}
        </div>
      </div>
      <div class="th-actions">
        ${d.status.group !== 'done' ? awakeMenu({ scope: 'task', choice: d.awake && { minutes: d.awake.until === null ? null : Math.max(1, Math.round((d.awake.until - Date.now()) / 60000)) }, until: d.awake ? d.awake.until : null }) : ''}
        ${canResume ? `<button class="btn primary" data-action="run">${icon('play')}${k === 'failed' ? 'Retry' : k === 'ready' && d.phase === 'intake' ? 'Start' : 'Resume'}</button>` : ''}
        ${k === 'running' || k === 'queued' ? `<button class="btn" data-action="stop">${icon('stop')}Stop</button>` : ''}
        ${Object.keys(d.prs || {}).length ? Object.entries(d.prs).map(([r, u]) => `<button class="btn" data-action="open-url" data-url="${esc(u)}">${icon('pr')}${esc(r)} PR</button>`).join('') : ''}
        ${handoffHtml(d)}
        <div class="menu-wrap">
          <button class="icon-btn" data-action="task-menu" title="More">${icon('dots')}</button>
          <div class="menu">
            ${d.repos.length ? `<button data-action="open-diff">${icon('file')}Open combined diff</button>` : ''}
            ${d.files.some((f) => f.path === 'report.md') ? `<button data-action="open-artifact" data-file="report.md" data-preview="1">${icon('doc')}Open report</button>` : ''}
            <button data-action="open-artifact" data-file="ticket.md" data-preview="1">${icon('doc')}Open ticket</button>
            <button data-action="reveal">${icon('folder')}Reveal task folder</button>
            ${(d.gitMode === 'worktree' || (d.source && d.source.kind === 'pr')) && d.repos.length && k !== 'running' ? `<button data-action="cleanup">${icon('trash')}Remove worktrees</button>` : ''}
            ${k !== 'running' ? `<button class="danger" data-action="delete-task">${icon('trash')}Delete task…</button>` : ''}
          </div>
        </div>
      </div>
    </header>`;
  }

  /** What a Claude Code session in a terminal opened for this task is doing, as its hooks report it. */
  function terminalHtml(t: TaskScreen['terminals'][number]) {
    const hint = t.kind === 'fix' ? ' Once the cause is fixed, retry here.' : t.kind === 'review-fix' ? ' Once it has pushed, review the pull request again.' : t.kind === 'plan' ? ' Once the plan is as you want it, approve it here.' : '';
    const [tone, ic, what] =
      t.state === 'blocked'
        ? ['warn', 'alert', `<b>${esc(t.title)} waits for your answer</b>${t.note ? `<div class="small">${esc(t.note)}</div>` : ''}`]
        : t.state === 'done'
          ? ['info', 'check', `<b>${esc(t.title)} finished its turn.</b>${hint}`]
          : t.state === 'working'
            ? ['muted', 'terminal', `<b>${esc(t.title)} is working…</b>`]
            : ['muted', 'terminal', `<b>${esc(t.title)} waits for your message.</b>${hint}`];
    return `<div class="banner ${tone}">${icon(ic)}<div class="grow">${what}</div><div class="banner-actions"><button class="btn sm${t.state === 'blocked' ? ' primary' : ''}" data-action="show-terminal" data-id="${esc(t.id)}">${icon('terminal')}Show terminal</button></div></div>`;
  }

  /** Why the task is where it is, as the engine explains it: opened from the header's Why?. */
  function whyHtml(d: TaskScreen) {
    if (!S.ui.whyOpen || !d.why.length) return '';
    return `<div class="banner muted why">${icon('info')}<div class="grow"><b>Why it is here</b><ul>${d.why.map((r) => `<li data-code="${esc(r.code)}">${esc(r.text)}</li>`).join('')}</ul></div><div class="banner-actions"><button class="btn sm ghost" data-action="why" aria-label="Close">${icon('x')}</button></div></div>`;
  }

  /** A repo that was not ready, and what to do about it: the advice depends on why. */
  function blockedHtml(b: BlockedRepo) {
    const files = b.files ? `<div class="mono small muted">${b.files.map((f) => esc(f)).join('<br>')}</div>` : '';
    let advice = '';
    switch (b.kind) {
      case 'not_repo':
        advice = `Claudestrator looked for it in <code>${esc(b.dir)}</code>. If it lives elsewhere, set its <code>path</code> in config.yaml; if this folder is it, make it a git repository. Then retry.`;
        break;
      case 'dirty':
        advice = 'Commit or stash that work (branch mode switches your checkout), then retry. New tasks can use worktrees instead (Settings → Git).';
        break;
      case 'branch_taken':
      case 'folder_taken':
        // The problem says what to do.
        break;
      default: {
        // A new reason must get its advice above; the compiler says so here.
        const unhandled: never = b.kind;
        return unhandled;
      }
    }
    return `<li><code>${esc(b.repo)}</code>: ${esc(b.problem)}${files}${advice ? `<div class="muted small">${advice}</div>` : ''}</li>`;
  }

  /** Where a queued task's worktrees can start: asked once while it waits. */
  async function loadStarts(): Promise<void> {
    const taskId = T.taskId;
    const asked: RepoStart[] = (T.starts = []);
    const starts = await call('repoStarts', { taskId }).catch(() => asked);
    if (T.starts !== asked || !T.d) return;
    T.starts = starts;
    patch('task-alerts', alertsHtml(T.d));
  }

  /** A picker per repo of the branch its worktree starts from, on where it would start anyway. */
  function startsHtml(): string {
    if (!T.starts?.length) return '';
    const rows = T.starts.map(({ repo, base, branches }) => {
      const picked = T.bases[repo] ?? base;
      const options = branches.includes(base) ? branches : [base, ...branches];
      return `<label><span class="mono small">${esc(repo)}</span><select class="input" data-change="worktree-base" data-repo="${esc(repo)}" aria-label="Start ${esc(repo)} from branch">${options.map((b) => `<option value="${esc(b)}" ${b === picked ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></label>`;
    });
    return `<div class="repo-starts" title="Each repo's worktree starts from this branch, and its PR goes into it">${rows.join('')}</div>`;
  }

  function alertsHtml(d: TaskScreen) {
    const parts: string[] = [whyHtml(d), ...d.terminals.map(terminalHtml)];
    if (d.error && d.status.key === 'failed') {
      const e = d.error;
      const message = e.message ?? '';
      let body = `<b>${esc(message.split('\n')[0])}</b>`;
      let action = `<button class="btn sm" data-action="run">${icon('refresh')}Retry</button>`;
      if (e.code === 'repos_not_ready' && e.blocked) {
        body = `<b>Some repos are not ready, so nothing was changed.</b><ul>${e.blocked.map(blockedHtml).join('')}</ul>`;
        if (e.blocked.some((b) => b.kind === 'not_repo')) action = `<button class="btn sm" data-action="open-config">Open config.yaml</button>${action}`;
      } else if (e.code === 'claude_login') {
        action = `<button class="btn sm primary" data-action="claude-login">${icon('user')}Sign in to Claude</button><button class="btn sm" data-action="open-account-menu">Switch account</button>${action}`;
      } else if (e.code === 'atlassian_not_configured' || e.code === 'atlassian_auth') {
        action = `<button class="btn sm primary" data-action="nav" data-name="mcp">${icon('plug')}Sign in to Atlassian MCP</button><button class="btn sm" data-action="settings-atlassian">${e.code === 'atlassian_auth' ? 'Renew the API token' : 'Use an API token'}</button>${action}`;
      } else if (e.code === 'config_invalid') {
        action = `<button class="btn sm" data-action="open-config">Open config.yaml</button>${action}`;
      } else if (e.code === 'busy') {
        action = '';
      } else if (message.includes('\n')) body += `<pre class="log small">${esc(message.split('\n').slice(1).join('\n'))}</pre>`;
      if (d.fix === 'error') action = `${fixButton({ size: 'sm' })}${action}`;
      parts.push(`<div class="banner error">${icon('alert')}<div class="grow">${body}</div><div class="banner-actions">${action}</div></div>`);
    }
    if (d.status.key === 'queued') {
      const worktrees = d.canUseWorktree ? ' Or start it now in a separate worktree: your checkouts stay as they are. To have that for every new task, switch Git mode to worktrees in Settings.' : '';
      const start = d.canUseWorktree ? `<div class="banner-actions"><button class="btn sm primary" data-action="use-worktree">${icon('branch')}Run in a worktree</button></div>` : '';
      parts.push(`<div class="banner muted">${icon('clock')}<div class="grow"><b>Queued: it starts by itself once nothing holds it back.</b><div class="small">${esc(d.queued || '')}.${worktrees}</div>${d.canUseWorktree ? startsHtml() : ''}</div>${start}</div>`);
    }
    if (d.status.key === 'elsewhere') {
      parts.push(
        d.inBackground
          ? `<div class="banner muted">${icon('info')}<div class="grow"><b>This task runs in the background engine</b>, which goes on when every window is closed. Its steps, decisions and output show up here as they are recorded; Stop here stops it there too.</div></div>`
          : `<div class="banner muted">${icon('info')}<div class="grow"><b>This task runs in another VS Code window</b> on this workspace. Its steps, decisions and output show up here as they are recorded; Stop here stops it there too.</div></div>`
      );
    }
    // On its way now, the answer is not late yet.
    if (d.handoffPending && !handing.has(d.taskId)) {
      parts.push(`<div class="banner warn">${icon('alert')}<div class="grow"><b>This task was being handed to ${esc(d.handoffPending)}, and the link dropped before the answer.</b> It is not known whether it arrived. ${esc(d.handoffPending)} is asked again each time this task is opened; until it answers, the task cannot be run here.</div></div>`);
    }
    if (d.status.key === 'interrupted') {
      parts.push(`<div class="banner warn">${icon('alert')}<div class="grow"><b>This step was interrupted.</b> VS Code closed while it ran, or it runs in another tool (the claudestrator CLI or plugin). Resume here to start the step again.</div><div class="banner-actions"><button class="btn sm primary" data-action="run">${icon('play')}Resume here</button></div></div>`);
    }
    for (const c of unresolvedComments(d)) {
      parts.push(`<div class="banner warn">${icon('alert')}<div class="grow"><b>The Jira comment with ${esc(COMMENT_WHAT[c.what] || 'the text')} was not posted on ${esc(c.key)}.</b><div class="small">${esc(c.error || '')}</div></div><div class="banner-actions"><button class="btn sm primary" data-action="retry-comment" data-seq="${c.seq}">${icon('refresh')}Post again</button>${/not connected|signed out|auth/i.test(c.error || '') ? `<button class="btn sm" data-action="nav" data-name="mcp">${icon('plug')}MCP</button>` : ''}</div></div>`);
    }
    if (d.status.key === 'stopped' && !d.checkpointFull) {
      parts.push(`<div class="banner muted">${icon('pause')}<div class="grow"><b>Paused${d.stopReason ? `: ${esc(d.stopReason)}` : ''}.</b> Resume to continue from the same step.</div></div>`);
    }
    return parts.join('');
  }

  /** The task's agents, each with the model and the effort it runs at, and the button that changes the steps to come. */
  function whoHtml(d: TaskScreen): string {
    const names = [...new Set(d.pipeline.stages.map((st) => st.agent))];
    if (!names.length) return '';
    const config = S.overview?.config?.ok ? S.overview.config.agents : [];
    const agent = (name: string) => {
      const ran = d.steps.filter((s) => s.agent === name && s.model).pop();
      const own = config.find((a) => a.name === name);
      const model = ran?.model ?? d.model[name] ?? own?.actual.modelName ?? '';
      const effort = ran?.effort ?? d.effort[name] ?? own?.actual.effort ?? '';
      return `<div class="who ${agentColor(own?.color)}"><span class="score-av">${icon(OUTPUT_ICON[outputOf(d, name)] ?? 'bot')}</span><div><b>${esc(name)}</b><div class="muted small">${esc([model && prettyModel(model), effort].filter(Boolean).join(' · '))}</div></div></div>`;
    };
    return `<div class="card aside-card"><h4>Who is on it</h4>${names.map(agent).join('')}${d.pipelineEdit && !S.ui.pipeEdit ? `<button class="btn ghost sm" data-action="pipe-toggle" title="Add, remove or reorder the agents still to come in this task">${icon('edit')}Edit this task’s steps</button>` : ''}</div>`;
  }

  function asideHtml(d: TaskScreen) {
    const row = (label: string, value: string) => (value ? `<div class="kv"><span>${label}</span><div>${value}</div></div>` : '');
    const answers = d.answers.slice(-6).reverse();
    const deliver = !d.scenario || d.scenario === 'deliver';
    return `<div class="card aside-card">
      <h4>Details</h4>
      ${row('Status', statusBadge(d.status, null))}
      ${deliver ? `${row('Branch', d.branch ? `<code>${esc(d.branch)}</code>` : '<span class="muted">after the plan</span>')}
      ${row('Repos', d.repos.length ? d.repos.map((r) => `<button class="chip" data-action="open-repo" data-repo="${esc(r)}" title="Reveal in Explorer">${icon('repo')}${esc(r)}</button>`).join(' ') : '<span class="muted">from the plan</span>')}
      ${row('Git', d.gitMode === 'worktree' ? 'separate worktrees' : 'branch in your checkout')}
      ${row('Plan approval', d.auto ? 'skipped (auto)' : 'by you')}
      ${d.scenarioLabel ? row('Scenario', esc(d.scenarioLabel)) : ''}` : `${row('Scenario', `${esc(d.scenarioLabel || SCENARIO_INFO[d.scenario]!.label)}<div class="muted small">read-only: nothing in your repos changes</div>`)}`}
      ${Object.keys(d.model || {}).length ? row('Model', `${Object.entries(d.model).map(([a, m]) => `<span class="eff-pair">${esc(a)} <code>${esc(m)}</code></span>`).join(' ')}<div class="muted small">for this task, over the agents' settings</div>`) : ''}
      ${Object.keys(d.effort || {}).length ? row('Effort', `${Object.entries(d.effort).map(([a, l]) => `<span class="eff-pair">${esc(a)} ${effortTag(l)}</span>`).join(' ')}<div class="muted small">for this task, over the agents' settings</div>`) : ''}
      ${d.group ? row('Group', `${esc(d.group.label)}<div class="muted small">${esc(d.group.type)}${d.group.jira ? ` · Jira ${esc(d.group.jira)}` : ''}</div>${d.group.instructions ? `<div class="muted small pre-wrap">${esc(d.group.instructions)}</div>` : ''}`) : ''}
      ${d.instructions.length ? row('Instructions', `${d.instructions.map((x) => `<details class="kv-more"><summary>${esc(x.label)}</summary><div class="muted small pre-wrap">${esc(x.text)}</div></details>`).join('')}`) : ''}
      ${d.attached.length ? row('Attached', d.attached.map((f) => `<button class="chip" data-action="open-artifact" data-file="${esc(f)}" title="Open">${icon('clip')}${esc(f.replace('files/', ''))}</button>`).join(' ')) : ''}
      ${deliver ? row('Review', `round ${d.round} of ${d.maxRounds}`) : ''}
      ${row('Cost', money(d.cost))}
      ${row('Started', `<span title="${esc(d.createdAt)}">${ago(d.createdAt)}</span>`)}
      ${row('Updated', `<span title="${esc(d.updatedAt)}">${ago(d.updatedAt)}</span>`)}
    </div>
    ${whoHtml(d)}
    ${d.openFindings.length ? `<div class="card aside-card"><h4>Open findings <span class="muted">(go into the PR)</span></h4>${d.openFindings.map((f) => `<div class="finding sev-${f.severity}"><span class="sev">${f.severity}</span>${f.file ? `<code>${esc(f.file)}${f.line ? `:${f.line}` : ''}</code> ` : ''}${esc(f.problem)}</div>`).join('')}</div>` : ''}
    ${d.comments.length ? `<div class="card aside-card"><h4>Jira comments</h4>${d.comments.slice(-6).reverse().map((c) => `<div class="answer">${c.ok ? icon('check') : icon('x')}<b>${esc(COMMENT_WHAT[c.what] || 'comment')}</b> <span class="muted small">${esc(c.key)} · ${ago(c.at)}${c.via && c.via !== 'api' ? ` · ${esc(c.via.replace(/^mcp:/, 'via '))}` : ''}</span>${c.ok ? '' : `<div class="quote">${esc(c.error || 'failed')}</div>`}</div>`).join('')}</div>` : ''}
    ${answers.length ? `<div class="card aside-card"><h4>Your decisions</h4>${answers.map((a) => `<div class="answer"><b>${esc(CP_UI[a.id]?.options[a.option]?.label ?? a.option)}</b> <span class="muted small">${esc(CP_UI[a.id]?.title || a.id)} · ${ago(a.at)}</span>${a.feedback ? `<div class="quote">${esc(a.feedback)}</div>` : ''}</div>`).join('')}</div>` : ''}`;
  }

  // ---------- checkpoint ----------

  function checkpointHtml(d: TaskScreen) {
    const cp = d.checkpointFull;
    if (!cp) return '';
    // A plan with a question only you can answer is not approved as it is: your answer goes to the planner.
    const waits = cp.id === 'approve-plan' && Boolean(d.plan && d.plan.openQuestions.some((q) => q.blocking === true));
    const base = cpUi(cp);
    const single = cp.id === 'post-review' && Boolean(d.checkpointContext && d.checkpointContext.review && d.checkpointContext.review.single);
    const ui: CpUi = waits
      ? {
          ...base,
          title: 'The plan needs your answer',
          lead: 'The planner left a question only you can answer, and without it no agent should change code. Answer it below: the planner revises the plan with your answer, and you approve that one.',
          options: { ...base.options, change: { label: 'Answer and revise the plan', kind: 'primary', icon: 'edit', feedback: 'required' } },
          placeholder: 'Anything else the planner should know (optional)',
        }
      : single
        ? { ...base, lead: 'The reviewers are done. Below is what would be posted: one comment with the findings still open and how the rounds went, in place of the last one a review of yours posted there. Nothing is posted until you choose.' }
        : base;
    const ctx: Partial<CheckpointContext> = d.checkpointContext ?? {};
    const stopped = d.status.key === 'stopped';
    // A new plan asks anew: the answers to the one before are not its own.
    if (T.answers.at !== cp.at) T.answers = { at: cp.at, byQ: {} };
    const answers = cp.id === 'approve-plan' ? planAnswers(d) : null;
    let body = '';
    if (cp.id === 'approve-plan') {
      const plan = d.plan;
      const questions = plan ? plan.openQuestions : [];
      body = `
        ${plan ? `<div class="plan-meta"><span class="chip">${esc(plan.type)}</span><span class="chip mono">${icon('branch')}${esc(d.branch ?? '')}</span>${plan.repos.map((r) => `<span class="chip" ${r.baseBranch ? `title="The task's branch starts from ${esc(r.baseBranch)}, and its PR goes into it"` : ''}>${icon('repo')}${esc(r.name)}${r.mode === 'tests_only' ? ' · tests only' : ''}${r.baseBranch ? ` · from ${esc(r.baseBranch)}` : ''}</span>`).join('')}</div>` : ''}
        ${questions.length ? `<div class="questions"><h4>${icon('info')}Open questions</h4><p class="muted small q-lead">${answers && answers.changed ? 'Your answers go to the planner, which revises the plan; you approve that one.' : waits ? 'The planner proposes an answer to each: pick one or write yours, and it revises the plan with them.' : "The planner's answers are picked: Approve plan goes with them. Pick another or write yours, and it revises the plan first."}</p>${questions.map(questionHtml).join('')}</div>` : ''}
        <div class="doc-frame"><div class="markdown">${md(stripJsonBlock(ctx.text || ''))}</div></div>
        ${ctx.file ? `<button class="link small" data-action="open-artifact" data-file="${esc(ctx.file)}" data-preview="1">${icon('ext')}Open the plan in an editor</button>` : ''}`;
    } else if (cp.id === 'review-limit') {
      const yours = ctx.humanFiles || [];
      body = `${yours.length ? `<div class="banner warn">${icon('user')}<div class="grow"><b>These findings are yours to settle.</b> They are about the repo's Claude Code or VS Code settings, which no agent changes, so another fix round would not touch them. Make the change yourself, then choose "One more fix round" for another review, or accept and continue.<ul>${yours.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul></div></div>` : ''}<div class="doc-frame"><div class="markdown">${md(stripJsonBlock(ctx.text || ''))}</div></div>`;
    } else if (cp.id === 'protected-changes') {
      body = protectedChangesHtml(ctx);
    } else if (cp.id === 'confirm-push') {
      const repos = ctx.repos || [];
      body = `<div class="push-table">${repos
        .map((r) => `<div class="push-row"><b>${icon('repo')}${esc(r.name)}</b><code>${esc(r.branch || '?')}</code><span class="muted">→ ${esc(r.base)}</span><span class="chip">${plural(r.files, 'file')} changed</span></div>`)
        .join('')}</div>
        <div class="row"><button class="btn sm" data-action="open-diff">${icon('file')}Review the combined diff</button></div>
        <details class="log-details"><summary>Commits</summary><pre class="log">${esc(ctx.text || '')}</pre></details>`;
      const left = ctx.forUser || [];
      if (left.length) {
        body += `<div class="banner warn">${icon('user')}<div class="grow"><b>The agents left this to you.</b> Checks that could not run here, choices they made, faults outside the task.<ul>${left.map((x) => `<li>${esc(x.text)} <span class="muted">${esc(x.agent)}${x.repo ? ` @ ${esc(x.repo)}` : ''}</span></li>`).join('')}</ul></div></div>`;
      }
      if (ctx.widened) body += `<div class="banner warn">${icon('shield')}<div class="grow"><b>The sandbox was opened for this task.</b> An agent or a check needed: ${esc(ctx.widened)}. Settings → Safety says whether that happens without asking.</div></div>`;
      // Read from what the push would publish: you decide, with it in front of you.
      const secrets = ctx.secrets || [];
      if (secrets.length) {
        body += `<div class="banner error">${icon('alert')}<div class="grow"><b>This looks like ${secrets.length === 1 ? 'a credential' : `${secrets.length} credentials`} in what the push would publish.</b> Look before you push: a pushed secret has to be revoked, not deleted.<ul>${secrets
          .slice(0, 20)
          .map((f) => `<li><code>${esc(f.repo)}/${esc(f.file)}${f.line ? `:${f.line}` : ''}</code> ${esc(f.what)}${f.excerpt ? ` <span class="muted">${esc(f.excerpt)}</span>` : ''}</li>`)
          .join('')}${secrets.length > 20 ? `<li class="muted">and ${secrets.length - 20} more</li>` : ''}</ul></div></div>`;
      }
      const hooks = ctx.hooks || [];
      if (hooks.length) {
        body += `<div class="banner warn">${icon('alert')}<div class="grow"><b>The agents changed what acts outside the sandbox.</b> Git hooks run when you use git in ${hooks.length === 1 ? 'that repo' : 'those repos'}, <code>.lfsconfig</code> says where Git LFS uploads, every Claude Code session there takes <code>CLAUDE.md</code> as instructions, and Claude Code's and VS Code's settings (<code>.claude/</code>, <code>.mcp.json</code>, <code>.vscode/</code>) run hooks, MCP servers and tasks: read them first.<ul>${hooks.map((h) => `<li><code>${esc(h.repo)}/${esc(h.file)}</code></li>`).join('')}</ul></div></div>`;
      }
    } else if (cp.id === 'post-review') {
      body = postReviewHtml(ctx);
    } else if (cp.id === 'split' && ctx.subtasks) {
      // The sub-tasks it may split into, as Jira names them.
      body = `<div class="split-list">${ctx.subtasks
        .map((c) => `<div class="split-row">${icon('file')}<b>${esc(c.key)}</b><span class="tt-title">${esc(c.summary)}</span><span class="muted small">${esc(c.type)}</span></div>`)
        .join('')}</div>`;
    } else if (cp.id === 'split') {
      // Each sub-task as the side rail lists it: one click opens it, to start it there.
      const cards = new Map(((S.overview && S.overview.tasks) || []).map((t) => [t.taskId, t]));
      body = `<div class="split-list">${(ctx.children || [])
        .map((id) => {
          const t = cards.get(id);
          return `<button class="split-row" data-action="open-task" data-id="${esc(id)}">${icon('file')}<b>${esc(id)}</b><span class="tt-title">${esc(t ? t.title.replace(new RegExp(`^${id}\\s*`), '') : '')}</span><span class="muted small">${esc(t ? t.status.label : '')}</span></button>`;
        })
        .join('')}</div>`;
    } else if (cp.id === 'approve-step') {
      // What the step wrote (one report per repo), each without its data block.
      body = `<div class="doc-frame"><div class="markdown">${(ctx.text || '').split('\n\n---\n\n').map((part) => md(stripJsonBlock(part))).join('<hr>')}</div></div>`;
    } else {
      body = ctx.text ? `<pre class="log ${cp.id === 'gate-failure' || cp.id === 'hook-failure' ? 'error' : ''}">${esc(ctx.text)}</pre>` : '';
      if (cp.id === 'gate-failure' && ctx.services && ctx.services.length) body = servicesWaitHtml(ctx.services, 'approve-services') + body;
      // An agent that failed because Claude Code is signed out needs a sign-in, not a retry.
      if (cp.id === 'agent-failure' && /Failed to authenticate|OAuth (session|token) (has )?expired|Invalid API key|Please run \/login|not logged in|authentication_error/i.test(ctx.text || '')) {
        body += `<div class="banner error">${icon('user')}<div class="grow"><b>Claude Code is signed out for this account.</b> Sign in again (or switch the account), then retry the step.</div><div class="banner-actions"><button class="btn sm primary" data-action="claude-login">Sign in to Claude</button><button class="btn sm" data-action="open-account-menu">Switch account</button></div></div>`;
      }
    }
    if (cp.repeated) {
      const what = cp.id === 'hook-failure' ? 'If you fixed what the hook needs meanwhile, retry; if not, the commit ends there again.' : 'If you fixed its cause meanwhile (a setting, the branch, the plan), retry; if not, a retry as it was ends there again: say what the agent should do differently.';
      body += `<div class="banner warn">${icon('alert')}<div class="grow"><b>The same failure as the attempt before.</b> ${what}</div></div>`;
    }
    const needsFeedback = Object.keys(ui.options).some((o) => cp.options.includes(o) && ui.options[o]?.feedback);
    // Applying is off in Settings → Safety: what is left is to go on without the changes, or to stop.
    // Answers other than the planner's change the plan: it is revised with them before you approve it.
    const revise = Boolean(answers && (answers.changed || waits));
    const options: Record<string, CpOption> = revise ? { ...ui.options, change: { label: waits ? 'Answer and revise the plan' : 'Revise the plan with your answers', kind: 'primary', icon: 'edit', feedback: 'optional' } } : ui.options;
    const shown = cp.options
      .filter((o) => !(cp.id === 'protected-changes' && o === 'apply' && ctx.canApply === false))
      .filter((o) => !(revise && (o === 'approve' || o === 'approve-post')));
    const specOf = (o: string): CpOption => options[o] || { label: o, kind: 'secondary', icon: 'chevron' };
    const button = (o: string): string => {
      const spec = specOf(o);
      return `<button class="btn ${spec.kind === 'primary' ? 'primary you' : spec.kind === 'warn' ? 'warn' : spec.kind === 'ghost' ? 'ghost' : ''}" data-action="answer" data-option="${o}" data-kind="${spec.kind}" title="${esc(spec.hint || '')}">${icon(spec.icon || 'chevron')}${esc(spec.label)}</button>`;
    };
    // A plan's other ways on wait in a menu, with talking it over in a terminal: Approve plan and Stop task stay in sight.
    const plan = cp.id === 'approve-plan';
    const inMenu = (o: string): boolean => plan && specOf(o).kind === 'secondary';
    const lead = shown.filter((o) => !inMenu(o) && specOf(o).kind !== 'ghost');
    const ghosts = shown.filter((o) => !inMenu(o) && specOf(o).kind === 'ghost');
    const more = plan
      ? `<span class="menu-wrap cp-more"><button class="btn" data-action="eff-menu" aria-haspopup="menu" title="Other ways on with the plan">${icon('dots')}More ▾</button>
          <div class="menu" role="menu">${shown
            .filter(inMenu)
            .map((o) => {
              const spec = specOf(o);
              return `<button data-action="answer" data-option="${o}" data-kind="${spec.kind}" title="${esc(spec.hint || '')}">${icon(spec.icon || 'chevron')}${esc(spec.label)}</button>`;
            })
            .join('')}<button data-action="refine-plan" title="Claude Code in a terminal, to talk the plan over with you and change it where you ask. Approve it here after.">${icon('terminal')}Refine in terminal</button></div></span>`
      : '';
    const buttons = lead.map(button).join('') + more + ghosts.map(button).join('');
    const keyed = submitOption(cp, { ...ui, options });
    return `<section class="checkpoint card cp-${cp.id}">
      <div class="cp-head">
        <div class="cp-icon">${icon(cp.id === 'confirm-push' || cp.id === 'post-review' ? 'pr' : cp.id === 'approve-plan' ? 'eye' : 'alert')}</div>
        <div><h2>${esc(ui.title)}</h2><p>${esc(ui.lead)}</p>${stopped ? '<p class="muted small">The task is paused here; answering continues it.</p>' : ''}</div>
      </div>
      ${cp.step ? `<div class="muted small cp-step">At ${esc(stepName(cp.step))}</div>` : ''}
      <div class="cp-body">${body}</div>
      <div class="cp-foot">${needsFeedback ? `<textarea id="cp-feedback" class="input autosize" rows="1" data-input="cp-feedback" placeholder="${esc(ui.placeholder || 'Feedback (optional)')}">${esc(T.feedback)}</textarea>` : ''}
      <div class="cp-actions">${buttons}${cp.id === 'post-review' && ctx.review && ctx.review.items.length ? `${fixButton({ size: '', kind: 'review', title: REVIEW_FIX_NOW })}<button class="btn" data-action="fix-review" title="A delivery task prefilled with the ticked findings, starting from the pull request's branch ${esc(ctx.review.head)}: its PR goes into that branch. This review still waits here: post it or finish it after.">${icon('play')}Fix in new task</button>` : ''}${d.fix === 'checkpoint' ? fixButton({ size: '' }) : ''}<span class="muted small kbd-hint"><kbd>⌘↵</kbd> <span id="cp-kbd">${esc((keyed !== undefined && ui.options[keyed]?.label) || '')}</span></span></div></div>
    </section>`;
  }

  /** The question on screen drawn again, with what you typed in it: the screen's render leaves it while it is the same one. */
  function redrawCheckpoint(): void {
    if (T.d && T.d.checkpointFull) patch('task-checkpoint', checkpointHtml(T.d));
  }

  /** What you answered a question of the plan: one of its answers, or your own words (empty, they count as its default). */
  function answerOf(q: PlanQuestion, a: { pick: string; text: string } | undefined): { text: string; kind: 'default' | 'option' | 'own' } {
    if (a && a.pick === 'own' && a.text.trim()) return { text: a.text.trim(), kind: 'own' };
    const option = a && /^o\d+$/.test(a.pick) ? (q.options || [])[Number(a.pick.slice(1))] : undefined;
    return option ? { text: option, kind: 'option' } : { text: q.default, kind: 'default' };
  }

  /** Your answers to the plan's questions, as the planner reads them, and whether any is other than its own. */
  function planAnswers(d: TaskScreen): { changed: boolean; text: string } | null {
    const qs = (d.plan && d.plan.openQuestions) || [];
    if (!qs.length) return null;
    const answers = qs.map((q, i) => answerOf(q, T.answers.byQ[i]));
    const said = { default: ' (your answer, kept)', option: ' (my pick)', own: ' (in my words)' };
    return {
      changed: answers.some((a) => a.kind !== 'default'),
      text: ['My answers to the open questions of the plan:', ...qs.map((q, i) => `${i + 1}. ${q.question}\n   → ${answers[i]!.text}${said[answers[i]!.kind]}`)].join('\n'),
    };
  }

  /** An open question of the plan: the planner's answer (picked), its other answers, yours; and the task it leaves out. */
  function questionHtml(q: PlanQuestion, i: number): string {
    const a = T.answers.byQ[i];
    const pick = a ? a.pick : 'default';
    const choice = ({ value, label, extra = '' }: ChoiceArgs) =>
      `<label class="q-choice ${pick === value ? 'on' : ''}"><input type="radio" name="q-${i}" value="${value}" data-change="q-pick" data-q="${i}" ${pick === value ? 'checked' : ''}><span class="q-label">${label}</span>${extra}</label>`;
    return `<div class="q">
      ${q.blocking ? `<span class="chip warn">${icon('user')}needs your answer</span>` : ''}
      <div class="q-text">${esc(q.question)}</div>
      <div class="q-choices" role="radiogroup">
        ${choice({ value: 'default', label: `${esc(q.default)} <span class="muted small">${q.blocking ? "the planner's proposal" : "the planner's answer"}</span>` })}
        ${(q.options || []).map((o, k) => choice({ value: `o${k}`, label: esc(o) })).join('')}
        ${choice({ value: 'own', label: 'Your answer', extra: `<input class="input sm q-own" id="q-own-${i}" data-input="q-own" data-q="${i}" value="${esc((a && a.text) || '')}" placeholder="In your words" aria-label="Your answer">` })}
      </div>
      ${q.followUp ? `<div class="q-follow">${icon('info')}<span class="muted small grow">Left for a task of its own: ${esc(q.followUp)}</span><button class="btn sm" data-action="q-new-task" data-q="${i}" title="A delivery task prefilled with this work">${icon('plus')}New task</button></div>` : ''}
    </div>`;
  }

  /**
   * A pull request's review before it is posted: each finding, ticked, where it would go (a comment on its line, or the
   * summary), for you to untick what should not; then the whole of it as it would be posted.
   */
  function postReviewHtml(ctx: Partial<CheckpointContext>): string {
    const items = (ctx.review && ctx.review.items) || [];
    const item = (i: ReviewItemView) =>
      `<label class="rv-item sev-${esc(i.severity)}"><input type="checkbox" class="rv-pick" data-id="${esc(i.id)}" checked><span class="sev">${esc(i.severity)}</span><span class="grow">${i.path ? `<code>${esc(i.path)}${i.line !== undefined ? `:${i.line}` : ''}</code> ` : ''}${esc(i.problem)}${i.fix ? `<span class="muted"> → ${esc(i.fix)}</span>` : ''}</span><span class="muted small">${esc(i.agent)}</span></label>`;
    const list = (title: string, of: ReviewItemView[]) => (of.length ? `<h4>${esc(title)}</h4><div class="rv-list">${of.map(item).join('')}</div>` : '');
    const lists = items.length
      ? `${list('Comments on the changed lines', items.filter((i) => i.inline))}${list('In the summary comment', items.filter((i) => !i.inline))}<p class="muted small">Untick what should not go. The summary with the reviewers' verdicts goes in any case.</p>`
      : '<p class="muted">The reviewers found nothing: only the summary with their verdicts goes.</p>';
    return `${lists}<details class="log-details"><summary>As it would be posted</summary><div class="doc-frame"><div class="markdown">${md(ctx.text || '')}</div></div></details>`;
  }

  /** The changes an agent made to the repo's settings: each file as written, and as it is now. */
  function protectedChangesHtml(ctx: Partial<CheckpointContext>): string {
    const changes = ctx.protectedChanges || [];
    const cap = (text: string) => (text.length > 30000 ? `${text.slice(0, 30000)}\n… (${text.length - 30000} more characters)` : text);
    const runs = changes.filter((c) => !c.instructionsOnly);
    const warn = runs.length
      ? `<div class="banner error">${icon('alert')}<div class="grow"><b>${runs.length === 1 ? 'This file' : `${runs.length} of these files`} can run code or change what agents may do</b>, outside the sandbox, with your credentials: a hook, a permission, an MCP server, a task. Read ${runs.length === 1 ? 'it' : 'them'} line by line before you apply.</div></div>`
      : '';
    const blind = changes.filter((c) => c.after === null);
    const tried = blind.length
      ? `<div class="banner warn">${icon('info')}<div class="grow"><b>The agent tried ${blind.length === 1 ? 'one of these' : `${blind.length} of these`} with a shell command</b>, which the sandbox refused, so ${blind.length === 1 ? 'its' : 'their'} content is not known and applying leaves ${blind.length === 1 ? 'it' : 'them'} out. Let the agent write ${blind.length === 1 ? 'it' : 'them'} with its file tools, or make ${blind.length === 1 ? 'it' : 'them'} yourself.</div></div>`
      : '';
    const off = ctx.canApply === false ? `<div class="banner warn">${icon('info')}<div class="grow">Claudestrator does not apply these (Settings → Safety). Make the changes yourself if they are needed, then leave them out here to go on.</div></div>` : '';
    const files = changes
      .map(
        (c) => `<div class="protected-change">
          <div class="row"><b>${icon('file')}<code>${esc(c.repo)}/${esc(c.file)}</code></b><span class="chip">${c.before === null ? 'new file' : 'changed'}</span>${c.instructionsOnly ? '<span class="chip">instructions for agents</span>' : '<span class="chip warn">runs outside the sandbox</span>'}</div>
          ${c.after === null ? '<div class="muted small">Tried with a shell command, which the sandbox refused: the content is not known.</div>' : `<details open><summary>As the agent wrote it</summary><pre class="log">${esc(cap(c.after))}</pre></details>`}
          ${c.before !== null ? `<details><summary>As it is now</summary><pre class="log">${esc(cap(c.before))}</pre></details>` : ''}
        </div>`
      )
      .join('');
    return `${warn}${tried}${off}${files}`;
  }

  const stripJsonBlock = (text: string) => window.stripJsonBlock(text);

  // ---------- the task's way ----------

  /** The room a card of the way takes, with the wire after it. */
  const CARD = 138;
  /** Narrower than this the way is a list, top to bottom, behind a toggle. */
  const NARROW = 700;
  /** More lanes than this go into one card, which lists them. */
  const LANES = 3;
  const isOver = (s: StepItem) => s.status === 'done' || s.status === 'skipped';
  const outputOf = (d: TaskScreen, agent: string | undefined) => d.pipeline.stages.find((st) => st.agent === agent)?.output ?? '';

  const scoreFor = (d: TaskScreen, fits: number) => window.scoreOf({ steps: d.steps, stages: d.pipeline.stages, reviewLoop: d.pipeline.reviewLoop, auto: d.auto, answers: d.answers, fits });

  /** How long a finished step took. */
  const took = (s: StepItem) => (s.startedAt && s.endedAt ? dur(Date.parse(s.endedAt) - Date.parse(s.startedAt)) : '');

  /** What a card says of its step, in its title and the line under it (HTML). */
  function cardText(d: TaskScreen, s: StepItem): { title: string; line: string } {
    if (s.kind === 'intake') return { title: esc(d.source && d.source.kind !== 'text' ? d.source.label : 'Description'), line: s.status === 'done' ? 'read' : s.status === 'running' ? 'being read' : '' };
    if (s.kind === 'human') {
      const [open, done, what] = s.id === 'approve-plan' ? ['Approve', 'Approved', 'the plan'] : s.id === 'confirm-push' ? ['Confirm', 'Confirmed', 'the push'] : s.id === 'approve-step' ? ['Approve', 'Approved', 'the result'] : [s.label ?? 'Decide', s.label ?? 'Decided', s.status === 'waiting' ? 'waits for you' : ''];
      return { title: esc(s.status === 'done' ? done : open), line: esc(s.status === 'done' && s.endedAt ? new Date(s.endedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : what) };
    }
    if (s.kind === 'finish') return { title: esc(s.label), line: s.status === 'pending' ? '' : esc(s.status) };
    const title = esc(s.repo || s.agent);
    const says = (line: string) => ({ title, line });
    if (s.status === 'running') return says(s.startedAt ? `<span data-since="${Date.parse(s.startedAt)}"></span>` : 'working');
    if (s.status === 'pending' || s.status === 'next') return says(esc(s.round && s.round > 1 ? 'again' : s.repo ? s.agent : s.perRepo ? 'per repo' : s.allRepos ? 'all repos' : outputOf(d, s.agent) === 'verdict' && d.maxRounds ? plural(d.maxRounds, 'round') : ''));
    if (s.status !== 'done') return says(esc(s.status));
    const checks = s.gateRuns?.[s.gateRuns.length - 1];
    if (checks && checks.status === 'fail') return says('checks are red');
    if (s.verdict) return says(s.verdict.status === 'approved' ? 'approved' : esc(plural(s.verdict.blocking, 'blocker')));
    if (s.readiness) return says(esc(`${VERDICT_UI[s.readiness.verdict]!.label.toLowerCase()} · ${s.readiness.met}/${s.readiness.total}`));
    if (s.audit) return says(esc(plural(s.audit.findings, 'finding')));
    return says(esc(took(s) || 'done'));
  }

  const stepTitle = (s: StepItem) => `${stepName(s)} · ${s.status}${s.round && s.round > 1 ? ` · round ${s.round}` : ''}${s.model ? `\n${s.model}${s.effort ? ` · effort ${s.effort}` : ''}` : ''}${s.costUsd ? ` · ${money(s.costUsd)}` : ''}${s.ctxPct != null ? ` · ctx ${s.ctxPct}%` : ''}${s.tokens ? ` · ${fmtTokens(s.tokens)} tokens` : ''}${s.error ? `\n${s.error}` : ''}`;

  function markOf(d: TaskScreen, s: StepItem): string {
    if (s.kind === 'agent') return `<span class="score-av">${icon(OUTPUT_ICON[outputOf(d, s.agent)] ?? 'bot')}</span>`;
    return icon(s.status === 'done' ? 'circle-check' : s.status === 'failed' ? 'circle-x' : s.kind === 'human' ? 'hand' : s.kind === 'intake' ? 'doc' : s.id === 'publish' ? 'pr' : 'commit');
  }

  const colorClass = (s: StepItem) => (s.kind === 'agent' ? agentColor(colors()[s.agent ?? '']) : '');

  function scoreCard(d: TaskScreen, { step: s, past }: ScoreNode): string {
    const { title, line } = cardText(d, s);
    // A run that is still to come opens the one before it, if there was one.
    const key = s.key ?? past[past.length - 1]?.key;
    const selected = T.viewKey && [s, ...past].some((x) => x.key === T.viewKey);
    const told = s.kind !== 'agent' ? '' : s.status === 'done' && !(s.verdict && s.verdict.status !== 'approved') ? icon('check', 'score-ok') : ['failed', 'interrupted'].includes(s.status) ? icon('alert', 'score-bad') : '';
    return `<button class="score-card s-${s.status} k-${s.kind} ${colorClass(s)} ${selected ? 'selected' : ''}" ${key ? `data-action="select-step" data-key="${esc(key)}"` : s.status === 'waiting' ? 'data-action="to-checkpoint"' : 'disabled'} title="${esc(stepTitle(s))}">${markOf(d, s)}<span class="score-text"><span class="score-name">${title}</span>${line ? `<span class="score-line">${told}${line}</span>` : ''}</span></button>`;
  }

  /** Several steps as one card, and the list of them it opens. */
  function foldedCard({ d, nodes, title, line, extra = '', cls }: FoldedCardArgs): string {
    const row = ({ step: s }: ScoreNode) => {
      const text = cardText(d, s);
      const agent = s.kind === 'agent' && s.repo ? `<span class="muted"> ${esc(s.agent)}</span>` : '';
      return `<button class="score-row s-${s.status} ${colorClass(s)}" ${s.key ? `data-action="select-step" data-key="${esc(s.key)}"` : 'disabled'} title="${esc(stepTitle(s))}">${markOf(d, s)}<span class="grow">${text.title}${agent}</span><span class="muted small">${text.line}</span></button>`;
    };
    return `<span class="menu-wrap score-fold"><button class="score-card ${cls}" data-action="eff-menu" aria-haspopup="menu"><span class="score-text"><span class="score-name">${esc(title)}</span><span class="score-line">${esc(line)}</span></span>${extra}${icon('chevron', 'score-chev')}</button><div class="menu">${nodes.map(row).join('')}</div></span>`;
  }

  function scoreCol(d: TaskScreen, c: ScoreCol): string {
    const many = c.nodes.length > LANES;
    const over = c.nodes.filter((n) => isOver(n.step)).length;
    const state = c.nodes.some((n) => ['failed', 'interrupted'].includes(n.step.status)) ? 's-failed' : c.nodes.some((n) => n.step.status === 'running') ? 's-running' : over === c.nodes.length ? 's-done' : over ? 's-next' : 's-pending';
    const cards = many
      ? foldedCard({ d, nodes: c.nodes, title: c.nodes.every((n) => n.step.repo) ? plural(c.nodes.length, 'repo') : plural(c.nodes.length, 'agent'), line: `${over} of ${c.nodes.length} done`, extra: `<span class="score-ticks" aria-hidden="true">${c.nodes.map((n) => `<i class="s-${n.step.status}"></i>`).join('')}</span>`, cls: `k-agent ${state}` })
      : c.nodes.map((n) => scoreCard(d, n)).join('');
    return `<div class="score-col ${c.nodes.length > 1 ? 'lanes' : ''}"><div class="score-head" title="${esc(c.head)}">${esc(c.head)}</div><div class="score-lanes ${c.nodes.length > 1 && !many ? 'fan' : ''}">${cards}</div></div>`;
  }

  /**
   * The task's way: what is done, what runs (a lane per repo), what waits for you, what is to come. Left to right over
   * the page, or top to bottom in a column beside the work, as its button says. A fix round shows in a frame around
   * the steps it repeats. A narrow panel shows it as segments, with the way top to bottom behind a toggle.
   */
  function wayHtml(d: TaskScreen): string {
    if (!d.steps.length) return '';
    const narrow = T.width < NARROW;
    const down = goesDown();
    const score = scoreFor(d, narrow || down ? Infinity : Math.floor(T.width / CARD));
    const wire = (from: ScoreCol | null) => `<span class="score-wire ${!from || from.nodes.every((n) => isOver(n.step)) ? 'lit' : ''}"></span>`;
    const parts: string[] = [];
    if (score.before.length) {
      const nodes = score.before.flatMap((c) => c.nodes);
      const spent = nodes.reduce((n, x) => n + (x.step.costUsd ?? 0), 0);
      parts.push(`<div class="score-col"><div class="score-head">So far</div><div class="score-lanes">${foldedCard({ d, nodes, title: `${score.before.length} done`, line: spent ? money(spent) : '', cls: 's-done' })}</div></div>${wire(null)}`);
    }
    const last = score.cols.length - 1;
    const loopEnd = score.cols.reduce((at, c, i) => (c.loop ? i : at), -1);
    score.cols.forEach((c, i) => {
      if (i === last && score.ahead.length) parts.push(`<div class="score-col"><div class="score-head">Then</div><div class="score-lanes">${foldedCard({ d, nodes: score.ahead.flatMap((x) => x.nodes), title: `${score.ahead.length} more`, line: 'to come', cls: 's-pending' })}</div></div>${wire(score.ahead[0]!)}`);
      if (c.loop && !score.cols[i - 1]?.loop) parts.push(`<div class="score-loop" style="flex-grow:${score.cols.filter((x) => x.loop).length}"><span class="score-round">${icon('refresh')}Round ${score.round} of ${Math.max(d.maxRounds, score.round)}</span>`);
      parts.push(scoreCol(d, c));
      if (c.loop && i === loopEnd) parts.push('</div>');
      if (i < last) parts.push(wire(c));
    });
    const html = `<div class="score ${narrow || down ? 'tall' : ''} ${score.round > 1 && loopEnd !== -1 ? 'looped' : ''}">${parts.join('')}</div>`;
    if (!narrow) {
      const turn = down ? 'Show the steps left to right' : 'Show the steps top to bottom';
      return `${html}${PHONE ? '' : `<button class="icon-btn way-turn" data-action="turn-way" aria-label="${turn}" title="${turn}">${icon(down ? 'way-across' : 'way-down')}</button>`}`;
    }
    const now = d.steps.find((s) => !isOver(s) && s.status !== 'pending');
    const open = Boolean(S.ui.stepsOpen);
    return `<div class="way-narrow">
        <div class="segments" aria-hidden="true">${scoreFor(d, Infinity).cols.map((c) => `<span class="seg s-${(c.nodes.find((n) => !isOver(n.step)) ?? c.nodes[0]!).step.status}"></span>`).join('')}</div>
        <button class="btn ghost sm" data-action="toggle-steps" aria-expanded="${open}">${now ? `${esc(stepName(now))} · ` : ''}${open ? 'Hide steps' : 'Show steps'}</button>
      </div>${open ? html : ''}`;
  }

  /** Whether the way stands in a column beside the work: as you chose, where there is room for one. */
  const goesDown = () => S.overview?.taskWay === 'down' && T.width >= NARROW;

  function drawWay(d: TaskScreen) {
    $('.task-page')?.classList.toggle('way-down', goesDown() && d.steps.length > 0);
    patch('task-way', wayHtml(d));
  }

  /** The runs of the step on screen, one per round or try, to switch between: none when it ran once. */
  function runsHtml(d: TaskScreen): string {
    const node = scoreFor(d, Infinity).cols.flatMap((c) => c.nodes).find((n) => [n.step, ...n.past].some((s) => s.key === T.viewKey));
    const runs = node ? [...node.past, node.step].filter((s) => s.key) : [];
    if (runs.length < 2) return '';
    const byRound = new Set(runs.map((s) => s.round ?? 1)).size === runs.length;
    return `<div class="tabs runs" role="group" aria-label="Runs of this step">${runs.map((s, i) => `<button class="tab ${s.key === T.viewKey ? 'active' : ''}" data-action="select-step" data-key="${esc(s.key)}">${byRound ? `Round ${s.round ?? 1}` : `Run ${i + 1}`}${s.status === 'running' ? ' <span class="run-now">now</span>' : ''}</button>`).join('')}</div>`;
  }

  // ---------- pipeline editor ----------

  pipeEditors.task = {
    names: () => T.d!.pipelineEdit!.stages.map((st) => st.agent),
    from: () => T.d!.pipelineEdit!.from,
    async save(names) {
      if ((await attempt('editPipeline', { taskId: T.taskId, names })) === undefined) return false;
      views.task.load(false);
    },
    redraw: () => {
      if (T.d && S.route.name === 'task') patch('task-pipeline', pipelineHtml(T.d));
    },
  };

  function pipelineHtml(d: TaskScreen) {
    const pe = d.pipelineEdit;
    if (!pe) return '';
    // Closed, the editor is the button under the task's agents (asideHtml).
    if (!S.ui.pipeEdit) return '';
    return `<section class="card pipe-editor">
      <div class="pipe-head">
        <div><h3>${icon('edit')}Pipeline of this task</h3>
          <p class="muted small">Drag to reorder, ${icon('x')} to remove, <b>Add agent</b> to add. Steps that ran or run now stay in place. This changes this task only; the next steps follow the new order${d.status.key === 'running' ? ' once the running agent finishes' : ''}.</p></div>
        <button class="btn sm" data-action="pipe-toggle">${icon('check')}Done</button>
      </div>
      ${pipeRowHtml('task', { stages: pe.stages, from: pe.from, choices: pe.choices, empty: 'No agents: the task ends after the ticket.' })}
      ${pe.warnings.length ? `<div class="pipe-warn">${pe.warnings.map((w) => `<div>${icon('alert')}${esc(w)}</div>`).join('')}</div>` : ''}
    </section>`;
  }

  function tabsHtml(d: TaskScreen) {
    const tab = ({ id, label, ic, count }: TabArgs) => `<button class="tab ${T.tab === id ? 'active' : ''}" data-action="tab" data-tab="${id}">${icon(ic)}${label}${count ? `<span class="count">${count}</span>` : ''}</button>`;
    return `${tab({ id: 'output', label: 'Agents', ic: 'bot' })}${tab({ id: 'activity', label: 'Activity', ic: 'activity', count: d.events.length })}${tab({ id: 'files', label: 'Files', ic: 'file', count: d.files.length })}${tab({ id: 'ticket', label: 'Ticket & plan', ic: 'doc' })}${d.flow.length ? tab({ id: 'flow', label: 'Flow', ic: 'branch' }) : ''}`;
  }

  // ---------- the pipeline as a diagram ----------

  const FLOW_STATUS: Record<string, { label: string; icon: string | null }> = {
    done: { label: 'done', icon: 'check' },
    running: { label: 'working', icon: null },
    waiting: { label: 'waits for you', icon: 'bell' },
    failed: { label: 'failed', icon: 'alert' },
    next: { label: 'next', icon: 'play' },
    pending: { label: 'to come', icon: null },
    skipped: { label: 'skipped', icon: 'x' },
  };

  /**
   * The pipeline drawn as the scenario diagram draws it, read-only: where each step is, which arm a branch took, the
   * loop's round. A step that ran opens its output.
   */
  function flowHtml(d: TaskScreen) {
    const c = colors();
    const keyOf = (agent: string) => [...d.steps].reverse().find((s) => s.kind === 'agent' && s.agent === agent && s.key)?.key;
    const badge = (status: string) => {
      const x = FLOW_STATUS[status] || { label: status, icon: null };
      return `<span class="fl-status fs-${status}">${status === 'running' ? '<span class="spinner xs"></span>' : x.icon ? icon(x.icon) : '<span class="st-dot"></span>'}${esc(x.label)}</span>`;
    };
    const node = (n: FlowNode) => {
      const key = keyOf(n.agent);
      return `<div class="dg-node dg-step fl-node fs-${n.status} ${agentColor(c[n.agent])} ${key && key === T.viewKey ? 'selected' : ''}" ${key ? `data-action="select-step" data-key="${key}" role="button" tabindex="0" title="Open its output"` : ''}>
        <div class="dg-node-head"><span class="adot"></span><b>${esc(n.agent)}</b><span class="chip small">${esc((window.CS.OUTPUT_INFO[n.output] || { label: n.output }).label)}</span></div>
        <div class="dg-node-sub">${badge(n.status)}${n.repos && n.repos.length ? `<span class="muted small"> · ${esc(n.repos.join(', '))}</span>` : ''}</div>
      </div>`;
    };
    /** You approve: right under its step (`under`, with a short line), or as an item of the chain, which draws its own. */
    const approve = (text: string | undefined, status: string, after: string, { under = false }: { under?: boolean } = {}) => `${under ? '<div class="dg-line short"></div>' : ''}<div class="dg-node dg-pill dg-approve fl-node fs-${status}">${icon('user')}<b>You approve</b><span class="muted small dg-approve-text">${esc(text || `what ${after} did`)}</span>${badge(status)}</div>`;
    const line = '<div class="dg-line"></div>';
    const items = (list: FlowItem[]): string =>
      list
        .map((it) => {
          if (it.kind === 'step') return node(it.node);
          if (it.kind === 'approve') return approve(it.text, it.status, it.after);
          if (it.kind === 'parallel') return `<div class="dg-parallel"><div class="dg-parallel-head">${icon('activity')}<b>Parallel</b><span class="muted small">they work at once</span></div><div class="dg-lanes">${it.nodes.map((n) => `<div class="dg-lane">${node(n)}</div>`).join('')}</div></div>`;
          if (it.kind === 'branch') {
            const arm = ({ nodes, label, taken }: FlowArmArgs) => `<div class="dg-arm ${it.taken && !taken ? 'fl-not-taken' : ''}"><span class="chip small ${taken ? 'dg-yes' : ''}">${esc(label)}${taken ? ' · taken' : ''}</span>${nodes.map((n) => node(n) + (n.approve ? approve(n.approve.text, n.approve.status, n.agent, { under: true }) : '')).join('<div class="dg-line short"></div>') || '<span class="muted small">nothing</span>'}</div>`;
            return `<div class="dg-branch"><div class="dg-branch-head">${icon('branch')}<b>Branch</b><span class="muted small">on ${esc(it.on)}${it.taken ? '' : ' · decided when it reports'}</span></div><div class="dg-arms">${arm({ nodes: it.then, label: it.condition, taken: it.taken === 'then' })}${arm({ nodes: it.else, label: 'otherwise', taken: it.taken === 'else' })}</div></div>`;
          }
          return `<div class="dg-loop ${it.explicit ? 'dg-own' : ''}"><div class="dg-loop-head">${icon('refresh')}<b>${it.explicit ? 'Loop' : 'Review loop'}</b><span class="muted small">round ${it.round} of ${it.maxRounds} · ${esc(loopLimits(it))}</span></div>${items(it.items)}<div class="dg-loop-foot">${icon('back')}over the limits → fix round</div></div>`;
        })
        .join(line);
    // Finish: commit, your push, the PRs; a report scenario ends with its report.
    const fin = d.steps.filter((s) => s.kind === 'finish');
    const finishStatus = d.status.group === 'done' ? 'done' : fin.some((s) => s.status === 'running') ? 'running' : fin.some((s) => s.status === 'waiting' || s.status === 'failed') ? 'waiting' : 'pending';
    return `<div class="fl-wrap"><div class="dg-flow fl-flow">
      <div class="dg-node dg-pill fs-done">${icon('inbox')}<b>Ticket</b><span class="grow"></span>${badge(d.steps[0] && d.steps[0].status === 'done' ? 'done' : 'running')}</div>${line}
      ${items(d.flow)}${line}
      <div class="dg-node dg-pill dg-finish">${icon('commit')}<b>Finish</b><span class="grow"></span>${badge(finishStatus)}</div>
    </div></div>`;
  }

  // ---------- transcript ----------

  function emptyTranscript(d: TaskScreen) {
    if (d.status.key === 'running') return `<div class="t-empty"><span class="spinner"></span>${esc((d.live && d.live.text) || 'Starting…')}</div>`;
    if (d.phase === 'intake') return `<div class="t-empty">${icon('clock')}The ticket is written first; agent output appears here once the first agent starts.</div>`;
    return `<div class="t-empty">${icon('bot')}No agent has run yet.</div>`;
  }

  function transcriptHead(d: TaskScreen) {
    const step = d.steps.find((s) => s.key && s.key === T.viewKey);
    if (!step) return '';
    const live = d.live && d.live.key === step.key ? d.live : null;
    const actions: string[] = [];
    if (step.artifact) actions.push(`<button class="btn ghost sm" data-action="open-artifact" data-file="${esc(step.artifact)}" data-preview="1">${icon('doc')}Report</button>`);
    if (step.sessionId && !live) actions.push(`<button class="btn ghost sm" data-action="resume-terminal" data-key="${step.key}" title="claude --resume ${esc(step.sessionId)}">${icon('terminal')}Continue in terminal</button>`);
    if (d.live && d.live.key && !live) actions.push(`<button class="btn sm" data-action="follow">${icon('activity')}Follow live</button>`);
    const u = live && d.liveUsage && d.liveUsage.key === step.key ? d.liveUsage : step;
    const cfgAgent = ((S.overview && S.overview.config && S.overview.config.ok && S.overview.config.agents) || []).find((a) => a.name === step.agent);
    const model = u.model || (cfgAgent && cfgAgent.model !== 'inherit' ? cfgAgent.model : '');
    const effort = u.effort || (live ? cfgAgent?.effort : undefined);
    const cost = u.costUsd || step.costUsd;
    const bar = `<div class="statusline">
      ${model ? `<span class="sl-model">${esc(prettyModel(model))}</span>` : ''}${effortTag(effort)}
      ${u.ctxPct != null ? `<span class="sl" title="Context window used">ctx ${meter(u.ctxPct)}<b class="${level(u.ctxPct)}">${u.ctxPct}%</b></span>` : ''}
      ${u.tokens ? `<span class="sl" title="Tokens this session (input, output, cache)">tok <b>${fmtTokens(u.tokens)}</b></span>` : ''}
      ${cost ? `<span class="sl" title="Cost of this step">${money(cost)}</span>` : ''}
      ${step.turns ? `<span class="sl muted">${plural(step.turns, 'turn')}</span>` : ''}
    </div>`;
    return `<div class="th-step ${agentColor(colors()[step.agent ?? ''])}"><span class="adot"></span><b>${esc(stepName(step))}</b>
      <span class="muted small">${step.mode && step.mode !== 'initial' ? `${esc(step.mode)} · ` : ''}round ${step.round || 1}</span>${runsHtml(d)}
      ${live ? `<span class="badge tone-accent"><span class="pulse"></span>${esc(live.text)}</span>` : statusBadge({ key: step.status, tone: step.status === 'done' ? 'ok' : step.status === 'failed' ? 'error' : 'muted', label: step.status }, null)}
      <span class="grow"></span>${actions.join('')}${bar}</div>`;
  }

  /** `claude-opus-5-5` → `Opus 5.5`; aliases and display names pass through. */
  function prettyModel(m: string) {
    const models = S.overview && S.overview.defaults && S.overview.defaults.models;
    const hit = models && models.find((x) => x.model === m || x.value === m);
    if (hit) return hit.name;
    const x = String(m).match(/^claude-([a-z]+)-(\d+)-(\d+)/);
    if (x) return `${x[1]![0]!.toUpperCase()}${x[1]!.slice(1)} ${x[2]}.${x[3]}`;
    return /^[a-z]+$/.test(m) ? `${m[0]!.toUpperCase()}${m.slice(1)}` : m;
  }

  function messageBox(d: TaskScreen) {
    const isLive = d.canMessage && d.live && d.live.key === T.viewKey;
    if (!isLive) return '';
    const step = d.steps.find((s) => s.key === T.viewKey);
    return `<div class="msg-box">
      <textarea id="msg-text" class="input autosize" rows="1" placeholder="Message ${esc(step ? stepName(step) : '')} while it works, e.g. “reuse formatDate from utils/date.ts”"></textarea>
      <button class="btn primary" data-action="send-message" title="Send (⌘↵)">${icon('send')}</button>
    </div>`;
  }

  const base = (p: unknown) => String(p || '').split('/').pop();
  const dir = (p: unknown) => String(p || '').split('/').slice(0, -1).join('/');
  const pathLink = (p: unknown) => (p ? `<a class="path" data-action="open-path" data-path="${esc(p)}" title="${esc(p)}">${esc(base(p))}</a><span class="muted path-dir">${esc(dir(p).split('/').slice(-3).join('/'))}</span>` : '');

  function toolSummary(name: string, input: unknown) {
    switch (name) {
      case 'Read':
        return { ic: 'file', title: 'Read', detail: pathLink(field(input, 'file_path')) };
      case 'Edit':
      case 'MultiEdit':
        return { ic: 'edit', title: 'Edit', detail: pathLink(field(input, 'file_path')) };
      case 'Write':
        return { ic: 'edit', title: 'Write', detail: pathLink(field(input, 'file_path')) };
      case 'NotebookEdit':
        return { ic: 'edit', title: 'Edit notebook', detail: pathLink(field(input, 'notebook_path')) };
      case 'Bash':
        return { ic: 'terminal', title: field(input, 'description') ? esc(field(input, 'description')) : 'Run', detail: `<code class="cmd">$ ${esc(String(field(input, 'command') || '').split('\n')[0]!.slice(0, 200))}</code>` };
      case 'Grep':
        return { ic: 'search', title: 'Search', detail: `<code>${esc(field(input, 'pattern') || '')}</code>${field(input, 'path') ? ` <span class="muted">in ${esc(base(field(input, 'path')))}</span>` : ''}` };
      case 'Glob':
        return { ic: 'search', title: 'Find files', detail: `<code>${esc(field(input, 'pattern') || '')}</code>` };
      case 'WebFetch':
        return { ic: 'link', title: 'Fetch', detail: `<span class="muted">${esc(field(input, 'url') || '')}</span>` };
      case 'WebSearch':
        return { ic: 'search', title: 'Web search', detail: esc(field(input, 'query') || '') };
      case 'Task':
      case 'Agent':
        return { ic: 'bot', title: 'Subagent', detail: esc(field(input, 'description') || '') };
      case 'TodoWrite':
        return { ic: 'list', title: 'Updated its to-do list', detail: '' };
      case 'StructuredOutput':
        return { ic: 'check', title: "Handed over its report's data", detail: '' };
      default:
        return { ic: 'zap', title: esc(name), detail: '' };
    }
  }

  function toolBody(name: string, input: unknown) {
    if (name === 'Edit') return diffHtml(field(input, 'old_string'), field(input, 'new_string'));
    if (name === 'MultiEdit') return list(field(input, 'edits')).map((e) => diffHtml(field(e, 'old_string'), field(e, 'new_string'))).join('');
    if (name === 'Write') return `<pre class="code-pre">${esc(String(field(input, 'content') || '').split('\n').slice(0, 60).join('\n'))}${String(field(input, 'content') || '').split('\n').length > 60 ? '\n…' : ''}</pre>`;
    if (name === 'Bash') return `<pre class="code-pre">$ ${esc(field(input, 'command') || '')}</pre>`;
    if (name === 'TodoWrite') return `<ul class="todos">${list(field(input, 'todos')).map(todoHtml).join('')}</ul>`;
    return `<pre class="code-pre">${esc(JSON.stringify(input, null, 2).slice(0, 3000))}</pre>`;
  }

  /** One to-do of the agent's list. Its status is the agent's text: only a known one becomes a class, so it cannot add attributes. */
  function todoHtml(t: unknown) {
    const raw = field(t, 'status');
    const status = raw === 'completed' || raw === 'in_progress' ? raw : 'pending';
    const mark = status === 'completed' ? icon('check') : status === 'in_progress' ? '<span class="spinner xs"></span>' : '<span class="st-dot"></span>';
    return `<li class="todo ${status}">${mark}${esc(field(t, 'content') || field(t, 'activeForm') || '')}</li>`;
  }

  /** Lines of an edit shown per side, as of a Write: the rest is in the file. */
  const DIFF_LINES = 60;
  function diffHtml(a: unknown, b: unknown) {
    const side = ({ text, cls, mark }: SideArgs) => {
      const lines = String(text || '').split('\n');
      const shown = lines.slice(0, DIFF_LINES).map((l) => `<div class="dl ${cls}">${mark} ${esc(l)}</div>`).join('');
      return lines.length > DIFF_LINES ? `${shown}<div class="dl muted">… ${lines.length - DIFF_LINES} more lines</div>` : shown;
    };
    return `<div class="diff">${side({ text: a, cls: 'del', mark: '-' })}${side({ text: b, cls: 'add', mark: '+' })}</div>`;
  }

  function toolHtml(item: Extract<TranscriptItem, { type: 'tool_use' }>, result: ToolResult | undefined) {
    const s = toolSummary(item.name, item.input);
    const state = !result ? 'pending' : result.isError ? 'error' : 'ok';
    const open = item.name === 'TodoWrite' ? 'open' : '';
    return `<div class="tool ${open} t-${state}" data-tool="${esc(item.id)}">
      <button class="tool-head" data-action="toggle-tool">
        <span class="tool-ic">${icon(s.ic)}</span><span class="tool-title">${s.title}</span><span class="tool-detail">${s.detail}</span>
        <span class="tool-state">${state === 'pending' ? '<span class="spinner xs"></span>' : state === 'error' ? icon('x') : icon('check')}</span>
      </button>
      <div class="tool-body">${toolBody(item.name, item.input)}<div class="tool-result">${result ? resultHtml(result) : ''}</div></div>
    </div>`;
  }

  const resultHtml = (r: ToolResult) => `<pre class="code-pre ${r.isError ? 'error' : 'muted'}">${esc(r.text.slice(0, 4000))}</pre>`;

  /** The tool results of a transcript, to show each under its call, and the calls that have one. */
  interface FoldedCardArgs {
    d: TaskScreen;
    nodes: ScoreNode[];
    title: string;
    line: string;
    /** More on the card, after its text (HTML). */
    extra?: string;
    /** Its state, as a class. */
    cls: string;
  }

  interface ItemContext {
    results: Map<string, ToolResult>;
    called: Set<string>;
  }

  function itemHtml(item: TranscriptItem, ctx: ItemContext | null) {
    switch (item.type) {
      case 'prompt':
        return `<details class="t-prompt"><summary>${icon('send')}Instructions Claudestrator sent to the agent</summary><pre class="code-pre">${esc(item.text)}</pre></details>`;
      case 'text':
        return `<div class="bubble agent"><div class="markdown">${md(item.text)}</div></div>`;
      case 'tool_use':
        return toolHtml(item, ctx?.results.get(item.id));
      case 'tool_result':
        return ctx && ctx.called.has(item.id) ? '' : `<div class="tool t-${item.isError ? 'error' : 'ok'} open"><div class="tool-body">${resultHtml(item)}</div></div>`;
      case 'blocked': {
        const command = field(item.input, 'command');
        return `<div class="t-blocked">${icon('shield')}<div><b>Claudestrator blocked ${esc(item.tool)}</b><div>${esc(item.reason)}</div>${command ? `<code class="cmd">$ ${esc(command)}</code>` : ''}</div></div>`;
      }
      case 'user':
        return item.from === 'orchestrator'
          ? `<div class="bubble orchestrator"><div class="b-who">${icon('sparkles')}Claudestrator</div><pre class="code-pre">${esc(item.text)}</pre></div>`
          : `<div class="bubble you"><div class="b-who">${icon('user')}You</div><div class="markdown">${md(item.text)}</div></div>`;
      case 'gates':
        return `<div class="t-gates g-${item.status}"><div class="g-head">${icon('beaker')}<b>Checks ${item.status === 'pass' ? 'passed' : item.status === 'fail' ? 'failed' : 'skipped'}</b><span class="muted small">attempt ${item.attempt}</span>${(item.results || []).map((r) => `<span class="gate-chip ${r.status === 'pass' ? 'on' : r.status === 'fail' ? 'bad' : ''}">${icon(r.status === 'pass' ? 'check' : r.status === 'fail' ? 'x' : 'chevron')}${esc(r.gate)}${r.ms !== undefined && r.ms >= 1000 ? `<span class="muted">${dur(r.ms)}</span>` : ''}</span>`).join('')}</div>${item.status === 'fail' ? `<pre class="log error small">${esc(item.summary)}</pre>` : ''}</div>`;
      case 'turn_end':
        return `<div class="t-turn"><span>${item.ok ? 'turn finished' : 'turn failed'} · ${money(item.costUsd || 0)} so far</span></div>`;
      default:
        return '';
    }
  }

  function renderItems(items: TranscriptItem[]) {
    const results = new Map<string, ToolResult>();
    const called = new Set<string>();
    for (const i of items) {
      if (i.type === 'tool_result') results.set(i.id, i);
      else if (i.type === 'tool_use') called.add(i.id);
    }
    const ctx: ItemContext = { results, called };
    return items.map((i) => itemHtml(i, ctx)).join('');
  }

  /** Items the live transcript keeps on screen, as a loaded one: the oldest go, the file keeps them. */
  const MAX_ITEMS = 1500;
  let liveTimer: ReturnType<typeof setTimeout> | null = null;
  /** A pushed item of the step on screen: shown now, or once the transcript being loaded is. */
  function showItem(item: TranscriptItem) {
    if (T.loading) T.held.push(item);
    else appendItem(item);
  }
  function appendItem(item: TranscriptItem) {
    const el = $('#transcript');
    if (!el) return;
    // Written before the transcript was read (on its way while it loaded): it is on screen already.
    if (T.edge && T.edge.has(item)) return;
    const empty = $('.t-empty', el);
    if (empty) empty.remove();
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120 || isPageBottom();
    if (item.type === 'text_delta' || item.type === 'thinking') return drawLive(el, near);
    const row = item.type === 'tool_result' ? el.querySelector(`[data-tool="${CSS.escape(item.id)}"]`) : null;
    if (row && item.type === 'tool_result') {
      row.classList.remove('t-pending');
      row.classList.add(item.isError ? 't-error' : 't-ok');
      $('.tool-state', row)!.innerHTML = item.isError ? icon('x') : icon('check');
      $('.tool-result', row)!.innerHTML = allowed(resultHtml(item));
    } else {
      el.insertAdjacentHTML('beforeend', allowed(itemHtml(item, null)));
      while (el.childElementCount > MAX_ITEMS) el.firstElementChild!.remove();
    }
    settleLive(el);
    if (near) scrollTranscript();
  }

  /**
   * After another item, the bubble of a message being written moves below it; with none being written (the item ended
   * it, or ended the thinking that made the bubble) it goes. A "thinking…" bubble no longer stays above the tool calls
   * that follow it, for the next turn's text to stream into.
   */
  function settleLive(el: HTMLElement) {
    const live = $('.bubble.live', el);
    if (!live) return;
    if (T.viewKey && T.live.writing(T.viewKey) !== undefined) {
      if (live !== el.lastElementChild) el.appendChild(live);
    } else live.remove();
  }

  /**
   * The bubble of the message the agent of the step on screen is writing: its text from the start, "thinking…" before
   * its first words, "writing…" when the page came in after it started (its whole text follows).
   */
  function drawLive(el: HTMLElement, near: boolean) {
    const live = $('.bubble.live', el);
    if (!live) el.insertAdjacentHTML('beforeend', `<div class="bubble agent live"><div class="markdown"></div><span class="caret"></span></div>`);
    else if (live !== el.lastElementChild) el.appendChild(live);
    if (liveTimer) return;
    const now = () => (T.viewKey ? T.live.writing(T.viewKey) : undefined);
    // The whole message renders each time, so a long one renders less often: as much work per second at any length.
    liveTimer = setTimeout(
      () => {
        liveTimer = null;
        const l = $('.bubble.live .markdown', el);
        const text = now();
        if (l) l.innerHTML = text ? md(text) : `<span class="muted">${text === null ? 'writing…' : 'thinking…'}</span>`;
        if (near) scrollTranscript();
      },
      Math.min(1000, Math.max(80, (now() || '').length / 20))
    );
  }

  const isPageBottom = () => window.innerHeight + window.scrollY >= document.body.scrollHeight - 160;
  function scrollTranscript(force?: boolean) {
    const el = $('#transcript');
    if (!el) return;
    if (force || el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
  }

  // ---------- activity, files, ticket ----------

  function activityHtml(d: TaskScreen) {
    if (!d.events.length) return '<div class="t-empty">Nothing yet.</div>';
    return `<ol class="activity">${[...d.events]
      .reverse()
      .map((e) => `<li class="ev tone-${e.tone}"><span class="ev-time" title="${esc(e.at)}">${clock(e.at)}</span><span class="ev-dot"></span><span class="ev-text">${esc(e.text)}${e.artifact ? ` <a class="link small" data-action="open-artifact" data-file="${esc(e.artifact)}" data-preview="1">open</a>` : ''}</span></li>`)
      .join('')}</ol>`;
  }

  const FILE_GROUPS: [string, string, (path: string) => boolean][] = [
    ['report', 'Report', (p) => p === 'report.md' || p.startsWith('readiness/') || p.startsWith('audit/')],
    ['ticket', 'Ticket', (p) => p.startsWith('ticket')],
    ['plan', 'Plan', (p) => p.startsWith('plan/')],
    ['reports', 'Reports', (p) => p.startsWith('reports/')],
    ['reviews', 'Reviews', (p) => p.startsWith('reviews/')],
    ['gates', 'Check logs', (p) => p.startsWith('gates/')],
    ['other', 'Other', () => true],
  ];

  function filesHtml(d: TaskScreen) {
    if (!d.files.length) return '<div class="t-empty">No files yet.</div>';
    const used = new Set<string>();
    return FILE_GROUPS.map(([, label, pred]) => {
      const files = d.files.filter((f) => !used.has(f.path) && pred(f.path));
      files.forEach((f) => used.add(f.path));
      if (!files.length) return '';
      return `<div class="file-group"><h4>${label}</h4>${files
        .map((f) => `<button class="file-row" data-action="open-artifact" data-file="${esc(f.path)}" data-preview="${f.path.endsWith('.md') ? '1' : '0'}">${icon(f.path.endsWith('.md') ? 'doc' : 'file')}<span class="mono">${esc(f.path)}</span><span class="muted small">${size(f.size)} · ${ago(new Date(f.mtime).toISOString())}</span></button>`)
        .join('')}</div>`;
    }).join('');
  }

  // ---------- readiness and audit results ----------

  /** Failed comments not followed by a successful one for the same thing. */
  function unresolvedComments(d: TaskScreen) {
    const failed = d.comments.filter((c, i) => !c.ok && !d.comments.slice(i + 1).some((x) => x.what === c.what && x.ok));
    return failed.filter((c, i) => !failed.slice(i + 1).some((x) => x.what === c.what));
  }

  function reportHtml(d: TaskScreen) {
    const r = d.result;
    if (!r) return '';
    const running = d.status.key === 'running';
    const posted = d.comments.some((c) => c.what === 'report' && c.ok);
    const actions = [
      d.files.some((f) => f.path === 'report.md') ? `<button class="btn sm" data-action="open-artifact" data-file="report.md" data-preview="1">${icon('doc')}Open report</button>` : '',
      d.source && d.source.kind === 'jira' && !running ? `<button class="btn sm" data-action="post-report" title="Comment on ${esc(d.source.label)} with this result">${icon('jira')}${posted ? 'Post to Jira again' : 'Post to Jira'}</button>` : '',
    ];
    const summaries = r.summaries.map((x) => `<div class="markdown">${r.summaries.length > 1 ? `<b>${esc(x.agent)}:</b> ` : ''}${md(x.text)}</div>`).join('');
    if (r.kind === 'readiness') {
      const v = VERDICT_UI[r.verdict]!;
      const open = r.gaps.length || r.criteria.some((c) => c.status !== 'met');
      if (open && !running) actions.push(`<button class="btn sm primary" data-action="fix-gaps" title="A delivery task prefilled with what is missing. This check's tab closes once it starts.">${icon('play')}Start a task to close the gaps</button>`);
      return `<section class="card result-card r-readiness v-${r.verdict}">
        <div class="rc-head">
          <div class="rc-verdict tone-${v.tone}"><span class="rc-icon">${icon(v.icon)}</span><div><h2>${esc(v.label)}</h2><div class="muted small">${r.met} of ${plural(r.criteria.length, 'criterion', 'criteria')} met · ${esc(v.lead)}</div></div></div>
          <div class="rc-actions">${actions.join('')}</div>
        </div>
        <div class="rc-summary">${summaries}</div>
        ${r.derivedCriteria ? `<div class="muted small rc-note">${icon('info')}The ticket has no acceptance criteria; these were derived from its description.</div>` : ''}
        <div class="criteria">${r.criteria
          .map((c) => `<div class="crit s-${c.status}"><span class="crit-ic">${icon(CRITERION_UI[c.status]!.icon)}</span><div class="crit-body"><div class="crit-text">${esc(c.criterion)}</div>${c.evidence ? `<div class="muted small">${esc(c.evidence)}</div>` : ''}${c.files.length ? `<div class="crit-files">${c.files.map((f) => `<code>${esc(f)}</code>`).join('')}</div>` : ''}</div><span class="crit-status">${esc(CRITERION_UI[c.status]!.label)}</span></div>`)
          .join('')}</div>
        ${r.gaps.length ? `<h4 class="rc-sub">Gaps</h4><div class="gaps">${r.gaps.map((g) => `<div class="finding sev-${g.severity}"><span class="sev">${esc(g.severity)}</span>${esc(g.problem)}${g.fix ? `<div class="muted small">→ ${esc(g.fix)}</div>` : ''}</div>`).join('')}</div>` : ''}
        ${r.work.length ? `<div class="muted small rc-work">${icon('branch')}Checked: ${r.work.map((w) => `<code>${esc([w.repo, w.ref].filter(Boolean).join(': '))}</code>`).join(' ')}</div>` : ''}
      </section>`;
    }
    const total = r.findings.length;
    const indexed = r.findings.map((f, i) => ({ f, i }));
    const shown = T.sev === 'all' ? indexed : indexed.filter(({ f }) => f.severity === T.sev);
    const filter = `<div class="sev-filter"><button class="sev-tab ${T.sev === 'all' ? 'on' : ''}" data-action="sev-filter" data-sev="all">All <b>${total}</b></button>${SEVERITIES.map((sv) => `<button class="sev-tab sev-${sv} ${T.sev === sv ? 'on' : ''}" data-action="sev-filter" data-sev="${sv}" ${r.counts[sv] ? '' : 'disabled'}>${sv} <b>${r.counts[sv]}</b></button>`).join('')}</div>`;
    return `<section class="card result-card r-audit">
      <div class="rc-head">
        <div class="rc-verdict tone-${r.counts.critical ? 'error' : r.counts.high ? 'warn' : 'ok'}"><span class="rc-icon">${icon('search')}</span><div><h2>${total ? plural(total, 'finding') : 'No findings'}</h2><div class="muted small">${sevCounts(r.counts)}${r.scope.length ? ` · ${esc(r.scope.join(', '))}` : ''}</div></div></div>
        <div class="rc-actions">${actions.join('')}</div>
      </div>
      <div class="rc-summary">${summaries}</div>
      ${total ? filter : ''}
      <div class="audit-findings">${shown
          .map(({ f, i }) => `<details class="audit-f sev-${f.severity}" ${f.severity === 'critical' ? 'open' : ''}>
          <summary><span class="sev">${esc(f.severity)}</span><span class="af-title">${esc(f.title)}</span>${f.category ? `<span class="chip small">${esc(f.category)}</span>` : ''}<span class="af-where muted small">${esc([f.repo, f.file && `${f.file}${f.line ? `:${f.line}` : ''}`].filter(Boolean).join(' · '))}</span></summary>
          <div class="af-body">
            <div class="markdown">${md(f.problem)}</div>
            ${f.impact ? `<div class="af-row"><b>Impact</b><div class="markdown">${md(f.impact)}</div></div>` : ''}
            ${f.fix ? `<div class="af-row"><b>Fix</b><div class="markdown">${md(f.fix)}</div></div>` : ''}
            <div class="af-foot">${f.effort ? `<span class="muted small">effort ${esc(f.effort)}</span>` : ''}${r.summaries.length > 1 ? `<span class="muted small">by ${esc(f.agent)}</span>` : ''}<span class="grow"></span><button class="btn ghost sm" data-action="fix-finding" data-i="${i}">${icon('play')}Start a task to fix it</button></div>
          </div>
        </details>`)
        .join('')}</div>
    </section>`;
  }

  // ---------- reviews of the pull requests opened ----------

  /** The task reviewing a pull request, the latest one when it was reviewed more than once. */
  function reviewOf(url: string): Card | undefined {
    const same = (u: string | undefined) => Boolean(u) && u!.replace(/\/+$/, '') === url.replace(/\/+$/, '');
    return ((S.overview && S.overview.tasks) || []).filter((t) => t.source && t.source.kind === 'pr' && same(t.source.url)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  /** Whether a pull request is ticked for a review: as you left it, else every one not reviewed yet. */
  const reviewPicked = (url: string): boolean => T.prPick[url] ?? !reviewOf(url);

  /** The draft PRs a delivery opened, each to tick for a PR review task of its own. */
  function prReviewHtml(d: TaskScreen) {
    const prs = Object.entries(d.prs || {});
    const c = S.overview && S.overview.config;
    if (d.outcome !== 'published' || !prs.length || !(c && c.ok && c.custom.some((x) => x.id === PR_REVIEW))) return '';
    const n = prs.filter(([, url]) => reviewPicked(url)).length;
    const rows = prs.map(([repo, url]) => {
      const review = reviewOf(url);
      return `<div class="prr-row"><label class="rv-item grow"><input type="checkbox" data-change="prr-pick" data-url="${esc(url)}"${reviewPicked(url) ? ' checked' : ''}${T.reviewing ? ' disabled' : ''}>${icon('pr')}<b>${esc(repo)}</b><span class="muted small prr-url">${esc(url)}</span></label>${review ? `<button class="chip" data-action="open-task" data-id="${esc(review.taskId)}" title="Its review: ${esc(review.status.label)}">${icon('search')}${esc(review.taskId)}</button>` : ''}</div>`;
    });
    return `<section class="card result-card prr-card">
      <div class="rc-head">
        <div class="rc-verdict"><span class="rc-icon">${icon('pr')}</span><div><h2>Review the pull requests</h2><div class="muted small">A PR review task for each one ticked: the reviewers read it at its head, and nothing is posted until you say so.</div></div></div>
        <div class="rc-actions"><button class="btn primary sm${T.reviewing ? ' busy' : ''}" data-action="review-prs"${n && !T.reviewing ? '' : ' disabled'}>${icon('play')}${n === 1 ? 'Review 1 PR' : `Review ${n} PRs`}</button></div>
      </div>
      <div class="rv-list prr-list">${rows.join('')}</div>
    </section>`;
  }

  /** What the task came to, under the checkpoint: its report, the PRs it opened to review, or its review's next step. */
  const outcomeHtml = (d: TaskScreen) => reportHtml(d) + prReviewHtml(d) + reviewDoneHtml(d);

  /** A pull request's review that is over: fix what it found in a terminal, then review the pull request again. */
  function reviewDoneHtml(d: TaskScreen) {
    if (!d.source || d.source.kind !== 'pr' || d.status.key !== 'done') return '';
    const again = d.source.url ? `<button class="btn sm" data-action="review-again" title="A new PR review task for ${esc(d.source.label)} as it is now, with the commits pushed since">${icon('refresh')}Review again</button>` : '';
    return `<section class="card result-card prr-card">
      <div class="rc-head">
        <div class="rc-verdict"><span class="rc-icon">${icon('pr')}</span><div><h2>${d.outcome === 'posted' ? 'The review is posted' : 'The review is done'}</h2><div class="muted small">Fix what it found in a terminal: Claude Code pushes the fix to the pull request's branch. Then review it again.</div></div></div>
        <div class="rc-actions">${fixButton({ size: 'sm', kind: 'review' })}${again}</div>
      </div>
    </section>`;
  }

  /** A delivery task for what a readiness check found missing. */
  function fixGapsText(d: TaskScreen, r: ReadinessResult) {
    const head = d.source && d.source.kind === 'jira' ? d.source.label : d.title;
    const lines = [`${head}`, '', 'Close what the readiness check found:'];
    for (const c of r.criteria.filter((x) => x.status === 'partial' || x.status === 'not_met')) lines.push(`- ${c.criterion} (${CRITERION_UI[c.status]!.label})${c.evidence ? `: ${c.evidence}` : ''}`);
    for (const g of r.gaps) lines.push(`- [${g.severity}] ${g.problem}${g.fix ? ` → ${g.fix}` : ''}`);
    return lines.join('\n');
  }

  /**
   * The text of a task that fixes a pull request's review findings: on the PR's branch (the planner makes it the plan's
   * base branch), so the fix goes into the pull request as a PR of its own.
   */
  function fixReviewText({ d, review, items }: FixReviewTextArgs) {
    const lines = [
      `Fix what the review of ${review.url} found${d.title ? ` (${d.title})` : ''}`,
      '',
      `In the repo ${review.repo}, on the pull request's branch: start from ${review.head} (baseBranch "${review.head}"), so this fix's PR goes into it.`,
      '',
    ];
    for (const i of items) lines.push(`- [${i.severity}] ${i.path ? `${i.path}${i.line !== undefined ? `:${i.line}` : ''} ` : ''}${i.problem}${i.fix ? ` → ${i.fix}` : ''}`);
    return lines.join('\n');
  }

  function fixFindingText(f: AuditResult['findings'][number]) {
    const where = [f.repo, f.file && `${f.file}${f.line ? `:${f.line}` : ''}`].filter(Boolean).join(' ');
    return [`Fix: ${f.title}`, '', where && `Where: ${where}`, f.problem, f.impact && `Impact: ${f.impact}`, f.fix && `Suggested fix: ${f.fix}`].filter(Boolean).join('\n');
  }

  function ticketHtml(d: TaskScreen) {
    const plan = d.plan;
    const planFile = d.files.filter((f) => f.path.startsWith('plan/')).pop();
    return `<div class="ticket">
      ${plan ? `<div class="card plan-card"><h4>Plan</h4><div class="plan-meta"><span class="chip">${esc(plan.type)}</span>${plan.title ? `<span>${esc(plan.title)}</span>` : ''}${plan.repos.map((r) => `<span class="chip" ${r.baseBranch ? `title="The task's branch starts from ${esc(r.baseBranch)}, and its PR goes into it"` : ''}>${icon('repo')}${esc(r.name)}${r.mode === 'tests_only' ? ' · tests only' : ''}${r.baseBranch ? ` · from ${esc(r.baseBranch)}` : ''}</span>`).join('')}</div>
        ${planFile ? `<button class="link small" data-action="open-artifact" data-file="${esc(planFile.path)}" data-preview="1">${icon('ext')}Open the full plan</button>` : ''}</div>` : ''}
      ${d.ticket ? `<div class="doc-frame"><div class="markdown">${md(d.ticket)}</div></div>` : `<div class="t-empty">The ticket is written when the task starts.</div>`}
      <details class="log-details"><summary>What you typed</summary><pre class="code-pre">${esc(d.input)}</pre></details>
    </div>`;
  }
})();
