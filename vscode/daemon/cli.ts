// `claudestrator`: Claudestrator's tasks from a shell. It talks to the background engine of the workspace folder (started
// if none runs) over its socket, as a window does, and does what the bridge does for a Claude Code terminal: list,
// start, follow, answer, stop, resume. Exit codes: 0 done, 1 failed or timed out (why on stderr), 2 a mistake in the
// arguments. A pipeline agent (AGENT_ENV) gets nothing from it.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { AGENT_ENV } from '../../core/src/settings';
import { daemonPaths, readInfo, readToken } from '../../core/src/daemon/discovery';
import { loadConfig } from '../../core/src/config';
import { loginShellPath, which } from '../../core/src/env';
import { claudeSignedIn } from '../../core/src/claude-auth';
import { applyEnvFile, envFile } from '../../core/src/env-file';
import { PairingFile, newCode, pairedWith } from '../../core/src/remote/pairing';
import { botIdOf, botTokenFrom, httpTelegram, parseMe } from '../../core/src/remote/telegram';
import { importTask, settleImport } from '../../core/src/handoff-import';
import { reconcileHandoff } from '../../core/src/handoff-send';
import { handOverTask, sendFailure } from '../../core/src/handoff-task';
import { sshPipe, sshReceiver, tarOf } from '../../core/src/handoff-ssh';
import { finishOffer, offerArchive, readOffer } from '../../core/src/handoff-offer';
import { machinesFile, parseMachines, sshProcess } from '../../core/src/machines';
import { TaskService } from '../../core/src/store';
import { resolveLayout } from '../../core/src/state';
import { DaemonClient } from '../src/daemon-client';
import { USAGE, parseArgs, type CliCommand } from './cli-args';
import { appliesChanges, needsYes } from '../../core/src/protocol';
import { SKILLS } from '../../core/src/skills';
import { formatReport, formatScenarios, formatTasks, formatTranscriptLine } from './cli-format';
import type { EngineHost } from '../../core/src/daemon/discovery';
import type { TaskReport, WaitUntil } from '../../core/src/bridge';

/** Which build's engine it talks to: the launcher says so for a host whose build has no package.json beside it (JetBrains). */
const HOST_ENV = 'CLAUDESTRATOR_CLI_HOST';
const VERSION_ENV = 'CLAUDESTRATOR_CLI_VERSION';
/** The workspace folder when none is found from here: the desktop app's Claudestrator directory, as its launcher says. */
const WORKSPACE_ENV = 'CLAUDESTRATOR_CLI_WORKSPACE';
/** How often `log --follow` looks for more. */
const FOLLOW_MS = 500;

class CliError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const out = (text: string): void => void process.stdout.write(`${text}\n`);
const err = (text: string): void => void process.stderr.write(`${text}\n`);

/**
 * The workspace folder: the one given, else the nearest one up from here with a .claudestrator/config.yaml, else the
 * one the launcher names.
 */
async function findWorkspace(given: string | null): Promise<string> {
  if (given) return fs.promises.realpath(path.resolve(given)).catch(() => {
    throw new CliError('no_workspace', `${given} is not a folder`);
  });
  let dir = await fs.promises.realpath(process.cwd());
  for (;;) {
    if (await fs.promises.access(path.join(dir, '.claudestrator', 'config.yaml')).then(() => true, () => false)) return dir;
    const up = path.dirname(dir);
    if (up === dir) {
      const fallback = process.env[WORKSPACE_ENV];
      if (fallback) return findWorkspace(fallback);
      throw new CliError('no_workspace', 'no .claudestrator/config.yaml here or above: run it in a Claudestrator workspace, or pass --workspace <dir>');
    }
    dir = up;
  }
}

/** This build: its host and version, and the folder it treats as the extension's. */
async function build(): Promise<{ host: EngineHost; version: string; extensionDir: string }> {
  const extensionDir = path.resolve(__dirname, '..', '..', '..');
  const named = process.env[HOST_ENV];
  const host: EngineHost = named === 'jetbrains' || named === 'desktop' ? named : 'vscode';
  const fromEnv = process.env[VERSION_ENV];
  if (fromEnv) return { host, version: fromEnv, extensionDir };
  const pkg: unknown = JSON.parse(await fs.promises.readFile(path.join(extensionDir, 'package.json'), 'utf8').catch(() => '{}'));
  const version = typeof pkg === 'object' && pkg !== null && typeof (pkg as { version?: unknown }).version === 'string' ? (pkg as { version: string }).version : null;
  if (!version) throw new CliError('no_build', `no version for this build: set ${VERSION_ENV}`);
  return { host, version, extensionDir };
}

