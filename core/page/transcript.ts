// What an agent did, as its card on the task screen lists it: its words, a line per tool call with what came of it, its
// checks. Text in, HTML out. Exposes window.transcripts.
(function () {
  const { icon, esc, md, money, dur } = window.CS;

  type ToolUse = Extract<TranscriptItem, { type: 'tool_use' }>;
  type ToolResult = Extract<TranscriptItem, { type: 'tool_result' }>;

  interface ItemContext {
    /** The tool results of a transcript, to show each under its call. */
    results: Map<string, ToolResult>;
    called: Set<string>;
    /** The folder the agent works in: its files are named from there. */
    cwd: string | undefined;
  }

  interface SideArgs {
    text: unknown;
    cls: string;
    mark: string;
  }

  interface ToolLine {
    ic: string;
    /** What it is called when hovered. */
    title: string;
    detail: string;
  }

  /** A field of untyped JSON, such as the input of a tool call. */
  const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

  const base = (p: unknown) => String(p || '').split('/').pop();
  const lines = (v: unknown): string[] => (v ? String(v).split('\n') : []);

  function pathLink(p: unknown, cwd: string | undefined): string {
    const file = String(p || '');
    if (!file) return '';
    const shown = cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file.startsWith('/') ? file.split('/').slice(-3).join('/') : file;
    return `<a class="path" data-action="open-path" data-path="${esc(file)}" title="${esc(file)}">${esc(shown)}</a>`;
  }

  function toolLine({ name, input }: ToolUse, cwd: string | undefined): ToolLine {
    switch (name) {
      case 'Read':
        return { ic: 'file', title: 'Read', detail: pathLink(field(input, 'file_path'), cwd) };
      case 'Edit':
      case 'MultiEdit':
        return { ic: 'edit', title: 'Edited', detail: pathLink(field(input, 'file_path'), cwd) };
      case 'Write':
        return { ic: 'edit', title: 'Wrote', detail: pathLink(field(input, 'file_path'), cwd) };
      case 'NotebookEdit':
        return { ic: 'edit', title: 'Edited a notebook', detail: pathLink(field(input, 'notebook_path'), cwd) };
      case 'Bash':
        return { ic: 'terminal', title: String(field(input, 'description') || 'Ran'), detail: `<code class="cmd">${esc(lines(field(input, 'command'))[0]?.slice(0, 200) ?? '')}</code>` };
      case 'Grep':
        return { ic: 'search', title: 'Searched', detail: `<code>${esc(field(input, 'pattern') || '')}</code>${field(input, 'path') ? ` <span class="muted">in ${esc(base(field(input, 'path')))}</span>` : ''}` };
      case 'Glob':
        return { ic: 'search', title: 'Looked for files', detail: `<code>${esc(field(input, 'pattern') || '')}</code>` };
      case 'WebFetch':
        return { ic: 'link', title: 'Read a page', detail: `<span class="muted">${esc(field(input, 'url') || '')}</span>` };
      case 'WebSearch':
        return { ic: 'search', title: 'Searched the web', detail: esc(field(input, 'query') || '') };
      case 'Task':
      case 'Agent':
        return { ic: 'bot', title: 'Subagent', detail: esc(field(input, 'description') || 'Subagent') };
      case 'TodoWrite':
        return { ic: 'list', title: 'Updated its to-do list', detail: 'To-do list' };
      case 'StructuredOutput':
        return { ic: 'check', title: "Handed over its report's data", detail: 'Report' };
      default:
        return { ic: 'zap', title: name, detail: esc(name) };
    }
  }

  /** How many lines an edit adds and takes away: those outside what both texts start and end with. */
  function changed(before: unknown, after: unknown): [number, number] {
    const [a, b] = [lines(before), lines(after)];
    const shorter = Math.min(a.length, b.length);
    let head = 0;
    while (head < shorter && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < shorter - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    return [b.length - head - tail, a.length - head - tail];
  }

  const counts = ([plus, minus]: [number, number]) => `<span class="add">+${plus}</span> <span class="del">−${minus}</span>`;

  /** What came of a tool call, at the end of its line. */
  function toolState({ name, input }: ToolUse, result: ToolResult | undefined): string {
    if (!result) return '<span class="spinner xs"></span>';
    if (result.isError) return `<span class="del">${name === 'Bash' ? 'failed' : 'refused'}</span>`;
    switch (name) {
      case 'Edit':
        return counts(changed(field(input, 'old_string'), field(input, 'new_string')));
      case 'MultiEdit':
        return counts(list(field(input, 'edits')).map((e) => changed(field(e, 'old_string'), field(e, 'new_string'))).reduce<[number, number]>((n, x) => [n[0] + x[0], n[1] + x[1]], [0, 0]));
      case 'Write':
        return counts([lines(field(input, 'content')).length, 0]);
      case 'Bash':
        return '<span class="add">passed</span>';
      case 'Grep':
      case 'Glob': {
        const said = result.text.match(/^Found (\d+)/);
        return `${said ? said[1] : /^No (files|matches) found/.test(result.text) ? 0 : lines(result.text.trim()).length} found`;
      }
      default:
        return '';
    }
  }

  function toolBody(name: string, input: unknown) {
    if (name === 'Edit') return diffHtml(field(input, 'old_string'), field(input, 'new_string'));
    if (name === 'MultiEdit') return list(field(input, 'edits')).map((e) => diffHtml(field(e, 'old_string'), field(e, 'new_string'))).join('');
    if (name === 'Write') {
      const text = String(field(input, 'content') || '').split('\n');
      return `<pre class="code-pre">${esc(text.slice(0, SHOWN_LINES).join('\n'))}${text.length > SHOWN_LINES ? '\n…' : ''}</pre>`;
    }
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
  const SHOWN_LINES = 60;
  function diffHtml(a: unknown, b: unknown) {
    const side = ({ text, cls, mark }: SideArgs) => {
      const all = String(text || '').split('\n');
      const shown = all.slice(0, SHOWN_LINES).map((l) => `<div class="dl ${cls}">${mark} ${esc(l)}</div>`).join('');
      return all.length > SHOWN_LINES ? `${shown}<div class="dl muted">… ${all.length - SHOWN_LINES} more lines</div>` : shown;
    };
    return `<div class="diff">${side({ text: a, cls: 'del', mark: '-' })}${side({ text: b, cls: 'add', mark: '+' })}</div>`;
  }

  const resultHtml = (r: ToolResult) => `<pre class="code-pre ${r.isError ? 'error' : 'muted'}">${esc(r.text.slice(0, 4000))}</pre>`;

  function toolHtml(item: ToolUse, { results, cwd }: ItemContext) {
    const result = results.get(item.id);
    const s = toolLine(item, cwd);
    return `<div class="tool ${item.name === 'TodoWrite' ? 'open' : ''} t-${!result ? 'pending' : result.isError ? 'error' : 'ok'}" data-tool="${esc(item.id)}">
      <div class="tool-head" data-action="toggle-tool" title="${esc(s.title)}">
        <button class="tool-ic" data-action="toggle-tool" aria-label="${esc(s.title)}: show what it did">${icon(s.ic)}</button><span class="tool-detail">${s.detail}</span><span class="tool-state">${toolState(item, result)}</span>
      </div>
      <div class="tool-body">${toolBody(item.name, item.input)}<div class="tool-result">${result ? resultHtml(result) : ''}</div></div>
    </div>`;
  }

  function itemHtml(item: TranscriptItem, ctx: ItemContext) {
    switch (item.type) {
      case 'prompt':
        return `<details class="t-prompt"><summary>${icon('send')}Instructions Claudestrator sent to the agent</summary><pre class="code-pre">${esc(item.text)}</pre></details>`;
      case 'text':
        return `<div class="bubble agent"><div class="markdown">${md(item.text)}</div></div>`;
      case 'tool_use':
        return toolHtml(item, ctx);
      case 'tool_result':
        return ctx.called.has(item.id) ? '' : `<div class="tool t-${item.isError ? 'error' : 'ok'} open"><div class="tool-body">${resultHtml(item)}</div></div>`;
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

  /** A transcript as it was read, and the calls in it that still wait for their result. */
  function itemsHtml(items: TranscriptItem[], cwd: string | undefined): { html: string; open: Map<string, ToolUse> } {
    const ctx: ItemContext = { results: new Map(), called: new Set(), cwd };
    const open = new Map<string, ToolUse>();
    for (const i of items) {
      if (i.type === 'tool_result') {
        ctx.results.set(i.id, i);
        open.delete(i.id);
      } else if (i.type === 'tool_use') {
        ctx.called.add(i.id);
        open.set(i.id, i);
      }
    }
    return { html: items.map((i) => itemHtml(i, ctx)).join(''), open };
  }

  window.transcripts = {
    itemsHtml,
    /** One more item, under what is shown already. */
    nextHtml: (item, cwd) => itemHtml(item, { results: new Map(), called: new Set(), cwd }),
    stateHtml: toolState,
    resultHtml,
  };
})();
