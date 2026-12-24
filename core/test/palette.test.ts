// The page's palettes (page/app.css), each dark and light: every text colour reads on every ground it stands on, and the font the page
// is set in comes with the stylesheet.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { DEFAULT_LOOK, PAGE_COLORS, PAGE_THEMES, buttonColor, pageColors, pageTheme, themeColor } from '../src/colors';
import { validateSetting } from '../src/protocol';

const css = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.css'), 'utf8');

/** The `--cs-*` tokens a rule sets, by name. */
function tokens(selector: string): Record<string, string> {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at > 0, `${selector} is where the test looks for it`);
  return Object.fromEntries([...css.slice(at, css.indexOf('\n}', at)).matchAll(/--cs-([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!]));
}
const DARK = 'body:not(.vscode-high-contrast)';
const LIGHT = 'body.vscode-light';
const OWN = 'html:not([data-colors="editor"])';
const dark = tokens(`${OWN} ${DARK}`);
const light = { ...dark, ...tokens(`${OWN} ${LIGHT}`) };
/** The palettes by name: graphite is the page's own, the others change its greys; `editor` has none, `custom` is tried below. */
const palettes = Object.fromEntries(
  PAGE_COLORS.filter((c) => c !== 'editor' && c !== 'custom').flatMap((c) => {
    const greys = (theme: string) => (c === 'graphite' ? {} : tokens(`html[data-colors="${c}"] ${theme}`));
    return [
      [`${c}, dark`, { ...dark, ...greys(DARK) }],
      [`${c}, light`, { ...light, ...greys(LIGHT) }],
    ];
  }),
);

type Rgba = [number, number, number, number];
function ofHsl(h: number, s: number, l: number): Rgba {
  const at = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [at(0), at(8), at(4), 1];
}
/** The parser of a palette's colours: a token may be another one, or a mix of one with transparent or a colour. */
const parser = (t: Record<string, string>) => function parse(color: string): Rgba {
  const token = /^var\(--cs-([\w-]+)\)$/.exec(color);
  if (token) return parse(t[token[1]!]!);
  const mix = /^color-mix\(in srgb, (.+) (\d+)%, (\S+)\)$/.exec(color);
  if (mix) {
    const share = Number(mix[2]) / 100;
    const front = parse(mix[1]!);
    return mix[3] === 'transparent' ? [front[0], front[1], front[2], share] : over([front[0], front[1], front[2], share], parse(mix[3]!));
  }
  const shade = /^hsl\((\S+) (\S+)% (\S+)%\)$/.exec(color);
  if (shade) return ofHsl(Number(shade[1]), Number(shade[2]) / 100, Number(shade[3]) / 100);
  if (color.startsWith('#')) return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)).concat(1) as Rgba;
  return (color.match(/[\d.]+/g) ?? []).map(Number) as Rgba;
};
const over = (front: Rgba, back: Rgba): Rgba => [0, 1, 2].map((i) => front[i]! * front[3] + back[i]! * (1 - front[3])).concat(1) as Rgba;
/** A status as a surface: the hue at `share` over what it lies on (app.css, `--cs-status-*-tint`). */
const tint = (hue: Rgba, share: number, ground: Rgba): Rgba => over([hue[0], hue[1], hue[2], share], ground);
function luminance(c: Rgba): number {
  const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** What reads on what it stands on at less than 4.5:1 in a palette. */
function unreadable(t: Record<string, string>): string[] {
  const parse = parser(t);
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
  for (const g of ['bg-app', 'bg-surface']) for (const h of hues) check(`${h} on its tint over ${g}`, t[h]!, tint(parse(t[h]!), h === 'you' ? 0.13 : 0.14, parse(t[g]!)));
  for (const g of ['bg-hover', 'bg-selected', 'code-bg']) for (const text of ['text-primary', 'text-secondary']) check(`${text} on ${g}`, t[text]!, over(parse(t[g]!), parse(t['bg-app']!)));
  for (const [text, ground] of [['text-on-accent', 'accent-default'], ['text-on-accent', 'accent-hover'], ['you-on', 'you'], ['button-secondary-fg', 'button-secondary-hover'], ['menu-fg', 'menu-selected-bg'], ['toast-fg', 'toast-bg'], ['input-fg', 'input-bg'], ['text-secondary', 'bg-rail-selected']] as const) check(`${text} on ${ground}`, t[text]!, parse(t[ground]!));
  return low;
}

for (const [name, t] of Object.entries(palettes)) {
  test(`palette, ${name}: text reads on what it stands on, 4.5:1 or more`, () => assert.deepEqual(unreadable(t), []));
}

test("palette: the rail's counts carry their status on the page's ground, where it reads, not on the rail's", () => {
  for (const s of ['warn', 'run']) assert.ok(css.includes(`\n.nb.${s} { background: color-mix(in srgb, var(--cs-status-${s}-text) 14%, var(--cs-bg-app)); color: var(--cs-status-${s}-text); }`), s);
});

test('palette: every one sets the same greys, dark and light', () => {
  const greys = Object.keys(tokens(`html[data-colors="slate"] ${DARK}`));
  assert.ok(greys.length >= 10);
  for (const [name, t] of Object.entries(palettes)) for (const g of greys) assert.match(t[g]!, /^#[0-9a-f]{6}$/, `${name}: ${g}`);
  for (const c of ['plum', 'midnight', 'slate', 'warm']) for (const theme of [DARK, LIGHT]) assert.deepEqual(Object.keys(tokens(`html[data-colors="${c}"] ${theme}`)), greys, c);
  const hues = (t: Record<string, string>) => Object.keys(t).filter((k) => k.startsWith('hue-'));
  assert.deepEqual(hues(tokens(`${OWN} ${LIGHT}`)), hues(dark), 'light has a hue of its own for each of the dark ones');
});

test('colors: the setting is one of its values; anything else, or nothing, is the default', () => {
  assert.deepEqual(['slate', 'editor', undefined, 'violet', 1].map(pageColors), ['slate', 'editor', 'plum', 'plum', 'plum']);
  assert.deepEqual(validateSetting('colors', 'warm'), []);
  assert.equal(validateSetting('colors', 'violet').length, 1, 'the page cannot write another value');
});


test('buttons: a colour of your own is a hex, or empty for the palette\'s; anything else is the default', () => {
  assert.deepEqual(['#3D7EFF', '', undefined, 'red', '#fff', 'url(x)'].map(buttonColor), ['#3d7eff', '', '', '', '', '']);
  for (const ok of ['#3d7eff', '']) assert.deepEqual(validateSetting('buttonColor', ok), []);
  for (const bad of ['red', '#12345', '#3d7eff; x', 5]) assert.equal(validateSetting('buttonColor', bad).length, 1, String(bad));
});

const app = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.js'), 'utf8');
const looks = app.slice(app.indexOf('function shadeOf'), app.indexOf('/** Draws every button in your colour'));
const { shadeOf, hexOf, buttonLook } = vm.runInNewContext(`(() => { ${looks}\n return { shadeOf, hexOf, buttonLook }; })()`) as { shadeOf: (hex: string) => { hue: number; strength: number }; hexOf: (t: string) => string | null; buttonLook: (hex: string) => { on: string; hover: string } };

test('colors: your own colour is a hex; without one, or with anything else, it is the default', () => {
  assert.deepEqual(['#3D7EFF', '', undefined, 'red'].map(themeColor), ['#3d7eff', '#49629c', '#49629c', '#49629c']);
  assert.deepEqual(validateSetting('themeColor', '#3d7eff'), []);
  for (const bad of ['', 'red', '#12345']) assert.equal(validateSetting('themeColor', bad).length, 1, bad);
  assert.deepEqual(['#808080', '#ff0000', '#2a3f2a', '#1a2340'].map((c) => ({ ...shadeOf(c) })), [{ hue: 0, strength: 0 }, { hue: 0, strength: 40 }, { hue: 120, strength: 20 }, { hue: 226, strength: 40 }]);
});

test("colors: the page's own copy of the default look and the editor's settings say the same", () => {
  const settings = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'vscode', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default: string }> } } }).contributes.configuration.properties;
  for (const [key, value] of Object.entries(DEFAULT_LOOK)) assert.equal(settings[`claudestrator.${key}`]!.default, value, key);
  const { colors, themeColor: shade, buttonColor: button, theme } = DEFAULT_LOOK;
  assert.ok(app.includes(`const LOOK = { colors: '${colors}', themeColor: '${shade}', buttonColor: '${button}', theme: '${theme}' };`));
});

