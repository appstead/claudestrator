#!/usr/bin/env node
// Builds Claudestrator for release: the VS Code extension (.vsix), the JetBrains plugin (.zip) and the desktop app
// (.dmg and the update archive, in desktop/artifacts), each versioned as
// semantic-release versions it in CI (release.config.base.cjs), while releases are made by hand:
//
// - The last release of each is its git tag: `claudestrator-v<version>` for the extension (semantic-release-monorepo's
//   name, from its package name), `jetbrains-claudestrator-v<version>` for the plugin and `desktop-claudestrator-v<version>`
//   for the desktop app. A target with no tag yet is
//   skipped: tag the commit its published version was built from once.
// - The commits since then that touch its folders decide the next version, read by semantic-release's own commit
//   analyzer with the conventionalcommits preset: `feat` → minor, `fix`/`perf` → patch, `!` or `BREAKING CHANGE` → major,
//   `refactor`/`test`/`docs`/`chore`/`ci`/`build`/`style` → no release. The JetBrains plugin bundles the extension's
//   engine and page, so the extension's commits count for it too; the desktop app runs the same host code.
// - Nothing is built when a target's folders hold exactly what its last release held (their git tree hashes match),
//   or when no commit since then calls for a release. Hashes, not commit lists, so a squash merge or a rebase that
//   brings the same content is no new release.
// - A release writes the version (package.json and its lock, gradle.properties) and the release notes (CHANGELOG.md),
//   builds and verifies the artifact, then commits `chore(release): <tag> [skip ci]` and tags it, as semantic-release
//   does, so the next run (or CI, once turned back on) starts from there. Nothing is pushed or published.
//
// Usage (from the repo root): node scripts/release.mjs [build|test|live] [<target>…] [--dry-run] [--force]
//   build      build and verify what is due (the default)
//   test       typecheck, lint and every test first (core, the extension, and the sidecar and plugin if due), then build
//   live       the tests, then real Claudestrator tasks on haiku at low effort (a few cents): core's npm run test:live (a
//              delivery, a scenario with Parallel, You approve and Branch, a Parallel under a budget stopped and resumed…)
//              and the extension's (a task in the background engine, driven by the command line; another machine over a
//              real sshd of its own, skipped without one), then build
//   <target>   vsix (the VS Code extension), jetbrains (the plugin), desktop (the desktop app: needs hutch, see
//              desktop/README.md), or all; several may be named. None: all of them.
//   --dry-run  build and verify, then put the version files back: no commit, no tag
//   --force    build a target with nothing due at its last released version (no commit, no tag)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { generateNotes } from '@semantic-release/release-notes-generator';
import { pageScripts } from './page-scripts.cjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(ROOT, 'core');
const EXTENSION = path.join(ROOT, 'vscode');
const PLUGIN = path.join(ROOT, 'jetbrains');
const SIDECAR = path.join(PLUGIN, 'sidecar');
const DESKTOP = path.join(ROOT, 'desktop');
const WIN = process.platform === 'win32';
/** The rules of release.config.base.cjs: the same preset for the version and for the notes. */
const PRESET = { preset: 'conventionalcommits' };
const SILENT = { log() {}, error() {}, warn() {}, success() {} };

/** A VS Code extension in its own folder: versioned in package.json, packaged by vsce into `<folder>/vsix/`. */
const extension = (dir, name, label, ships = []) => ({
  kind: 'vscode',
  label,
  dir,
  name,
  tagPrefix: `${name}-v`,
  // The extension compiles the core into its own build.
  paths: [dir, 'core'],
  versionFiles: [`${dir}/package.json`, `${dir}/package-lock.json`],
  changelog: `${dir}/CHANGELOG.md`,
  /** Files the .vsix must hold besides its main script, icon and readme. */
  ships,
});