/** What an answer that needs --yes would send out, or write into the repos' settings. */
function yesRefusal(r: TaskReport, option: string): string {
  const does = appliesChanges(r.checkpoint!.id, option) ? "writes an agent's changes to these files into the repos' settings, which Claude Code and VS Code then act on; read them on the dashboard." : 'sends this out (a push and its PRs, a review on a PR, or a Jira comment).';
  return [`${option} at ${r.checkpoint!.id} ${does}`, `Answer again with --yes once the person you work for asked for it:`, `  claudestrator answer ${r.taskId} ${option} --yes`, '', r.checkpoint!.text.trim()].join('\n');
}

interface WaitForArgs {
  client: DaemonClient;
  taskId: string;
  until: WaitUntil[];
  timeoutS: number | null;
  json: boolean;
}

async function waitFor({ client, taskId, until, timeoutS, json }: WaitForArgs): Promise<number> {
  const r = await client.call({ method: 'wait', params: { taskId, until, timeoutMs: timeoutS === null ? null : timeoutS * 1000 }, opts: { timeoutMs: null } });
  if (json) out(JSON.stringify(r));
  else out(formatReport(r.report));
  if (r.matched) return 0;
  // A timeout proves nothing was done meanwhile only once its status says so.
  err(`claudestrator: ${taskId} is not at ${until.join(' or ')} after ${timeoutS} s; it may still get there. Look with: claudestrator status ${taskId}`);
  return 1;
}

/** The newest transcript of a task: its current (or last) step's. */
async function latestTranscript(taskDir: string): Promise<string | null> {
  const dir = path.join(taskDir, 'transcripts');
  const names = (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.ndjson')).sort();
  const last = names[names.length - 1];
  return last ? path.join(dir, last) : null;
}

interface LogArgs {
  client: DaemonClient;
  taskId: string;
  follow: boolean;
  lines: number;
}

async function log({ client, taskId, follow, lines }: LogArgs): Promise<number> {
  const report = await client.call({ method: 'task', params: { taskId } });
  let file = await latestTranscript(report.taskDir);
  if (!file && !follow) {
    out(`${taskId} has no agent output yet.`);
    return 0;
  }
  let read = 0;
  const print = async (tail: boolean): Promise<void> => {
    if (!file) return;
    const all = (await fs.promises.readFile(file, 'utf8').catch(() => '')).split('\n');
    const complete = all.slice(0, -1); // the last piece may be a line still being written
    const fresh = complete.slice(read).map(formatTranscriptLine).filter((l): l is string => l !== null);
    read = complete.length;
    for (const l of tail ? fresh.slice(-lines) : fresh) out(l);
  };
  if (file) out(`== ${path.basename(file, '.ndjson')}`);
  await print(true);
  if (!follow) return 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, FOLLOW_MS));
    const newest = await latestTranscript(report.taskDir);
    if (newest && newest !== file) {
      await print(false);
      file = newest;
      read = 0;
      out(`== ${path.basename(file, '.ndjson')}`);
    }
    await print(false);
  }
}

/** The bot of this machine, which needs no workspace and no engine: its token is the environment's, its pairing a file of the user's. */
async function telegramCommand(command: Extract<CliCommand, { cmd: 'telegram' }>): Promise<number> {
  const shown = (value: unknown, human: () => string): number => (out(command.json ? JSON.stringify(value) : human()), 0);
  const token = botTokenFrom({ stored: undefined, env: process.env });
  const botId = token ? botIdOf(token) : null;
  if (!token || botId === null) throw new CliError('no_token', `no bot token: put TELEGRAM_BOT_TOKEN=<token from @BotFather> in ${envFile(os.homedir())}`);
  // The bot's name, for the user to find it: not worth waiting long for, or failing for.
  const bot = await Promise.race([httpTelegram(token).call('getMe', {}).then((v) => parseMe(v).username, () => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000).unref())]);
  const file = new PairingFile(os.homedir());
  if (command.action === 'pair') {
    const pending = newCode({ botId, now: Date.now() });
    // Whom it writes to is paired anew; what it writes about stays as chosen.
    await file.write({ ...(await file.read()), paired: null, pending });
    const result = { bot, code: pending.code, expiresAt: pending.expiresAt };
    return shown(result, () => `Send the bot${bot ? ` @${bot}` : ''} this within 10 minutes:\n/start ${pending.code}\nThe bot answers once the engine of this machine is running (claudestrator daemon ensure).`);
  }
  const state = await file.read();
  const paired = pairedWith(state, botId);
  const result = { bot, paired: paired ? paired.name : null, pendingCode: state.pending && state.pending.botId === botId && state.pending.expiresAt > Date.now() };
  return shown(result, () => `${bot ? `@${bot}` : 'the bot'}: ${paired ? `answers ${paired.name}` : 'paired with no one'}${result.pendingCode ? '; a code is waiting to be sent' : ''}`);
}

