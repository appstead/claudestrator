// A plan as its question shows it: its summary, a card per repo with the steps in it, and the rest. Read from the
// Markdown the planner writes; apart from the page, so it is tested on its own. Exposes window.planParts(text, repos).
(function () {
  interface Section {
    title: string;
    lines: string[];
  }

  const nameOf = (title: string): string => title.replace(/[`*:]/g, '').trim().toLowerCase();

  /** `lines` cut at the headings of one level; what stands before the first has an empty title. Code blocks are left whole. */
  function sectionsOf(lines: readonly string[], level: string): Section[] {
    const out: Section[] = [{ title: '', lines: [] }];
    let fenced = false;
    for (const line of lines) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (!fenced && line.startsWith(`${level} `)) out.push({ title: line.slice(level.length + 1).trim(), lines: [] });
      else out[out.length - 1]!.lines.push(line);
    }
    return out;
  }

  /** A repo's section: what it says before its list, and each item of the list with what is nested in it. */
  function stepsOf(lines: readonly string[]): { intro: string; steps: string[]; after: string } {
    const intro: string[] = [];
    const steps: string[][] = [];
    const after: string[] = [];
    let fenced = false;
    for (const line of lines) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      const item = fenced ? null : line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
      const nested = /^\s+\S/.test(line);
      if (item) steps.push([...after.splice(0), item[1]!]);
      else if (!steps.length) intro.push(line);
      else if (after.length || (line.trim() && !nested && steps[steps.length - 1]!.at(-1) === '')) after.push(line);
      else steps[steps.length - 1]!.push(line);
    }
    const text = (x: string[]) => x.join('\n').trim();
    return { intro: text(intro), steps: steps.map((s) => text([s[0]!, ...s.slice(1).map((l) => l.replace(/^ {1,4}/, ''))])), after: text(after) };
  }

  /** The plan's parts, or null for one not written in the sections the planner is asked for: it is shown as it is. */
  function planParts(text: string, repos: readonly string[]): PlanParts | null {
    const sections = sectionsOf(text.replace(/\r\n?/g, '\n').split('\n'), '##');
    const summary = sections.find((s) => /^summary\b/i.test(s.title));
    const wanted = new Set(repos.map((r) => r.toLowerCase()));
    const changes = sections.find((s) => sectionsOf(s.lines, '###').some((r) => wanted.has(nameOf(r.title))));
    if (!summary || !changes) return null;
    const parts = sectionsOf(changes.lines, '###');
    const own = parts.filter((r) => wanted.has(nameOf(r.title)));
    if (own.length !== wanted.size) return null;
    const others = parts.filter((r) => !own.includes(r));
    // The plan's own title says what the task's does.
    const before = sections[0]!.lines.filter((l) => !l.startsWith('# ')).join('\n').trim();
    const whole = (s: Section, level: string) => `${s.title ? `${level} ${s.title}\n` : ''}${s.lines.join('\n')}`.trim();
    return {
      summary: summary.lines.join('\n').trim(),
      repos: own.map((r) => ({ name: repos.find((x) => x.toLowerCase() === nameOf(r.title))!, ...stepsOf(r.lines) })),
      rest: [before, ...others.map((r) => whole(r, '###')), ...sections.slice(1).filter((s) => s !== summary && s !== changes).map((s) => whole(s, '##'))].filter(Boolean).join('\n\n'),
    };
  }

  window.planParts = planParts;
})();
