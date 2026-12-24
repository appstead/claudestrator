# Claudestrator for JetBrains IDEs

The [Claudestrator](../vscode) extension for VS Code, as a plugin for WebStorm, IntelliJ IDEA, PyCharm, GoLand and the other IntelliJ-based IDEs. The dashboard, the task list, the status bar items and the notifications behave the same, because they are the same code.

## How it works

Nothing of the engine or the dashboard is rewritten. The plugin is a thin Kotlin shell around the code the VS Code extension runs: the core (`core/`) and the extension's host code (`vscode/src`):

```
 IDE (Kotlin)                                   Node process ("engine", started by the plugin)
┌──────────────────────────────┐   stdio, JSON  ┌──────────────────────────────────────────┐
│ tool window: task list       │ ◄────────────► │ sidecar/src/main.ts                       │
│ editor tab: JCEF browser ────┼── page ◄─► ────┤   Orchestrator + DashboardPanel           │
│   (core/page)                │                │   (vscode/src + core/src, unchanged)      │
│ status bar, notifications,   │                │ core/src/vscode-shim.ts                   │
│ settings, dialogs, terminals │ ◄── requests ──┤   stands in for the `vscode` module       │
└──────────────────────────────┘                └──────────────────────────────────────────┘
```

- **The page** (`core/page/*.ts`, built into the engine folder by the sidecar's build) is shown in the IDE's embedded browser. `acquireVsCodeApi()` and `--vscode-*` CSS variables are answered by the plugin (`PageHtml.kt`, `ThemeCss.kt`), so the page follows the IDE theme.
- **The engine** runs as a Node process. The build bundles it with esbuild, aliasing `vscode` to `core/src/vscode-shim.ts` (shared with the desktop app), which keeps settings and file watching itself and asks the IDE for everything an editor does (dialogs, opening files, terminals, secrets). The wire is one JSON object per line (`sidecar/src/protocol.ts` ↔ `engine/Protocol.kt`).
- **What `extension.ts` does** in VS Code (task list, status bar, notifications, commands) is Kotlin here: `ui/`, `Notifier.kt`, `actions/`.

When the extension's engine or page changes, nothing here changes unless the wire does: rebuild and the plugin has it.

| VS Code | JetBrains |
|---|---|
| Activity bar view "Tasks" | Tool window "Claudestrator" (left) |
| Dashboard webview panel | Editor tab (JCEF) |
| `claudestrator.*` settings | Settings | Tools | Claudestrator (+ the dashboard's own Settings) |
| Commands (`Claudestrator: …`) | Tools | Claudestrator, the tool window's title and gear menus, Find Action |
| Status bar items | Status bar widgets (tasks, Claude limits) |
| Secret storage (Atlassian token) | Password safe |
| Integrated terminal | A Claude Code session (Claudestrator terminal, Continue in terminal, Fix in chat, Fix review, Refine plan) runs in a terminal console with a tty, in the Run tool window, where you type to it; sign-ins run there as plain output; a command you answer yourself (`gh auth login`, installing the tool that keeps the computer awake) runs there with a tty too, and the tools are checked again when it ends |
| Editor context menu "Start a Task from Selection" | Editor context menu, same name |

### Tasks in the background

*Settings | Tools | Claudestrator → Keep tasks running after the IDE closes* (`claudestrator.background`) runs the tasks you start, resume or answer in a background engine of the project folder, with the same Node as the sidecar: `engine/dist/vscode/daemon/main.js`, the extension's background engine bundled like the sidecar. Close the IDE and the agents, checks and services go on; the IDE opened again finds the engine and shows its tasks as *Running in the background*. Its questions, files and lifetime are those of the extension's ([vscode/README.md, Tasks in the background](../vscode/README.md#tasks-in-the-background)); its folder is `~/.claudestrator/engines/<folder>-jetbrains-<version>/`. VS Code on the same folder has an engine of its own: a task runs in one of them at a time, and the other shows it as *Running in another window*.

*Tools | Claudestrator → Install the Command-Line Tool* puts `claudestrator` on the PATH, running this plugin's command line (`engine/dist/vscode/daemon/cli.js`) with the Node of the settings; it talks to this IDE's background engine. Its commands are the extension's ([vscode/README.md, The command line](../vscode/README.md#the-command-line)). Installed from VS Code, it is VS Code's: each keeps its own launcher up to date and leaves the other's alone.

## Requirements

- An IDE based on IntelliJ Platform **2026.2 or newer** (`since-build` 262) with JCEF. From 2026.2 the embedded browser is a plugin of its own (`com.intellij.modules.jcef`), bundled with every standard IDE; older IDEs keep it in the core under no plugin id, so one build cannot serve both.
- **Node.js 20+** on the `PATH` of your login shell, or its path in the settings. It is not bundled. 20 because the engine watches its task and config folders recursively, which Node supports on Linux only from 20.
- **Node.js 22.12+** for the sandbox the checks and git hooks run in (`policy.sandbox`, on by default): the engine ships Anthropic's sandbox-runtime and starts it with that Node. On Linux it also needs `bubblewrap`, `socat` and `ripgrep`, as Claude Code's own sandbox does. With an older Node a task says so before any agent runs.
- The same tools as the extension: Claude Code CLI, Git, GitHub CLI.

## Build and run

```bash
(cd ../core && npm ci)               # once: the engine's and the page's dependencies
(cd ../vscode && npm ci)             # once: the vscode types the sidecar is checked against
(cd sidecar && npm ci)               # once: esbuild
./gradlew runIde                     # an IDE with the plugin in a sandbox
./gradlew buildPlugin                # build/distributions/claudestrator-<version>.zip
./gradlew verifyPlugin               # Plugin Verifier against the IDEs in build.gradle.kts
```

`buildPlugin` runs `npm run build` in `sidecar/` itself, which bundles the engine and builds the page. The zip holds `lib/` (the Kotlin jar) and `engine/` (the bundled engine and the page's files, which Node needs as real files).

The JDK that runs Gradle is any 17+; the build downloads JDK 21 for compiling.

## Publishing to JetBrains Marketplace

Marketplace rules this project is set up for: a unique plugin id, English description (≥ 40 chars), vendor, license, `since-build` with no upper bound, no bundled Kotlin stdlib, only platform modules as dependencies (so it loads in every IDE), a notification group for everything it shows, no work on the UI thread, a clean Plugin Verifier run.

1. **Account and first upload.** Create the plugin at <https://plugins.jetbrains.com/plugin/add> and upload `build/distributions/claudestrator-<version>.zip` by hand. The first version is moderated (usually a few working days). Review the vendor entry (`plugin.xml` has a name and URL, no email: add one in the Marketplace profile if you want users to reach you).
2. **Token.** Marketplace → profile → *My Tokens*. Export it as `PUBLISH_TOKEN`.
3. **Signing** (required for `publishPlugin`):
   ```bash
   openssl genpkey -aes-256-cbc -algorithm RSA -out private_encrypted.pem -pkeyopt rsa_keygen_bits:4096
   openssl rsa -in private_encrypted.pem -out private.pem
   openssl req -key private.pem -new -x509 -days 365 -out chain.crt
   ```
   Then `CERTIFICATE_CHAIN` (contents of `chain.crt`), `PRIVATE_KEY` (contents of `private.pem`) and `PRIVATE_KEY_PASSWORD`. Keep the key out of git (`.gitignore` already skips it) and back it up: a plugin must keep being signed with the same chain.
4. **Release.** From the repo root, `npm run release:test` (or `release:build`, or `release:live` with one real task on haiku first): it works out the next `pluginVersion` from the commits since the last `jetbrains-claudestrator-v<version>` tag (`feat` → minor, `fix` → patch, a breaking change → major; the extension's commits count too, since the plugin bundles its engine), writes it with the release notes (`CHANGELOG.md`, and the plugin's change notes), builds and verifies the plugin (`verifyPluginStructure`, `verifyPlugin`), then commits and tags the release. Nothing is built when nothing changed since the last release. Then `./gradlew signPlugin publishPlugin`. `PUBLISH_CHANNEL=eap` publishes to the early-access channel first.

Marketplace asks for a stable plugin id: `bondevn.claudestrator` (in `plugin.xml`) is permanent once published.

## Not done yet

- **Publishing is manual.** `scripts/release.mjs` versions, builds, verifies and tags a release; signing and `publishPlugin` are run by hand, and there is no CI for it yet.
- **No automated tests** for the Kotlin side. The sidecar was exercised by hand over stdio (`init` → `dashboard` → page `boot` → `shutdown`); the engine's own tests stay in `claudestrator/`.
- **Texts that name VS Code.** A few lines of the page mention VS Code (for example "kept in VS Code's secret storage"). They are the extension's strings; making them host-aware is a change in `claudestrator/media`.
- **Windows and Linux** are untested; a command for a shell runs in `/bin/sh`, on Windows in PowerShell.
- **JetBrains Gateway / remote development:** JCEF is limited there; the dashboard may not open.
- **Command palette pickers** (`Answer…`, `Stop Task` without a selected task) exist as tree context menu items only.
