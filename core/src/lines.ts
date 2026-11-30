// Lines two texts have in common: config.ts keeps a file's own formatting with them.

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

export { commonLines };
