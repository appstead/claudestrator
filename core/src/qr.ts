// A QR code of a short link, as the path of an SVG: the page shows the phone's pairing link with it. One size only,
// version 4 (33×33 modules) with error correction M: a link of up to 62 bytes, which every t.me pairing link is.
const SIZE = 33;
/** Codewords of version 4-M: two blocks of 32 data codewords, each with 18 of error correction. */
const BLOCKS = 2;
const DATA_PER_BLOCK = 32;
const EC_PER_BLOCK = 18;
const DATA = BLOCKS * DATA_PER_BLOCK;
/** The mode (4 bits) and the length (8) leave this for the text. */
const MAX_BYTES = DATA - 2;
/** Format bits: error correction M (00) with mask 0 (000), as ISO/IEC 18004 encodes them. */
const FORMAT = 0b101010000010010;

const EXP = new Uint8Array(255);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x = x & 0x80 ? (x << 1) ^ 0x11d : x << 1;
}
const mul = (a: number, b: number): number => (a && b ? EXP[(LOG[a]! + LOG[b]!) % 255]! : 0);

/** The generator polynomial of `n` error correction codewords, without its leading 1. */
function generator(n: number): number[] {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = [...g, 0];
    g.forEach((c, j) => (next[j + 1]! ^= mul(c, EXP[i]!)));
    g = next;
  }
  return g.slice(1);
}

function errorCorrection(data: readonly number[]): number[] {
  const gen = generator(EC_PER_BLOCK);
  const rest = new Array<number>(EC_PER_BLOCK).fill(0);
  for (const d of data) {
    const lead = d ^ rest.shift()!;
    rest.push(0);
    gen.forEach((c, i) => (rest[i]! ^= mul(c, lead)));
  }
  return rest;
}

/** The codewords in the order they are drawn: the blocks' data interleaved, then their error correction. */
function codewords(text: string): number[] {
  const bytes = [...Buffer.from(text, 'utf8')];
  if (bytes.length > MAX_BYTES) throw new Error(`a QR code here holds ${MAX_BYTES} bytes, not ${bytes.length}`);
  // Byte mode (0100), the length, the text and the terminator, a nibble off the byte grid.
  const nibbles = [4, bytes.length >> 4, bytes.length & 15, ...bytes.flatMap((b) => [b >> 4, b & 15]), 0];
  const data: number[] = [];
  for (let i = 0; i < nibbles.length; i += 2) data.push((nibbles[i]! << 4) | nibbles[i + 1]!);
  for (let i = 0; data.length < DATA; i++) data.push(i % 2 ? 0x11 : 0xec);
  const blocks = Array.from({ length: BLOCKS }, (_, i) => data.slice(i * DATA_PER_BLOCK, (i + 1) * DATA_PER_BLOCK));
  const interleaved = (list: readonly (readonly number[])[]): number[] => list[0]!.flatMap((_, i) => list.map((b) => b[i]!));
  return [...interleaved(blocks), ...interleaved(blocks.map(errorCorrection))];
}

/** The modules of the code, row by row: true is dark. */
export function qrModules(text: string): boolean[][] {
  const dark: (boolean | null)[][] = Array.from({ length: SIZE }, () => new Array<boolean | null>(SIZE).fill(null));
  const set = (row: number, col: number, on: boolean): void => {
    if (row >= 0 && col >= 0 && row < SIZE && col < SIZE) dark[row]![col] = on;
  };
  // The three finders with their light border, and the one alignment pattern.
  for (const [r, c] of [[0, 0], [0, SIZE - 7], [SIZE - 7, 0]] as const) {
    for (let i = -1; i <= 7; i++) for (let j = -1; j <= 7; j++) {
      const ring = Math.max(Math.abs(i - 3), Math.abs(j - 3));
      set(r + i, c + j, ring !== 2 && ring !== 4);
    }
  }
  for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) set(26 + i, 26 + j, Math.max(Math.abs(i), Math.abs(j)) !== 1);
  for (let i = 8; i < SIZE - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // The format, twice; the module that is always dark.
  for (let i = 0; i < 15; i++) {
    const on = ((FORMAT >> i) & 1) === 1;
    if (i < 6) set(i, 8, on);
    else if (i < 8) set(i + 1, 8, on);
    else set(SIZE - 15 + i, 8, on);
    if (i < 8) set(8, SIZE - 1 - i, on);
    else if (i === 8) set(8, 7, on);
    else set(8, 14 - i, on);
  }
  set(SIZE - 8, 8, true);
  // The codewords, in columns two wide from the right, up and down by turns, past the timing column; mask 0 over them.
  const bits = codewords(text).flatMap((w) => Array.from({ length: 8 }, (_, i) => ((w >> (7 - i)) & 1) === 1));
  let next = 0;
  let up = true;
  for (let right = SIZE - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < SIZE; i++) {
      const row = up ? SIZE - 1 - i : i;
      for (const col of [right, right - 1]) if (dark[row]![col] === null) set(row, col, (bits[next++] ?? false) !== ((row + col) % 2 === 0));
    }
    up = !up;
  }
  return dark.map((row) => row.map(Boolean));
}

/** The code as an SVG's viewBox side and path, with the four light modules a scanner needs around it. */
export function qrPath(text: string): { side: number; path: string } {
  const quiet = 4;
  const path = qrModules(text)
    .flatMap((row, y) => row.map((on, x) => (on ? `M${x + quiet} ${y + quiet}h1v1h-1z` : '')))
    .join('');
  return { side: SIZE + quiet * 2, path };
}