const TARGETS = {
  // The page's scripts as the extension loads them (the list the plugin and the desktop app are checked against), the
  // phone's own, and the stylesheet and tab icon.
  vsix: extension('vscode', 'claudestrator', 'Claudestrator (VS Code)', [...pageScripts(ROOT).vscode, 'telegram.js', 'mini.js', 'app.css', 'tab-icon-orchestra.svg'].map((f) => `extension/dist/page/${f}`)),
  jetbrains: {
    kind: 'jetbrains',
    label: 'Claudestrator (JetBrains)',
    tagPrefix: 'jetbrains-claudestrator-v',
    paths: ['jetbrains', 'vscode', 'core'],
    versionFiles: ['jetbrains/gradle.properties'],
    changelog: 'jetbrains/CHANGELOG.md',
  },
  desktop: {
    kind: 'desktop',
    label: 'Claudestrator (desktop)',
    tagPrefix: 'desktop-claudestrator-v',
    // The engine thread is vscode/src's host code on the core, as the plugin's sidecar is.
    paths: ['desktop', 'vscode', 'core'],
    versionFiles: ['desktop/package.json'],
    changelog: 'desktop/CHANGELOG.md',
  },
};

// ---------- command line ----------

function parseArgs(argv) {
  const opts = { mode: 'build', targets: [], dryRun: false, force: false };
  for (const a of argv) {
    if (['build', 'test', 'live'].includes(a)) opts.mode = a;
    else if (a === 'all') opts.targets.push(...Object.keys(TARGETS));
    else if (TARGETS[a]) opts.targets.push(a);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '-h' || a === '--help') {
      const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
      console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.slice(3)).join('\n'));
      process.exit(0);
    } else throw new Error(`unknown argument ${a}: a mode (build, test, live), a target (${Object.keys(TARGETS).join(', ')}, all) or a flag (see --help)`);
  }
  if (!opts.targets.length) opts.targets = Object.keys(TARGETS);
  opts.targets = [...new Set(opts.targets)];
  return opts;
}

// ---------- processes ----------

/** Runs a command and returns its stdout; throws with its stderr when it fails. */
function out(cmd, args, { cwd = ROOT, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(input !== undefined && { input }) });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}
const git = (...args) => out('git', args).trim();

/** Runs a step with its output on the terminal; throws when it fails. */
function step(title, cmd, args, { cwd = ROOT, env = {} } = {}) {
  // A long argument (the release notes for the plugin) is shown by its start and length.
  const shown = [cmd, ...args].map((a) => (a.length > 120 ? `${a.slice(0, 40)}…(${a.length} characters)` : a));
  console.log(`\n▶ ${title}\n  $ ${shown.join(' ')}  (in ${path.relative(ROOT, cwd) || '.'})`);
  const started = Date.now();
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env }, shell: WIN });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${title} failed (exit ${r.status})`);
  console.log(`✔ ${title} (${Math.round((Date.now() - started) / 1000)}s)`);
}

const npm = WIN ? 'npm.cmd' : 'npm';
const hutch = WIN ? 'hutch.exe' : 'hutch';
const gradlew = WIN ? 'gradlew.bat' : './gradlew';

// ---------- versions ----------

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const parseVersion = (v) => SEMVER.exec(v)?.slice(1).map(Number) ?? null;
const compareVersions = (a, b) => {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};
function increment(version, type) {
  const [major, minor, patch] = parseVersion(version);
  if (type === 'major') return `${major + 1}.0.0`;
  if (type === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** What a target's folders hold at a commit: their git tree hashes, which change with any file in them. */
const contentAt = (commit, paths) => paths.map((p) => spawnSync('git', ['rev-parse', `${commit}:${p}`], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() || '-').join(' ');

/** The target's last release: its newest tag by version. Null: it has none yet. */
function lastRelease(target) {
  const tags = git('tag', '--list', `${target.tagPrefix}*`)
    .split('\n')
    .filter(Boolean)
    .map((tag) => ({ tag, version: tag.slice(target.tagPrefix.length) }))
    .filter((t) => parseVersion(t.version))
    .sort((a, b) => compareVersions(b.version, a.version));
  if (!tags.length) return null;
  const { tag, version } = tags[0];
  return { tag, version, commit: git('rev-list', '-n', '1', tag) };
}

/**
 * The commit since which this branch holds what is not released yet: the release's own commit when it is in this
 * branch's history, else the newest commit here whose folders hold exactly what the release did (the release came
 * in by a squash merge or a rebase). Null: this branch never had the released content.
 */
function releasedHere(release, paths) {
  if (spawnSync('git', ['merge-base', '--is-ancestor', release.commit, 'HEAD'], { cwd: ROOT }).status === 0) return release.commit;
  const released = contentAt(release.commit, paths);
  for (const commit of git('log', '--format=%H', 'HEAD', '--', ...paths).split('\n').filter(Boolean)) {
    if (contentAt(commit, paths) === released) return commit;
  }
  return null;
}

/** The commits after `since` that touch the folders, as semantic-release reads them: `{ hash, message }`. */
function commitsSince(since, paths) {
  return out('git', ['log', '--format=%H%x1f%B%x1e', `${since}..HEAD`, '--', ...paths])
    .split('\x1e')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [hash, message] = r.split('\x1f');
      return { hash, message: message.trim() };
    });
}

/** How many commits of each type: `12 fix, 2 feat, 30 other`. */
function tally(commits) {
  const counts = {};
  for (const { message } of commits) {
    const type = (/^(\w+)(?:\([^)]*\))?(!?):/.exec(message) || [])[1] || 'other';
    counts[type] = (counts[type] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${n} ${t}`).join(', ');
}

