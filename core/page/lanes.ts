// The agents' cards on the task screen, side by side: each with its transcript, read from the host once and followed as
// the agent writes. Exposes window.lanes.
(function () {
  const { call, esc, md, icon, $, $$, drawable, patch } = window.CS;
  const { transcripts } = window;

  interface Lane {
    key: string;
    cwd: string | undefined;
    /** What the transcript as loaded holds of the items pushed around its read. */
    edge: LoadedEdge | null;
    /** Whether the transcript is on its way; pushed items wait for it in `held`. */
    loading: boolean;
    held: TranscriptItem[];
    /** The calls shown that wait for their result, by id. */
    open: Map<string, Extract<TranscriptItem, { type: 'tool_use' }>>;
    timer: ReturnType<typeof setTimeout> | null;
  }

  let taskId = '';
  let lanes = new Map<string, Lane>();
  /** The message each step of the task is writing, followed from the screen's start, the step on screen or not. */
  let live = window.liveTexts();

  /** Items a followed transcript keeps on screen, as a loaded one: the oldest go, the file keeps them. */
  const MAX_ITEMS = 1500;

  const host = () => $('[data-region="lanes"]');
  const body = (lane: Lane): HTMLElement | null => $(`.lane[data-lane="${CSS.escape(lane.key)}"] .transcript`);

  function open(id: string): void {
    taskId = id;
    lanes = new Map();
    live = window.liveTexts();
  }

  /** The cards `specs` say, in their order: one that is there already keeps its transcript, one that is new reads it. */
  async function draw(specs: LaneSpec[]): Promise<void> {
    const el = host();
    if (!el) return;
    const shown = new Map($$<HTMLElement>('.lane', el).map((x) => [x.dataset.lane, x]));
    const loads: Promise<void>[] = [];
    specs.forEach((spec, i) => {
      let card = shown.get(spec.id);
      shown.delete(spec.id);
      if (!card) {
        card = document.createElement('section');
        card.className = 'lane';
        card.dataset.lane = spec.id;
        card.innerHTML = '<header class="lane-head"></header><div class="transcript"></div><footer class="lane-foot"></footer>';
      }
      if (el.children[i] !== card) el.insertBefore(card, el.children[i] ?? null);
      patch($('.lane-head', card)!, spec.head);
      patch($('.lane-foot', card)!, spec.foot);
      if (spec.key === undefined) patch($('.transcript', card)!, spec.empty);
      else if (!lanes.has(spec.key)) loads.push(load(spec.key, spec));
    });
    for (const [id, card] of shown) {
      card.remove();
      if (id !== undefined) lanes.delete(id);
    }
    el.dataset.lanes = String(specs.length);
    await Promise.all(loads);
  }

  async function load(key: string, { cwd, empty }: LaneSpec): Promise<void> {
    const lane: Lane = { key, cwd, edge: null, loading: true, held: [], open: new Map(), timer: null };
    lanes.set(key, lane);
    let items: TranscriptItem[];
    try {
      items = await call('transcript', { taskId, key });
    } catch (e) {
      // Not read: the next drawing of its card asks again.
      if (lanes.get(key) === lane) lanes.delete(key);
      throw e;
    } finally {
      // What was pushed meanwhile waited: it may be in the transcript too, and would otherwise show twice, or be wiped.
      lane.loading = false;
    }
    const el = body(lane);
    if (lanes.get(key) !== lane || !el) return;
    lane.edge = window.loadedEdge(items);
    const { html, open: waiting } = transcripts.itemsHtml(items, cwd);
    lane.open = waiting;
    el.innerHTML = items.length ? drawable(html) : empty;
    // The message its agent is writing, from its start (pieces are not in the transcript).
    if (live.writing(key) !== undefined) drawLive(lane, el, true);
    const held = lane.held;
    lane.held = [];
    for (const item of held) append(lane, item);
    scroll(el, true);
  }

  /** An item pushed for a step: on its card, when it has one (whether it does). */
  function take(key: string, item: TranscriptItem): boolean {
    live.take(key, item);
    const lane = lanes.get(key);
    if (!lane) return false;
    if (lane.loading) lane.held.push(item);
    else append(lane, item);
    return true;
  }

  function append(lane: Lane, item: TranscriptItem): void {
    const el = body(lane);
    // Written before the transcript was read (on its way while it loaded): it is on screen already.
    if (!el || (lane.edge && lane.edge.has(item))) return;
    $('.t-empty', el)?.remove();
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (item.type === 'text_delta' || item.type === 'thinking') return drawLive(lane, el, near);
    const row = item.type === 'tool_result' ? el.querySelector(`[data-tool="${CSS.escape(item.id)}"]`) : null;
    if (row && item.type === 'tool_result') {
      const use = lane.open.get(item.id);
      lane.open.delete(item.id);
      row.classList.remove('t-pending');
      row.classList.add(item.isError ? 't-error' : 't-ok');
      $('.tool-state', row)!.innerHTML = use ? transcripts.stateHtml(use, item) : '';
      $('.tool-result', row)!.innerHTML = drawable(transcripts.resultHtml(item));
    } else {
      if (item.type === 'tool_use') lane.open.set(item.id, item);
      el.insertAdjacentHTML('beforeend', drawable(transcripts.nextHtml(item, lane.cwd)));
      while (el.childElementCount > MAX_ITEMS) el.firstElementChild!.remove();
    }
    settleLive(lane, el);
    if (near) scroll(el);
  }

  /**
   * After another item, the bubble of a message being written moves below it; with none being written (the item ended
   * it, or ended the thinking that made the bubble) it goes. A "thinking…" bubble no longer stays above the tool calls
   * that follow it, for the next turn's text to stream into.
   */
  function settleLive(lane: Lane, el: HTMLElement): void {
    const bubble = $('.bubble.live', el);
    if (!bubble) return;
    if (live.writing(lane.key) !== undefined) {
      if (bubble !== el.lastElementChild) el.appendChild(bubble);
    } else bubble.remove();
  }

  /**
   * The bubble of the message the card's agent is writing: its text from the start, "thinking…" before its first words,
   * "writing…" when the page came in after it started (its whole text follows).
   */
  function drawLive(lane: Lane, el: HTMLElement, near: boolean): void {
    const bubble = $('.bubble.live', el);
    if (!bubble) el.insertAdjacentHTML('beforeend', `<div class="bubble agent live"><div class="markdown"></div><span class="caret"></span></div>`);
    else if (bubble !== el.lastElementChild) el.appendChild(bubble);
    if (lane.timer) return;
    // The whole message renders each time, so a long one renders less often: as much work per second at any length.
    lane.timer = setTimeout(
      () => {
        lane.timer = null;
        const l = $('.bubble.live .markdown', el);
        const text = live.writing(lane.key);
        if (l) l.innerHTML = text ? md(text) : `<span class="muted">${text === null ? 'writing…' : 'thinking…'}</span>`;
        if (near) scroll(el);
      },
      Math.min(1000, Math.max(80, (live.writing(lane.key) || '').length / 20))
    );
  }

  function scroll(el: HTMLElement, force = false): void {
    if (force || el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
  }

  window.lanes = { open, draw, take, waiting: (text) => `<div class="t-empty">${icon('clock')}${esc(text)}</div>` };
})();
