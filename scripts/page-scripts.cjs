// The scripts of the dashboard page as each host lists them, for the release script and core's tests alike.
const fs = require('node:fs');
const path = require('node:path');

/**
 * The scripts of the dashboard page as each side lists them: the VS Code extension's `PAGE_SCRIPTS` (panel.ts), the
 * JetBrains plugin's `SCRIPTS` (PageHtml.kt), which inlines the same files, and the desktop page's `<script>` tags. A
 * script one side leaves out (stream.js did) loads nowhere there, and the screens that use it never register.
 */
function pageScripts(root) {
  const listed = (file, pattern) => {
    const m = pattern.exec(fs.readFileSync(file, 'utf8'));
    if (!m) throw new Error(`no list of the dashboard's scripts found in ${path.relative(root, file)}`);
    return [...m[1].matchAll(/['"]([^'"]+\.js)['"]/g)].map((x) => x[1]);
  };
  return {
    vscode: listed(path.join(root, 'vscode', 'src', 'panel.ts'), /const PAGE_SCRIPTS = \[([^\]]*)\]/),
    jetbrains: listed(path.join(root, 'jetbrains', 'src', 'main', 'kotlin', 'io', 'github', 'yuriibondar', 'claudestrator', 'ui', 'PageHtml.kt'), /val SCRIPTS = listOf\(([^)]*)\)/),
    // The desktop page loads them as files: `<script src="page/app.js">`, in its <body>.
    desktop: listed(path.join(root, 'desktop', 'src', 'view', 'index.html'), /<body>([\s\S]*)<\/body>/).filter((s) => s.startsWith('page/')).map((s) => s.slice('page/'.length)),
  };
}

/** The page's scripts as built from core/page, but the phone's own: telegram.ts, which its page server loads first, and mini.ts, last. */
function builtPageScripts(root) {
  return fs
    .readdirSync(path.join(root, 'core', 'page'))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && !['telegram.ts', 'mini.ts'].includes(f))
    .map((f) => f.replace(/\.ts$/, '.js'));
}

module.exports = { pageScripts, builtPageScripts };