test("colors: dark or light is as the host's until you choose, and what is no theme is refused", () => {
  assert.deepEqual([undefined, 'blue', 'system', 'dark', 'light'].map(pageTheme), ['auto', 'auto', 'system', 'dark', 'light']);
  for (const t of PAGE_THEMES) assert.deepEqual(validateSetting('theme', t), []);
  assert.equal(validateSetting('theme', 'blue').length, 1);
});

test('colors: whatever colour you pick, text reads on its shades, dark and light', () => {
  const of = (theme: string, hue: number, strength: number) =>
    Object.fromEntries(Object.entries(tokens(`html[data-colors="custom"] ${theme}`)).map(([k, v]) => [k, v
      .replace('var(--cs-own-hue)', String(hue))
      .replace(/calc\(var\(--cs-own-strength\) \* ([\d.]+)\)/, (_, by: string) => `${strength * Number(by)}%`)
      .replace('var(--cs-own-strength)', `${strength}%`)]));
  assert.deepEqual(Object.keys(of(DARK, 0, 0)), Object.keys(tokens(`html[data-colors="slate"] ${DARK}`)));
  const low = new Set<string>();
  for (let hue = 0; hue < 360; hue += 10) for (const strength of [0, 20, 40]) {
    for (const l of unreadable({ ...dark, ...of(DARK, hue, strength) })) low.add(`dark ${hue}/${strength}: ${l}`);
    for (const l of unreadable({ ...light, ...of(LIGHT, hue, strength) })) low.add(`light ${hue}/${strength}: ${l}`);
  }
  assert.deepEqual([...low], []);
});

