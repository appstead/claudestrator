// Draws the mockups in headless Chrome: out/<board>[--light].html, .png to look at and .json (walker.js) for Penpot.
//
//   node shoot.mjs [board,board…] [light]     PART=0 PARTS=3 draws a third of them, to run three at once
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch } from '../design-sync/cdp.mjs';
import { boards } from './boards.mjs';

const here = import.meta.dirname;
const out = path.join(here, 'out');
const css = fs.readFileSync(path.join(here, 'style.css'), 'utf8');
const walker = fs.readFileSync(path.join(here, 'walker.js'), 'utf8');
const FONTS = 'https://fonts.googleapis.com/css2?family=Onest:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=block';

const part = Number(process.env.PART ?? 0);
const parts = Number(process.env.PARTS ?? 1);
const args = process.argv.slice(2);
const light = args.includes('light');
const named = args.find((a) => a !== 'light');
const wanted = named ? named.split(',') : Object.keys(boards).filter((_, i) => i % parts === part);

fs.mkdirSync(out, { recursive: true });
const chrome = await launch({ profile: path.join(out, `.chrome${part}`), width: 1440, height: 900, port: 9377 + part });
try {
  for (const key of wanted) {
    const { html, w = 1440, h = 900 } = boards[key];
    const file = path.join(out, key + (light ? '--light' : ''));
    fs.writeFileSync(`${file}.html`, `<!DOCTYPE html><meta charset="utf-8"><link href="${FONTS}" rel="stylesheet"><style>${css}</style>
<body class="${light ? 'light' : ''}"><div id="app" style="width:${w}px;height:${h}px">${html}</div></body>`);
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await chrome.send('Page.navigate', { url: pathToFileURL(`${file}.html`).href });
    await chrome.sleep(350);
    await chrome.eval('document.fonts.ready.then(() => true)');
    await chrome.sleep(150);
    const over = await chrome.eval(`JSON.stringify([...document.querySelectorAll('.sheet, .sheet *')]
      .filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > ${w} + 1 || r.bottom > ${h} + 1); })
      .slice(0, 4).map((e) => e.className + ': ' + e.textContent.slice(0, 30)))`);
    fs.writeFileSync(`${file}.json`, await chrome.eval(walker));
    const shot = await chrome.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${file}.png`, Buffer.from(shot.data, 'base64'));
    console.log(path.basename(file), over === '[]' ? 'ok' : `runs over the board: ${over}`);
  }
} finally {
  chrome.close();
}
