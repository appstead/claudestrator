## [0.8.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.7.3...desktop-claudestrator-v0.8.0) (2026-12-01)

### Features

* **core:** a check the sandbox gives no Docker points to the repo's services ([07d82c2](https://github.com/yurii-bondar/claudestrator/commit/07d82c2a17faa81df51cec2f4cb203edfce60d53))
* **core:** a Claude Code session in a terminal reports its state to Claudestrator ([562a70c](https://github.com/yurii-bondar/claudestrator/commit/562a70c7db88b9897d9ecaebe1d5d610a8326318))
* **core:** a Claude Code skill teaches a session to drive Claudestrator from its shell, publishing answers left to you ([b7f2e4f](https://github.com/yurii-bondar/claudestrator/commit/b7f2e4ffbe1f71f733b61e5fc580c4d01d562943))
* **core:** a finished task stays marked new until you open it ([30672c1](https://github.com/yurii-bondar/claudestrator/commit/30672c11259684981b05d785f7bdcf6579f19c05))
* **core:** a host on the shim hands its settings to the background engine, as VS Code's declared ones ([4016e94](https://github.com/yurii-bondar/claudestrator/commit/4016e9477923ac6844e1f47adec9d295159c6d6f))
* **core:** a repo's config names services its checks need: what starts them, when they are ready, their variables ([bc38bb8](https://github.com/yurii-bondar/claudestrator/commit/bc38bb88dfa8c87c34929ba5942bbd6c23bf049f))
* **core:** a sound when a task needs you or finishes, off by default ([f9c6d29](https://github.com/yurii-bondar/claudestrator/commit/f9c6d29bec37ae115a33321737da4f544929a02b))
* **core:** a task says why it waits: a question, another window, the usage limit, parallelTasks, a quiet agent ([ab96d5a](https://github.com/yurii-bondar/claudestrator/commit/ab96d5a0e5fef548b92bcb3e2f1137ea6780cbac))
* **core:** a task the background engine runs says so, not that another window runs it ([b103b7b](https://github.com/yurii-bondar/claudestrator/commit/b103b7b5df246c18e6d91a5a61bf34bc1f1a8b33))
* **core:** config.yaml keeps its earlier versions, and you restore one from the Scenarios page ([ac2a612](https://github.com/yurii-bondar/claudestrator/commit/ac2a612cb9b64c98a73dc557dc9d8c5550b21a55))
* **core:** machines over ssh: their tasks, checkpoints, answers, stop and resume ([ab7bd2b](https://github.com/yurii-bondar/claudestrator/commit/ab7bd2baebc30340c181bc0575730881b6dbaaac))
* **core:** red checks show the services they wait for, and your yes lets them run ([eb81466](https://github.com/yurii-bondar/claudestrator/commit/eb81466cccd9c53bb17f10080693ca7540a5cd88))
* **core:** services start before a repo's checks, are waited for, and stop when no task needs them ([eba7232](https://github.com/yurii-bondar/claudestrator/commit/eba7232cc8fd19fad51b35db2ce5d4086fe5b581))
* **core:** the background engine's protocol carries the bridge's operations: tasks, scenarios, start, answer, stop, resume, wait ([effca5b](https://github.com/yurii-bondar/claudestrator/commit/effca5b033dfdad84e344c2718dbd1c483558080))
* **core:** the background engine's protocol, how a window finds it, and when it exits ([6502954](https://github.com/yurii-bondar/claudestrator/commit/650295436e90e1f28aebccf83fa1b2f832460c08))
* **core:** the dashboard lists the tasks of your other machines, with their questions, answer, stop and resume ([7766b10](https://github.com/yurii-bondar/claudestrator/commit/7766b109200944f704d9b8123748d8b9d6d3b9ad))
* **core:** the desktop app's engine is found where a background engine is ([b7cc42b](https://github.com/yurii-bondar/claudestrator/commit/b7cc42bdc5ebef79ad9342c692d662a74d558dd8))
* **core:** the terminal's Claude waits for a task's checkpoint or end with wait_task ([f103b52](https://github.com/yurii-bondar/claudestrator/commit/f103b527fa55ab59da569585ec51c1df86336246))
* **desktop:** closing the window keeps running tasks going; quitting asks first ([f27d40c](https://github.com/yurii-bondar/claudestrator/commit/f27d40c97127000d5e53543a09a5760de86f3601))
* **desktop:** the command line reaches the app's tasks: its engine listens on a socket while it runs, and File → Install the Command-Line Tool ([3ea7187](https://github.com/yurii-bondar/claudestrator/commit/3ea71874dc6f0e9ea23487a95325465d1285c300))
* **desktop:** the dashboard lists the tasks of your other machines, from ~/.claudestrator/machines.yaml over ssh ([e8c3567](https://github.com/yurii-bondar/claudestrator/commit/e8c35679d24b13485d4ad9f8b7f10eccdaf88073))
* **vscode:** a background engine process runs tasks without a window ([1b06dc2](https://github.com/yurii-bondar/claudestrator/commit/1b06dc26222ef489409a979189071f6451e93ee0))
* **vscode:** a claudestrator command line starts, waits for, answers and stops tasks ([71d79b8](https://github.com/yurii-bondar/claudestrator/commit/71d79b8bfa251d28292a6f7f6905db80ab41cd35))
* **vscode:** an earlier config.yaml is put back after you confirm ([4c6691d](https://github.com/yurii-bondar/claudestrator/commit/4c6691db52737bfcab6fe38d50cfe2289dd9938d))
* **vscode:** claudestrator --skill prints the skill, and the command line asks --yes of the answers the core names as publishing ([51fc7dc](https://github.com/yurii-bondar/claudestrator/commit/51fc7dc6c8e2ade0514b6117d6f10fbcb781ca6f))
* **vscode:** claudestrator daemon ensure --print starts the engine and says how to reach it, for another machine over ssh ([4fd0ab1](https://github.com/yurii-bondar/claudestrator/commit/4fd0ab1afba90323d3b2d015b536b12f41073b26))
* **vscode:** Fix in chat and the other terminals show whether they work, wait for you or finished ([1b20dfe](https://github.com/yurii-bondar/claudestrator/commit/1b20dfe093536df803b46d9d4dee0fc35db7117b))
* **vscode:** Repos & checks show a repo's services, and you let them run there or on red checks ([edfd72b](https://github.com/yurii-bondar/claudestrator/commit/edfd72bc777012df7742e9d48107d0dcbe772bac))
* **vscode:** the background engine serves the bridge's operations over its socket ([ca26bd8](https://github.com/yurii-bondar/claudestrator/commit/ca26bd85f663340ea2da695147397d605f6dcc6e))
* **vscode:** the command line reaches the desktop app's engine, which it never starts or stops, in the app's directory by default ([4749317](https://github.com/yurii-bondar/claudestrator/commit/47493171009292eb21591965b2e7ae5187006cff))
* **vscode:** the dashboard plays a sound when a task needs you, if you turn it on ([360f5df](https://github.com/yurii-bondar/claudestrator/commit/360f5dfd5fe2dda4b94064766e6c98c3b8f044b6))
* **vscode:** the dashboard's host answers, stops and resumes the tasks of other machines, asking before one sends something out ([b40c0fa](https://github.com/yurii-bondar/claudestrator/commit/b40c0fa7e68bc5315b2f5e4705cd8c9c0da7d033))
* **vscode:** the Tasks view and the status bar mark new results ([1a793f3](https://github.com/yurii-bondar/claudestrator/commit/1a793f3f1ca0a4b5c9da4cca1d751c386d7cf3f1))
* **vscode:** with claudestrator.background on, tasks keep running after the window closes ([f6a87ce](https://github.com/yurii-bondar/claudestrator/commit/f6a87cec5f1f0ff6680275211a3d220557f6e6f9))

### Bug Fixes

* **core:** a Jira comment whose token or MCP servers cannot be asked fails in the task's log, not as an unhandled rejection ([43c016a](https://github.com/yurii-bondar/claudestrator/commit/43c016a5c11b927dda436a4fdb030787848a8ec9))
* **core:** a lock or lease taken over is let go only by whoever holds it ([008d1dc](https://github.com/yurii-bondar/claudestrator/commit/008d1dcf7dc887b3e054aef9692f39a9e4563ef5))
* **core:** a machine whose ssh link dropped no longer says its engine went away ([94ea837](https://github.com/yurii-bondar/claudestrator/commit/94ea8371405ef7acee6329ca8350deb86b725470))
* **core:** a question about a tool call is shown on its own member's line, and answered leaves no timer behind ([e022674](https://github.com/yurii-bondar/claudestrator/commit/e022674b8c6aaa60c96178bdecc838b377add6f4))
* **core:** a run that failed is no longer told as ended before its failure is known ([71b9184](https://github.com/yurii-bondar/claudestrator/commit/71b918455fdb729500c461714ff174fd2b0c60b2))
* **core:** a run whose lease or services fail to let go still ends here, and is not left "already running" ([1fbe124](https://github.com/yurii-bondar/claudestrator/commit/1fbe1245de1ac718f3e23d92d5f501d7b1345bb1))
* **core:** a second wait for an agent's turn is refused, not left to take the first one's answer ([4307a83](https://github.com/yurii-bondar/claudestrator/commit/4307a8301f9308230eaba1564a9f1e41bd1e71ad))
* **core:** agents and checks cannot reach the background engine's socket or token ([a902115](https://github.com/yurii-bondar/claudestrator/commit/a902115bf4e7b45072fd9a0dbeb6015629d2e1fe))
* **core:** pipeline agents cannot drive Claudestrator from their shell ([aa05cae](https://github.com/yurii-bondar/claudestrator/commit/aa05caec22b5d936a74e403cf76e34c459285b2b))
* **core:** Stop ends every check, hook and pause of a task, also when the members of a Parallel each run one ([3a165f1](https://github.com/yurii-bondar/claudestrator/commit/3a165f1283051d62f03b3a67e88a1e8b2f6aaa6b))
* **core:** the background engine's socket gets a short path also where the temp folder's is long (macOS) ([caac1e2](https://github.com/yurii-bondar/claudestrator/commit/caac1e2b111dd282ceb7c6f3897e88b9f31b045e))
* **core:** the engine's messages name no editor, and a host says what stopped its tasks ([7f5c533](https://github.com/yurii-bondar/claudestrator/commit/7f5c533054513bc73368efe125e1350f7f4bcc54))
* **core:** the members of a Parallel share what is left of the budget, not each spend all of it ([807af6e](https://github.com/yurii-bondar/claudestrator/commit/807af6e507a9365e08b680b76fb564937d678ac3))
* **core:** the Repos page reads its repos at once, each repo's git calls too, instead of one after another ([a46f00f](https://github.com/yurii-bondar/claudestrator/commit/a46f00f8e952b336a7636f7881e4cf9d1f1fafb3))
* **core:** the task store keeps the events of recent tasks only, and a transcript read never waits out a streaming agent ([c813365](https://github.com/yurii-bondar/claudestrator/commit/c813365a712997e1ee6773ca5838d935f8f4144c))
* **core:** turning the sandbox off warns that the guard alone does not stop a command that hides what it does ([9892701](https://github.com/yurii-bondar/claudestrator/commit/9892701aea7063d1ce27bd997bade7bba82a6d8b))
* **core:** wait_task sees a task that another window or the background engine runs reach where it waits for ([dfb13ed](https://github.com/yurii-bondar/claudestrator/commit/dfb13ed6602c2306b5f1bacd96f6a7510aab136a))
* **desktop:** tasks stopped because the app quit say so, not "VS Code closed the workspace" ([b6008c8](https://github.com/yurii-bondar/claudestrator/commit/b6008c89b6400c166751c6e4068454408a5f2680))
* the background engines of VS Code and of a JetBrains IDE on one folder run apart, instead of draining each other ([f29cf89](https://github.com/yurii-bondar/claudestrator/commit/f29cf8967c524a5e2bb6cb35838f6b0edbbe5fe6))
* **vscode:** a claudestrator launcher installed from the JetBrains IDE is not rewritten by VS Code, nor the other way round ([17546e2](https://github.com/yurii-bondar/claudestrator/commit/17546e283c6d26c6a43c86cf513b82ce3a59b72d))
* **vscode:** reading the accounts, the models or Claude Code's path that fails says so in the log, not as an unhandled rejection ([584933c](https://github.com/yurii-bondar/claudestrator/commit/584933c937e53e79a9a4fd047498cc0c2b201bf1))
* **vscode:** tasks stopped by a closing window or a stopping background engine say which ([6fdc579](https://github.com/yurii-bondar/claudestrator/commit/6fdc57973ad860a203df37eee4196bf1a589d566))
* **vscode:** the task list, the dashboard and the quick pick share one reading of the tasks on a change ([5f7033b](https://github.com/yurii-bondar/claudestrator/commit/5f7033bb8d1698c442f22942de2d57724e4642d1))

## [0.7.3](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.7.2...desktop-claudestrator-v0.7.3) (2026-11-27)

### Bug Fixes

* **core:** agent cards in a row share one height, their footer at the bottom ([8f9e926](https://github.com/yurii-bondar/claudestrator/commit/8f9e92640f0926b7429b166bdc6849c78c6b4bc0))

## [0.7.2](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.7.1...desktop-claudestrator-v0.7.2) (2026-11-26)

### Bug Fixes

* **core:** hide a diagram's side panel from beside Fit again, and unfold the rail from its top ([fb1a6e2](https://github.com/yurii-bondar/claudestrator/commit/fb1a6e233ebecfa2527596ec7d4a701e17d6bb0f))

## [0.7.1](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.7.0...desktop-claudestrator-v0.7.1) (2026-11-26)

### Bug Fixes

* **core:** name the folded rail's icons on hover, and fold the side panel from itself ([a365dc0](https://github.com/yurii-bondar/claudestrator/commit/a365dc08c48b1f0b19caeca75a897a94682659af))

## [0.7.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.6.0...desktop-claudestrator-v0.7.0) (2026-11-26)

### Features

* **core:** fold the rail to its icons and hide a diagram's side panel ([023210a](https://github.com/yurii-bondar/claudestrator/commit/023210aec5d0de0f801a4b22c14f420fa40d87bd))

## [0.6.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.5.0...desktop-claudestrator-v0.6.0) (2026-11-26)

### Features

* **core:** scenarios as tiles, each with its actions in a ⋮ menu ([1e554e1](https://github.com/yurii-bondar/claudestrator/commit/1e554e1a36c8b79fc538063e6d3eb70aeb2604be))

## [0.5.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.4.0...desktop-claudestrator-v0.5.0) (2026-11-26)

### Features

* **core:** view any scenario as a diagram, from a menu on each one ([be3887d](https://github.com/yurii-bondar/claudestrator/commit/be3887d2718d2ff618e0ec19ee29778239da151a))

## [0.4.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.3.0...desktop-claudestrator-v0.4.0) (2026-11-26)

### Features

* **core:** join a branch's checks with all, any and not ([32fa7d4](https://github.com/yurii-bondar/claudestrator/commit/32fa7d43c9be29010d19364709394b2d3407cf23))
* **core:** let one agent run outside the sandbox and write named folders ([8030045](https://github.com/yurii-bondar/claudestrator/commit/8030045264c848deb77bcea84161242f394fca1c))
* **core:** start a task from a chosen branch, and plan against it ([4910809](https://github.com/yurii-bondar/claudestrator/commit/4910809b9b856bcdba0d01fbec643eb58794eb78))

### Bug Fixes

* **core:** name the guard token so an agent outside the sandbox still sends it ([b5a436a](https://github.com/yurii-bondar/claudestrator/commit/b5a436a197053acc930848e8103679469ad77fb9))

## [0.3.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.2.0...desktop-claudestrator-v0.3.0) (2026-11-18)

### Features

* **core:** a plan's open questions are answered in place: the planner's answer picked, its other answers, your own words, and a new task for the work an answer leaves out ([3d9e20e](https://github.com/yurii-bondar/claudestrator/commit/3d9e20eec5cc37bbf9a038208a9d31602030a98b))
* **core:** a reviewed pull request's findings can be fixed in a new task, on its branch ([94cfb85](https://github.com/yurii-bondar/claudestrator/commit/94cfb8552fdd7ccd06d1171911866527db336635))
* **core:** an agent can be given only some of the MCP servers, from its config or a server's menu on Integrations ([17c778a](https://github.com/yurii-bondar/claudestrator/commit/17c778afcdb2e3e934f625d4b70eb16aa7895f46))
* **core:** Claude Code in a terminal with Claudestrator in context: its agents as subagents, and a bridge to start and follow tasks ([f8c6c94](https://github.com/yurii-bondar/claudestrator/commit/f8c6c949e6adfc6159fc6cdd434da9b86123ccfd))
* **core:** Integrations folds Jira & Confluence and Bitbucket to their status until you open one ([b8d0baf](https://github.com/yurii-bondar/claudestrator/commit/b8d0baf75742fd8fc9848627514ee5c4f2194c27))
* **core:** sync repos: pull the default branch into the picked repos, resolve conflicts with Claude Code, and delete the branches it already holds ([2a2c088](https://github.com/yurii-bondar/claudestrator/commit/2a2c0883badccf4fc5d52be9ec092e694fca45a7))
* **core:** the composer's scenarios menu lists names only; what a scenario does shows on its info icon ([43a9dfb](https://github.com/yurii-bondar/claudestrator/commit/43a9dfbc0a75d4fe0b7022032760c68819cd0c04))
* **core:** the rail's tasks are folded under Tasks until you open them ([7bf3720](https://github.com/yurii-bondar/claudestrator/commit/7bf3720b30feac0db4a1f77262d8e62638104b25))
* **vscode:** agents with some MCP servers only are started without the tools of the others ([9a3beca](https://github.com/yurii-bondar/claudestrator/commit/9a3beca04b65cfb0b4d92da4100c93f9a03135f1))
* **vscode:** open Claude Code with Claudestrator from the rail or the command palette ([9cea0be](https://github.com/yurii-bondar/claudestrator/commit/9cea0be33d826cc6f8751ad21745f6f542f1491b))
* **vscode:** Repos & checks syncs the picked repos and deletes their merged branches once confirmed ([77e79b4](https://github.com/yurii-bondar/claudestrator/commit/77e79b4bf31b245a205107d094c7d5bd0fdc4920))

### Bug Fixes

* **core:** the composer's scenarios menu stays closed until its button opens it ([dc1a8a5](https://github.com/yurii-bondar/claudestrator/commit/dc1a8a5e6f5d025de3892159feb237f16e300ca4))
* **core:** unsetting a field of an agent the project's config does not name no longer fails, and leaves no empty entry ([beb191f](https://github.com/yurii-bondar/claudestrator/commit/beb191fea0e16aa459eca0fcb84b6d6dbf34b1a3))

## [0.2.0](https://github.com/yurii-bondar/claudestrator/compare/desktop-claudestrator-v0.1.0...desktop-claudestrator-v0.2.0) (2026-11-13)

### Features

* **core:** ⌘-click on a task opens it in a tab, in every host ([9b3ff4c](https://github.com/yurii-bondar/claudestrator/commit/9b3ff4cfd1eedfe994dd6640fadad74a5db24c88))
* **core:** a Jira ticket with sub-tasks splits into tasks of their own, which you start from the list ([f857a9a](https://github.com/yurii-bondar/claudestrator/commit/f857a9a18a8a700052f2dfd99b3289108f489752))
* **core:** a skill for looking into a task, beside the others in Settings → Skills ([e0b2120](https://github.com/yurii-bondar/claudestrator/commit/e0b21201da8696023b6fd0ba15537771df0d070e))
* **core:** a task can keep the computer awake while it runs, with caffeinate or systemd-inhibit ([c28ef77](https://github.com/yurii-bondar/claudestrator/commit/c28ef77d196e8f537386d8dac8aadcf587fda1a9))
* **core:** a workspace that is a git repository gets the repo icon in the rail ([246fab9](https://github.com/yurii-bondar/claudestrator/commit/246fab9e3c0bb078a83236da210543ddf5b2f094))
* **core:** MCP servers you hide count in no warning ([510be69](https://github.com/yurii-bondar/claudestrator/commit/510be697be6ea54541fa496069a789d24392e6fa))
* **core:** primary buttons wear the brand orange in VS Code and JetBrains, as in the desktop app ([0c1ab48](https://github.com/yurii-bondar/claudestrator/commit/0c1ab489bbde64cde62eca694c3bfcde71a891c1)), closes [#b0522f](https://github.com/yurii-bondar/claudestrator/issues/b0522f) [#a24826](https://github.com/yurii-bondar/claudestrator/issues/a24826)
* **core:** Settings → Skills adds Claude Code skills Claudestrator brings, first one for writing libraries ([5177b94](https://github.com/yurii-bondar/claudestrator/commit/5177b94db6981a34c84a272cb0bc08f82ef5dd19))
* **core:** skills for the workspace map and for config and checks, beside the library one ([36e9d5c](https://github.com/yurii-bondar/claudestrator/commit/36e9d5cde1a7595864efe9f0a6c0f0070b41659d))
* **core:** tasks opened in a tab stay over every screen, in the order you drag them to ([8600867](https://github.com/yurii-bondar/claudestrator/commit/86008678c62896c37ac31f30dc9f95f1076a492f))
* **core:** the rail starts with the workspace's folder, not a second Claudestrator ([8a218b2](https://github.com/yurii-bondar/claudestrator/commit/8a218b20f4807877659a5f49adf8376bec1cdb25))
* **vscode:** "Open in Tab" on a task's menu, in the dashboard's rail and the sidebar ([3831841](https://github.com/yurii-bondar/claudestrator/commit/3831841595261391a99f661e66d0d33b9667fadf))

### Bug Fixes

* **core:** a button whose region is drawn anew while it is pressed still gets the click ([0eee6c5](https://github.com/yurii-bondar/claudestrator/commit/0eee6c5e485169149f46ea6e543b07d034c5d337))
* **core:** agents, checks and git hooks get the PATH a terminal has, nvm's node included ([6f2abd4](https://github.com/yurii-bondar/claudestrator/commit/6f2abd4ec2cf33bee229d0c2dc71189166b406b6))
* **core:** the side rail names the account in use as Start does, with its alias ([c415bc7](https://github.com/yurii-bondar/claudestrator/commit/c415bc77d37cbdb1a1a1e4b03496e5be886f936a))
* **desktop:** the first click on the window, back from another app, is a click ([4b753f4](https://github.com/yurii-bondar/claudestrator/commit/4b753f42d79cabdca02492c890390382e68b4e15))
