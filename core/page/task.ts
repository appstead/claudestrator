// The task screen: what needs you (checkpoint, permissions, errors), the step timeline, the agent's live
// output with a message box, the activity feed, files, ticket and plan.

interface TaskView extends View {
  load(first?: boolean): Promise<void>;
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
}

interface TabArgs {
  id: string;
  label: string;
  count?: number | undefined;
  /** It waits for your answer. */
  asks?: boolean;
}

interface FlowArmArgs {
  nodes: FlowNode[];
  label: string;
  taken: boolean;
}

interface FixReviewTextArgs {
  d: TaskScreen;
  review: NonNullable<CheckpointContext['review']>;
  items: ReviewItemView[];
}

(function () {
  const { call, attempt, toast, icon, esc, md, $, $$, ago, clock, dur, miniSteps, money, size, plural, stepName, agentColor, OUTPUT_ICON, S, views, go, patch, persist, statusBadge, sourceChip, permissionCard, servicesWaitHtml, autosize, shake, fmtTokens, meter, level, scenarioChip, groupChip, sevCounts, loopLimits, SCENARIO_INFO, pipeRowHtml, pipeEditors, pipeDragging, modelChoices, EFFORT_LABEL, awakeMenu, awakePick, awakeHours, closeMenus, PHONE } = window.CS;
  const { lanes } = window;

  type ReadinessResult = Extract<TaskResult, { kind: 'readiness' }>;
  type AuditResult = Extract<TaskResult, { kind: 'audit' }>;

  interface CpOption {
    label: string;
    /** `menu`: under the question's "…". */
    kind: 'primary' | 'secondary' | 'ghost' | 'warn' | 'menu';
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
      title: 'The plan',
      lead: '',
      options: {
        approve: { label: 'Approve and build', kind: 'primary', icon: 'check' },
        'approve-post': { label: 'Approve and post it to Jira', kind: 'menu', icon: 'jira' },
        change: { label: 'Send back', kind: 'ghost', icon: 'back', feedback: 'required' },
        stop: { label: 'Stop task', kind: 'ghost', icon: 'stop' },
      },
      placeholder: 'Tell the planner what to change',
    },
    'gate-failure': {
      title: 'Checks are still red',
      lead: '',
      options: {
        retry: { label: 'Try again', kind: 'primary', icon: 'refresh', feedback: 'optional' },
        continue: { label: 'Go on without this', kind: 'warn', icon: 'alert' },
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
      title: 'Push and open the PR?',
      lead: '',
      placeholder: 'e.g. "keep the cache per operator, and read its size from the config"',
      options: {
        push: { label: 'Push and open the PR', kind: 'primary', icon: 'up' },
        'push-comment': { label: 'Push, open the PR and comment on the ticket', kind: 'primary', icon: 'up' },
        change: { label: 'Send back to the developer', kind: 'secondary', icon: 'back', feedback: 'required' },
        local: { label: 'Keep it local', kind: 'secondary', icon: 'commit', hint: 'Branches and commits stay; push them yourself later.' },
      },
    },
    'post-review': {
      title: 'Post the review to the pull request?',
      lead: 'The reviewers are done. Below is what would be posted: comments on the lines the pull request changed, and one summary with the rest. Nothing is posted until you choose.',
      options: {
        post: { label: 'Post the review', kind: 'primary', icon: 'pr' },
        skip: { label: 'Finish without posting', kind: 'ghost', icon: 'check', hint: 'The review stays here, in the steps and their reports.' },
      },
    },
  };


  /** What you do with a question starts anew with each. */
  const NEW_QUESTION = () => ({ unpicked: new Set<string>(), attempt: 0, file: null, patches: {}, pr: { draft: false, comment: false }, saying: false });

  /** What the screen remembers between refreshes. */
  const T: {
    taskId: string;
    d: TaskScreen | null;
    /** The tab you picked; empty: what the task asks or came to when there is something, else its agents. */
    tab: string;
    /** The run on screen, by its transcript's key. */
    viewKey: string | null;
    follow: boolean;
    /** One of several agents at work has the whole width. */
    solo: boolean;
    /** The review round whose findings are listed; none: the last one. */
    round: number | null;
    /** In a narrow panel: the box for what to change in the plan is open. */
    saying: boolean;
    /** Of many repos, only those worked in now. */
    working: boolean;
    /** What you write to the agents, and to which: a transcript's key, or empty for all. */
    msg: string;
    msgTo: string;
    cpKey: string | null;
    feedback: string;
    /** Before a review is posted: the findings you unticked, by id. */
    unpicked: Set<string>;
    /** A readiness report shows only what is missing. */
    missing: boolean;
    /** At red checks: the try whose output is on screen; 0 for the last. */
    attempt: number;
    /** Before a push: the file on screen, the changes read so far, and how you want the PRs opened. */
    file: { repo: string; path: string } | null;
    patches: Record<string, FilePatch | { error: string } | undefined>;
    pr: { title?: string; summary?: string; draft: boolean; comment: boolean };
    /** Where the question's form is drawn. */
    formAt: '' | 'side' | 'below';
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
    tab: '',
    viewKey: null,
    follow: true,
    solo: false,
    round: null,
    working: false,
    msg: '',
    msgTo: '',
    cpKey: null,
    feedback: '',
    ...NEW_QUESTION(),
    formAt: '',
    missing: false,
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
  const CRITERION_UI: Record<string, { label: string; icon: string }> = { met: { label: 'met', icon: 'circle-check' }, partial: { label: 'partial', icon: 'alert' }, not_met: { label: 'not met', icon: 'circle-x' }, unverifiable: { label: 'check by hand', icon: 'eye' } };
  const SEVERITIES = ['critical', 'high', 'medium', 'low'];
  const COMMENT_WHAT: Record<string, string> = { plan: 'the plan', prs: 'the PR links', report: 'the report' };
  /** The built-in scenario that reviews a pull request (config-builtin.ts). */
  const PR_REVIEW = 'pr-review';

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
    /** How many findings it is for: then it is what the question suggests. */
    count?: number;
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
  function fixButton({ size, kind = 'failure', title = FIX_KINDS[kind].title, count }: FixButtonArgs) {
    const k = FIX_KINDS[kind];
    const model = fixModel(kind);
    const effort = fixEffort(kind) || '';
    const btn = `btn${size ? ` ${size}` : ''}${count === undefined ? '' : ' primary you'}`;
    const models = modelChoices(S.overview && S.overview.defaults);
    if (!models.some(([v]) => v === model)) models.push([model, model]);
    return `<span class="menu-wrap fix-wrap">
      <span class="split-btn"><button class="${btn}" data-action="${k.action}" title="${esc(title)}">${icon('sparkles')}${count ? k.label.replace('Fix ', `Fix ${count} `) : k.label}<span class="${k.cls}-pick muted">${esc(fixPick(kind))}</span></button><button class="${btn} split-caret" data-action="eff-menu" title="Model and effort for the fix" aria-label="Model and effort">▾</button></span>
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

  /** The findings of the review on screen you ticked: what a fix is for. */
  const pickedFindings = (d: TaskScreen): ReviewItemView[] => (d.checkpointContext?.review?.items ?? []).filter((i) => !T.unpicked.has(i.id));

  /** Finishes a review without posting it, for its findings to be fixed: whether it did. */
  const finishToFix = async (at: string): Promise<boolean> => {
    const omit = [...T.unpicked];
    if (!pickedFindings(T.d!).length) {
      toast('Tick the findings to fix', 'warn');
      return false;
    }
    const buttons = $$<HTMLButtonElement>(':is(.checkpoint, .ask) button');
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
    const key = T.d && T.d.messageTo.includes(T.msgTo) ? T.msgTo : undefined;
    if ((await attempt('message', { taskId: T.taskId, text, ...(key && { key }) })) === undefined) return;
    T.msg = '';
    ta.value = '';
    autosize(ta);
  };

  /** Shows a run's output: followed while it is the one at work. */
  const showRun = (key: string) => {
    T.viewKey = key;
    T.follow = Boolean(T.d!.live && T.d!.live.key === key);
    T.solo = false;
    T.tab = 'output';
    views.task.render();
  };

  views.task = {
    async enter(route) {
      Object.assign(T, { taskId: route.taskId ?? '', d: null, viewKey: null, follow: true, solo: false, round: null, ...NEW_QUESTION(), formAt: '', missing: false, working: false, msg: '', msgTo: '', cpKey: null, sev: 'all', tab: '', prPick: {}, reviewing: false, starts: null, bases: {} });
      $('#view')!.innerHTML = `
        <div class="page task-page">
          <button class="back" data-action="go-home">${icon('back')}All tasks</button>
          <div data-region="task-header"></div>
          <nav class="task-way" aria-label="The task's steps" data-region="task-way"></nav>
          <div data-region="task-alerts"></div>
          <div data-region="task-perms"></div>
          <div data-region="task-pipeline"></div>
          <div class="task-layout">
            <div class="task-work">
              <div class="task-head" data-region="task-head"></div>
              <div class="tab-body" data-tab="now">
                <div data-region="task-checkpoint"></div>
                <div class="ask" data-region="task-form-below"></div>
                <div data-region="task-result"></div>
              </div>
              <div class="tab-body" data-tab="output">
                <div class="crew">
                  <div class="crew-list" data-region="crew-list"></div>
                  <div class="crew-work">
                    <div class="lanes" data-region="lanes"></div>
                    <div data-region="message-box"></div>
                  </div>
                </div>
              </div>
              <div class="tab-body" data-tab="activity" data-region="tab-activity"></div>
              <div class="tab-body" data-tab="files" data-region="tab-files"></div>
              <div class="tab-body" data-tab="diff" data-region="tab-diff"></div>
              <div class="tab-body" data-tab="plan" data-region="tab-plan"></div>
              <div class="tab-body" data-tab="ticket" data-region="tab-ticket"></div>
              <div class="tab-body" data-tab="flow" data-region="tab-flow"></div>
              <div class="tab-body task-details" data-tab="details" data-region="tab-details"></div>
            </div>
            <aside class="task-aside"><div class="ask" data-region="task-form"></div><div class="task-details" data-region="task-aside"></div></aside>
          </div>
        </div>`;
      lanes.open(T.taskId);
      T.width = $('.task-page')?.clientWidth ?? T.width;
      // The way is laid out by the room it has: a window resized, the rail folded.
      T.resized = new ResizeObserver(([e]) => {
        const width = Math.round(e!.contentRect.width);
        if (!width || width === T.width) return;
        T.width = width;
        if (T.d) views.task.render();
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
      // Of several at work, the one you look at stays while it works.
      if (T.follow && liveKey && !agentSteps.some((s) => s.key === want && s.status === 'running')) want = liveKey;
      if (!want || !agentSteps.some((s) => s.key === want)) want = (agentSteps.find((s) => s.status === 'running') ?? agentSteps[agentSteps.length - 1])?.key ?? null;
      T.viewKey = want;
      this.render();
      if (!d.canUseWorktree) Object.assign(T, { starts: null, bases: {} });
      else if (!T.starts) void loadStarts();
    },
    render() {
      const d = T.d!;
      patch('task-header', headerHtml(d));
      drawWay(d);
      patch('task-alerts', alertsHtml(d));
      patch('task-perms', d.permissions.length ? `<div class="perm-strip">${d.permissions.map(permissionCard).join('')}</div>` : '');
      const cpKey = d.checkpointFull ? `${d.checkpointFull.id}@${d.checkpointFull.at}:${d.status.key}` : null;
      if (cpKey !== T.cpKey) {
        // A new question is what the screen opens on, whatever tab you were at.
        if (cpKey && T.cpKey !== null) T.tab = '';
        T.cpKey = cpKey;
        T.feedback = '';
        Object.assign(T, NEW_QUESTION());
        patch('task-checkpoint', d.checkpointFull ? checkpointHtml(d) : '');
        drawForm(d);
        // A report's form holds nothing of yours: it is drawn as the task changes.
      } else if (formAt(d) !== T.formAt || !d.checkpointFull) drawForm(d);
      void loadPatch(d);
      patch('task-result', outcomeHtml(d));
      // A re-render would drop the chip being dragged.
      if (!pipeDragging()) patch('task-pipeline', pipelineHtml(d));
      const tab = tabOf(d);
      const side = hasSide(d);
      $('.task-layout')?.classList.toggle('with-side', side || T.formAt === 'side');
      $('.task-layout')?.classList.toggle('with-form', T.formAt === 'side');
      patch('task-head', headHtml(d));
      for (const el of $$('.tab-body')) el.classList.toggle('active', el.dataset.tab === tab);
      if (tab === 'output') drawCrew(d);
      if (tab === 'activity') patch('tab-activity', activityHtml(d));
      if (tab === 'files') patch('tab-files', filesHtml(d));
      if (tab === 'diff') patch('tab-diff', diffHtml(d));
      if (tab === 'plan') patch('tab-plan', planHtml(d));
      if (tab === 'ticket') patch('tab-ticket', ticketHtml(d));
      if (tab === 'flow') patch('tab-flow', flowHtml(d));
      patch('tab-details', side ? '' : asideHtml(d));
      patch('task-aside', side ? asideHtml(d) : '');
    },
    onPush(msg) {
      if (msg.taskId !== T.taskId) return;
      if (msg.type === 'output') {
        if (msg.item.type === 'usage') {
          if (T.d) {
            T.d.liveUsage[msg.key] = msg.item;
            if (tabOf(T.d) === 'output') drawCrew(T.d);
          }
          return;
        }
        if (!lanes.take(msg.key, msg.item) && T.follow && T.d && (!T.d.live || T.d.live.key !== msg.key)) this.load(false);
      } else if (msg.type === 'live') {
        if (T.d) {
          T.d.live = msg.live;
          if (tabOf(T.d) === 'output') drawCrew(T.d);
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
        const btn = option !== undefined ? $(`:is(.checkpoint, .ask) [data-option="${option}"]`) : null;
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
        if (el.dataset.key) showRun(el.dataset.key);
      },
      follow: () => {
        T.follow = true;
        T.viewKey = T.d!.live?.key ?? T.viewKey;
        views.task.render();
      },
      'lane-solo': (el) => {
        T.viewKey = el.dataset.key;
        T.solo = !T.solo;
        views.task.render();
      },
      'crew-working': (el) => {
        T.working = el.dataset.id === 'working';
        views.task.render();
      },
      'crew-round': (el) => {
        T.round = Number(el.dataset.id);
        views.task.render();
      },
      tab: (el) => {
        T.tab = el.dataset.tab;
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
        $$<HTMLButtonElement>(':is(.checkpoint, .ask) button').forEach((b) => (b.disabled = true));
        el.classList.add('busy');
        // Posting a review: the findings you unticked stay out of it.
        const omit = checkpointId === 'post-review' && option === 'post' ? [...T.unpicked] : [];
        const pr = option === 'push' || option === 'push-comment' ? prWish(T.d!) : {};
        const ok = await attempt('answer', { taskId: T.taskId, checkpointId, option, feedback: spec?.feedback ? feedback || undefined : undefined, at: T.d!.checkpointFull!.at, ...(omit.length && { omit }), ...(Object.keys(pr).length && { pr }), ...(el.dataset.model && { model: el.dataset.model }) });
        $$<HTMLButtonElement>(':is(.checkpoint, .ask) button').forEach((b) => (b.disabled = false));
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
      'crit-filter': (el) => {
        T.missing = el.dataset.id === 'missing';
        patch('task-result', outcomeHtml(T.d!));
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
      'to-checkpoint': () => {
        T.tab = '';
        views.task.render();
        $('.checkpoint')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
      'turn-way': async () => {
        const o = S.overview!;
        const was = o.taskWay;
        o.taskWay = was === 'down' ? 'across' : 'down';
        views.task.render();
        if ((await attempt('updateSetting', { key: 'taskWay', value: o.taskWay })) !== undefined) return;
        o.taskWay = was;
        views.task.render();
      },
      'say-change': () => {
        T.saying = !T.saying;
        redrawCheckpoint();
        drawForm(T.d!);
        if (T.saying) $<HTMLTextAreaElement>('#cp-feedback')?.focus();
      },
      'red-try': (el) => {
        T.attempt = Number(el.dataset.i);
        redrawCheckpoint();
      },
      'push-file': (el) => {
        T.file = { repo: el.dataset.repo, path: el.dataset.path };
        redrawChange();
        void loadPatch(T.d!);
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
        const items = pickedFindings(T.d!);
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
      'rv-pick': (el) => {
        if (el.checked) T.unpicked.delete(el.dataset.id);
        else T.unpicked.add(el.dataset.id);
        redrawCheckpoint();
      },
      'pr-draft': (el) => {
        T.pr.draft = el.checked;
        drawForm(T.d!);
      },
      'pr-comment': (el) => {
        T.pr.comment = el.checked;
        drawForm(T.d!);
      },
      'msg-to': (el) => {
        T.msgTo = el.value;
        views.task.render();
      },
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
      msg: (el) => {
        T.msg = el.value;
      },
      'pr-title': (el) => {
        T.pr.title = el.value;
      },
      'pr-summary': (el) => {
        T.pr.summary = el.value;
      },
      'cp-feedback': (el) => {
        T.feedback = el.value;
        const cp = T.d && T.d.checkpointFull;
        if (cp) el.title = sendsHint(submitOption(cp, cpUi(cp)), cpUi(cp).options);
        for (const word of $$('.retry-word')) word.textContent = retryWord();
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
        options: { ...ui.options, push: { label: 'Push to the pull request', kind: 'primary', icon: 'up' }, local: { label: 'Keep it local', kind: 'secondary', icon: 'commit', hint: "The fixes stay on the task's branch; push them yourself later." } },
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
        ${k === 'waiting' && d.checkpointFull?.options.includes('stop') ? `<button class="btn ghost" data-action="answer" data-option="stop" title="Stops the task here: the question waits until you resume it">${icon('stop')}Stop</button>` : ''}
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
    return `<section class="aside-card"><h3>Who is on it</h3>${names.map(agent).join('')}${d.pipelineEdit && !S.ui.pipeEdit ? `<button class="btn ghost sm" data-action="pipe-toggle" title="Add, remove or reorder the agents still to come in this task">${icon('edit')}Edit this task’s steps</button>` : ''}</section>`;
  }

  function asideHtml(d: TaskScreen) {
    const row = (label: string, value: string) => (value ? `<div class="kv"><span>${label}</span><div>${value}</div></div>` : '');
    const answers = d.answers.slice(-6).reverse();
    const deliver = !d.scenario || d.scenario === 'deliver';
    const budget = S.overview?.config?.ok ? S.overview.config.budgetUsd : 0;
    const more = (title: string, html: string) => (html ? `<section class="aside-card"><h3>${title}</h3>${html}</section>` : '');
    return `<section class="aside-card">
      <h3>Details</h3>
      ${row('Status', statusBadge(d.status, null))}
      ${deliver ? `${row('Repositories', d.repos.length ? d.repos.map((r) => `<button class="link" data-action="open-repo" data-repo="${esc(r)}" title="Reveal in Explorer">${esc(r)}</button>`).join(', ') : '<span class="muted">from the plan</span>')}
      ${row('Branch', d.branch ? `<span class="mono small">${esc(d.branch)}</span>` : '<span class="muted">after the plan</span>')}
      ${row('Git', d.gitMode === 'worktree' ? 'own worktree' : 'branch in your checkout')}
      ${row('Plan', d.auto ? 'goes on without you' : answers.some((a) => a.id === 'approve-plan' && a.option !== 'change') ? 'approved by you' : 'waits for your approval')}
      ${d.scenarioLabel ? row('Scenario', esc(d.scenarioLabel)) : ''}` : `${row('Scenario', esc(d.scenarioLabel || SCENARIO_INFO[d.scenario]!.label))}${row('Changes', 'nothing in your repos')}`}
      ${deliver ? row('Review', d.round > 1 ? `round ${d.round} of ${d.maxRounds}` : `up to ${plural(d.maxRounds, 'round')}`) : ''}
      ${budget ? row('Budget', `${money(d.cost)} of $${budget}`) : row('Cost', money(d.cost))}
      ${row('Started', `<span title="${esc(d.createdAt)}">${ago(d.createdAt)}</span>`)}
      ${row('Updated', `<span title="${esc(d.updatedAt)}">${ago(d.updatedAt)}</span>`)}
      ${d.group ? row('Group', `<span title="${esc(d.group.type)}">${esc(d.group.label)}${d.group.jira ? ` · ${esc(d.group.jira)}` : ''}</span>`) : ''}
      ${d.attached.length ? row('Attached', d.attached.map((f) => `<button class="chip" data-action="open-artifact" data-file="${esc(f)}" title="Open">${icon('clip')}${esc(f.replace('files/', ''))}</button>`).join(' ')) : ''}
    </section>
    ${whoHtml(d)}
    ${more('The agents are told', [...(d.group?.instructions ? [{ label: d.group.label, text: d.group.instructions }] : []), ...d.instructions].map((x) => `<details class="kv-more"><summary>${esc(x.label)}</summary><div class="muted small pre-wrap">${esc(x.text)}</div></details>`).join(''))}
    ${more('Open findings <span class="muted">go into the PR</span>', d.openFindings.map((f) => `<div class="finding sev-${f.severity}"><span class="sev">${f.severity}</span>${f.file ? `<code>${esc(f.file)}${f.line ? `:${f.line}` : ''}</code> ` : ''}${esc(f.problem)}</div>`).join(''))}
    ${more('Jira comments', d.comments.slice(-6).reverse().map((c) => `<div class="answer">${c.ok ? icon('check') : icon('x')}<b>${esc(COMMENT_WHAT[c.what] || 'comment')}</b> <span class="muted small">${esc(c.key)} · ${ago(c.at)}${c.via && c.via !== 'api' ? ` · ${esc(c.via.replace(/^mcp:/, 'via '))}` : ''}</span>${c.ok ? '' : `<div class="quote">${esc(c.error || 'failed')}</div>`}</div>`).join(''))}
    ${more('Your decisions', answers.map((a) => `<div class="answer"><b>${esc(CP_UI[a.id]?.options[a.option]?.label ?? a.option)}</b> <span class="muted small">${esc(CP_UI[a.id]?.title || a.id)} · ${ago(a.at)}</span>${a.feedback ? `<div class="quote">${esc(a.feedback)}</div>` : ''}</div>`).join(''))}`;
  }

  // ---------- checkpoint ----------

  /** The answers in the question's bar, the one it suggests last, where the hand goes. */
  const BAR = ['ghost', 'warn', 'secondary', 'primary'];

  /** What ⌘↵ in the question's box does, as the box says when hovered. */
  const sendsHint = (option: string | undefined, options: Record<string, CpOption>): string => (option !== undefined && options[option] ? `⌘↵ ${options[option].label}` : '');

  /** A plan with a question only you can answer. */
  const planWaits = (d: TaskScreen): boolean => Boolean(d.plan && d.plan.openQuestions.some((q) => q.blocking === true));

  /** The plan as its planner wrote it: its summary, a card per repo with its steps, the rest under them. */
  function planHtml(d: TaskScreen): string {
    const text = stripJsonBlock(d.planText);
    const repos = d.plan ? d.plan.repos : [];
    const parts = window.planParts(text, repos.map((r) => r.name));
    if (!parts) return `<div class="plan-doc markdown">${md(text)}</div>`;
    let n = 0;
    const cards = parts.repos.map((r) => {
      const repo = repos.find((x) => x.name === r.name)!;
      const says = [repo.mode === 'tests_only' ? 'tests only' : '', repo.baseBranch ? `from ${repo.baseBranch}` : ''].filter(Boolean).join(' · ');
      const steps = r.steps.map((step) => `<li><span class="plan-n">${++n}</span><div class="markdown">${md(step)}</div></li>`).join('');
      // The phone: a line on each repo, which opens its steps.
      if (PHONE) return `<details class="plan-fold" data-key="plan-${esc(r.name)}"><summary><h3>${icon('repo')}${esc(r.name)}<span class="plan-count">${plural(r.steps.length, 'step')}</span>${icon('chevron', 'chev')}</h3><p class="plan-gist">${esc([says, ...r.steps.map((x) => headline(x).title.replace(/[*_`]/g, '').replace(/[.,;]$/, ''))].filter(Boolean).join(', '))}</p></summary>${r.intro ? `<div class="markdown">${md(r.intro)}</div>` : ''}${steps ? `<ol>${steps}</ol>` : ''}${r.after ? `<div class="markdown">${md(r.after)}</div>` : ''}</details>`;
      return `<section class="plan-repo"><h3>${icon('repo')}${esc(r.name)}${says ? `<span class="muted small"${repo.baseBranch ? ` title="The task's branch starts from ${esc(repo.baseBranch)}, and its PR goes into it"` : ''}>${esc(says)}</span>` : ''}</h3>${r.intro ? `<div class="markdown">${md(r.intro)}</div>` : ''}${steps ? `<ol>${steps}</ol>` : ''}${r.after ? `<div class="markdown">${md(r.after)}</div>` : ''}</section>`;
    });
    return `<div class="plan-summary markdown">${md(parts.summary)}</div><div class="plan-repos">${cards.join('')}</div>${parts.rest ? `<div class="plan-doc markdown">${md(parts.rest)}</div>` : ''}`;
  }

  function checkpointHtml(d: TaskScreen) {
    const cp = d.checkpointFull;
    if (!cp) return '';
    // A plan with a question only you can answer is not approved as it is: your answer goes to the planner.
    const waits = cp.id === 'approve-plan' && planWaits(d);
    const base = cpUi(cp);
    const single = cp.id === 'post-review' && Boolean(d.checkpointContext && d.checkpointContext.review && d.checkpointContext.review.single);
    const ui: CpUi = waits
      ? {
          ...base,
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
      const questions = d.plan ? d.plan.openQuestions : [];
      const says = answers && answers.changed ? 'Your answers go to the planner, which revises the plan; you approve that one.' : waits ? 'The planner proposes an answer to each: pick one or write yours, and it revises the plan with them.' : "The planner's answers are picked: Approve and build goes with them. Pick another or write yours, and it revises the plan first.";
      body = `${planHtml(d)}${questions.length ? `<div class="questions">${questions.map(questionHtml).join('')}<p class="muted small q-lead">${says}</p></div>` : ''}`;
    } else if (cp.id === 'review-limit') {
      const yours = ctx.humanFiles || [];
      body = `${yours.length ? `<div class="banner warn">${icon('user')}<div class="grow"><b>These findings are yours to settle.</b> They are about the repo's Claude Code or VS Code settings, which no agent changes, so another fix round would not touch them. Make the change yourself, then choose "One more fix round" for another review, or accept and continue.<ul>${yours.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul></div></div>` : ''}<div class="doc-frame"><div class="markdown">${md(stripJsonBlock(ctx.text || ''))}</div></div>`;
    } else if (cp.id === 'protected-changes') {
      body = protectedChangesHtml(ctx);
    } else if (cp.id === 'confirm-push') {
      body = pushHtml(d, ctx);
    } else if (cp.id === 'gate-failure') {
      body = redHtml(d, ctx);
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
      body = ctx.text ? `<pre class="log ${cp.id === 'hook-failure' ? 'error' : ''}">${esc(ctx.text)}</pre>` : '';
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
    const plan = cp.id === 'approve-plan';
    // Stop is in the task's header, as while it runs.
    const seen = shown.filter((o) => o !== 'stop');
    const inMenu = seen.filter((o) => specOf(o).kind === 'menu');
    const inBar = seen.filter((o) => specOf(o).kind !== 'menu').sort((a, b) => BAR.indexOf(specOf(a).kind) - BAR.indexOf(specOf(b).kind));
    // A plan's other ways on wait in a menu, with talking it over in a terminal.
    const more = plan
      ? `<span class="menu-wrap cp-more"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="Other ways on with the plan" title="Other ways on with the plan">${icon('dots')}</button>
          <div class="menu" role="menu">${inMenu
            .map((o) => {
              const spec = specOf(o);
              return `<button data-action="answer" data-option="${o}" data-kind="${spec.kind}" title="${esc(spec.hint || '')}">${icon(spec.icon || 'chevron')}${esc(spec.label)}</button>`;
            })
            .join('')}<button data-action="refine-plan" title="Claude Code in a terminal, to talk the plan over with you and change it where you ask. Approve it here after.">${icon('terminal')}Refine in terminal</button></div></span>`
      : '';
    if (cp.id === 'post-review' && ctx.review?.items.length) return reviewQuestionHtml({ body, review: ctx.review });
    const fixes = d.fix === 'checkpoint' ? fixButton({ size: '' }) : '';
    const keyed = submitOption(cp, { ...ui, options });
    const ownForm = Object.hasOwn(FORMS, cp.id);
    return `<section class="checkpoint cp-${cp.id}">
      ${!ownForm && (ui.lead || stopped || cp.step) ? `<p class="cp-lead">${esc(ui.lead)}${cp.step && !plan ? ` <span class="muted">At ${esc(stepName(cp.step))}.</span>` : ''}${stopped ? ' <span class="muted">The task is paused here; answering continues it.</span>' : ''}</p>` : ''}
      <div class="cp-body">${body}</div>
      ${ownForm ? '' : `<div class="cp-foot ${T.saying ? 'saying' : ''}">${needsFeedback ? `<textarea id="cp-feedback" class="input autosize" rows="1" data-input="cp-feedback" placeholder="${esc(ui.placeholder || 'Feedback (optional)')}" title="${esc(sendsHint(keyed, options))}">${esc(T.feedback)}</textarea>` : ''}
      <div class="cp-actions">${plan ? `<button class="btn cp-say${PHONE ? ' ghost' : ''}" data-action="say-change" aria-expanded="${T.saying}">${PHONE ? 'Tell the planner what to change' : `${icon('message')}Change it`}</button>` : ''}${more}${fixes}${inBar.map(button).join('')}</div></div>`}
    </section>`;
  }

  // ---------- the push ----------

  /** The file of the change on screen: the one you picked, else the first. */
  const fileShown = (d: TaskScreen): RepoFile | undefined => {
    const all = d.checkpointContext?.changes ?? [];
    return all.find((f) => f.repo === T.file?.repo && f.path === T.file.path) ?? all[0];
  };
  const fileKey = (f: RepoFile): string => `${f.repo}/${f.path}`;

  /** Reads the change of the file on screen, once per question. */
  async function loadPatch(d: TaskScreen): Promise<void> {
    const f = d.checkpointFull?.id === 'confirm-push' || tabOf(d) === 'diff' ? fileShown(d) : undefined;
    const read = T.patches;
    if (!f || fileKey(f) in read) return;
    read[fileKey(f)] = undefined;
    read[fileKey(f)] = await call('fileDiff', { taskId: d.taskId, repo: f.repo, file: f.path }).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
    if (T.patches === read) redrawChange();
  }

  /** The change on screen drawn again: in the push's question, or on the review's Diff tab. */
  function redrawChange(): void {
    if (tabOf(T.d!) === 'diff') patch('tab-diff', diffHtml(T.d!));
    else redrawCheckpoint();
  }

  /** The files of the change a question is about, and the one on screen. */
  function diffHtml(d: TaskScreen): string {
    const ctx = d.checkpointContext;
    const changes = ctx?.changes ?? [];
    const file = fileShown(d);
    const repos = ctx?.repos ?? [...new Set(changes.map((f) => f.repo))].map((name) => ({ name, base: '' }));
    return `<div class="cf"><nav class="cf-files" aria-label="Changed files">${window.changes.files({ changes, repos, open: file, icon })}</nav>${file ? window.changes.patch({ file, patch: T.patches[fileKey(file)] }) : ''}</div>`;
  }

  /** How the checks of what is pushed went the last time they ran, in one line. */
  function checksHtml(checks: NonNullable<CheckpointContext['checks']>): string {
    const names = (ok: boolean) => [...new Set(checks.filter((c) => c.ok === ok).map((c) => c.name))];
    const line = ({ tone, ic, x, how }: { tone: string; ic: string; x: string[]; how: string }) => (x.length ? `<span class="cf-check ${tone}">${icon(ic)}${esc(listed(x))} ${how}</span>` : '');
    return line({ tone: 'err', ic: 'alert', x: names(false), how: 'red' }) || line({ tone: 'ok', ic: 'check', x: names(true), how: 'passed' });
  }

  /** What the push would send: what to look at before it goes, its files, and the change of one of them. */
  function pushHtml(d: TaskScreen, ctx: Partial<CheckpointContext>): string {
    const repos = ctx.repos ?? [];
    const changes = ctx.changes ?? [];
    const total = (of: 'added' | 'removed') => changes.reduce((n, f) => n + (f[of] ?? 0), 0);
    const where = repos.length === 1 ? `<code>${esc(repos[0]!.branch || '?')}</code><span class="muted">→ ${esc(repos[0]!.base)}</span>` : repos[0]?.branch ? `<code>${esc(repos[0].branch)}</code>` : '';
    let says = '';
    const left = ctx.forUser || [];
    if (left.length) {
      says += `<div class="banner warn">${icon('user')}<div class="grow"><b>The agents left this to you.</b> Checks that could not run here, choices they made, faults outside the task.<ul>${left.map((x) => `<li>${esc(x.text)} <span class="muted">${esc(x.agent)}${x.repo ? ` @ ${esc(x.repo)}` : ''}</span></li>`).join('')}</ul></div></div>`;
    }
    if (ctx.widened) says += `<div class="banner warn">${icon('shield')}<div class="grow"><b>The sandbox was opened for this task.</b> An agent or a check needed: ${esc(ctx.widened)}. Settings → Safety says whether that happens without asking.</div></div>`;
    // Read from what the push would publish: you decide, with it in front of you.
    const secrets = ctx.secrets || [];
    if (secrets.length) {
      says += `<div class="banner error">${icon('alert')}<div class="grow"><b>This looks like ${secrets.length === 1 ? 'a credential' : `${secrets.length} credentials`} in what the push would publish.</b> Look before you push: a pushed secret has to be revoked, not deleted.<ul>${secrets
        .slice(0, 20)
        .map((f) => `<li><code>${esc(f.repo)}/${esc(f.file)}${f.line ? `:${f.line}` : ''}</code> ${esc(f.what)}${f.excerpt ? ` <span class="muted">${esc(f.excerpt)}</span>` : ''}</li>`)
        .join('')}${secrets.length > 20 ? `<li class="muted">and ${secrets.length - 20} more</li>` : ''}</ul></div></div>`;
    }
    const hooks = ctx.hooks || [];
    if (hooks.length) {
      says += `<div class="banner warn">${icon('alert')}<div class="grow"><b>The agents changed what acts outside the sandbox.</b> Git hooks run when you use git in ${hooks.length === 1 ? 'that repo' : 'those repos'}, <code>.lfsconfig</code> says where Git LFS uploads, every Claude Code session there takes <code>CLAUDE.md</code> as instructions, and Claude Code's and VS Code's settings (<code>.claude/</code>, <code>.mcp.json</code>, <code>.vscode/</code>) run hooks, MCP servers and tasks: read them first.<ul>${hooks.map((h) => `<li><code>${esc(h.repo)}/${esc(h.file)}</code></li>`).join('')}</ul></div></div>`;
    }
    return `<div class="cf-top">${where}<span class="cf-n">${plural(changes.length, 'file')}<span class="cf-add">+${total('added')}</span><span class="cf-del">−${total('removed')}</span></span><button class="btn ghost sm" data-action="open-diff">${icon('ext')}Combined diff</button>${checksHtml(ctx.checks ?? [])}</div>
      ${says}
      ${diffHtml(d)}
      <details class="log-details" data-key="push-commits"><summary>Commits</summary><pre class="log">${esc(ctx.text || '')}</pre></details>`;
  }

  /** What you changed of how the PRs open: nothing of what stayed as the task made it. */
  function prWish(d: TaskScreen): { title?: string; summary?: string; draft?: boolean } {
    const made = d.checkpointContext?.pr;
    if (!made) return {};
    const title = T.pr.title?.trim();
    const summary = T.pr.summary?.trim();
    return { ...(title && title !== made.title && { title }), ...(summary && summary !== made.summary && { summary }), ...(T.pr.draft && !made.draftOnly && { draft: true }) };
  }

  /** The push itself, beside what it sends: how its PRs open, and your answer. */
  function pushFormHtml(d: TaskScreen, cp: NonNullable<TaskScreen['checkpointFull']>): string {
    const ui = cpUi(cp);
    const ctx: Partial<CheckpointContext> = d.checkpointContext ?? {};
    const paused = d.status.key === 'stopped' ? '<p class="muted small">The task is paused here; answering continues it.</p>' : '';
    const button = ({ option, label, cls }: { option: string; label: string; cls: string }) => {
      const spec = ui.options[option]!;
      return cp.options.includes(option) ? `<button class="btn ${cls}" data-action="answer" data-option="${option}" title="${esc(spec.hint || '')}">${icon(spec.icon)}${esc(label)}</button>` : '';
    };
    if (T.saying) {
      return `<h2>${esc(ui.options.change!.label)}</h2><p class="muted">What should be different? The developer changes it, and the steps after go again before you are asked anew.</p>
        <textarea id="cp-feedback" class="input" rows="7" data-input="cp-feedback" aria-label="What should change" placeholder="${esc(ui.placeholder || '')}" title="⌘↵ Send back">${esc(T.feedback)}</textarea>
        <div class="ask-go">${button({ option: 'change', label: 'Send back', cls: 'primary you' })}<button class="btn ghost" data-action="say-change">Back to the push</button></div>`;
    }
    const n = (ctx.repos ?? []).filter((r) => r.files).length;
    const pr = ctx.pr;
    const comments = cp.options.includes('push-comment');
    const toggle = ({ change, label, on, locked = '' }: { change: string; label: string; on: boolean; locked?: string }) => `<label class="switch ask-switch" title="${esc(locked)}"><span>${label}</span><input type="checkbox" data-change="${change}" ${on ? 'checked' : ''} ${locked ? 'disabled' : ''}><span class="track"></span></label>`;
    const form = pr
      ? `<h2>${n > 1 ? `${n} pull requests` : 'Pull request'}</h2>
        <label class="field"><span>Title</span><input class="input" data-input="pr-title" value="${esc(T.pr.title ?? pr.title)}" placeholder="${esc(pr.title)}" maxlength="250"></label>
        <label class="field"><span>Description</span><textarea class="input" rows="8" data-input="pr-summary" placeholder="${esc(pr.summary)}">${esc(T.pr.summary ?? pr.summary)}</textarea></label>
        <p class="muted small">Under it go the reason, the checks and what was left to you.</p>
        ${toggle({ change: 'pr-draft', label: 'Open as a draft', on: pr.draftOnly || T.pr.draft, ...(pr.draftOnly && { locked: 'Only drafts may be opened (policy.draftPrsOnly, Settings → Safety)' }) })}
        ${comments ? toggle({ change: 'pr-comment', label: 'Comment on the ticket', on: T.pr.comment }) : ''}`
      : `<h2>${esc(ui.title)}</h2><p class="muted">${esc(ui.lead)}</p>`;
    const push = !pr ? ui.options.push!.label : n > 1 ? `Push and open ${n} PRs` : ui.options.push!.label;
    return `${form}${paused}<div class="ask-go">${pr ? '<p class="muted small">Nothing leaves this computer until you push.</p>' : ''}${button({ option: comments && T.pr.comment ? 'push-comment' : 'push', label: push, cls: 'primary you' })}<div class="ask-more">${cp.options.includes('change') ? `<button class="btn ghost" data-action="say-change">${icon('back')}${esc(ui.options.change!.label)}</button>` : ''}${button({ option: 'local', label: ui.options.local!.label, cls: 'ghost' })}</div></div>`;
  }

  // ---------- red checks ----------

  const listed = (x: readonly string[]) => (x.length > 1 ? `${x.slice(0, -1).join(', ')} and ${x[x.length - 1]!}` : x.join(''));

  /** What is red, and after how many tries, as the question's heading. */
  function redTitle(tries: readonly GateTry[]): string {
    const last = tries[tries.length - 1];
    if (!last?.red.length) return CP_UI['gate-failure']!.title;
    const names = [...new Set(last.red.map((c) => c.name))];
    const repos = [...new Set(last.red.map((c) => c.repo))];
    return `${listed(names)} ${last.attempt > 1 ? 'still ' : ''}red in ${listed(repos)}${last.attempt > 1 ? ` after ${last.attempt} tries` : ''}`;
  }

  /** A line of a check's output, by what it says: what failed stands out, what passed steps back. */
  const outputLine = (line: string): string => {
    const tone = /^\s*(PASS\b|ok\b|✓|✔)/.test(line) ? 'ok' : /\bFAIL(ED|URE)?\b|✖|✗|✕|×|\b[Ee]rror\b|\bERR|^\s*(Expected|Received|expected|actual)\b|^\s*[+-] /.test(line) ? 'err' : '';
    return tone ? `<span class="${tone}">${esc(line)}</span>` : esc(line);
  };

  /** The red checks of a try, each with its output, and the agent's last words under them. */
  function redHtml(d: TaskScreen, ctx: Partial<CheckpointContext>): string {
    const tries = ctx.tries ?? [];
    const last = tries[tries.length - 1];
    const services = ctx.services?.length ? servicesWaitHtml(ctx.services, 'approve-services') : '';
    if (!last) return `${services}<pre class="log error">${esc(ctx.text)}</pre>`;
    const shown = tries.find((t) => t.attempt === T.attempt) ?? last;
    const pick = tries.length > 1 ? `<span class="red-tries">${tries.map((t) => `<button class="link${t === shown ? ' on' : ''}" data-action="red-try" data-i="${t.attempt}" aria-pressed="${t === shown}">Try ${t.attempt}</button>`).join('')}</span>` : '';
    const cards = shown.red.map((c, i) => {
      const log = c.log && shown === last ? `<button class="link" data-action="open-path" data-path="${esc(c.log)}" title="All of its output">Open the log</button>` : '';
      return `<section class="red-check"><header>${icon('circle-x')}<b>${esc(c.name)}${d.repos.length > 1 ? ` in ${esc(c.repo)}` : ''}</b><span class="muted">try ${shown.attempt} of ${Math.max(ctx.maxTries ?? 0, last.attempt)}</span><span class="grow"></span>${log}${i ? '' : pick}</header><pre>${c.cmd ? `<b>$ ${esc(c.cmd)}</b>\n` : ''}${c.output.split('\n').map(outputLine).join('\n')}</pre></section>`;
    });
    const step = d.checkpointFull?.step;
    const says = stripJsonBlock(ctx.says ?? '').trim();
    const word = says && step ? `<section class="red-says"><span class="score-av ${agentColor(colors()[step.agent])}">${icon(OUTPUT_ICON[outputOf(d, step.agent)] ?? 'bot')}</span><div><p class="muted small">${esc(step.agent)}${step.repo ? ` in ${esc(step.repo)}` : ''}</p><div class="markdown">${md(says)}</div></div></section>` : '';
    return `<p class="cp-lead">${last.passed.length ? `${esc(listed([...new Set(last.passed)]))} passed. ` : ''}The work so far is kept.</p>${services}${cards.join('')}${word}`;
  }

  /** The models from the weakest on, by what their names say. */
  const STRENGTH = ['haiku', 'sonnet', 'opus', 'fable'];
  const strengthOf = (model: string): number => STRENGTH.findIndex((m) => model.toLowerCase().includes(m));

  /** The next model up from the one the step ran on, of those there are here: `[value, label]`. */
  function strongerThan(d: TaskScreen, agent: string): [string, string] | undefined {
    const own = S.overview?.config?.ok ? S.overview.config.agents.find((a) => a.name === agent)?.actual.modelName : undefined;
    const now = strengthOf(d.model[agent] ?? d.steps.filter((s) => s.agent === agent && s.model).pop()?.model ?? own ?? '');
    if (now < 0) return undefined;
    return modelChoices(S.overview && S.overview.defaults)
      .filter(([value]) => strengthOf(value) > now)
      .sort(([a], [b]) => strengthOf(a) - strengthOf(b))[0];
  }

  /** What to do about red checks: another try with your words, by hand, or past them. */
  function redFormHtml(d: TaskScreen, cp: NonNullable<TaskScreen['checkpointFull']>): string {
    const ui = CP_UI['gate-failure']!;
    const agent = cp.step?.agent ?? '';
    const stronger = cp.options.includes('retry') ? strongerThan(d, agent) : undefined;
    const way = ({ option, ic, label, says, model }: { option: string; ic: string; label: string; says: string; model?: string }) =>
      cp.options.includes(option) ? `<button class="ask-way" data-action="answer" data-option="${option}"${model ? ` data-model="${esc(model)}"` : ''}>${icon(ic)}<span><b>${label}</b><span class="muted small">${says}</span></span></button>` : '';
    return `<h2>What now?</h2>${d.status.key === 'stopped' ? '<p class="muted small">The task is paused here; answering continues it.</p>' : ''}
      <textarea id="cp-feedback" class="input" rows="4" data-input="cp-feedback" aria-label="A hint for the agent" placeholder="${esc(ui.placeholder)}" title="⌘↵ Try again">${esc(T.feedback)}</textarea>
      <div class="ask-do"><button class="btn primary you" data-action="answer" data-option="retry" title="${esc(agent)} goes on from its work so far">${icon('refresh')}<span class="retry-word">${retryWord()}</span></button>${d.fix === 'checkpoint' ? fixButton({ size: '' }) : ''}</div>
      <div class="ask-ways">${way({ option: 'continue', ic: 'onward', label: 'Go on without this', says: 'The pull request will say it was red' })}${stronger ? way({ option: 'retry', ic: 'stronger', label: 'Give it to a stronger model', says: `${esc(stronger[1])} works as ${esc(agent)} from here on`, model: stronger[0] }) : ''}${way({ option: 'stop', ic: 'pause', label: 'Pause the task', says: 'Nothing is lost' })}</div>`;
  }
  const retryWord = (): string => (T.feedback.trim() ? 'Try again with this' : 'Try again');

  /** A review's findings to tick, over a bar that says how many are, with what to do about them. */
  function reviewQuestionHtml({ body, review }: { body: string; review: NonNullable<CheckpointContext['review']> }): string {
    const n = pickedFindings(T.d!).length;
    return `<section class="checkpoint cp-post-review">
      <div class="cp-body">${body}</div>
      <div class="cp-foot"><span class="cp-note"><b>${n} of ${review.items.length} picked</b> <span class="muted">Fixing finishes this review by itself.</span></span>
      <div class="cp-actions"><button class="btn ghost" data-action="answer" data-option="skip" title="The review stays here, in the steps and their reports; nothing is posted.">Finish without fixing</button><span class="menu-wrap cp-more"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="Other ways on" title="Other ways on">${icon('dots')}</button>
          <div class="menu" role="menu"><button data-action="fix-review" title="A delivery task prefilled with the ticked findings, starting from the pull request's branch ${esc(review.head)}: its PR goes into that branch. This review still waits here: post it or finish it after.">${icon('play')}Fix in new task</button></div></span><button class="btn" data-action="answer" data-option="post">${icon('pr')}Post the review</button>${fixButton({ size: '', kind: 'review', title: REVIEW_FIX_NOW, count: n })}</div></div>
    </section>`;
  }

  /** The question on screen drawn again, with what you typed in it: the screen's render leaves it while it is the same one. */
  function redrawCheckpoint(): void {
    if (T.d && T.d.checkpointFull) patch('task-checkpoint', checkpointHtml(T.d));
  }

  /** The questions whose answer is a form of its own, beside what they are about, in place of the bar under it. */
  const FORMS: Record<string, (d: TaskScreen, cp: NonNullable<TaskScreen['checkpointFull']>) => string> = { 'confirm-push': pushFormHtml, 'gate-failure': redFormHtml };
  /** Whether the report on screen is a readiness check's: what to do with it stands beside it. */
  const reports = (d: TaskScreen): boolean => d.result?.kind === 'readiness' && d.status.key !== 'running';
  const formOf = (d: TaskScreen): (() => string) | undefined => {
    const cp = d.checkpointFull;
    if (cp && Object.hasOwn(FORMS, cp.id)) return () => FORMS[cp.id]!(d, cp);
    return reports(d) ? () => readinessFormHtml(d) : undefined;
  };
  /** Where that form is: beside the work, or under it where there is no room. */
  const formAt = (d: TaskScreen): '' | 'side' | 'below' => (!formOf(d) ? '' : room() >= FORM_FROM ? 'side' : 'below');

  function drawForm(d: TaskScreen): void {
    T.formAt = formAt(d);
    const html = formOf(d)?.() ?? '';
    patch('task-form', T.formAt === 'side' ? html : '');
    patch('task-form-below', T.formAt === 'below' ? html : '');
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
    const choice = ({ value, label }: ChoiceArgs) =>
      `<label class="q-choice ${pick === value ? 'on' : ''}"><input type="radio" name="q-${i}" value="${value}" data-change="q-pick" data-q="${i}" ${pick === value ? 'checked' : ''}><span class="q-label">${label}</span></label>`;
    return `<div class="q">${icon('help')}<div class="q-body">
      <div class="q-text">${esc(q.question)}</div>
      ${q.blocking ? '<div class="q-needs">Needs your answer: no agent changes code without it.</div>' : ''}
      <div class="q-choices" role="radiogroup" aria-label="${esc(q.question)}">
        ${choice({ value: 'default', label: `${esc(q.default)} <span class="muted small">${q.blocking ? "the planner's proposal" : "the planner's answer"}</span>` })}
        ${(q.options || []).map((o, k) => choice({ value: `o${k}`, label: esc(o) })).join('')}
        ${choice({ value: 'own', label: 'Write an answer' })}
        ${pick === 'own' ? `<input class="input sm q-own" id="q-own-${i}" data-input="q-own" data-q="${i}" value="${esc((a && a.text) || '')}" placeholder="In your words" aria-label="Your answer">` : ''}
      </div>
      ${q.followUp ? `<div class="q-follow"><span class="muted small grow">Left for a task of its own: ${esc(q.followUp)}</span><button class="btn sm" data-action="q-new-task" data-q="${i}" title="A delivery task prefilled with this work">${icon('plus')}New task</button></div>` : ''}
    </div></div>`;
  }

  /**
   * A pull request's review before it is posted: each finding, ticked, where it would go (a comment on its line, or the
   * summary), for you to untick what should not; then the whole of it as it would be posted.
   */
  function postReviewHtml(ctx: Partial<CheckpointContext>): string {
    const items = ctx.review?.items ?? [];
    const goes = ctx.review?.single ? 'one comment with the findings still open and how the rounds went, in place of the last one a review of yours posted there' : "the ticked findings, on their lines where the pull request changed them, and one summary with the reviewers' verdicts";
    const row = (i: ReviewItemView) => {
      const { title } = headline(i.problem);
      const more = toldMore(i);
      return `<label class="rv-row"><input type="checkbox" class="tick" data-change="rv-pick" data-id="${esc(i.id)}" ${T.unpicked.has(i.id) ? '' : 'checked'}><span class="rv-body"><b>${inline(title)}</b><span class="rv-where">${i.path ? `<code>${esc(i.path)}${i.line !== undefined ? `:${i.line}` : ''}</code>` : ''}<span>${esc(i.agent)}</span>${i.inline || ctx.review?.single ? '' : '<span title="Its line is not one the pull request changed">in the summary</span>'}</span>${more ? `<span class="rv-more">${more}</span>` : ''}</span><span class="rv-sev sev-${esc(i.severity)}">${esc(i.severity)}</span></label>`;
    };
    return `${items.length ? `<div class="rv-rows">${items.map(row).join('')}</div>` : "<p class=\"cp-lead\">Only the summary with the reviewers' verdicts would go.</p>"}
      <details class="log-details" data-key="as-posted"><summary>As it would be posted</summary><p class="muted small">Post the review sends ${goes}. Nothing goes until you choose.</p><div class="doc-frame"><div class="markdown">${md(ctx.text || '')}</div></div></details>`;
  }

  /** What an agent wrote in a sentence or two: the first as a heading, the rest under it. */
  function headline(text: string): { title: string; rest: string } {
    const m = /^([\s\S]{8,180}?[.!?])\s+(?=[A-Z`"'(])([\s\S]+)$/.exec(text.trim());
    return { title: (m ? m[1]! : text.trim()).replace(/\.$/, ''), rest: m ? m[2]! : '' };
  }

  /** What a finding says past its first sentence, and how to fix it. */
  const toldMore = (f: { problem: string; fix?: string }): string => {
    const { rest } = headline(f.problem);
    return [rest && inline(rest), f.fix && `<b>Fix:</b> ${inline(f.fix)}`].filter(Boolean).join(' ');
  };

  /** A line of an agent's words: its code as code, the rest as text. */
  const inline = (text: string): string => esc(text).replace(/`([^`]+)`/g, '<code>$1</code>');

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
  /** What the way takes top to bottom, with the gap after it (`.way-down`). */
  const WAY_WIDTH = 268;
  /** From this width the details stand beside the work. */
  const SIDE_FROM = 900;
  /** From this one a question's form does: its column is wider. */
  const FORM_FROM = 1000;
  /** Agents side by side get at least this much each. */
  const LANE_WIDTH = 380;
  /** Narrower than this the way is a card of three lines, with every step behind a toggle. */
  const NARROW = 700;
  /** The agents that fix what a review found. */
  const FIXES = new Set(['code', 'tests']);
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
      const [open, done, what] = s.id === 'approve-plan' ? ['Approve', 'Approved', 'the plan'] : s.id === 'confirm-push' ? ['Confirm', 'Confirmed', 'the push'] : s.id === 'approve-step' ? ['Approve', 'Approved', 'the result'] : s.id === 'post-review' && d.checkpointContext?.review?.items.length ? ['Pick what to fix', 'Picked', plural(d.checkpointContext.review.items.length, 'finding')] : s.id === 'gate-failure' ? ['Decide', 'Decided', 'on red checks'] : [s.label ?? 'Decide', s.label ?? 'Decided', s.status === 'waiting' ? 'waits for you' : ''];
      return { title: esc(s.status === 'done' ? done : open), line: esc(s.status === 'done' && s.endedAt ? `${s.id === 'approve-plan' ? 'by you, ' : ''}${new Date(s.endedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}` : what) };
    }
    // What the way ends in: a PR per repo.
    if (s.id === 'publish' && d.outcome !== 'local' && d.repos.length && !(d.source && d.source.kind === 'pr')) return { title: plural(d.repos.length, 'PR'), line: s.status === 'pending' ? 'to open' : s.status === 'done' ? 'opened' : esc(s.status) };
    if (s.kind === 'finish') return { title: esc(s.label), line: s.status === 'pending' ? '' : esc(s.status) };
    const title = esc(s.repo || s.agent);
    const says = (line: string) => ({ title, line });
    const fixing = (s.round ?? 1) > 1 && FIXES.has(outputOf(d, s.agent)) ? (d.reviews.find((r) => r.round === s.round! - 1)?.findings.filter((f) => f.state === 'fixing' || f.state === 'next').length ?? 0) : 0;
    if (s.status === 'running' && fixing) return says(`fixing ${fixing}`);
    if (s.status === 'running') return says(s.startedAt ? `${s.files ? `${plural(s.files, 'file')}, ` : ''}<span data-since="${Date.parse(s.startedAt)}"></span>` : 'working');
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
    const told = s.kind !== 'agent' ? '' : s.gateRuns?.[s.gateRuns.length - 1]?.status === 'fail' && s.status === 'done' ? '' : s.status === 'done' && !(s.verdict && s.verdict.status !== 'approved') ? icon('check', 'score-ok') : ['failed', 'interrupted'].includes(s.status) ? icon('alert', 'score-bad') : '';
    const red = s.status === 'done' && s.gateRuns?.[s.gateRuns.length - 1]?.status === 'fail' ? ' red' : '';
    return `<button class="score-card s-${s.status}${red} k-${s.kind} ${colorClass(s)} ${selected ? 'selected' : ''}" ${key ? `data-action="select-step" data-key="${esc(key)}"` : s.status === 'waiting' ? 'data-action="to-checkpoint"' : 'disabled'} title="${esc(stepTitle(s))}">${markOf(d, s)}<span class="score-text"><span class="score-name">${title}</span>${line ? `<span class="score-line">${told}${line}</span>` : ''}</span></button>`;
  }

  /** Several steps as one card, and the list of them it opens. */
  function foldedCard({ d, nodes, title, line, extra = '', cls }: FoldedCardArgs): string {
    const row = ({ step: s }: ScoreNode) => {
      const text = cardText(d, s);
      const time = took(s);
      // The line says how long it took when nothing else tells more: the time has a column of its own here.
      const said = text.line === esc(time) ? '' : text.line;
      const agent = s.kind === 'agent' && s.repo ? `<span class="muted">, ${esc(s.agent)}</span>` : '';
      return `<button class="score-row s-${s.status} ${colorClass(s)}" ${s.key ? `data-action="select-step" data-key="${esc(s.key)}"` : 'disabled'} title="${esc(stepTitle(s))}"><span class="score-mark">${markOf(d, s)}</span><span class="grow"><span class="score-name">${text.title}${agent}</span>${said ? `<span class="score-line">${said}</span>` : ''}</span><span class="muted small">${esc(time)}</span><span class="muted small">${s.costUsd ? money(s.costUsd) : ''}</span></button>`;
    };
    return `<span class="menu-wrap score-fold"><button class="score-card ${cls}" data-action="eff-menu" aria-haspopup="menu"><span class="score-text"><span class="score-name">${esc(title)}</span><span class="score-line">${esc(line)}</span></span>${extra}${icon('chevron', 'score-chev')}</button><div class="menu"><div class="score-fold-head"><b>${esc(title)}</b><span class="muted small">${esc(line)}</span></div>${nodes.map(row).join('')}</div></span>`;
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
   * the steps it repeats. A narrow panel shows it in short, with all of it top to bottom behind a toggle.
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
    const open = Boolean(S.ui.stepsOpen);
    // The phone: a row of marks, which opens every step.
    if (PHONE && !open) return `<section class="way-card"><button class="way-mini" data-action="toggle-steps" aria-expanded="false" aria-label="Every step">${miniSteps(d.steps.map((x) => ({ kind: x.kind, agent: x.agent, repo: x.repo, label: x.label, status: x.status })))}${icon('chevron')}</button></section>`;
    return `<section class="way-card">${open ? html : wayInShort(d, score.cols)}<button class="icon-btn way-more" data-action="toggle-steps" aria-expanded="${open}" aria-label="${open ? 'Fewer steps' : 'Every step'}" title="${open ? 'Fewer steps' : 'Every step'}">${icon('chevron')}</button></section>`;
  }

  /** The way in three lines, for a narrow panel: what is done, what it is at, what comes after. */
  function wayInShort(d: TaskScreen, cols: ScoreCol[]): string {
    const over = (c: ScoreCol) => c.nodes.every((n) => isOver(n.step));
    const done = cols.filter(over);
    const left = cols.filter((c) => !over(c));
    const at = left[0];
    const names = (of: ScoreCol[]) => {
      const heads = [...new Set(of.map((c) => (c.head === 'You' ? '' : c.head === 'Done' ? 'push' : c.head.split(',')[0]!.toLowerCase())).filter(Boolean))];
      const text = heads.length > 1 ? `${heads.slice(0, -1).join(', ')} and ${heads[heads.length - 1]}` : (heads[0] ?? '');
      return text && text[0]!.toUpperCase() + text.slice(1);
    };
    const ms = done.flatMap((c) => c.nodes).reduce((n, { step: s }) => n + (s.kind === 'agent' && s.startedAt && s.endedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : 0), 0);
    const row = ({ cls, mark, title, line, time }: { cls: string; mark: string; title: string; line: string; time: string }) => `<div class="way-row ${cls}"><span class="way-mark">${mark}</span><div class="grow"><b>${title}</b>${line ? `<span class="muted small">${line}</span>` : ''}</div><span class="muted small">${time}</span></div>`;
    const now = at?.nodes.find((n) => !isOver(n.step))?.step;
    const text = now && at ? (at.nodes.length > 1 ? { title: esc(at.head.split(',')[0]), line: at.nodes.map((n) => esc(whoOf(n.step))).join(', ') } : cardText(d, now)) : null;
    const asks = now?.kind === 'human';
    return [
      done.length ? row({ cls: 's-done', mark: icon('check'), title: esc(names(done)), line: '', time: ms ? esc(dur(ms)) : '' }) : '',
      now && text ? row({ cls: `s-${now.status} ${colorClass(now)}`, mark: now.kind === 'agent' ? icon(OUTPUT_ICON[outputOf(d, now.agent)] ?? 'bot') : markOf(d, now), title: asks ? `${text.title} ${text.line}` : text.title, line: asks ? '' : text.line, time: '' }) : '',
      left.length > 1 ? `<div class="way-row way-then"><span class="muted small">Then ${esc(names(left.slice(1)).toLowerCase() || 'your answer')}</span></div>` : '',
    ].join('');
  }

  /** Whether the way stands in a column beside the work: as you chose, where there is room for one. */
  const goesDown = () => S.overview?.taskWay === 'down' && T.width >= NARROW;
  /** How wide the screen is under the way, or beside it. */
  const room = () => T.width - (goesDown() ? WAY_WIDTH : 0);

  function drawWay(d: TaskScreen) {
    const page = $('.task-page');
    page?.classList.toggle('way-down', goesDown() && d.steps.length > 0);
    page?.classList.toggle('narrow', T.width < NARROW);
    patch('task-way', wayHtml(d));
  }

  /** The runs of a step, one per round or try, to switch between: none when it ran once. */
  function runsHtml(node: ScoreNode, shown: StepItem): string {
    const runs = [...node.past, node.step].filter((s) => s.key);
    if (runs.length < 2) return '';
    const byRound = new Set(runs.map((s) => s.round ?? 1)).size === runs.length;
    return `<div class="tabs runs" role="group" aria-label="Runs of this step">${runs.map((s, i) => `<button class="tab ${s === shown ? 'active' : ''}" data-action="select-step" data-key="${esc(s.key)}">${byRound ? `Round ${s.round ?? 1}` : `Run ${i + 1}`}${s.status === 'running' ? ' <span class="run-now">now</span>' : ''}</button>`).join('')}</div>`;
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

  // ---------- the screen's tabs ----------

  /** The tab of what the task asks you, by its question. */
  const ASK_TAB: Record<string, string> = { 'approve-plan': 'Plan', 'approve-step': 'Result', 'gate-failure': 'Checks', 'agent-failure': 'What happened', 'review-limit': 'Review', 'protected-changes': 'Settings', 'hook-failure': 'Hook', 'confirm-push': 'Changes', 'post-review': 'Findings', split: 'Sub-tasks' };

  /** The details have a column beside the work, unless a question's form has it, a review's findings or the agents take the whole width, or there is none to spare. */
  const hasSide = (d: TaskScreen): boolean => room() >= SIDE_FROM && formAt(d) !== 'side' && d.checkpointFull?.id !== 'post-review' && (!d.live || crewOf(d).mode === 'one');

  /** The screen's tabs: what the task asks or came to first, when there is something. */
  function tabsOf(d: TaskScreen): TabArgs[] {
    const cp = d.checkpointFull;
    const result = d.status.key !== 'running' && outcomeHtml(d) !== '';
    return [
      ...(cp ? [{ id: 'now', label: ASK_TAB[cp.id] ?? 'Question', asks: true }] : result ? [{ id: 'now', label: d.result ? 'Report' : 'Result' }] : []),
      { id: 'output', label: d.source?.kind === 'pr' && d.pipeline.stages.length && d.pipeline.stages.every((st) => st.output === 'verdict') ? 'Reviewers' : 'Agents' },
      ...(cp?.id === 'post-review' && d.checkpointContext?.changes?.length ? [{ id: 'diff', label: 'Diff' }] : []),
      { id: 'files', label: 'Files', count: d.files.length },
      ...(d.planText && cp?.id !== 'approve-plan' ? [{ id: 'plan', label: 'Plan' }] : []),
      { id: 'ticket', label: 'Ticket' },
      { id: 'activity', label: 'Activity' },
      ...(d.flow.length ? [{ id: 'flow', label: 'Flow' }] : []),
      ...(hasSide(d) ? [] : [{ id: 'details', label: 'Details' }]),
    ];
  }

  /** The tab on screen: the one you picked while there is one, else the first. */
  const tabOf = (d: TaskScreen): string => {
    const tabs = tabsOf(d);
    return (tabs.find((t) => t.id === T.tab) ?? tabs[0]!).id;
  };

  /** What the tab shows, as its heading. */
  function titleOf(d: TaskScreen, tab: string): string {
    const cp = d.checkpointFull;
    switch (tab) {
      case 'now':
        if (cp?.id === 'confirm-push') {
          const repos = d.checkpointContext?.repos ?? [];
          return `What changes in ${repos.length === 1 ? repos[0]!.name : repos.length ? plural(repos.length, 'repository', 'repositories') : 'the task'}`;
        }
        if (cp?.id === 'post-review' && d.checkpointContext?.review) return d.checkpointContext.review.items.length ? plural(d.checkpointContext.review.items.length, 'finding') : 'Nothing found';
        if (!cp && d.result?.kind === 'readiness') return readinessTitle(d.result);
        if (cp?.id === 'gate-failure') return redTitle(d.checkpointContext?.tries ?? []);
        return cp ? (cp.id === 'approve-plan' && planWaits(d) ? 'The plan needs your answer' : cpUi(cp).title) : d.result ? 'What the check found' : 'What came of it';
      case 'output':
        return crewTitle(d);
      case 'plan':
        return 'The plan';
      case 'ticket':
        return 'The ticket';
      case 'flow':
        return d.scenarioLabel || 'The flow';
      default:
        return tabsOf(d).find((t) => t.id === tab)!.label;
    }
  }

  function headHtml(d: TaskScreen): string {
    const on = tabOf(d);
    const plan = d.files.filter((f) => f.path.startsWith('plan/')).pop();
    const file = on === 'plan' || (on === 'now' && d.checkpointFull?.id === 'approve-plan') ? plan?.path : on === 'ticket' && d.ticket ? 'ticket.md' : undefined;
    const tab = ({ id, label, count, asks }: TabArgs) => `<button class="tab ${on === id ? 'active' : ''}" data-action="tab" data-tab="${id}">${asks && on !== id ? '<span class="tab-asks" title="It waits for your answer"></span>' : ''}${label}${count ? `<span class="count">${count}</span>` : ''}</button>`;
    const crew = on === 'output' ? crewOf(d) : NO_CREW;
    const apart = crew.mode === 'lanes' && crew.nodes.every((n) => n.step.repo) ? `<span class="head-note">Read-only outside each lane’s repository${icon('shield')}</span>` : '';
    const blockers = on === 'now' && d.checkpointFull?.id === 'post-review' ? (d.checkpointContext?.review?.items ?? []).filter((i) => i.severity === 'blocker').length : 0;
    const note = blockers ? `<span class="head-note head-by">${blockers === 1 ? '1 blocks the merge' : `${blockers} block the merge`}</span>` : '';
    return `<h2>${esc(titleOf(d, on))}${note}</h2><div class="task-head-side">${apart}${file ? `<button class="btn ghost sm" data-action="open-artifact" data-file="${esc(file)}" data-preview="1">${icon('ext')}Open in editor</button>` : ''}<div class="tabs">${tabsOf(d).map(tab).join('')}</div></div>`;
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

  // ---------- the agents at work ----------

  const COUNTS = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
  /** What an agent does while it works, by what it hands over. */
  const DOING: Record<string, string> = { plan: 'planning', code: 'writing code', tests: 'testing', verdict: 'reading', readiness: 'checking', audit: 'looking' };

  /**
   * The agents on screen: `one`, with its whole transcript; `lanes`, a few side by side; `repos`, more than fit, a list
   * of them beside the one you picked; `rounds`, what a review found beside the agent that fixes it.
   */
  interface Crew {
    mode: 'one' | 'lanes' | 'repos' | 'rounds';
    /** The steps of the column on screen. */
    nodes: ScoreNode[];
    /** The one you picked, and its run on screen. */
    node: ScoreNode;
    run: StepItem;
  }
  const NO_CREW: Crew = { mode: 'one', nodes: [], node: { step: { kind: 'agent', status: 'pending' }, past: [] }, run: { kind: 'agent', status: 'pending' } };

  function crewOf(d: TaskScreen): Crew {
    for (const c of scoreFor(d, Infinity).cols) {
      for (const node of c.nodes) {
        const run = [node.step, ...node.past].find((s) => s.key && s.key === T.viewKey);
        if (!run) continue;
        const found = d.reviews.some((r) => r.findings.length) && (c.loop || Boolean(run.verdict?.findings));
        const mode = found ? 'rounds' : c.nodes.length > LANES ? 'repos' : c.nodes.length > 1 && !T.solo && room() >= c.nodes.length * LANE_WIDTH ? 'lanes' : 'one';
        return { mode, nodes: c.nodes, node, run };
      }
    }
    return NO_CREW;
  }

  function crewTitle(d: TaskScreen): string {
    const { mode, nodes, run } = crewOf(d);
    if (mode === 'rounds') return `${d.status.key === 'running' && roundShown(d)!.round === d.round - 1 ? 'Fixing what' : 'What'} round ${roundShown(d)!.round} found`;
    if (mode === 'repos') return nodes.every((n) => n.step.repo) ? `${nodes.length} repositories` : plural(nodes.length, 'agent');
    const doing = DOING[outputOf(d, run.agent)] ?? 'working';
    const working = nodes.filter((n) => n.step.status === 'running');
    if (mode === 'lanes' && working.length > 1) return `${COUNTS[working.length] ?? working.length} ${working.every((n) => n.step.agent === run.agent) ? `${run.agent}s` : 'agents'} are ${doing}`;
    if (!run.agent) return 'Agents';
    const now = mode === 'lanes' ? working[0]?.step : run.status === 'running' ? run : undefined;
    return now ? `The ${now.agent} is ${doing}${now.repo ? ` in ${now.repo}` : ''}` : `What the ${run.agent} did`;
  }

  const whoOf = (s: StepItem): string => s.repo ?? s.agent ?? '';

  /** One agent's card: who it is and at what, its transcript, what it has used. */
  function laneOf(d: TaskScreen, { nodes, mode }: Crew, { node, run: s }: Pick<Crew, 'node' | 'run'>): LaneSpec {
    const own = S.overview?.config?.ok ? S.overview.config.agents.find((a) => a.name === s.agent) : undefined;
    const live = d.live && s.status === 'running' ? d.live : null;
    const used = (s.key && d.liveUsage[s.key]) || s;
    const model = used.model || s.model || own?.actual.modelName;
    const effort = used.effort || s.effort || own?.actual.effort;
    const cost = used.costUsd || s.costUsd;
    const sub = [s.repo && s.agent, model && prettyModel(model), effort, (s.round ?? 1) > 1 && `round ${s.round}`].filter(Boolean).join(' · ');
    const button = (action: string, ic: string, title: string, data: string) => `<button class="icon-btn" data-action="${action}" ${data} title="${esc(title)}" aria-label="${esc(title)}">${icon(ic)}</button>`;
    const tools = [
      s.artifact ? button('open-artifact', 'doc', 'Open its report', `data-file="${esc(s.artifact)}" data-preview="1"`) : '',
      s.sessionId && !live && !PHONE ? button('resume-terminal', 'terminal', `Go on with it in a terminal (claude --resume ${s.sessionId})`, `data-key="${esc(s.key)}"`) : '',
      s.key && nodes.length > 1 && nodes.length <= LANES && mode !== 'rounds' ? button('lane-solo', T.solo ? 'shrink' : 'expand', T.solo ? 'Beside the others' : 'The whole width', `data-key="${esc(s.key)}"`) : '',
    ].join('');
    const behind = d.live?.key && !live && !nodes.some((n) => n.step.key === d.live!.key);
    const before = nodes[nodes.indexOf(node) - 1]?.step;
    return {
      id: s.key ?? `wait-${s.agent}-${s.repo ?? ''}`,
      key: s.key,
      cwd: s.cwd,
      head: `${`<span class="score-av big ${colorClass(s)}">${icon(OUTPUT_ICON[outputOf(d, s.agent)] ?? 'bot')}</span>`}<div class="lane-who"><b>${esc(whoOf(s))}</b><span class="muted small">${esc(sub)}</span></div>${live || !s.key ? '' : statusBadge({ key: s.status, tone: s.status === 'done' ? 'ok' : s.status === 'failed' ? 'error' : 'muted', label: s.status }, null)}${runsHtml(node, s)}<span class="grow"></span>${behind ? `<button class="btn sm" data-action="follow">${icon('activity')}Follow live</button>` : ''}${tools}`,
      foot: s.key
        ? `${used.ctxPct != null ? `<span title="Context window used">Context</span>${meter(used.ctxPct)}<span class="${level(used.ctxPct)}">${used.ctxPct}%</span>` : ''}<span class="grow"></span>${s.files ? `<span>${plural(s.files, 'file')}</span>` : ''}${s.turns ? `<span>${plural(s.turns, 'turn')}</span>` : ''}${used.tokens ? `<span title="Input, output and cache">${fmtTokens(used.tokens)} tokens</span>` : ''}${cost ? `<span>${money(cost)}</span>` : ''}`
        : '',
      empty: lanes.waiting(s.key ? "Waiting for the agent's first words…" : before ? `Starts once ${whoOf(before)} is done` : 'Has not started yet'),
    };
  }

  function drawCrew(d: TaskScreen): void {
    const crew = crewOf(d);
    const { mode, nodes, node, run } = crew;
    const el = $('.crew');
    if (el) el.dataset.crew = mode;
    patch('crew-list', mode === 'rounds' ? roundsHtml(d) : mode === 'repos' ? reposHtml(d, crew) : '');
    const specs = !nodes.length ? [] : mode === 'lanes' ? nodes.map((n) => laneOf(d, crew, { node: n, run: n === node ? run : n.step.key ? n.step : (n.past[n.past.length - 1] ?? n.step) })) : [laneOf(d, crew, crew)];
    lanes.draw(specs.length ? specs : [{ id: 'none', cwd: undefined, head: '', foot: '', empty: emptyTranscript(d) }]).catch((e: Error) => toast(e.message, 'error'));
    patch('message-box', messageBox(d));
  }

  function emptyTranscript(d: TaskScreen) {
    if (d.status.key === 'running') return `<div class="t-empty"><span class="spinner"></span>${esc((d.live && d.live.text) || 'Starting…')}</div>`;
    if (d.phase === 'intake') return `<div class="t-empty">${icon('clock')}The ticket is written first; agent output appears here once the first agent starts.</div>`;
    return `<div class="t-empty">${icon('bot')}No agent has run yet.</div>`;
  }

  // ---------- what a review found ----------

  const FATE: Record<TaskScreen['reviews'][number]['findings'][number]['state'], { icon: string; tone: string; label: string }> = {
    fixed: { icon: 'circle-check', tone: 'ok', label: 'Fixed' },
    again: { icon: 'alert', tone: 'error', label: 'Found again' },
    fixing: { icon: 'loader', tone: 'info', label: 'Fixing now' },
    made: { icon: 'check', tone: 'info', label: 'Fix made, to be read' },
    next: { icon: 'circle-dashed', tone: 'muted', label: 'Next' },
    left: { icon: 'circle-pause', tone: 'muted', label: 'Left as it is' },
    yours: { icon: 'hand', tone: 'you', label: 'Yours to settle' },
    open: { icon: 'circle-alert', tone: 'warn', label: 'Open' },
  };

  /** The review round whose findings are listed: the one you picked, else the last that found something. */
  const roundShown = (d: TaskScreen) => {
    const found = d.reviews.filter((r) => r.findings.length);
    return found.find((r) => r.round === T.round) ?? found[found.length - 1];
  };

  function roundsHtml(d: TaskScreen): string {
    const shown = roundShown(d)!;
    const pick = d.reviews.length > 1 ? `<div class="segmented crew-pick">${d.reviews.filter((r) => r.findings.length).map((r) => `<button data-action="crew-round" data-id="${r.round}" aria-pressed="${r === shown}">Round ${r.round}</button>`).join('')}</div>` : '';
    const row = (f: (typeof shown.findings)[number]) => {
      const fate = FATE[f.state];
      return `<details class="found tone-${fate.tone}" data-key="${esc(`${f.file ?? ''}:${f.line ?? ''}:${f.problem}`)}"><summary><span class="found-mark">${icon(fate.icon, f.state === 'fixing' ? 'turning' : '')}</span><span class="grow"><b>${esc(f.problem)}</b><span class="muted small">${f.file ? `<span class="mono">${esc(f.file)}${f.line ? `:${f.line}` : ''}</span>` : ''}<span>${esc(f.agents.join(', '))}</span></span></span><span class="found-state">${f.state === 'left' ? `${esc(f.severity[0]!.toUpperCase() + f.severity.slice(1))}, left as it is` : fate.label}</span></summary>${f.fix ? `<div class="markdown">${md(f.fix)}</div>` : ''}</details>`;
    };
    const ends = d.status.group === 'done' || d.round > d.maxRounds ? '' : `<p class="crew-note">${icon('info')}If round ${d.maxRounds} still ends with a blocker, you decide what to do next.</p>`;
    return `${pick}${shown.findings.map(row).join('')}${ends}`;
  }

  // ---------- many repos ----------

  function reposHtml(d: TaskScreen, { nodes, run }: Crew): string {
    const working = nodes.filter((n) => n.step.status === 'running');
    const shown = T.working ? working : nodes;
    const row = ({ step: s, past }: ScoreNode) => {
      const key = s.key ?? past[past.length - 1]?.key;
      const checks = s.gateRuns?.[s.gateRuns.length - 1]?.status;
      const says = s.status === 'running' ? (d.live && d.live.key === s.key ? d.live.text : 'Working') : s.status === 'done' ? (checks === 'pass' ? 'Checks pass' : checks === 'fail' ? 'Checks are red' : 'Done') : s.status === 'pending' || s.status === 'next' ? 'Waits for its turn' : (s.error ?? s.status);
      const mark = s.status === 'running' ? ['info', 'loader'] : s.status === 'done' ? [checks === 'fail' ? 'error' : 'ok', checks === 'fail' ? 'circle-x' : 'circle-check'] : s.status === 'failed' ? ['error', 'circle-x'] : ['muted', 'circle-dashed'];
      return `<button class="repo-row tone-${mark[0]} ${s === run || past.includes(run) ? 'on' : ''}" ${key ? `data-action="select-step" data-key="${esc(key)}"` : 'disabled'}><span class="found-mark">${icon(mark[1]!, s.status === 'running' ? 'turning' : '')}</span><span class="grow"><b>${esc(whoOf(s))}</b><span class="small repo-says">${esc(says)}</span></span><span class="small muted">${s.files ? plural(s.files, 'file') : ''}</span><span class="small muted">${s.status === 'running' && s.startedAt ? `<span data-since="${Date.parse(s.startedAt)}"></span>` : esc(took(s))}</span><span class="small muted">${s.costUsd ? money(s.costUsd) : ''}</span></button>`;
    };
    return `<div class="segmented crew-pick"><button data-action="crew-working" data-id="all" aria-pressed="${!T.working}">All ${nodes.length}</button><button data-action="crew-working" data-id="working" aria-pressed="${T.working}">Working ${working.length}</button></div>${shown.map(row).join('') || '<p class="muted">None is worked in right now.</p>'}`;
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

  /** The box that talks to the agents at work: to one of them, or to all at once. */
  function messageBox(d: TaskScreen) {
    const to = d.messageTo.flatMap((key) => d.steps.filter((s) => s.key === key));
    if (!to.length) return '';
    const one = to.length === 1 ? to[0] : to.find((s) => s.key === T.msgTo);
    const label = one ? `Tell the ${one.agent}${one.repo ? ` in ${one.repo}` : ''} something` : `Tell ${to.length === 2 ? 'both agents' : `all ${to.length} agents`} something, or pick one`;
    const pick = to.length > 1 ? `<select class="input sm" data-change="msg-to" aria-label="Who gets it"><option value="">${to.length === 2 ? 'Both' : `All ${to.length}`}</option>${to.map((s) => `<option value="${esc(s.key)}" ${s === one ? 'selected' : ''}>${esc(whoOf(s))}</option>`).join('')}</select>` : '';
    return `<div class="msg-box">
      <textarea id="msg-text" class="input autosize" rows="1" data-input="msg" placeholder="${esc(label)}" aria-label="${esc(label)}">${esc(T.msg)}</textarea>${pick}
      <button class="btn primary" data-action="send-message" title="Send (⌘↵)" aria-label="Send">${icon('arrow-up')}</button>
    </div>`;
  }

  /** Several steps drawn as one card. */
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

  const isGap = (c: ReadinessResult['criteria'][number]): boolean => c.status === 'partial' || c.status === 'not_met';
  /** What is left to do, the criteria that are not met first: a gap of its own says what one of them lacks. */
  const gapsOf = (r: ReadinessResult): number => r.criteria.filter(isGap).length || r.gaps.length;
  const CRITERIA_ORDER = ['not_met', 'partial', 'unverifiable', 'met'];
  /** More criteria met than this fold into a line. */
  const MET_SHOWN = 5;

  function readinessTitle(r: ReadinessResult): string {
    const missing = r.criteria.filter(isGap).length;
    const byHand = r.criteria.filter((c) => c.status === 'unverifiable').length;
    if (missing) return `Not yet: ${plural(missing, 'criterion is', 'criteria are')} missing`;
    if (r.verdict === 'not_ready') return `Not yet: ${plural(r.gaps.length, 'gap')} left`;
    if (byHand) return `Done, with ${plural(byHand, 'criterion', 'criteria')} to check by hand`;
    return `Ready: ${r.criteria.length === 1 ? 'the criterion is' : `all ${r.criteria.length} criteria are`} met`;
  }

  /** A readiness check's report: each criterion with what shows it, the ones not met first, then the gaps. */
  function readinessHtml(r: ReadinessResult, summaries: string): string {
    const row = (c: (typeof r.criteria)[number]) => {
      const u = CRITERION_UI[c.status]!;
      return `<div class="crit s-${c.status}"><span class="crit-ic" title="${esc(u.label)}">${icon(u.icon)}</span><div class="crit-body"><b>${inline(c.criterion)}</b>${c.evidence ? `<div class="muted">${inline(c.evidence)}</div>` : ''}</div>${c.files.length ? `<div class="crit-files">${c.files.map((f) => `<code>${esc(f)}</code>`).join('')}</div>` : ''}</div>`;
    };
    const sorted = [...r.criteria].sort((a, b) => CRITERIA_ORDER.indexOf(a.status) - CRITERIA_ORDER.indexOf(b.status));
    const open = sorted.filter((c) => c.status !== 'met');
    const met = T.missing ? [] : sorted.filter((c) => c.status === 'met');
    const folds = met.length > MET_SHOWN + 1 && open.length > 0;
    const pick = open.length && open.length < r.criteria.length ? `<div class="tabs"><button class="tab ${T.missing ? '' : 'active'}" data-action="crit-filter" data-id="all">All<span class="count">${r.criteria.length}</span></button><button class="tab ${T.missing ? 'active' : ''}" data-action="crit-filter" data-id="missing">Missing<span class="count">${open.length}</span></button></div>` : '';
    return `<section class="r-readiness">
      <div class="crit-top"><div class="rc-summary">${summaries}</div>${pick}</div>
      ${r.derivedCriteria ? `<p class="muted small rc-note">${icon('info')}The ticket has no acceptance criteria; these were derived from its description.</p>` : ''}
      <div class="criteria">${[...open, ...(folds ? met.slice(0, MET_SHOWN) : met)].map(row).join('')}${folds ? `<details data-key="met"><summary>${met.length - MET_SHOWN} more are met</summary>${met.slice(MET_SHOWN).map(row).join('')}</details>` : ''}</div>
      ${r.gaps.length ? `<h3 class="rc-sub">Gaps</h3><div class="criteria">${r.gaps.map((g) => `<div class="crit"><div class="crit-body"><b>${inline(headline(g.problem).title)}</b>${toldMore(g) ? `<div class="muted">${toldMore(g)}</div>` : ''}</div><span class="rv-sev sev-${esc(g.severity)}">${esc(g.severity)}</span></div>`).join('')}</div>` : ''}
    </section>`;
  }

  /** What to do with a readiness check's report, and what it read. */
  function readinessFormHtml(d: TaskScreen): string {
    const r = d.result as ReadinessResult;
    const gaps = gapsOf(r);
    const n = gaps === 1 ? 'the gap' : `the ${gaps} gaps`;
    const jira = d.source?.kind === 'jira';
    const posted = d.comments.some((c) => c.what === 'report' && c.ok);
    const post = jira ? `<button class="btn${gaps ? '' : ' primary'}" data-action="post-report" title="Comment on ${esc(d.source!.label)} with this result">${icon('message')}${posted ? 'Put it on the ticket again' : 'Put the report on the ticket'}</button>` : '';
    const file = d.files.some((f) => f.path === 'report.md') ? `<button class="btn ghost" data-action="open-artifact" data-file="report.md" data-preview="1">${icon('ext')}Open the report</button>` : '';
    const says = gaps ? `A new task starts with ${gaps === 1 ? 'this gap' : 'these gaps'} as its ticket. You approve its plan first.${d.status.group === 'done' ? ' This check’s tab closes once it starts.' : ''}` : VERDICT_UI[r.verdict]!.lead;
    const read = r.work.map((w) => `<div class="kv"><span>${esc(w.repo)}</span><div>${esc(w.ref || 'as it is now')}</div></div>`).join('');
    return `<h2>${gaps ? 'Finish the rest?' : 'Nothing left to do'}</h2><p class="muted">${esc(says)}</p>
      <div class="ask-do">${gaps ? `<button class="btn primary" data-action="fix-gaps">${icon('play')}Start a task for ${n}</button>` : ''}${post}${file}</div>
      <section class="ask-read"><h3>What was read</h3>${read}<div class="kv"><span>Changed</span><div>nothing</div></div></section>`;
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
    if (r.kind === 'readiness') return readinessHtml(r, summaries);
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
    return `<div class="ticket">
      ${d.ticket ? `<div class="plan-doc markdown">${md(d.ticket)}</div>` : `<div class="t-empty">The ticket is written when the task starts.</div>`}
      <details class="log-details"><summary>What you typed</summary><pre class="code-pre">${esc(d.input)}</pre></details>
    </div>`;
  }
})();