/** What is due for a target: a release with its next version, nothing, or a forced rebuild of the last one. */
async function plan(name, opts) {
  const target = { name, ...TARGETS[name] };
  const release = lastRelease(target);
  if (!release) return { target, due: false, why: `no release tag ${target.tagPrefix}<version> yet: tag the commit its published version was built from once, git tag -a ${target.tagPrefix}1.2.3 <commit> -m ${target.tagPrefix}1.2.3` };
  const head = git('rev-parse', 'HEAD');
  const unchanged = contentAt('HEAD', target.paths) === contentAt(release.commit, target.paths);
  const base = { target, release, head };
  if (unchanged) return { ...base, due: false, why: `its folders hold exactly what ${release.tag} did` };
  const since = releasedHere(release, target.paths);
  if (!since) {
    throw new Error(`${target.label}: ${release.tag} (${release.commit.slice(0, 7)}) is not in this branch's history, and no commit here holds what it released. Build on the branch it was released from, or delete the tag if that release never shipped.`);
  }
  const commits = commitsSince(since, target.paths);
  const type = await analyzeCommits(PRESET, { commits, logger: SILENT, cwd: ROOT });
  if (!type) return { ...base, due: false, why: `no commit since ${release.tag} calls for a release (${tally(commits) || 'none'})`, commits };
  const version = increment(release.version, type);
  const tag = `${target.tagPrefix}${version}`;
  if (git('tag', '--list', tag)) throw new Error(`${target.label}: ${tag} exists already, though ${release.tag} is the newest release`);
  // Where the notes link commits and compare views: package.json's repository first, as semantic-release reads it.
  const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'package.json'), 'utf8'));
  const repositoryUrl = (manifest.repository && (manifest.repository.url || manifest.repository)) || git('remote', 'get-url', 'origin');
  const notes = await generateNotes(PRESET, {
    commits,
    lastRelease: { gitTag: release.tag, gitHead: release.commit, version: release.version },
    nextRelease: { gitTag: tag, gitHead: head, version, type },
    options: { repositoryUrl },
    cwd: ROOT,
    logger: SILENT,
  });
  return { ...base, due: true, type, version, tag, notes, commits, why: `${type}: ${tally(commits)}` };
}

// ---------- writing the version ----------

