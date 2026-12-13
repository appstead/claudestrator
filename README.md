<p align="center"><img src=".github/art/banner.png" alt="Claudestrator: a ticket in, reviewed draft PRs out, across all your repositories" width="100%"></p>

# Claudestrator

A ticket in, reviewed draft PRs out, across several repos: a pipeline of Claude Code agents that plan, wait for your approval, write the code and tests in each repo, review it in parallel with fix rounds, and push once you confirm. What it does and how to use it: [the extension's README](vscode/README.md).

| Folder | What | Ships as |
|---|---|---|
| [`core/`](core) | the engine and the dashboard page, shared by every host | part of each host |
| [`vscode/`](vscode) | the VS Code extension | `.vsix` (VS Code Marketplace, Open VSX) |
| [`jetbrains/`](jetbrains) | the plugin for IntelliJ-based IDEs: Kotlin around a Node sidecar that runs the engine | `.zip` (JetBrains Marketplace) |
| [`desktop/`](desktop) | the desktop app: the engine and the dashboard in an Electrobun window, no editor needed | `.dmg` and an update archive |

## Develop

```bash
npm ci                                   # release tooling and the commit-msg hook
(cd core && npm ci && npm test)
(cd vscode && npm ci && npm test)
(cd jetbrains/sidecar && npm ci && npm run build)
(cd jetbrains && ./gradlew runIde)
(cd desktop && hutch install && hutch run start)   # see desktop/README.md for hutch
```

## Release

```bash
npm run release:vsix        # the VS Code extension: tests, then the .vsix
npm run release:jetbrains   # the JetBrains plugin: tests, then the .zip
npm run release:desktop     # the desktop app: tests, then the .dmg and update archive
npm run release:all         # every target at once
npm run release -- live vsix jetbrains --dry-run   # any mode (build, test, live), any targets, without recording
```

The script (`scripts/release.mjs`, `--help`) works out each target's next version from the conventional commits since its last tag (`claudestrator-v*`, `jetbrains-claudestrator-v*`, `desktop-claudestrator-v*`), builds and verifies the artifact, and records the release as a `chore(release)` commit and a tag.

## License

Copyright (C) 2026 Yurii Bondar

[GNU AGPL-3.0-or-later](LICENSE). You may use, study, modify and share this code, but any modified version or
larger work that includes it, including a service that people use over a network, must be released under the
same license with its complete source code. Using it in closed-source software is not permitted.
