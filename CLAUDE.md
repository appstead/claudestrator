# claudestrator

Claudestrator: a pipeline of Claude Code agents (plan → your approval → code and tests per repo → parallel review with fix rounds → confirmed push). One engine, several hosts:

| Folder | What | Notes |
|---|---|---|
| `core/` | engine (`src/`) and dashboard page (`page/`) | imports no editor API; tests in `test/` (unit, end to end against `test/fixtures/fake-claude.ts`, `live/` on real Claude Code); `scripts/build-page.mjs` builds the page into a host's folder; `src/remote/` is the phone: the Telegram bot, the hub every window joins, the Mini App's page server and its tunnels; `plugins/catalog.json` is the plugin catalog Add plugin offers (read online from `main`, this copy when offline): a new plugin is an entry there, with the setup a clone of it needs |
| `vscode/` | the VS Code extension | `extension.ts` wires `activate()`; `src/orchestrator.ts` drives the engine, `src/panel.ts` is the page's session (its requests answered by `src/rpc/`), `src/webview-panel.ts` shows it in a webview, `src/tree.ts` the task list; preview harness in `test/harness/`; `scripts/design-sync/` rebuilds the Penpot file's Screens page from the dashboard (its README) |
| `jetbrains/` | the plugin for IntelliJ-based IDEs | Kotlin (`src/main/kotlin`) around a Node sidecar (`sidecar/`) that bundles `vscode/src` + `core/src` with `vscode` shimmed (`core/src/vscode-shim.ts`); see its README |
| `desktop/` | the desktop app (Electrobun) | one Bun process: the window, menu and native dialogs on the main thread (`src/bun`), the engine (`vscode/src` + `core/src` on the same shim) in a worker (`src/engine`), the page in the system webview (`src/view`); see its README |

The root `package.json` is release tooling only (semantic-release rules, husky). Releases come from `scripts/release.mjs`: `npm run release:vsix | release:jetbrains | release:desktop | release:all`, or `npm run release -- <build|test|live> <vsix|jetbrains|desktop|all…> [--dry-run]`.

## Build

Everything is TypeScript (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). Compiler options live in the root `tsconfig.base.json`; each package's `tsconfig.json` extends it.

- `core/`: `npm ci`, then `npm run build | typecheck | lint | test`, `test:live`, `test:live:forges`, `eval`. Build output in `dist/` (`dist/page` is the page).
- `vscode/`: needs `npm ci` in `core/` first. Its `tsc` has `rootDir: ".."` and compiles `core/src` with it: `dist/vscode/extension.js` (`main`), `dist/core/src/*`, and the page in `dist/page`. `npm test` runs the host's tests (`dist/vscode/test`); `test:live` runs a task in the background engine on real Claude Code, then `test:live:ssh` (another machine over a real sshd it starts itself).
- `jetbrains/`: `npm ci` in `core/`, `vscode/` (the `@types/vscode` the sidecar is checked against) and `sidecar/`; `./gradlew runIde | buildPlugin | verifyPlugin`. `buildPlugin` runs the sidecar's build.
- `desktop/`: `npm ci` in `core/` and `vscode/`, then `hutch install` in `desktop/` (Bun and the Electrobun devkit); `hutch run start | dev | build | test | typecheck`. Scripts go through `hutch run` (`hutch build`/`hutch test` are hutch's own).

The page's scripts (`core/page/*.ts`) are plain browser scripts with no imports, typechecked together (`tsconfig.page.json`) and transpiled one by one. Every host lists them in the same order: `PAGE_SCRIPTS` in `vscode/src/panel.ts`, `SCRIPTS` in `jetbrains/.../ui/PageHtml.kt`, the `<script>` tags of `desktop/src/view/index.html` (the release script checks they agree). A host that is not VS Code tells the page so with `window.__csHost` (the desktop sets `'desktop'`) for the few texts that differ. The phone's page (the Telegram Mini App) runs `core/page/telegram.ts` first, which sets `'telegram'` and the `body.cs-phone` class; no host lists it, the page server (`core/src/remote/server.ts`) loads it before the others, and `core/page/mini.ts`, the phone's own bar and screens, after them. What the phone may ask is `REMOTE_METHODS` (`core/src/requests.ts`): a new request is the computer's only until it is added there, and a button of one the phone may not ask is hidden under `body.cs-phone` (`app.css`).

## Rules

`.claude/rules/git.md` (commit format with folder scope, release behaviour, no AI attribution), `.claude/rules/typescript.md`, `.claude/rules/principles.md`, and the `ts-performance` skill for host hot paths. The only git hook is husky's `commit-msg`, activated by the root `npm install`. CI (`ci.yml`) and `release.yml` are paused (`workflow_dispatch` only): run the checks locally.

## Writing code

- What more than one host needs goes in `core/`. A host folder holds only what talks to its editor.
- Data from outside arrives as `unknown` and is narrowed once, at the boundary: config YAML, `~/.claude` files, hook payloads, stream-json, webview and sidecar messages, editor settings.
- The page's CSS uses only the `--cs-*` design tokens declared at the top of `core/page/app.css`. Host theme variables (`--vscode-*`) are read there and nowhere else, and components have no colour literals. Light and high-contrast variants key on the `<body>` class that VS Code sets; the JetBrains plugin sets the same class (`ThemeCss.bodyClass()`).
- What the host and the page say to each other is typed in `core/src/wire.ts` (types only: the page cannot load modules). The host receives a page message as `unknown` (`PageSession.onMessage`) and narrows it; the page reads replies through the same types (`core/page/globals.d.ts`).
- Functions with 3+ positional parameters take an options object. Edges (fs, process runner, git, clock) come in as small interfaces where a test needs a fake.
- No `*Sync` I/O in the extension host (`ts-performance`).
- Add a test for logic changes: in `core/test` for the engine, the page and the shim, in `vscode/test` for the extension's host code, in `desktop/test` (`bun test`) for the desktop app's own.
- Delete dead code. No flags or parameters "for the future".