interface RunArgs {
  command: Exclude<CliCommand, { cmd: 'help' | 'skill' | 'telegram' }>;
  client: DaemonClient;
  ws: string;
  b: Awaited<ReturnType<typeof build>>;
}

async function run({ command, client, ws, b }: RunArgs): Promise<number> {
  const json = 'json' in command && command.json;
  const show = (value: unknown, human: () => string): number => (out(json ? JSON.stringify(value) : human()), 0);
  switch (command.cmd) {
    case 'tasks': {
      const tasks = await client.call({ method: 'tasks', params: {} });
      return show(tasks, () => formatTasks(tasks));
    }
    case 'scenarios': {
      const list = await client.call({ method: 'scenarios', params: {} });
      return show(list, () => formatScenarios(list));
    }
    case 'start': {
      const text = command.repos.length ? `${command.text} --repos ${command.repos.join(',')}` : command.text;
      const r = await client.call({ method: 'start', params: { text, ...(command.scenario && { scenario: command.scenario }), ...(command.once && { once: true }) } });
      const said = r.skipped === 'reviewed' ? 'already reviewed the commit it is at: none started' : r.skipped === 'running' ? 'still reviews it: none started' : r.created ? 'started' : 'is already there: it goes on';
      if (!command.wait || r.skipped) return show(r, () => `${r.taskId} ${said}`);
      if (!json) out(`${r.taskId} ${said}`);
      return waitFor({ client, taskId: r.taskId, until: command.until, timeoutS: command.timeoutS, json });
    }
    case 'status': {
      const r = await client.call({ method: 'task', params: { taskId: command.taskId } });
      return show(r, () => formatReport(r));
    }
    case 'explain': {
      const r = await client.call({ method: 'task', params: { taskId: command.taskId } });
      return show(r.why, () => (r.why.length ? r.why.join('\n') : `${r.taskId}: ${r.status}`));
    }
    case 'wait':
      return waitFor({ client, taskId: command.taskId, until: command.until, timeoutS: command.timeoutS, json });
    case 'answer': {
      const r = await client.call({ method: 'task', params: { taskId: command.taskId } });
      if (!r.checkpoint) throw new CliError('no_question', `${command.taskId} waits for no answer now (${r.status})`);
      if (needsYes(r.checkpoint.id, command.option) && !command.yes) throw new CliError('needs_yes', yesRefusal(r, command.option));
      await client.call({ method: 'answer', params: { taskId: command.taskId, option: command.option, at: r.checkpoint.at, ...(command.feedback && { feedback: command.feedback }), ...(command.yes && { confirmed: true }) } });
      return show({ taskId: command.taskId, answered: r.checkpoint.id, option: command.option }, () => `${command.taskId}: ${command.option} (${r.checkpoint!.id}); it goes on`);
    }
    case 'stop':
      await client.call({ method: 'stop', params: { taskId: command.taskId } });
      return show({ taskId: command.taskId, stopped: true }, () => `${command.taskId} stopped; resume it to go on from the same step`);
    case 'resume':
      await client.call({ method: 'resume', params: { taskId: command.taskId } });
      return show({ taskId: command.taskId, resumed: true }, () => `${command.taskId} goes on`);
    case 'log':
      return log({ client, taskId: command.taskId, follow: command.follow, lines: command.lines });
    case 'daemon': {
      const paths = daemonPaths({ home: os.homedir(), workspace: ws, host: b.host, version: b.version });
      if (command.action === 'ensure') {
        // A call starts it if none runs.
        const status = await client.call({ method: 'status', params: {} });
        const info = await readInfo(paths);
        const token = await readToken(paths);
        if (!info || !token) throw new CliError('not_running', 'the background engine went away as it started');
        // Its token on stdout, only when asked: the desktop reads it over ssh and keeps it in memory.
        if (command.print) return show({ socket: info.socket, token, protocol: info.protocol, pid: info.pid, version: info.version }, () => JSON.stringify({ socket: info.socket, token, protocol: info.protocol, pid: info.pid, version: info.version }));
        return show(status, () => `The background engine runs (process ${status.pid}).`);
      }
      const info = await readInfo(paths);
      if (!info) return show({ running: false }, () => `No background engine runs for ${ws}.`);
      if (command.action === 'status') {
        const status = await client.call({ method: 'status', params: {} });
        return show(status, () => [`process ${status.pid}, build ${status.version}${status.draining ? ', draining' : ''}`, `windows and clients: ${status.clients}`, `running: ${status.running.join(', ') || 'none'}`, `log: ${paths.log}`].join('\n'));
      }
      if (command.whenIdle) {
        await client.call({ method: 'drain', params: {} });
        return show({ draining: true, pid: info.pid }, () => `The background engine (process ${info.pid}) takes no new task and exits once its own are through.`);
      }
      if (b.host === 'desktop') throw new CliError('desktop', `the engine is Claudestrator, the desktop app (process ${info.pid}): quit it there`);
      process.kill(info.pid, 'SIGTERM');
      return show({ stopped: true, pid: info.pid }, () => `The background engine (process ${info.pid}) stops; its tasks resume from the same step.`);
    }
    case 'handoff': {
      if (command.action === 'send') {
        const file = machinesFile(os.homedir());
        const listed = parseMachines(await fs.promises.readFile(file, 'utf8').catch(() => ''));
        const machine = listed.machines.find((m) => m.name === command.to);
        if (!machine) throw new CliError('no_machine', `${file} has no machine named ${command.to}${listed.machines.length ? ` (it has: ${listed.machines.map((m) => m.name).join(', ')})` : ''}${listed.errors.length ? `; ${listed.errors.join('; ')}` : ''}`);
        const loaded = await loadConfig({ workspace: ws });
        if (!loaded.ok) throw new CliError('config', `the config of ${ws} has errors: ${loaded.errors.map((d) => d.message).join('; ')}`);
        const layout = await resolveLayout({ workspace: ws });
        const store = new TaskService({ layout });
        const receiver = sshReceiver({ machine, ssh: sshProcess(), pipe: sshPipe() });
        // A try left half done is finished first: the machine says whether the task came in.
        const earlier = await reconcileHandoff({ taskId: command.taskId, store, receiver });
        if (earlier.status === 'handed_off') return show({ status: 'handed_off', to: earlier.to }, () => `${command.taskId} is on ${earlier.to}: an earlier handoff of it was settled now`);
        if (earlier.status === 'pending' || earlier.status === 'busy') throw new CliError('pending', earlier.status === 'busy' ? `${command.taskId} is being run or handed over by another process` : `an earlier handoff of ${command.taskId} is not settled: ${earlier.reason}`);
        const result = await handOverTask({ taskId: command.taskId, store, config: loaded.config, layout, workspace: ws, machine: os.hostname(), to: machine.name, receiver });
        const failed = sendFailure({ result, to: machine.name });
        if (failed) {
          if (json) out(JSON.stringify(result));
          else err(`claudestrator: ${failed}`);
          return 1;
        }
        return show(result, () => `${command.taskId} is on ${machine.name}, stopped; resume it there: ssh ${machine.ssh} then claudestrator resume ${command.taskId}`);
      }
      if (command.action === 'offer' && command.to !== null) {
        const offer = await client.call({ method: 'offer', params: { taskId: command.taskId, to: command.to } });
        return show({ offer }, () => `${command.taskId} is stopped here and offered to ${offer.to}: it goes on there as soon as Claudestrator there reaches this machine`);
      }
      if (command.action === 'offer') {
        const layout = await resolveLayout({ workspace: ws });
        const offer = await readOffer({ layout, taskId: command.taskId });
        if (!command.tar) return show({ offer }, () => (offer ? `${command.taskId} is offered to ${offer.to} (handoff ${offer.handoffId})` : `${command.taskId} is offered to no machine`));
        if (!offer) throw new CliError('no_offer', `${command.taskId} is offered to no machine`);
        const tarred = tarOf(offerArchive(layout, command.taskId));
        tarred.stream.pipe(process.stdout);
        await tarred.done;
        return 0;
      }
      if (command.action === 'taken') {
        const layout = await resolveLayout({ workspace: ws });
        const r = await finishOffer({ store: new TaskService({ layout }), layout, taskId: command.taskId, handoffId: command.handoffId, received: !command.refused });
        return show(r, () => (r.handedOff ? `${command.taskId} is handed off: it goes on at the machine that took it` : `${command.taskId} stays here, stopped`));
      }
      if (command.action === 'settle') {
        const settled = await settleImport({ layout: await resolveLayout({ workspace: ws }), taskId: command.taskId, handoffId: command.handoffId });
        return show(settled, () => (settled.received ? `${command.taskId} came in` : `${command.taskId} did not come in, and this handoff of it will not`));
      }
      const loaded = await loadConfig({ workspace: ws });
      if (!loaded.ok) throw new CliError('config', `the config of ${ws} has errors: ${loaded.errors.map((d) => d.message).join('; ')}`);
      const r = await importTask({
        archive: path.resolve(command.folder),
        layout: await resolveLayout({ workspace: ws }),
        workspace: ws,
        here: { config: loaded.config, ...(await claudeHere()) },
      });
      if (json) out(JSON.stringify(r));
      else if (r.ok) out(`${r.taskId} ${r.already ? 'was received already' : 'received, stopped'}; resume it to go on: claudestrator resume ${r.taskId}`);
      else for (const b of r.blocks) err(`claudestrator: ${b.message}`);
      return r.ok ? 0 : 1;
    }
    default: {
      const unknown: never = command;
      throw new CliError('usage', `unknown command ${JSON.stringify(unknown)}`);
    }
  }
}

