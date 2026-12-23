// Writes out/screens.json: which board goes on which Penpot page, and where. Run it after shoot.mjs, for both themes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { boards } from './boards.mjs';

const here = import.meta.dirname;
const out = path.join(here, 'out');
/** Page (its theme is added) → rows: the y they start at, the step between boards, the boards. */
const PAGES = {
  'Redesign · Screens': [
    [0, 1540, ['home', 'plan', 'build', 'findings', 'push', 'tasks', 'search', 'empty', 'newtask']],
    [1100, 1540, ['git', 'jira', 'cloud', 'reviews', 'checkouts', 'servers', 'cloudtasks', 'appsetup']],
    [2200, 1540, ['agents', 'scenarios', 'repos', 'plugins', 'browse', 'integrations', 'phone', 'settings', 'editor', 'setsafe', 'setrest']],
    [3300, 1540, ['failed', 'report', 'rounds', 'manyrepos', 'longflow']],
  ],
  'Redesign · Panel, phone, start': [
    [0, 500, ['narrowHome', 'narrowTask', 'narrowMenu', 'phoneHome', 'phoneApps', 'phonePlan']],
    [1100, 1540, ['start', 'first', 'vscode']],
  ],
  'Redesign · Foundations': [[0, 1540, ['found', 'comps']]],
};

const placed = [];
for (const [theme, suffix] of [['Dark', ''], ['Light', '--light']]) {
  for (const [page, rows] of Object.entries(PAGES)) {
    for (const [y, step, keys] of rows) {
      keys.forEach((key, i) => {
        const file = `${key}${suffix}.json`;
        // A board built from the same drawing carries the same stamp, and is not built again.
        const stamp = createHash('md5').update('v3').update(fs.readFileSync(path.join(out, file))).digest('hex');
        placed.push({ file, name: boards[key].name, page: `${page} · ${theme}`, x: i * step, y, stamp });
      });
    }
  }
}
fs.writeFileSync(path.join(out, 'screens.json'), JSON.stringify({ boards: placed }));
// Penpot's plugin takes a picture as its bytes.
for (const name of fs.readdirSync(path.join(here, 'images'))) {
  fs.writeFileSync(path.join(out, name.replace('.png', '.img.json')), JSON.stringify([...fs.readFileSync(path.join(here, 'images', name))]));
}
console.log(`${placed.length} boards from ${Object.keys(boards).length} mockups`);
