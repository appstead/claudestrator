// Lines two texts have in common, and what changed between them: config.ts keeps a file's own formatting with it, a
// config snapshot shows its changes with it.

/** The most pairs of lines `commonLines` compares (a table of this many cells): files of a few thousand lines. */
const MAX_LINE_PAIRS = 1_000_000;

/** Equal lines of `a` and `b` as index pairs, in order (their longest common subsequence); null for files too long. */
function commonLines(a: readonly string[], b: readonly string[]): [number, number][] | null {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n * m > MAX_LINE_PAIRS) return null;
  // lcs[i * w + j]: how many lines the middles of a and b have in common from a[head + i] and b[head + j] on.
  const w = m + 1;
  const lcs = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = a[head + i] === b[head + j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
  }
  const pairs: [number, number][] = [];
  for (let k = 0; k < head; k++) pairs.push([k, k]);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[head + i] === b[head + j]) pairs.push([head + i++, head + j++]);
    else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) i++;
    else j++;
  }
  for (let k = 0; k < tail; k++) pairs.push([a.length - tail + k, b.length - tail + k]);
  return pairs;
}

/** A line of a diff: removed, added, the same (around a change), or a run of unchanged lines left out. */
interface DiffLine {
  kind: 'del' | 'add' | 'same' | 'gap';
  text: string;
}

interface LineDiffArgs {
  before: string;
  after: string;
  context?: number | undefined;
}

/**
 * What changed from `before` to `after`, line by line, with `context` unchanged lines around each change and the rest
 * left out. Files too long to compare come back as all of one removed and all of the other added.
 */
function lineDiff({ before, after, context = 3 }: LineDiffArgs): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const pairs = commonLines(a, b) ?? [];
  const all: DiffLine[] = [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [a.length, b.length] as [number, number]]) {
    while (i < pi) all.push({ kind: 'del', text: a[i++]! });
    while (j < pj) all.push({ kind: 'add', text: b[j++]! });
    if (pi < a.length) all.push({ kind: 'same', text: a[pi]! });
    i = pi + 1;
    j = pj + 1;
  }
  const near = all.map(() => false);
  all.forEach((l, k) => {
    if (l.kind === 'same') return;
    for (let d = Math.max(0, k - context); d <= Math.min(all.length - 1, k + context); d++) near[d] = true;
  });
  const out: DiffLine[] = [];
  let left = 0;
  all.forEach((l, k) => {
    if (near[k]) {
      if (left) out.push({ kind: 'gap', text: `${left} unchanged line${left === 1 ? '' : 's'}` });
      left = 0;
      out.push(l);
    } else left++;
  });
  if (left && out.length) out.push({ kind: 'gap', text: `${left} unchanged line${left === 1 ? '' : 's'}` });
  return out;
}

export type { DiffLine };
export { commonLines, lineDiff };
