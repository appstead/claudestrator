# mockups

The redesign's screens, dark and light: HTML written by small Node functions, drawn in headless Chrome, and rebuilt in
the Penpot file as editable layers (the pages **Redesign · …**). They are what the page (`core/page`) is being changed
to; what the page is now, `../design-sync` puts in the same file.

| File | Does |
|---|---|
| `style.css` | the tokens of both themes and the pieces (buttons, pills, cards) |
| `lib.mjs` | the shell, the rail, the tabs, the score (`score()`: a task's steps left to right) and its small form (`mini()`) |
| `screens/*.mjs` | the screens: work, apps, setup, narrow panel and phone, foundations, the rest, and the score's hard cases |
| `shoot.mjs` | draws them into `out/` (`.png` to look at, `.json` for Penpot) and says what runs over its board |
| `manifest.mjs` | says which board goes where (`out/screens.json`) |
| `contrast.mjs` | checks that every text colour reads (4.5:1) on its grounds |
| `serve.mjs`, `tools.js`, `builder.js`, `walker.js` | the way into Penpot, as in `../design-sync` |

## Run

```sh
npm ci
node contrast.mjs
node shoot.mjs && node shoot.mjs light     # or some: node shoot.mjs home,plan light
node manifest.mjs
node serve.mjs
```

Onest and JetBrains Mono come from Google Fonts, so drawing needs the network.

Then, in Penpot, with the MCP plugin connected and its tab in front (a browser puts a tab behind to sleep), through
`execute_code`:

```js
await (0, eval)(await (await fetch('http://127.0.0.1:4799/tools.js?t=' + Date.now())).text())(storage);
return await storage.go('Redesign · Screens · Dark');
```

Call `storage.go(page)` until `left` is 0. Boards whose drawing has not changed are skipped.

## The rules they follow

- Coral (`--you`) means one thing: it is your turn. The main button is near-white on dark and near-black on light.
- A state is told by its mark's shape as well as its colour.
- A task's steps run left to right with a lane per repository. A fix round does not lengthen the row (a frame says
  "Round 2 of 3"); more than three repositories fold into one card; finished steps of a long scenario fold into one.
  A narrow panel keeps the steps vertical, the phone a small strip.
- Plugins are apps in the rail: githor is Git, jiraffe Jira, cchand Cloud, prowl Reviews.