test('buttons: a colour is typed as RGB or hex', () => {
  assert.deepEqual(['61, 126, 255', 'rgb(61,126,255)', '61 126 255', '#3D7EFF', '3d7eff'].map(hexOf), Array(5).fill('#3d7eff'));
  assert.deepEqual(['256, 0, 0', '1, 2', 'blue', '#3d7'].map(hexOf), [null, null, null, null]);
});

test('buttons: whatever the colour, the text reads on it, on its shade under the pointer, and on the tint of the other buttons', () => {
  const low: string[] = [];
  const steps = [0, 51, 102, 119, 153, 204, 255];
  for (const r of steps) for (const g of steps) for (const b of steps) {
    const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    const { on, hover } = buttonLook(hex);
    const plain = parser({});
    for (const ground of [hex, hover]) if (contrast(plain(on), plain(ground)) < 4.5) low.push(`${on} on ${ground}`);
    for (const [name, t] of Object.entries(palettes)) for (const share of [0.18, 0.3]) {
      const ratio = contrast(plain(t['text-primary']!), tint(plain(hex), share, plain(t['bg-raised']!)));
      if (ratio < 4.5) low.push(`${name}: text on ${share} of ${hex}: ${ratio.toFixed(2)}`);
    }
  }
  assert.deepEqual(low, []);
});

/** The page's own drawing of its colours, on a document that keeps what was set. */
function drawer(host?: string) {
  const props = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const style = { setProperty: (k: string, v: string) => void props.set(k, v), removeProperty: (k: string) => void props.delete(k) };
  const source = app.slice(app.indexOf('const PALETTE_BUTTONS'), app.indexOf('const RAIL ='));
  const page = vm.runInNewContext(`(() => { ${source}\n return { setColors, setButtons, wearLook }; })()`, { document: { documentElement: { style, dataset } }, window: { __csHost: host, matchMedia: () => ({ matches: true }) } }) as { setColors(look: object): void; setButtons(hex: string): void; wearLook(look: object): void };
  return { ...page, props, dataset };
}