/** The files a release writes, as they were, to put back after a dry run or a failure. */
function snapshot(target) {
  return [...target.versionFiles, target.changelog].map((rel) => {
    const file = path.join(ROOT, rel);
    return { file, text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
  });
}
function restore(saved) {
  for (const { file, text } of saved) {
    if (text === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, text);
  }
}

function writeVersion(target, version) {
  if (target.kind === 'vscode') {
    // package.json and package-lock.json together, as semantic-release-vsce does (npm version, no git).
    out(npm, ['version', version, '--no-git-tag-version', '--allow-same-version'], { cwd: path.join(ROOT, target.dir) });
  } else if (target.kind === 'desktop') {
    // electrobun.config.ts takes the app's version from package.json; hutch keeps its own lock, without the version.
    const file = path.join(DESKTOP, 'package.json');
    fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version }, null, 2)}\n`);
  } else {
    const file = path.join(PLUGIN, 'gradle.properties');
    const text = fs.readFileSync(file, 'utf8');
    if (!/^pluginVersion\s*=.*$/m.test(text)) throw new Error(`${file} has no pluginVersion`);
    fs.writeFileSync(file, text.replace(/^pluginVersion\s*=.*$/m, `pluginVersion = ${version}`));
  }
}

/** The notes on top of CHANGELOG.md, as @semantic-release/changelog writes them. */
function writeChangelog(target, notes) {
  const file = path.join(ROOT, target.changelog);
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  fs.writeFileSync(file, `${notes.trim()}\n${before ? `\n${before}\n` : ''}`);
}

/** The most characters a plugin's change notes may have; Plugin Verifier refuses more. */
const MAX_CHANGE_NOTES = 65535;

/**
 * The change notes JetBrains Marketplace shows: this version's and those of the versions before it, as not every
 * release is published. Without the links to commits and the folder names, and without the oldest versions when they
 * do not fit.
 */
function changeNotesHtml(changelog) {
  const plain = changelog
    .replace(/,? \(\[[^\]]+\]\([^)]*\)\)/g, '')
    .replace(/^(#+) \[([^\]]+)\]\([^)]*\)/gm, '$1 $2')
    .replace(/^(\s*[*-]) \*\*[\w-]+:\*\* /gm, '$1 ');
  let html = '';
  for (const version of plain.split(/^(?=#+ \d+\.\d+\.\d+)/m)) {
    const next = html + (html && '\n') + notesHtml(version);
    if (next.length > MAX_CHANGE_NOTES) break;
    html = next;
  }
  return html;
}

/** Release notes as the HTML JetBrains Marketplace shows for a version: headings, list items, links, bold. */
function notesHtml(markdown) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s) =>
    esc(s)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  const html = [];
  let list = false;
  for (const line of markdown.split('\n')) {
    const item = /^\s*[*-]\s+(.*)$/.exec(line);
    if (item && !list) (html.push('<ul>'), (list = true));
    if (!item && list) (html.push('</ul>'), (list = false));
    if (item) html.push(`<li>${inline(item[1])}</li>`);
    else if (/^#{1,6}\s/.test(line)) html.push(`<h3>${inline(line.replace(/^#+\s*/, ''))}</h3>`);
    else if (line.trim()) html.push(`<p>${inline(line)}</p>`);
  }
  if (list) html.push('</ul>');
  return html.join('\n');
}

// ---------- building and verifying ----------

/** Names in a zip (a .vsix, a plugin .zip). */
const zipEntries = (file) => out('unzip', ['-Z1', file]).split('\n').filter(Boolean);
/** The size of each file in a zip, by its name (`unzip -l`: length, date, time, name). */
const zipSizes = (file) =>
  new Map(
    out('unzip', ['-l', file])
      .split('\n')
      .map((line) => /^\s*(\d+)\s+\S+\s+\S+\s+(.+)$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[2], Number(m[1])])
  );
/**
 * The size of each file in a tar archive, by its name (`tar -tvf`: mode, links, owner, group, size, date, name). An
 * owner's name may have spaces: the size is the number before the date (`Nov 30 16:13`, or a year for an old file).
 */
const tarSizes = (file) =>
  new Map(
    out('tar', ['-tvf', file])
      .split('\n')
      .map((line) => /\s(\d+)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4})\s(.+)$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[2], Number(m[1])])
  );

/**
 * The background engine (`main.js`) and the `claudestrator` command line (`cli.js`) each build ships, where the host
 * code starts them (<extension dir>/dist/vscode/daemon/), and the room they may take: VS Code's are tsc's files beside
 * the rest of its build, the plugin's and the app's are bundles. Past the budget, a bundle took in what it should not
 * (the page, a second copy of the engine). The desktop app is its own engine: it ships only the command line.
 */
const DAEMON = {
  vscode: { dir: 'extension/dist/vscode/daemon/', need: ['main.js', 'cli.js'], budget: 512 * 1024 },
  jetbrains: { dir: 'claudestrator/engine/dist/vscode/daemon/', need: ['main.js', 'cli.js'], budget: 3 * 1024 * 1024 },
  desktop: { dir: 'app/engine/dist/vscode/daemon/', need: ['cli.js'], budget: 512 * 1024 },
};

