interface AddMenuHtmlArgs {
  i: number;
  ctx: EdgeCtx;
  d: DiagramDraft;
  where: string;
}

interface FlowArgs {
  action: string;
  ic: string;
  label: string;
  hint: string;
  why: string;
}

interface BlockHeadArgs {
  kind: 'parallel' | 'branch' | 'loop';
  i: number;
  ic: string;
  text: string;
}

interface ItemHtmlArgs {
  d: DiagramDraft;
  i: number;
  j: number;
  base: Omit<EdgeCtx, 'at'>;
  inLoop: boolean;
}

interface ArmArgs {
  list: (readonly [ScenarioStep, number])[];
  w: StepWhen;
  at: number;
}

// The scenario diagram's canvas: the ticket, the steps and their blocks left to right in as many rows as they take, the
// arrows with their add menu, and how it finishes. It draws the draft (diagram-model.ts) and keeps the arrows it drew, for the view to place by.

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const dgCanvas = (function () {
  const { icon, esc, plural, agentColor, agentAv, loopLimits } = window.CS;
  const { v, agentOf, outputLabel, kindOf, misfit, stageOf, blockEnd, PARALLEL_OUTPUTS, REPORTS, defaultWhen, describeWhen, approveWhy } = dgModel;
  const SCOPE_TEXT: Record<string, string> = { repo: 'per repo', repos: 'all repos', task: 'once' };

  /** The arrows drawn last, by their `data-i`: drawn again in the same order, an open menu stays on its arrow. */
  let edges: EdgeCtx[] = [];

  /** The arrow `i` drawn last. */
  const edgeCtx = (i: number): EdgeCtx | undefined => edges[i];
  /** The last arrow of the main chain, before Finish, where the toolbar adds; -1 before anything is drawn. */
  const finishEdge = (n: number): number => edges.reduce((last, e, k) => (e.at === n && e.parallel === undefined && !e.when && !e.loop ? k : last), -1);

  function edgeHtml(ctx: EdgeCtx, d: DiagramDraft, { end = false }: { end?: boolean } = {}) {
    const i = edges.push(ctx) - 1;
    const open = v().adding === i;
    const between = ctx.at === 0 ? 'the ticket' : d.steps[ctx.at - 1]!.name;
    const and = ctx.at === d.steps.length ? 'Finish' : d.steps[ctx.at]!.name;
    const where = ctx.parallel !== undefined ? 'to this Parallel' : ctx.when ? `to this arm of the branch` : ctx.loop ? 'to the Loop' : `between ${between} and ${and}`;
    return `<div class="dg-edge ${end ? 'dg-edge-end' : ''}" data-i="${i}">
      <span class="menu-wrap dg-add-wrap ${open ? 'open' : ''}">
        <button class="dg-add" data-action="dg-add" data-i="${i}" title="Add a step here" aria-label="Add a step ${esc(where)}">${icon('plus')}</button>
        ${open ? addMenuHtml({ i, ctx, d, where }) : ''}
      </span>
    </div>`;
  }

  function addMenuHtml({ i, ctx, d, where }: AddMenuHtmlArgs) {
    const c = v().c;
    if (!c) return '';
    const mode = v().addMode;
    const q = v().query.trim().toLowerCase();
    const taken = new Set(d.steps.map((st) => st.name));
    const list = c.agents.filter((a) => !taken.has(a.name) && (!q || a.name.includes(q) || a.description.toLowerCase().includes(q)));
    const readOnly = mode === 'parallel' || ctx.parallel !== undefined;
    const branch = defaultWhen(d.steps, ctx.at);
    const canLoop = !d.steps.some((st) => st.loop) && Boolean(v().preview?.pipeline.reviewLoop);
    const flow = ({ action, ic, label, hint, why }: FlowArgs) =>
      `<button data-action="${action}" data-i="${i}" ${why ? `disabled title="${esc(why)}"` : ''}>${icon(ic)}<span class="grow"><b>${label}</b><span class="muted small">${esc(why || hint)}</span></span></button>`;
    const title = mode === 'parallel' ? 'New Parallel: its first agent (add the others with + in it)' : mode === 'branch' && branch ? `New branch, when ${describeWhen(branch)}: its first step` : `Add a step ${where}`;
    return `<div class="menu dg-menu" role="menu">
      <div class="muted small dg-menu-title">${esc(title)}</div>
      <input class="input sm" data-input="dg-query" value="${esc(v().query)}" placeholder="Search agents" aria-label="Search agents">
      <h4>Agents</h4>
      <div class="dg-menu-list">
        ${list
          .map((a) => {
            const why = misfit(a, d.steps) || (readOnly && !PARALLEL_OUTPUTS.includes(a.output) ? 'Only reviewers, readiness and audit agents run at once' : '');
            return `<button class="${agentColor(a.color)}" data-action="dg-insert" data-i="${i}" data-name="${esc(a.name)}" ${why ? `disabled title="${esc(why)}"` : `title="${esc(a.description)}"`}><span class="adot"></span><span class="grow"><b>${esc(a.name)}</b><span class="muted small">${esc(a.description)}${a.enabled ? '' : ' · turned off'}</span></span><span class="chip small">${esc(outputLabel(a.output))}</span></button>`;
          })
          .join('') || `<div class="muted small dg-menu-empty">${q ? 'No agent matches.' : 'Every agent is in this scenario already.'}</div>`}
      </div>
      <button class="dg-create" data-action="dg-create" data-i="${i}">${icon('plus')}Create agent…</button>
      ${mode === 'agent' && ctx.parallel === undefined && ctx.when ? `<h4>Flow</h4>${flow({ action: 'dg-approve-add', ic: 'user', label: 'You approve', hint: 'The task waits for you here, when this arm runs', why: approveWhy(d, ctx) })}` : ''}
      ${mode === 'agent' && ctx.parallel === undefined && !ctx.when ? `<h4>Flow</h4>
      ${flow({ action: 'dg-mode-parallel', ic: 'activity', label: 'Parallel', hint: 'Start several read-only agents together', why: '' })}
      ${flow({ action: 'dg-mode-branch', ic: 'branch', label: 'Branch', hint: 'Steps that run only when an earlier result holds', why: ctx.loop ? 'A Loop holds no branch' : branch ? '' : 'Needs a step before it that reports a result: a review, readiness, audit or checks' })}
      ${flow({ action: 'dg-loop-on', ic: 'refresh', label: 'Loop', hint: 'Choose which steps run again, and how many rounds', why: canLoop ? '' : d.steps.some((st) => st.loop) ? 'This scenario has its Loop' : 'Needs an agent that changes code and a reviewer after it' })}
      ${flow({ action: 'dg-approve-add', ic: 'user', label: 'You approve', hint: 'The task waits for you here', why: approveWhy(d, ctx) })}` : ''}
    </div>`;
  }

  const WIRE = '<div class="dg-wire"></div>';
  const nodeText = (name: string, sub: string) => `<span class="dg-text"><b>${esc(name)}</b><span class="dg-node-sub">${esc(sub)}</span></span>`;

  function stepHtml(st: ScenarioStep, i: number) {
    const a = agentOf(st.name);
    const sel = v().sel;
    const on = sel.kind === 'step' && sel.i === i;
    if (!a) {
      return `<div class="dg-node dg-step bad ${on ? 'selected' : ''}" data-action="dg-select" data-i="${i}" tabindex="0" draggable="true">${icon('alert')}${nodeText(st.name, 'no such agent')}</div>`;
    }
    const scope = stageOf(st.name)?.scope;
    const where = a.output === 'code' || a.output === 'tests' ? (SCOPE_TEXT[scope ?? ''] ?? outputLabel(a.output)) : a.output === 'verdict' ? 'the diff' : outputLabel(a.output);
    const own = [st.model, st.effort].filter(Boolean).join(', ');
    const bad = st.parallel !== undefined && !PARALLEL_OUTPUTS.includes(a.output);
    const note = (st.instructions || '').trim();
    const sub = !a.enabled ? 'turned off' : bad ? 'cannot run at once' : own ? `${where} · ${own}` : where;
    const about = [`${st.name}: ${outputLabel(a.output)}`, [st.model || a.model, st.effort || a.effort || ''].filter(Boolean).join(', '), a.enabled ? '' : 'Turned off in Agents: a task skips it.', note].filter(Boolean).join('\n');
    return `<div class="dg-node dg-step ${agentColor(a.color)} ${on ? 'selected' : ''} ${a.enabled ? '' : 'off'} ${bad ? 'bad' : ''}" data-action="dg-select" data-i="${i}" tabindex="0" draggable="true" aria-label="Step ${i + 1}: ${esc(st.name)}" title="${esc(about)}">${agentAv(a)}${nodeText(st.name, sub)}${note ? icon(st.instructionsFile ? 'file' : 'text', 'dg-note') : ''}</div>`;
  }

  const approveSelected = (i: number) => { const s = v().sel; return s.kind === 'approve' && s.i === i; };
  const approveHtml = (st: ScenarioStep, i: number) =>
    st.approve
      ? `${WIRE}<div class="dg-node dg-approve ${approveSelected(i) ? 'selected' : ''}" data-action="dg-approve" data-i="${i}" tabindex="0" title="The task waits for you here">${icon('hand')}${nodeText('You approve', st.approve.text || `after ${st.name}`)}</div>`
      : '';
  const approvalHtml = (st: ScenarioStep) => (stageOf(st.name)?.approval ? `${WIRE}<div class="dg-node dg-derived" title="Made from the step's output: a plan waits for you before anything changes">${icon('hand')}${nodeText('You approve', 'the plan')}</div>` : '');
  const blockSelected = (type: string, i: number) => { const s = v().sel; return s.kind === 'block' && s.type === type && s.i === i; };

  /** Steps `from..to` with arrows between them (and after the last when `tail`), every arrow in `base`'s blocks. */
  function chainHtml(d: DiagramDraft, from: number, to: number, base: Omit<EdgeCtx, 'at'>, { inLoop = false, tail = false }: { inLoop?: boolean; tail?: boolean } = {}): string {
    let html = '';
    for (let i = from; i < to; ) {
      const j = Math.min(blockEnd(d.steps, i, inLoop), to);
      html += itemHtml({ d, i, j, base, inLoop });
      if (j < to || tail) html += edgeHtml({ at: j, ...base }, d, { end: j === to });
      i = j;
    }
    return html;
  }

  const blockHead = ({ kind, i, ic, text }: BlockHeadArgs) => `<div class="dg-block-head" data-action="dg-block" data-kind="${kind}" data-i="${i}" role="button" tabindex="0">${icon(ic)}<span>${esc(text)}</span></div>`;

  /** One item of a chain: a step, a Parallel, a Branch or a Loop over steps `i..j`. */
  function itemHtml({ d, i, j, base, inLoop }: ItemHtmlArgs): string {
    const st = d.steps[i]!;
    if (st.loop && !inLoop) {
      const rounds = st.loop.rounds ?? v().c!.config.limits.reviewRounds;
      return `<div class="dg-loop dg-own ${blockSelected('loop', i) ? 'selected' : ''}">
        ${blockHead({ kind: 'loop', i, ic: 'refresh', text: `Loop: ${loopLimits(st.loop)}, ${plural(rounds, 'round')} at most` })}
        <div class="dg-chain">${chainHtml(d, i, j, { ...base, loop: st.loop }, { inLoop: true, tail: true })}</div>
      </div>${approveHtml(d.steps[j - 1]!, j - 1)}`;
    }
    if (st.when) {
      const yes = d.steps.slice(i, j).map((x, k) => [x, i + k] as const).filter(([x]) => !x.when!.else);
      const no = d.steps.slice(i, j).map((x, k) => [x, i + k] as const).filter(([x]) => x.when!.else);
      const when = { on: st.when.on, if: st.when.if };
      const loop = base.loop ? { loop: base.loop } : {};
      const arm = ({ list, w, at }: ArmArgs) =>
        `<div class="dg-chain">${list.map(([x, k], n) => stepHtml(x, k) + approveHtml(x, k) + (n < list.length - 1 ? edgeHtml({ at: k + 1, when: w, ...loop }, d) : '')).join('')}${edgeHtml({ at, when: w, ...loop }, d, { end: true })}${list.length ? '' : '<span class="dg-nothing">goes on</span>'}</div>`;
      const yesEnd = yes.length ? yes[yes.length - 1]![1] + 1 : no.length ? no[0]![1] : i;
      return `<div class="dg-branch ${blockSelected('branch', i) ? 'selected' : ''}">
        ${blockHead({ kind: 'branch', i, ic: 'branch', text: `Branch: ${describeWhen(when)}?` })}
        <div class="dg-arm"><span class="dg-arm-name">yes</span>${arm({ list: yes, w: when, at: yesEnd })}</div>
        <div class="dg-arm"><span class="dg-arm-name">no</span>${arm({ list: no, w: { ...when, else: true }, at: j })}</div>
      </div>`;
    }
    if (st.parallel !== undefined) {
      const ctx = { ...base, parallel: st.parallel };
      return `<div class="dg-parallel ${blockSelected('parallel', i) ? 'selected' : ''}">
        ${blockHead({ kind: 'parallel', i, ic: 'activity', text: j - i > 1 ? 'Parallel' : 'Parallel: add another beside it' })}
        <div class="dg-lanes">${d.steps.slice(i, j).map((x, k) => stepHtml(x, i + k)).join('')}${edgeHtml({ at: j, ...ctx }, d, { end: true })}</div>
      </div>${base.loop ? '' : approveHtml(d.steps[j - 1]!, j - 1)}`;
    }
    return stepHtml(st, i) + approvalHtml(st) + (inLoop ? '' : approveHtml(st, i));
  }

  const derived = (ic: string, name: string, sub: string) => `<div class="dg-node dg-derived">${icon(ic)}${nodeText(name, sub)}</div>`;

  function flowHtml(d: DiagramDraft) {
    edges = [];
    const p = v().preview;
    const kind = kindOf(d.steps);
    const start = `<div class="dg-node dg-start ${v().sel.kind === 'start' ? 'selected' : ''}" data-action="dg-start" tabindex="0">${icon('inbox')}${nodeText('Ticket', 'Jira or words')}</div>`;
    const finish = kind && REPORTS.includes(kind) ? derived('checklist', 'Report', kind) : [derived('commit', 'Commit', 'per repo'), derived('hand', 'You confirm', 'the push'), derived('pr', 'Draft PRs', 'linked')].join(WIRE);
    if (!d.steps.length) {
      const first = edges.push({ at: 0 }) - 1;
      const open = v().adding === first;
      return `${start}${WIRE}<div class="dg-first">
          <b>Add the first step</b>
          <span class="muted small">A scenario is written to config.yaml with its first step.</span>
          <div class="row"><span class="menu-wrap dg-add-wrap ${open ? 'open' : ''}"><button class="btn sm" data-action="dg-add" data-i="${first}">${icon('users')}Pick an agent</button>${open ? addMenuHtml({ i: first, ctx: { at: 0 }, d, where: 'after the ticket' }) : ''}</span><button class="btn ghost sm" data-action="dg-create" data-i="${first}">${icon('plus')}Create agent</button></div>
        </div>`;
    }
    // The loop outputs make, where the scenario has none of its own: a frame over the top-level items it spans.
    const loop = p && p.pipeline.reviewLoop && !p.pipeline.reviewLoop.explicit ? p.pipeline.reviewLoop : null;
    const stages = p ? p.pipeline.stages : [];
    const loopFrom = loop ? d.steps.findIndex((st) => st.name === stages[loop.restartAt]?.agent) : -1;
    const loopTo = loop ? d.steps.findIndex((st) => st.name === stages[loop.end]?.agent) : -1;
    let html = start + edgeHtml({ at: 0 }, d);
    let frame: string | null = null;
    for (let i = 0; i < d.steps.length; ) {
      const j = blockEnd(d.steps, i, false);
      if (loop && i === loopFrom) frame = `<div class="dg-loop" title="Made from the steps' outputs: code is reviewed, and changes requested send it back">
          <div class="dg-block-head">${icon('refresh')}<span>Repeat until the review passes, ${plural(loop.maxRounds, 'round')} at most</span></div><div class="dg-chain">`;
      const item = itemHtml({ d, i, j, base: {}, inLoop: false });
      if (frame !== null) {
        if (loopTo >= i && loopTo < j) {
          html += `${frame}${item}</div></div>${edgeHtml({ at: j }, d)}`;
          frame = null;
        } else frame += item + edgeHtml({ at: j }, d);
      } else html += item + edgeHtml({ at: j }, d);
      i = j;
    }
    if (frame !== null) html += `${frame}</div></div>`;
    return html + finish;
  }

  return { flowHtml, edgeCtx, finishEdge };
})();
