// Renders card.html into the repository's social preview (1280×640, what GitHub's settings take) and the README's
// banner (1280×400, at twice the pixels), in headless Chrome over its DevTools protocol. Run after logo.py:
//   node .github/art/shoot.mjs        (CHROME=/path/to/chrome when it is not in /Applications)
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SHOTS = [
  { layout: 'social', width: 1280, height: 640, scale: 1, out: 'social-preview.png' },
  { layout: 'banner', width: 1280, height: 400, scale: 2, out: 'banner.png' },
];
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = mkdtempSync(join(tmpdir(), 'cs-shoot-'));
const browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

try {
  const url = await new Promise((resolve, reject) => {
    let err = '';
    browser.stderr.on('data', (d) => {
      err += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) resolve(m[1]);
    });
    browser.on('exit', (code) => reject(new Error(`Chrome exited (${code}) before it listened:\n${err}`)));
  });
  const ws = new WebSocket(url);
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
  let id = 0;
  const pending = new Map();
  const waiters = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method) for (const w of waiters.splice(0)) w(m);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params, ...(sessionId && { sessionId }) }));
    });

  for (const shot of SHOTS) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: shot.width, height: shot.height, deviceScaleFactor: shot.scale, mobile: false }, sessionId);
    await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId);
    await send('Page.navigate', { url: `${pathToFileURL(join(here, 'card.html')).href}?layout=${shot.layout}` }, sessionId);
    // Drawn once its fonts and pictures are in.
    await send('Runtime.evaluate', { expression: 'new Promise((r) => (document.readyState === "complete" ? r() : addEventListener("load", r))).then(() => document.fonts.ready).then(() => Promise.all([...document.images].map((i) => i.decode().catch(() => {}))))', awaitPromise: true }, sessionId);
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: shot.width, height: shot.height, scale: 1 } }, sessionId);
    writeFileSync(join(here, shot.out), Buffer.from(data, 'base64'));
    console.log(`${shot.out}: ${shot.width * shot.scale}×${shot.height * shot.scale}, ${Math.round(Buffer.byteLength(data, 'base64') / 1024)} KB`);
    await send('Target.closeTarget', { targetId });
  }
  ws.close();
} finally {
  // Chrome writes its profile until it is gone: the folder goes after it.
  const exited = browser.exitCode === null ? once(browser, 'exit') : Promise.resolve();
  browser.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