/** Whether Claude Code is found here, and if so whether it is signed in: what a task handed over needs to run. */
async function claudeHere(): Promise<{ claude: boolean; signedIn?: boolean }> {
  // The PATH of the shell this runs in first, as `claude` there means; then a login shell's, for an ssh command that has only the bare one.
  const found = await which('claude', `${process.env.PATH ?? ''}${path.delimiter}${await loginShellPath()}`);
  return found === null ? { claude: false } : { claude: true, signedIn: await claudeSignedIn(found) };
}

async function main(argv: readonly string[]): Promise<number> {
  const p = parseArgs(argv);
  if (!p.ok) {
    err(`claudestrator: ${p.error}\n\n${USAGE}`);
    return 2;
  }
  if (p.command.cmd === 'help') {
    out(USAGE);
    return 0;
  }
  if (p.command.cmd === 'skill') {
    out(SKILLS.find((s) => s.name === 'claudestrator-cli')!.files['SKILL.md']!.trimEnd());
    return 0;
  }
  // The keys of a machine nobody sits at: before anything starts or reaches the engine, which then has them too.
  for (const note of (await applyEnvFile({ file: envFile(os.homedir()), env: process.env })).skipped) err(`claudestrator: ${envFile(os.homedir())}: ${note}`);
  const json = 'json' in p.command && p.command.json;
  const fail = (code: string, message: string): number => {
    err(json ? JSON.stringify({ error: { code, message } }) : `claudestrator: ${message}`);
    return 1;
  };
  // A pipeline agent's shell, or a check it changed: starting, answering and stopping tasks is the person's to do.
  if (process.env[AGENT_ENV]) return fail('agent', 'an agent of a Claudestrator task cannot drive Claudestrator: tasks, answers and pushes are for the person it works for');
  let client: DaemonClient | null = null;
  try {
    if (p.command.cmd === 'telegram') return await telegramCommand(p.command);
    const ws = await findWorkspace(p.workspace);
    const b = await build();
    client = new DaemonClient({
      root: ws,
      home: os.homedir(),
      version: b.version,
      // The desktop app's engine is the app: it runs, or it is opened; none is started from here.
      main: b.host === 'desktop' ? null : path.join(__dirname, 'main.js'),
      extensionDir: b.extensionDir,
      host: b.host,
      snapshot: null,
      onPush: () => undefined,
      onPid: () => undefined,
      log: (level, message) => level !== 'info' && err(`claudestrator: ${message}`),
      fallback: () => undefined,
    });
    return await run({ command: p.command, client, ws, b });
  } catch (e) {
    const x = e as Error & { code?: unknown };
    return fail(typeof x.code === 'string' ? x.code : 'failed', x.message || String(e));
  } finally {
    client?.dispose();
  }
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (e: Error) => {
    err(`claudestrator: ${e.stack || e.message}`);
    process.exitCode = 1;
  }
);