test('colors: the page is told which palette, and what your own is made of; the desktop app has no editor to follow', () => {
  const p = drawer();
  p.setColors({ colors: 'warm', themeColor: '#49629c' });
  assert.deepEqual([p.dataset.colors, p.props.size], ['warm', 0]);
  p.setColors({ colors: 'custom', themeColor: '#49629c' });
  assert.deepEqual([p.dataset.colors, Object.fromEntries(p.props)], ['custom', { '--cs-own-hue': '222', '--cs-own-strength': '36%' }]);
  p.setColors({ colors: 'editor', themeColor: '#49629c' });
  assert.equal(p.dataset.colors, 'editor');
  const desktop = drawer('desktop');
  desktop.setColors({ colors: 'editor', themeColor: '#49629c' });
  assert.equal(desktop.dataset.colors, 'graphite');
});

test('colors: midnight has green buttons, the other palettes the ones of their greys; a colour you picked is over each', () => {
  const p = drawer();
  const buttons = (colors: string, buttonColor = '') => (p.wearLook({ colors, themeColor: '#49629c', buttonColor }), [p.dataset.colors, p.dataset.buttons]);
  assert.deepEqual(buttons('midnight'), ['midnight', '#57ff97']);
  assert.deepEqual(buttons('plum'), ['plum', undefined]);
  assert.deepEqual(buttons('midnight', '#143ca0'), ['midnight', '#143ca0']);
});

test('buttons: a colour is drawn with the text on it and its shade, and taken away whole', () => {
  const p = drawer();
  p.setButtons('#57ff97');
  assert.equal(p.dataset.buttons, '#57ff97');
  assert.deepEqual([...p.props.keys()], ['--cs-button', '--cs-button-on', '--cs-button-hover']);
  assert.equal(p.props.get('--cs-button-on'), '#000000');
  p.setButtons('#143ca0');
  assert.equal(p.props.get('--cs-button-on'), '#ffffff');
  p.setButtons('');
  assert.deepEqual([p.props.size, p.dataset.buttons], [0, undefined]);
});

test("colors: the desktop app's window is the default look's ground before the page loads, dark and light", () => {
  const theme = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'desktop', 'src', 'view', 'theme.css'), 'utf8');
  const frame = (mode: string) => tokens(`html[data-colors="${DEFAULT_LOOK.colors}"] ${mode}`)['bg-frame']!;
  assert.match(theme, new RegExp(`html \\{\\s*background: var\\(--vscode-editor-background, ${frame(LIGHT)}\\)`));
  assert.equal(theme.match(new RegExp(`background: ${frame(DARK)};`, 'g'))?.length, 2, 'by its attribute and by the system');
});

test("page: its font is in the stylesheet, Latin and Cyrillic, and its licence beside it", () => {
  const faces = css.match(/@font-face \{[^}]+\}/g) ?? [];
  assert.equal(faces.length, 4);
  // Every host lets the page load a font from its stylesheet (the phone's page is asked in telegram-app.test.ts).
  const root = path.join(__dirname, '..', '..', '..');
  for (const host of ['vscode/src/webview-panel.ts', 'jetbrains/src/main/kotlin/io/github/yuriibondar/claudestrator/ui/PageHtml.kt', 'desktop/src/view/index.html']) {
    assert.match(fs.readFileSync(path.join(root, host), 'utf8'), /Content-Security-Policy" content="[^\n]*font-src data:;/, host);
  }
  for (const f of faces) assert.match(f, /font-family: 'Onest Variable';[\s\S]*src: url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\)/);
  // і, ї, є are in the Cyrillic block; ґ is U+0491.
  assert.ok(faces.some((f) => /unicode-range:[^;]*U\+0400-045F,U\+0490-0491/.test(f)));
  assert.match(css, /--cs-font-ui: "Onest Variable"/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'page', 'onest-LICENSE.txt'), 'utf8'), /SIL Open Font License/);
});
