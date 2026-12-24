// The desktop app's main thread: the window with the dashboard, the menu, native dialogs and notifications. The
// engine runs in a worker (src/engine/worker.ts, bundled to engine/worker.js), started first so it loads while the
// window opens; nothing here waits for it.
import { homedir } from 'node:os';
import { join } from 'node:path';
// The SDK's parts one by one, not its index: that one also loads WebGPU and the updater, which the app never uses.
import * as ApplicationMenu from 'electrobun/bun/app-menu';
import { BrowserView } from 'electrobun/bun/browser-view';
import { BrowserWindow } from 'electrobun/bun/browser-window';
import { BuildConfig } from 'electrobun/bun/build-config';
import events from 'electrobun/bun/events';
import { Screen } from 'electrobun/bun/native';
import { RESOURCES_FOLDER } from 'electrobun/bun/paths';
import * as Utils from 'electrobun/bun/utils';
import pkg from '../../package.json';
import { LOG_FILE, type FromEngine, type ToEngine } from '../shared/protocol';
import type { DashboardRPC, PageMessage } from '../shared/rpc';
import type { Route } from '../../../core/src/wire';
import { placeFrame, readFrame, frameSaver, type Frame } from './frame';
import { acceptFirstMouse } from './click-through';
import { appMenu, clickedAction, type MenuAction } from './menu';
import { Tray } from 'electrobun/bun/tray';
import { QUIT_BUTTONS, onWindowClosed, quitChoice, quitQuestion, trayAction, trayMenu } from './background';
import { answer } from './requests';

/** Where the app keeps its settings, the engine's small state and its log (Application Support on macOS). */
const storageDir = Utils.paths.userData;
/** The Claudestrator directory until one is chosen in Settings: its config, tasks, plans and worktrees. */
const defaultRoot = join(homedir(), 'Claudestrator');
const REPO_URL = 'https://github.com/appstead/claudestrator';
/** How long agents get to stop cleanly when the app quits (the JetBrains sidecar gives them as long). */
const QUIT_GRACE_MS = 5000;

// ---------- the engine ----------

const engine = new Worker(join(RESOURCES_FOLDER, 'app', 'engine', 'worker.js'));
const toEngine = (msg: ToEngine): void => engine.postMessage(msg);
toEngine({ type: 'init', storageDir, defaultRoot, version: pkg.version });

engine.onmessage = (event: MessageEvent<FromEngine>) => void fromEngine(event.data);
engine.onerror = (e) => {
  console.error('[desktop] the engine stopped', e.message);
  void Utils.showMessageBox({ type: 'error', title: 'Claudestrator', message: 'The engine stopped.', detail: `${e.message}\n\nThe log: ${join(storageDir, LOG_FILE)}`, buttons: ['OK'] });
};

/** When the last box about an engine error was shown. */
let lastErrorBox = 0;

async function fromEngine(msg: FromEngine): Promise<void> {
  switch (msg.type) {
    case 'ready':
      return;
    case 'fatal':
      console.error('[desktop] the engine could not start', msg.message);
      await Utils.showMessageBox({ type: 'error', title: 'Claudestrator', message: 'Claudestrator could not start.', detail: msg.message, buttons: ['OK'] });
      return;
    case 'error': {
      // One box a minute at most: an error that repeats is in the log.
      if (Date.now() - lastErrorBox < 60_000) return;
      lastErrorBox = Date.now();
      const { response } = await Utils.showMessageBox({ type: 'warning', title: 'Claudestrator', message: 'The engine hit an error and goes on.', detail: `${msg.message}\n\nThe log has the details.`, buttons: ['OK', 'Show Log'] });
      if (response === 1) Utils.openPath(join(storageDir, LOG_FILE));
      return;
    }
    case 'posts':
      // One RPC message for the batch: one encryption and one socket frame, however much an agent streamed.
      return void page?.rpc.send.host(msg.msgs);
    case 'revealDashboard':
      return openWindow();
    case 'notify':
      if (msg.notice.whenAway && focused) return;
      return Utils.showNotification({ title: msg.notice.title, body: msg.notice.body });
    case 'req':
      try {
        toEngine({ type: 'res', id: msg.id, ok: true, data: await answer(msg.request) });
      } catch (e) {
        toEngine({ type: 'res', id: msg.id, ok: false, error: (e as Error).message });
      }
      return;
    case 'stopped':
      return finishQuit();
    case 'running':
      running = msg.count;
      return void tray?.setMenu(trayMenu(running));
    default: {
      const unhandled: never = msg;
      return unhandled;
    }
  }
}

// ---------- the window ----------

const frameFile = join(storageDir, 'window.json');
const saveFrame = frameSaver(frameFile);
const displays = Screen.getAllDisplays();
let frame: Frame = placeFrame({ saved: await readFrame(frameFile), workAreas: displays.map((d) => d.workArea), primary: displays.find((d) => d.isPrimary)?.workArea });
let page: { win: BrowserWindow; rpc: ReturnType<typeof dashboardRpc> } | undefined;
let focused = false;

