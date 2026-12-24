// Renders the app icon (assets/icon.svg) into assets/icon.iconset, the PNG sizes macOS wants, which the build turns
// into the bundle's .icns (electrobun.config.ts, `mac.icons`). Run it after changing the SVG; macOS only: it renders
// in headless Chrome, which keeps what is round the tile transparent (Quick Look paints it white), and scales with sips.
//
// Usage: bun scripts/icon.ts        (CHROME=/path/to/chrome when it is not in /Applications)
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = resolve(import.meta.dir, '..');
const svg = join(here, 'assets', 'icon.svg');
const out = join(here, 'assets', 'icon.iconset');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const run = (cmd: string[]): void => {
  const r = Bun.spawnSync(cmd, { stdout: 'ignore', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`${cmd[0]} failed: ${r.stderr.toString().trim()}`);
};

const tmp = mkdtempSync(join(tmpdir(), 'cs-icon-'));
try {
  const master = join(tmp, 'icon.png');
  run([chrome, '--headless=new', `--user-data-dir=${join(tmp, 'profile')}`, '--hide-scrollbars', '--force-device-scale-factor=1', '--default-background-color=00000000', '--window-size=1024,1024', `--screenshot=${master}`, pathToFileURL(svg).href]);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // iconutil's names: icon_<size>x<size>[@2x].png, each @2x twice the pixels of its size.
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const px = size * scale;
      const file = join(out, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`);
      run(['sips', '-z', String(px), String(px), master, '--out', file]);
    }
  }
  renameSync(master, join(here, 'assets', 'icon.png'));
  console.log(`rendered ${out} and assets/icon.png`);
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
