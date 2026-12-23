// Checks the palettes of style.css: every text colour on every ground it stands on, 4.5:1 or more. Exits 1 when one is not.
import fs from 'node:fs';
import path from 'node:path';

const css = fs.readFileSync(path.join(import.meta.dirname, 'style.css'), 'utf8');
const tokens = (block) => Object.fromEntries([...css.match(block)[1].matchAll(/--([\w-]+):([^;]+);/g)].map((m) => [m[1], m[2]]));
const dark = tokens(/:root\{([\s\S]*?)\n\}/);
const light = { ...dark, ...tokens(/\.light\{([\s\S]*?)\n\}/) };

/** [r, g, b, alpha] of a #rrggbb or rgba() colour. */
const parse = (c) => (c.startsWith('#') ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(1) : c.match(/[\d.]+/g).map(Number));
const over = (front, back) => front.slice(0, 3).map((v, i) => v * front[3] + back[i] * (1 - front[3]));
const luminance = (c) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

let failed = 0;
for (const [theme, t] of Object.entries({ dark, light })) {
  /** Text `fg` on `bg`; a see-through `bg` lies on `under`. */
  const check = (fg, bg, under) => {
    const ground = under ? over(parse(t[bg]), parse(t[under])) : parse(t[bg]).slice(0, 3);
    const ratio = contrast(over(parse(t[fg]), ground), ground);
    if (ratio >= 4.5) return;
    failed++;
    console.log(`${theme}: ${fg} on ${bg}${under ? ` over ${under}` : ''} is ${ratio.toFixed(2)}`);
  };
  const states = ['you', 'run', 'ok', 'warn', 'err'];
  for (const bg of ['bg', 'sheet', 'card', 'card2']) for (const fg of ['text', 'text2', 'text3', ...states]) check(fg, bg);
  for (const s of states) for (const under of ['sheet', 'card']) check(s, `${s}-t`, under);
  check('you-on', 'you');
  check('pri-on', 'pri');
  check('text2', 'you-t', 'sheet');
  for (const a of ['planner', 'developer', 'tester', 'reviewer', 'auditor', 'verifier']) check('a-on', `a-${a}`);
}
console.log(failed ? `${failed} under 4.5:1` : 'every pair is 4.5:1 or more');
process.exitCode = failed ? 1 : 0;