/** What a build's background engine and command line lack, or how far past their budget they are; and their size. */
function checkDaemon(kind, sizes, problems) {
  const { dir, need, budget } = DAEMON[kind];
  // An archive's names may sit under a folder of the platform's (a macOS bundle's Contents/Resources): by where they end.
  const at = (name) => name.startsWith(dir) || name.includes(`/${dir}`);
  for (const file of need) if (![...sizes.keys()].some((name) => at(name) && name.endsWith(`/${file}`))) problems.push(`${dir}${file} is missing`);
  const total = [...sizes].filter(([name]) => at(name)).reduce((n, [, size]) => n + size, 0);
  if (total > budget) problems.push(`its background engine and command line take ${(total / 1024).toFixed(0)} KB, past ${(budget / 1024).toFixed(0)} KB`);
  return total;
}
const zipFile = (file, entry) => out('unzip', ['-p', file, entry]);

function buildExtension(target, version) {
  const dir = path.join(ROOT, target.dir);
  const vsix = path.join(dir, 'vsix', `${target.name}-${version}.vsix`);
  fs.mkdirSync(path.dirname(vsix), { recursive: true });
  // vsce runs vscode:prepublish (a clean build) and checks the manifest.
  step(`Package ${target.label}`, path.join(ROOT, 'node_modules', '.bin', WIN ? 'vsce.cmd' : 'vsce'), ['package', '--out', vsix], { cwd: dir });
  return vsix;
}

