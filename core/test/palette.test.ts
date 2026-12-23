// The page's two palettes (page/app.css): every text colour reads on every ground it stands on, and the font the page
// is set in comes with the stylesheet.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const css = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.css'), 'utf8');

/** The `--cs-*` tokens a rule sets, by name. */
function tokens(selector: string): Record<string, string> {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at > 0, `${selector} is where the test looks for it`);
  return Object.fromEntries([...css.slice(at, css.indexOf('\n}', at)).matchAll(/--cs-([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!]));
}
const dark = tokens('body:not(.vscode-high-contrast, .cs-phone)');
const light = { ...dark, ...tokens('body.vscode-light:not(.cs-phone)') };

type Rgba = [number, number, number, number];
function parse(color: string): Rgba {
  if (color.startsWith('#')) return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)).concat(1) as Rgba;
  return (color.match(/[\d.]+/g) ?? []).map(Number) as Rgba;
}
const over = (front: Rgba, back: Rgba): Rgba => [0, 1, 2].map((i) => front[i]! * front[3] + back[i]! * (1 - front[3])).concat(1) as Rgba;
/** A status as a surface: the hue at `share` over what it lies on (app.css, `--cs-status-*-tint`). */
const tint = (hue: string, share: number, ground: string): Rgba => over([...parse(hue).slice(0, 3), share] as unknown as Rgba, parse(ground));
function luminance(c: Rgba): number {
  const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

for (const [name, t] of Object.entries({ dark, light })) {
  test(`palette, ${name}: text reads on what it stands on, 4.5:1 or more`, () => {
    const low: string[] = [];
    const check = (what: string, text: string, ground: Rgba) => {
      const ratio = contrast(over(parse(text), ground), ground);
      if (ratio < 4.5) low.push(`${what}: ${ratio.toFixed(2)}`);
    };
    const grounds = ['bg-frame', 'bg-app', 'bg-surface', 'bg-raised'];
    const hues = Object.keys(t).filter((k) => k.startsWith('hue-')).concat('you');
    assert.ok(hues.length > 10, 'the hues are read');
    for (const g of grounds) for (const text of ['text-primary', 'text-secondary', 'text-tertiary', 'text-link', ...hues]) check(`${text} on ${g}`, t[text]!, parse(t[g]!));
    // The page's own grounds carry a status as a tint of its hue.
    for (const g of ['bg-app', 'bg-surface']) for (const h of hues) check(`${h} on its tint over ${g}`, t[h]!, tint(t[h]!, h === 'you' ? 0.13 : 0.14, t[g]!));
    for (const g of ['bg-hover', 'bg-selected', 'code-bg']) for (const text of ['text-primary', 'text-secondary']) check(`${text} on ${g}`, t[text]!, over(parse(t[g]!), parse(t['bg-app']!)));
    for (const [text, ground] of [['text-on-accent', 'accent-default'], ['text-on-accent', 'accent-hover'], ['you-on', 'you'], ['button-secondary-fg', 'button-secondary-hover'], ['menu-fg', 'menu-selected-bg'], ['toast-fg', 'toast-bg'], ['input-fg', 'input-bg'], ['text-secondary', 'bg-rail-selected']] as const) check(`${text} on ${ground}`, t[text]!, parse(t[ground]!));
    assert.deepEqual(low, []);
  });
}

test('palette: the light one sets what the dark one does, but for what has no colour', () => {
  assert.deepEqual(Object.keys(dark).filter((k) => !(k in tokens('body.vscode-light:not(.cs-phone)'))), ['accent-border']);
});

test("page: its font is in the stylesheet, Latin and Cyrillic, and its licence beside it", () => {
  const faces = css.match(/@font-face \{[^}]+\}/g) ?? [];
  assert.equal(faces.length, 4);
  for (const f of faces) assert.match(f, /font-family: 'Onest Variable';[\s\S]*src: url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\)/);
  // і, ї, є are in the Cyrillic block; ґ is U+0491.
  assert.ok(faces.some((f) => /unicode-range:[^;]*U\+0400-045F,U\+0490-0491/.test(f)));
  assert.match(css, /--cs-font-ui: "Onest Variable"/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'page', 'onest-LICENSE.txt'), 'utf8'), /SIL Open Font License/);
});
