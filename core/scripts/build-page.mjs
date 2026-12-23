// Builds the dashboard page into the folder given (relative to the working directory): page/*.ts compiled to .js, next
// to its stylesheet and tab icon. The stylesheet starts with the page's font, Onest, as data: every host serves or inlines
// that one file, and none needs the network for it. Every host serves the page from there: the VS Code extension (vscode/dist/page),
// the JetBrains engine (sidecar/dist/engine/dist/page) and the core's own tests (core/dist/page).
//
// The page's scripts are plain browser scripts, one file each with no imports, so each is transpiled on its own;
// `npm run typecheck` checks them together (tsconfig.page.json).
//
// Usage: node <core>/scripts/build-page.mjs <out dir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'page');
const ONEST = path.resolve(PAGE, '..', 'node_modules', '@fontsource-variable', 'onest');
/** The scripts the interface and the tasks are written in; other text falls back to the host's font. */
const SUBSETS = ['latin', 'latin-ext', 'cyrillic', 'cyrillic-ext'];

const out = process.argv[2];
if (!out) {
  console.error('Usage: node build-page.mjs <out dir>');
  process.exit(1);
}
const dir = path.resolve(out);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true };
for (const name of fs.readdirSync(PAGE)) {
  if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue;
  const source = fs.readFileSync(path.join(PAGE, name), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions, fileName: name, reportDiagnostics: false });
  fs.writeFileSync(path.join(dir, name.replace(/\.ts$/, '.js')), outputText);
}
fs.copyFileSync(path.join(PAGE, 'tab-icon-orchestra.svg'), path.join(dir, 'tab-icon-orchestra.svg'));
fs.writeFileSync(path.join(dir, 'app.css'), `${fontCss()}${fs.readFileSync(path.join(PAGE, 'app.css'), 'utf8')}`);
// The font's licence (OFL) goes with it.
fs.copyFileSync(path.join(ONEST, 'LICENSE'), path.join(dir, 'onest-LICENSE.txt'));

/** Onest's `@font-face` rules for SUBSETS, as its package has them, with each file in the rule. */
function fontCss() {
  const rules = fs.readFileSync(path.join(ONEST, 'index.css'), 'utf8').match(/@font-face \{[^}]+\}/g) ?? [];
  return SUBSETS.map((subset) => {
    const file = `onest-${subset}-wght-normal.woff2`;
    const rule = rules.find((r) => r.includes(`/${file})`));
    if (!rule) throw new Error(`@fontsource-variable/onest has no ${file}`);
    const data = fs.readFileSync(path.join(ONEST, 'files', file)).toString('base64');
    return `${rule.replace(`url(./files/${file})`, `url(data:font/woff2;base64,${data})`)}\n`;
  }).join('');
}
