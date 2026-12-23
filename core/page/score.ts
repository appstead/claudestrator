// A task's way as the task screen draws it, left to right: columns of what runs one after the other, a lane per repo
// where one agent works in several. Apart from the page, so it is tested on its own. Exposes window.scoreOf(args).
(function () {
  /** What a column is called, by what its agent produces. */
  const HEADS: Record<string, string> = { plan: 'Plan', code: 'Build', tests: 'Test', verdict: 'Review', readiness: 'Check', audit: 'Audit' };
  const UPCOMING = new Set(['next', 'pending', 'skipped']);
  const OVER = new Set(['done', 'skipped']);

  const isOver = (c: ScoreCol) => c.nodes.every((n) => OVER.has(n.step.status));
  const roundOf = (s: StepItem) => s.round ?? 1;

  /**
   * The columns of a task's steps. A fix round and a retry take the place of the run before them (kept in the node's
   * `past`), so the row does not grow with the rounds; `round` and the columns' `loop` say which one it is in.
   */
  function columnsOf({ steps, stages, reviewLoop, auto, answers }: Omit<ScoreArgs, 'fits'>): ScoreCol[] {
    const cols: ScoreCol[] = [];
    /** The column of the last step that ran: a question waits after it. */
    let reached = -1;
    const seen = (agent: string | undefined, repo: string | undefined) => cols.filter((c) => c.nodes.some((n) => n.step.agent === agent && n.step.repo === repo));
    const stageOf = (agent: string | undefined): number => {
      const mine = stages.flatMap((st, i) => (st.agent === agent ? [i] : []));
      const taken = new Set(cols.flatMap((c) => c.stages));
      return mine.find((i) => !taken.has(i)) ?? mine[mine.length - 1] ?? -1;
    };

    /** The node this step runs again, if it is a later round or another try of one. */
    const before = (s: StepItem): ScoreNode | undefined => {
      const mine = cols.flatMap((c) => c.nodes).filter((n) => n.step.agent === s.agent && n.step.repo === s.repo);
      const earlier = mine.find((n) => roundOf(n.step) < roundOf(s));
      if (earlier) return earlier;
      const last = mine[mine.length - 1];
      if (!last) return undefined;
      // The same agent twice in one round is another stage of the scenario while it has one, else a new try.
      return OVER.has(last.step.status) && stages.filter((st) => st.agent === s.agent).length > seen(s.agent, s.repo).length ? undefined : last;
    };

    const colOf = (n: ScoreNode) => cols.findIndex((c) => c.nodes.includes(n));

    for (const s of steps) {
      // A commit that is only to come, or went well, is not worth a card.
      if (s.id === 'commit' && (s.status === 'pending' || s.status === 'done')) continue;
      if (s.kind !== 'agent') {
        const col: ScoreCol = { head: s.kind === 'intake' ? 'Ticket' : s.kind === 'human' ? 'You' : s.id === 'publish' ? 'Done' : 'Commit', nodes: [{ step: s, past: [] }], stages: [], loop: false };
        if (s.kind === 'human' && s.id !== 'confirm-push') cols.splice(reached + 1, 0, col);
        else cols.push(col);
        if (s.kind === 'intake') reached = 0;
        continue;
      }
      const again = before(s);
      if (again) {
        // What failed or stopped shows so until it runs again.
        if (UPCOMING.has(s.status) && roundOf(s) === roundOf(again.step) && !OVER.has(again.step.status)) continue;
        again.past.push(again.step);
        again.step = s;
        if (!UPCOMING.has(s.status)) reached = colOf(again);
        continue;
      }
      const lanes = [...cols].reverse().find((c) => c.stages.length > 0);
      const node: ScoreNode = { step: s, past: [] };
      const sameAgent = lanes && s.repo !== undefined && lanes.nodes.every((n) => n.step.agent === s.agent && n.step.repo !== undefined && n.step.repo !== s.repo);
      const at = stageOf(s.agent);
      const group = stages[at]?.group;
      const beside = lanes && group !== undefined && lanes.stages.some((i) => stages[i]?.group === group);
      if (lanes && (sameAgent || beside)) {
        lanes.nodes.push(node);
        if (beside && !lanes.stages.includes(at)) lanes.stages.push(at);
        if (!UPCOMING.has(s.status)) reached = cols.indexOf(lanes);
        continue;
      }
      cols.push({ head: HEADS[stages[at]?.output ?? ''] ?? 'Step', nodes: [node], stages: [at], loop: false });
      if (!UPCOMING.has(s.status)) reached = cols.length - 1;
    }

    // Your approvals: the steps list one only while it waits.
    for (let i = cols.length - 1; i >= 0; i--) {
      const c = cols[i]!;
      const st = c.stages.map((x) => stages[x]).find((x) => x && ((x.approval && !auto) || x.approve));
      if (!st || cols[i + 1]?.nodes[0]!.step.kind === 'human' || c.nodes.every((n) => n.step.status === 'skipped')) continue;
      const id = st.approval ? 'approve-plan' : 'approve-step';
      const at = isOver(c) ? [...answers].reverse().find((a) => a.id === id)?.at : undefined;
      cols.splice(i + 1, 0, { head: 'You', nodes: [{ step: { kind: 'human', id, status: at ? 'done' : 'pending', ...(at && { endedAt: at }) }, past: [] }], stages: [], loop: false });
    }

    for (const c of cols) {
      if (c.nodes.length > 1) c.head += c.nodes.every((n) => n.step.agent === c.nodes[0]!.step.agent) ? ', a lane per repo' : ', side by side';
    }
    const round = Math.max(1, ...steps.map(roundOf));
    if (round > 1 && reviewLoop) {
      const inLoop = (c: ScoreCol) => c.stages.some((i) => i >= reviewLoop.restartAt && i <= reviewLoop.end);
      const first = cols.findIndex(inLoop);
      const last = cols.length - 1 - [...cols].reverse().findIndex(inLoop);
      if (first !== -1) for (let i = first; i <= last; i++) cols[i]!.loop = true;
    }
    return cols;
  }

  /**
   * The way with no more cards than `fits` in a row: what is over goes into one card at its start (`before`), and if that
   * is not enough, what is far ahead into one near its end (`ahead`).
   */
  function scoreOf({ fits, ...args }: ScoreArgs): Score {
    const cols = columnsOf(args);
    const round = Math.max(1, ...args.steps.map(roundOf));
    const whole: Score = { before: [], cols, ahead: [], round };
    if (cols.length <= fits) return whole;
    const loop = cols.findIndex((c) => c.loop);
    const open = cols.findIndex((c) => !isOver(c));
    // The last finished column stays, for what led to the one that runs; a fix round's frame is never cut.
    const over = Math.min((open === -1 ? cols.length : open) - 1, loop === -1 ? cols.length : loop);
    const n = Math.min(over, cols.length - fits + 1);
    const cut = n >= 2 ? n : 0;
    const rest = cols.slice(cut);
    const room = fits - (cut ? 1 : 0);
    if (rest.length <= room) return { ...whole, before: cols.slice(0, cut), cols: rest };
    let from = rest.length - 1;
    while (from > room - 2 && !rest[from - 1]!.loop && rest[from - 1]!.nodes.every((x) => x.step.status === 'pending')) from--;
    const ahead = rest.slice(from, -1);
    if (ahead.length < 2) return { ...whole, before: cols.slice(0, cut), cols: rest };
    return { ...whole, before: cols.slice(0, cut), cols: [...rest.slice(0, from), rest[rest.length - 1]!], ahead };
  }

  window.scoreOf = scoreOf;
})();