function dashboardRpc() {
  return BrowserView.defineRPC<DashboardRPC>({
    handlers: { requests: {}, messages: { page: (msg: PageMessage) => toEngine({ type: 'page', msg }), shown: ({ visible }) => toEngine({ type: 'dashboardShown', visible }) } },
  });
}

/** How many tasks run now (the engine says so as it changes). */
let running = 0;
/** The tray icon, while the window is closed and tasks run (Linux and Windows). */
let tray: Tray | undefined;

function showTray(): void {
  if (tray) return;
  tray = new Tray({ title: 'Claudestrator', image: 'views://tray.png', template: false, width: 16, height: 16 });
  tray.setMenu(trayMenu(running));
  tray.on('tray-clicked', (event) => {
    const action = trayAction(event);
    if (action === 'show') openWindow();
    else if (action === 'quit') Utils.quit();
  });
}

function hideTray(): void {
  tray?.remove();
  tray = undefined;
}

/** Shows the dashboard: the window in front, on `route` when given; a closed window opens again. */
function openWindow(route?: Route): void {
  hideTray();
  if (page) {
    page.win.show();
    page.win.activate();
    if (route) toEngine({ type: 'dashboard', route, reveal: true });
    return;
  }
  const rpc = dashboardRpc();
  const win = new BrowserWindow({ title: 'Claudestrator', url: 'views://dashboard/index.html', frame, rpc });
  page = { win, rpc };
  win.on('close', () => {
    page = undefined;
    focused = false;
    toEngine({ type: 'dashboardClosed' });
    // On macOS the app stays, and its agents keep working: the Dock icon opens the window again. Elsewhere it goes
    // on in the tray while tasks run.
    const next = onWindowClosed({ platform: process.platform, running });
    if (next === 'quit') Utils.quit();
    else if (next === 'tray') showTray();
  });
  win.on('focus', () => (focused = true));
  win.on('blur', () => (focused = false));
  win.on('resize', (e) => moved(e, true));
  win.on('move', (e) => moved(e, false));
  toEngine({ type: 'dashboard', ...(route && { route }), reveal: true });
}

function moved(event: unknown, sized: boolean): void {
  const d = typeof event === 'object' && event !== null ? (event as { data?: Partial<Frame> }).data : undefined;
  if (!d || typeof d.x !== 'number' || typeof d.y !== 'number') return;
  frame = { ...frame, x: d.x, y: d.y, ...(sized && typeof d.width === 'number' && typeof d.height === 'number' && { width: d.width, height: d.height }) };
  saveFrame(frame);
}

// ---------- the menu ----------

const { isPackaged } = BuildConfig.getSync();
ApplicationMenu.setApplicationMenu(appMenu({ devTools: !isPackaged }));
ApplicationMenu.on('application-menu-clicked', (event) => {
  const action = clickedAction(event);
  if (action) onMenu(action);
});

function onMenu(action: MenuAction): void {
  switch (action.kind) {
    case 'go':
      return openWindow({ name: action.screen });
    case 'newTask':
      return openWindow({ name: 'newtask' });
    case 'command':
      openWindow();
      return toEngine({ type: 'command', command: action.command });
    case 'reload':
      return page?.win.webview.loadURL('views://dashboard/index.html');
    case 'devTools':
      return page?.win.webview.toggleDevTools();
    case 'showLog':
      Utils.openPath(join(storageDir, LOG_FILE));
      return;
    case 'help':
      Utils.openExternal(REPO_URL);
      return;
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

// ---------- the app ----------

// The Dock icon with no window open.
events.on('reopen', () => openWindow());

/**
 * Quitting stops the agents first, so their tasks resume from the same step next time: the first quit is held until
 * the engine says they stopped (or QUIT_GRACE_MS passed), then the app quits for real.
 */
let quit: 'no' | 'asking' | 'stopping' | 'go' = 'no';
events.on('before-quit', (event: { response?: { allow: boolean } }) => {
  if (quit === 'go') return;
  event.response = { allow: false };
  if (quit !== 'no') return;
  if (running === 0) return stopAndQuit();
  // Tasks run: they may keep going with the window closed instead.
  quit = 'asking';
  void askQuit();
});

async function askQuit(): Promise<void> {
  const { message, detail } = quitQuestion(running);
  const { response } = await Utils.showMessageBox({ type: 'question', title: 'Claudestrator', message, detail, buttons: [...QUIT_BUTTONS], defaultId: 1, cancelId: 2 });
  quit = 'no';
  const choice = quitChoice(response);
  if (choice === 'stop') return stopAndQuit();
  if (choice === 'hide') page?.win.close();
}

function stopAndQuit(): void {
  quit = 'stopping';
  toEngine({ type: 'shutdown' });
  setTimeout(finishQuit, QUIT_GRACE_MS);
}

function finishQuit(): void {
  if (quit === 'go') return;
  quit = 'go';
  Utils.quit();
}

// Back from another app, the first click on the window is a click, not only the window coming forward.
const clickThrough = acceptFirstMouse();
if (clickThrough) console.error('[desktop] the first click on the window only brings it forward:', clickThrough);

// The app opens on Start: which Claude account the agents run under (the first time, only the tile that adds one),
// unless you had it remember the account for this workspace.
openWindow({ name: 'start', launch: true });