function verifyExtension(target, vsix, version) {
  const entries = zipEntries(vsix);
  const manifest = JSON.parse(zipFile(vsix, 'extension/package.json'));
  const problems = [];
  if (manifest.version !== version) problems.push(`its package.json says ${manifest.version}, not ${version}`);
  const inPackage = (file) => `extension/${path.posix.normalize(file)}`;
  const needed = [inPackage(manifest.main), ...(manifest.icon ? [inPackage(manifest.icon)] : []), 'extension/readme.md', ...target.ships];
  // The Marketplace shows the changelog of a release; a rebuild before the first one (--force) has none yet.
  if (fs.existsSync(path.join(ROOT, target.changelog))) needed.push('extension/changelog.md');
  for (const need of needed) {
    if (!entries.some((e) => e.toLowerCase() === need.toLowerCase())) problems.push(`${need} is missing`);
  }
  const stray = entries.filter((e) => /^extension\/(src|test|dist\/(vscode|core)\/test)\//.test(e) || (/\.ts$/.test(e) && !/\.d\.ts$/.test(e)) || /(^|\/)(\.env|\.orch\/|\.claudestrator\/)/.test(e));
  if (stray.length) problems.push(`it ships what it should not: ${stray.slice(0, 5).join(', ')}${stray.length > 5 ? '…' : ''}`);
  const size = fs.statSync(vsix).size;
  if (size > 20 * 1024 * 1024) problems.push(`it is ${(size / 1024 / 1024).toFixed(1)} MB`);
  const daemon = checkDaemon('vscode', zipSizes(vsix), problems);
  if (problems.length) throw new Error(`${path.relative(ROOT, vsix)}: ${problems.join('; ')}`);
  console.log(`✔ Verified ${path.relative(ROOT, vsix)}: version ${version}, ${entries.length} files, ${(size / 1024 / 1024).toFixed(2)} MB (background engine and command line ${(daemon / 1024).toFixed(0)} KB)`);
}

function buildPlugin(target, version) {
  // The notes go in a file: on Windows the step runs through cmd.exe, which takes the HTML's <, > and & (and a
  // commit's subject) as its own syntax.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-release-notes-'));
  const notesFile = path.join(tmp, 'change-notes.html');
  fs.writeFileSync(notesFile, changeNotesHtml(fs.readFileSync(path.join(ROOT, target.changelog), 'utf8')));
  try {
    // Plugin Verifier checks the plugin against the IDEs build.gradle.kts names (it downloads them the first time).
    step('Build and verify the JetBrains plugin', gradlew, ['buildPlugin', 'verifyPluginStructure', 'verifyPlugin', `-PchangeNotesFile=${notesFile}`, '--console=plain'], { cwd: PLUGIN });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return path.join(PLUGIN, 'build', 'distributions', `claudestrator-${version}.zip`);
}

function verifyPlugin(zip, version) {
  if (!fs.existsSync(zip)) throw new Error(`${path.relative(ROOT, zip)} was not built`);
  const entries = zipEntries(zip);
  const jar = `claudestrator/lib/claudestrator-${version}.jar`;
  const problems = [];
  if (!entries.includes(jar)) problems.push(`${jar} is missing`);
  if (!entries.some((e) => e.startsWith('claudestrator/engine/'))) problems.push('the engine is missing');
  const scripts = pageScripts(ROOT);
  if (scripts.jetbrains.join() !== scripts.vscode.join()) problems.push(`its dashboard loads ${scripts.jetbrains.join(', ')}, where VS Code loads ${scripts.vscode.join(', ')} (PageHtml.kt SCRIPTS, panel.ts PAGE_SCRIPTS)`);
  for (const name of scripts.jetbrains) if (!entries.includes(`claudestrator/engine/dist/page/${name}`)) problems.push(`the engine has no dist/page/${name}`);
  const daemon = checkDaemon('jetbrains', zipSizes(zip), problems);
  if (!problems.length) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-release-jar-'));
    try {
      const file = path.join(tmp, 'plugin.jar');
      fs.writeFileSync(file, spawnSync('unzip', ['-p', zip, jar], { maxBuffer: 256 * 1024 * 1024 }).stdout);
      const xml = zipFile(file, 'META-INF/plugin.xml');
      const declared = (/<version>([^<]+)<\/version>/.exec(xml) || [])[1];
      if (declared !== version) problems.push(`its plugin.xml says ${declared}, not ${version}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (problems.length) throw new Error(`${path.relative(ROOT, zip)}: ${problems.join('; ')}`);
  console.log(`✔ Verified ${path.relative(ROOT, zip)}: version ${version}, ${entries.length} files, ${(fs.statSync(zip).size / 1024 / 1024).toFixed(2)} MB (background engine and command line ${(daemon / 1024).toFixed(0)} KB)`);
}

/** The app bundle (desktop/build/stable-<os>-<arch>/<name>.app on macOS) and what the release ships: desktop/artifacts. */
function buildDesktop() {
  step('Build the desktop app (hutch run build: the engine thread, the page, the Electrobun bundle)', hutch, ['run', 'build'], { cwd: DESKTOP });
  return path.join(DESKTOP, 'artifacts');
}

/**
 * Checks what the release ships: the app's archive in desktop/artifacts (the .dmg holds an app that unpacks the same
 * archive on first launch), listed and read with tar, which reads zstd.
 */
function verifyDesktop(artifacts, version) {
  const problems = [];
  const shipped = fs.existsSync(artifacts) ? fs.readdirSync(artifacts) : [];
  const archive = shipped.find((f) => f.endsWith('.tar.zst'));
  if (!archive) throw new Error(`the desktop app: no .tar.zst in ${path.relative(ROOT, artifacts)}`);
  const file = path.join(artifacts, archive);
  const entries = out('tar', ['-tf', file]).split('\n').filter(Boolean);
  // Wherever the platform puts the app's resources (Contents/Resources in a macOS bundle): by what they end with.
  const find = (rel) => entries.find((e) => e.endsWith(`/${rel}`));
  const versionFile = find('Resources/version.json') || find('version.json');
  const info = versionFile ? JSON.parse(out('tar', ['-xOf', file, versionFile])) : {};
  if (info.version !== version) problems.push(`its version.json says ${info.version}, not ${version}`);
  for (const need of ['app/bun/index.js', 'app/engine/worker.js', 'app/engine/node_modules/@anthropic-ai/sandbox-runtime/package.json', 'app/views/dashboard/index.html', 'app/views/dashboard/index.js', 'app/views/dashboard/theme.css', 'app/views/dashboard/page/app.css']) {
    if (!find(need)) problems.push(`${need} is missing`);
  }
  const scripts = pageScripts(ROOT);
  if (scripts.desktop.join() !== scripts.vscode.join()) problems.push(`its dashboard loads ${scripts.desktop.join(', ')}, where VS Code loads ${scripts.vscode.join(', ')} (desktop/src/view/index.html, panel.ts PAGE_SCRIPTS)`);
  for (const name of scripts.desktop) if (!find(`app/views/dashboard/page/${name}`)) problems.push(`the page has no ${name}`);
  // Ours are bundled: a TypeScript source outside the shipped packages means one went in unbuilt.
  const stray = entries.filter((e) => /\.ts$/.test(e) && !/\.d\.ts$/.test(e) && !e.includes('/node_modules/'));
  if (stray.length) problems.push(`it ships sources: ${stray.slice(0, 3).join(', ')}`);
  const cli = checkDaemon('desktop', tarSizes(file), problems);
  if (problems.length) throw new Error(`the desktop app: ${problems.join('; ')}`);
  const size = shipped.reduce((n, f) => n + fs.statSync(path.join(artifacts, f)).size, 0);
  console.log(`✔ Verified the desktop app ${version}: ${shipped.join(', ')} (${entries.length} files in the app, ${(size / 1024 / 1024).toFixed(1)} MB in all; command line ${(cli / 1024).toFixed(0)} KB)`);
}

// ---------- tests ----------

/**
 * Runs the tests with a temp folder of their own, removed afterwards with what Claude Code kept of the live run's
 * sessions (`<config>/projects/<the workspace path, as it names it>`): no test leaves anything behind.
 */
function withOwnTemp(fn) {
  // Under /tmp, not macOS's per-user temp folder: a socket's path (the background engine's in the tests, the sandbox's
  // proxy) holds about 100 bytes, that folder takes 58 of them, and the tests nest a temp folder of their own in this one.
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(base, 'cs-release-')));
  const env = { TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  try {
    return fn(env);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    const prefix = tmp.replace(/[^a-zA-Z0-9]/g, '-');
    for (const dir of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
      if (dir.startsWith(prefix)) fs.rmSync(path.join(projects, dir), { recursive: true, force: true });
    }
  }
}

/** The folders whose tests every release needs: both targets ship the core, and the plugin the extension's host code. */
const TESTED = ['core', 'vscode'];

function runTests(opts, due) {
  const targets = due.map((d) => d.target);
  withOwnTemp((env) => {
    for (const dir of TESTED) {
      const cwd = path.join(ROOT, dir);
      step(`Typecheck ${dir}`, npm, ['run', 'typecheck'], { cwd, env });
      step(`Lint ${dir}`, npm, ['run', 'lint'], { cwd, env });
      step(`Test ${dir}`, npm, ['test'], { cwd, env });
    }
    if (targets.some((t) => t.kind === 'jetbrains')) {
      step('Typecheck the plugin sidecar', npm, ['run', 'typecheck'], { cwd: SIDECAR, env });
      step('Check the JetBrains plugin', gradlew, ['check', '--console=plain'], { cwd: PLUGIN, env });
    }
    if (targets.some((t) => t.kind === 'desktop')) {
      step('Typecheck the desktop app', hutch, ['run', 'typecheck'], { cwd: DESKTOP, env });
      step('Test the desktop app', hutch, ['run', 'test'], { cwd: DESKTOP, env });
    }
    if (opts.mode === 'live') {
      step('Run real tasks on haiku, low effort (core: npm run test:live)', npm, ['run', 'test:live'], { cwd: CORE, env });
      step('Run a task in the background engine, and another machine over ssh (vscode: npm run test:live)', npm, ['run', 'test:live'], { cwd: EXTENSION, env });
    }
  });
}

// ---------- the run ----------

function preflight(targets, opts) {
  const dirs = TESTED.map((d) => path.join(ROOT, d));
  for (const dir of [...dirs, ...(targets.includes('jetbrains') ? [SIDECAR] : [])]) {
    if (!fs.existsSync(path.join(dir, 'node_modules'))) throw new Error(`${path.relative(ROOT, dir)} has no node_modules: run npm ci there first`);
  }
  if (targets.includes('desktop') && !fs.existsSync(path.join(DESKTOP, '.hutch', 'devkit'))) throw new Error('desktop has no Electrobun devkit: run hutch install in desktop/ first (desktop/README.md)');
  if (!fs.existsSync(path.join(ROOT, 'node_modules', '@semantic-release'))) throw new Error('the release tooling is not installed: run npm ci in the repo root');
  const paths = [...new Set(targets.flatMap((t) => TARGETS[t].paths))];
  const dirty = git('status', '--porcelain', '--', ...paths);
  if (dirty && !opts.dryRun) throw new Error(`uncommitted changes in ${paths.join(', ')}: a release builds what is committed. Commit or stash them, or use --dry-run.\n${dirty}`);
  if (dirty) console.log(`! uncommitted changes in ${paths.join(', ')}: the dry run builds them, though the versions are worked out from the commits`);
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch !== 'main') console.log(`! on ${branch}: semantic-release releases from main. This builds what ${branch} holds; after a squash merge, main holds the same content, and the next run starts from it.`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const names = opts.targets;
  preflight(names, opts);

  const plans = [];
  for (const name of names) plans.push(await plan(name, opts));
  console.log('\nRelease plan:');
  for (const p of plans) {
    console.log(p.due ? `  ${p.target.label}: ${p.release.tag} → ${p.tag}  (${p.why})` : `  ${p.target.label}: nothing to release, ${p.why}${opts.force && p.release ? `; rebuilt at ${p.release.version} (--force)` : ''}`);
  }
  const due = plans.filter((p) => p.due);
  const builds = opts.force ? plans.filter((p) => p.release) : due;
  if (!builds.length) {
    console.log('\nNothing to build.');
    return;
  }

  if (opts.mode !== 'build') runTests(opts, builds);

  const saved = builds.map((p) => snapshot(p.target));
  const artifacts = [];
  try {
    for (const p of builds) {
      const version = p.due ? p.version : p.release.version;
      writeVersion(p.target, version);
      if (p.due) writeChangelog(p.target, p.notes);
      if (p.target.kind === 'vscode') {
        const vsix = buildExtension(p.target, version);
        verifyExtension(p.target, vsix, version);
        artifacts.push(vsix);
        p.vsix = vsix;
      } else if (p.target.kind === 'desktop') {
        const dir = buildDesktop();
        verifyDesktop(dir, version);
        artifacts.push(dir);
      } else {
        const zip = buildPlugin(p.target, version);
        verifyPlugin(zip, version);
        artifacts.push(zip);
      }
    }
  } catch (e) {
    saved.forEach(restore);
    throw e;
  }

  // Recorded as semantic-release records a release: the version files and notes in one commit, tagged.
  const recorded = [];
  for (const [i, p] of builds.entries()) {
    if (opts.dryRun || !p.due) {
      restore(saved[i]);
      continue;
    }
    const files = [...p.target.versionFiles, p.target.changelog];
    git('add', '--', ...files);
    out('git', ['commit', '--quiet', '-F', '-', '--', ...files], { input: `chore(release): ${p.tag} [skip ci]\n\n${p.notes.trim()}\n` });
    git('tag', '-a', p.tag, '-m', p.tag);
    recorded.push(p.tag);
  }

  console.log('\nBuilt:');
  for (const a of artifacts) console.log(`  ${path.relative(ROOT, a)}`);
  if (opts.dryRun) console.log('\nDry run: the version files are as they were; nothing was committed or tagged.');
  if (recorded.length) {
    console.log(`\nRecorded ${recorded.join(', ')} (a chore(release) commit and a tag each). Next:`);
    console.log(`  git push --follow-tags        # the release commits and their tags`);
    for (const vsix of builds.filter((p) => recorded.includes(p.tag) && p.vsix).map((p) => p.vsix)) console.log(`  npx @vscode/vsce publish --packagePath ${path.relative(ROOT, vsix)}`);
    if (recorded.some((t) => t.startsWith(TARGETS.jetbrains.tagPrefix))) console.log('  (cd jetbrains && ./gradlew signPlugin publishPlugin), or upload the .zip at plugins.jetbrains.com');
    if (recorded.some((t) => t.startsWith(TARGETS.desktop.tagPrefix))) console.log('  the desktop app is in desktop/artifacts: sign and notarize it (desktop/README.md), then publish it');
  }
}

main().catch((e) => {
  console.error(`\n✖ ${e.message}`);
  process.exitCode = 1;
});
