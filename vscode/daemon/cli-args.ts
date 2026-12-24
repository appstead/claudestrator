// What `claudestrator …` was asked to do, read from its arguments; a mistake in them is exit code 2 with why.
import type { WaitUntil } from '../../core/src/bridge';

export const WAIT_UNTIL: readonly WaitUntil[] = ['checkpoint', 'done', 'failed', 'stopped'];

export type CliCommand =
  | { cmd: 'help' }
  | { cmd: 'skill' }
  | { cmd: 'tasks' | 'scenarios'; json: boolean }
  | { cmd: 'start'; text: string; scenario: string | null; repos: string[]; once: boolean; wait: boolean; until: WaitUntil[]; timeoutS: number | null; json: boolean }
  | { cmd: 'status' | 'explain' | 'stop' | 'resume'; taskId: string; json: boolean }
  | { cmd: 'wait'; taskId: string; until: WaitUntil[]; timeoutS: number | null; json: boolean }
  | { cmd: 'answer'; taskId: string; option: string; feedback: string | null; yes: boolean; json: boolean }
  | { cmd: 'log'; taskId: string; follow: boolean; lines: number }
  | { cmd: 'daemon'; action: 'status' | 'stop'; whenIdle: boolean; json: boolean }
  /** Takes in a task another machine handed over: its archive, unpacked in `folder`. */
  | { cmd: 'handoff'; action: 'receive'; folder: string; json: boolean }
  /** The sender lost the link and asks whether the task came in; an import of it still on its way is stopped for good. */
  | { cmd: 'handoff'; action: 'settle'; taskId: string; handoffId: string; json: boolean }
  /** Hands a stopped task to a machine of ~/.claudestrator/machines.yaml, over ssh. */
  | { cmd: 'handoff'; action: 'send'; taskId: string; to: string; json: boolean }
  /**
   * What this machine offers of a task (handoff-offer.ts); with `tar`, its archive, as a tar stream on stdout; with
   * `to`, offers it to that machine first (stopped here if it runs), as Return on the phone does.
   */
  | { cmd: 'handoff'; action: 'offer'; taskId: string; to: string | null; tar: boolean; json: boolean }
  /** The machine offered the task says it came in there (or was refused): it is handed off here, or kept. */
  | { cmd: 'handoff'; action: 'taken'; taskId: string; handoffId: string; refused: boolean; json: boolean }
  /** The Telegram bot of this machine: a code to pair it with you (send it to the bot), and whom it answers. */
  | { cmd: 'telegram'; action: 'pair' | 'status'; json: boolean }
  /** Starts the engine if none runs; with --print, prints how to reach it (its socket and token), for the desktop's ssh. */
  | { cmd: 'daemon'; action: 'ensure'; print: boolean; json: boolean };

export type Parsed = { ok: true; command: CliCommand; workspace: string | null } | { ok: false; error: string };

export const USAGE = `claudestrator: start, follow, answer and stop Claudestrator's tasks from a shell.

  claudestrator tasks [--json]
  claudestrator scenarios [--json]
  claudestrator start "<text>" [--scenario <id>] [--repos a,b] [--once] [--wait] [--until checkpoint|done|failed|stopped]… [--timeout <s>] [--json]
  claudestrator status <task> [--json]
  claudestrator explain <task> [--json]
  claudestrator wait <task> [--until …]… [--timeout <s>] [--json]
  claudestrator answer <task> <option> [--feedback "<text>"] [--yes] [--json]
  claudestrator stop <task> | resume <task>
  claudestrator log <task> [--follow] [--lines <n>]
  claudestrator daemon status [--json] | daemon stop [--when-idle] | daemon ensure [--print]
  claudestrator handoff receive <folder> [--json]   takes in a task another machine handed over (its archive, unpacked in <folder>)
  claudestrator handoff send <task> --to <machine> [--json]   hands a stopped task to a machine of ~/.claudestrator/machines.yaml
  claudestrator handoff settle <task> <handoff> [--json]   says whether that task came in, and stops an import of it still on its way
  claudestrator handoff offer <task> [--to <machine> | --tar] [--json]   what this machine offers of the task; --to: offer it
                                   to that machine (it stops here), which takes it when it next reaches this one; --tar: its archive
  claudestrator handoff taken <task> <handoff> [--refused] [--json]   the machine offered it took it in (or refused it)
  claudestrator telegram pair | telegram status [--json]   pairs this machine's Telegram bot (TELEGRAM_BOT_TOKEN) with you
  claudestrator --skill        what a Claude Code session needs to know to use it (its claudestrator-cli skill)

  --workspace <dir>  the folder with .claudestrator/; else the nearest one up from here
  --once  for a hook: a pull request's review is not started when one of that scenario still runs on it, or reviewed its commit
  A wait with no --until ends at any of them; with no --timeout it waits as long as it takes.
  An answer that pushes, opens PRs or posts to Jira needs --yes, and so does applying an agent's changes to the repos' settings:
  without it, it prints what would go out, or be written.
  Exit codes: 0 done, 1 failed or timed out (why on stderr), 2 a mistake in the arguments.`;

/** Options that take a value. */
const VALUED = new Set(['--workspace', '--to', '--scenario', '--repos', '--until', '--timeout', '--feedback', '--lines']);
const FLAGS = new Set(['--json', '--once', '--wait', '--yes', '--follow', '--when-idle', '--print', '--help', '-h', '--skill', '--tar', '--refused']);

/** The options each command takes, besides --workspace. */
const TAKES: Record<string, readonly string[]> = {
  tasks: ['--json'],
  scenarios: ['--json'],
  start: ['--scenario', '--repos', '--once', '--wait', '--until', '--timeout', '--json'],
  status: ['--json'],
  explain: ['--json'],
  stop: ['--json'],
  resume: ['--json'],
  wait: ['--until', '--timeout', '--json'],
  answer: ['--feedback', '--yes', '--json'],
  log: ['--follow', '--lines'],
  daemon: ['--when-idle', '--print', '--json'],
  handoff: ['--json', '--to', '--tar', '--refused'],
  telegram: ['--json'],
};

export function parseArgs(argv: readonly string[]): Parsed {
  const words: string[] = [];
  const opts = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    const eq = /^(--[a-z-]+)=(.*)$/s.exec(a);
    const name = eq ? eq[1]! : a;
    if (VALUED.has(name)) {
      const value = eq ? eq[2]! : argv[++i];
      if (value === undefined) return { ok: false, error: `${name} needs a value` };
      opts.set(name, [...(opts.get(name) ?? []), value]);
    } else if (FLAGS.has(a)) opts.set(a, ['']);
    else if (a.startsWith('-') && a !== '-') return { ok: false, error: `unknown option ${a}` };
    else words.push(a);
  }
  const has = (o: string): boolean => opts.has(o);
  const one = (o: string): string | null => (opts.get(o) ?? []).slice(-1)[0] ?? null;
  const workspace = one('--workspace');
  if (has('--help') || has('-h')) return { ok: true, command: { cmd: 'help' }, workspace };
  if (has('--skill')) return { ok: true, command: { cmd: 'skill' }, workspace };
  const [cmd, ...rest] = words;
  if (cmd === undefined) return { ok: true, command: { cmd: 'help' }, workspace };
  const takes = TAKES[cmd];
  if (!takes) return { ok: false, error: `unknown command ${cmd}` };
  for (const o of opts.keys()) if (o !== '--workspace' && !takes.includes(o)) return { ok: false, error: `${cmd} takes no ${o}` };
  const json = has('--json');

  const until = (): WaitUntil[] | string => {
    const list = (opts.get('--until') ?? []).flatMap((u) => u.split(',')).map((u) => u.trim()).filter(Boolean);
    const wrong = list.find((u) => !(WAIT_UNTIL as readonly string[]).includes(u));
    if (wrong) return `--until ${wrong}: one of ${WAIT_UNTIL.join(', ')}`;
    return list.length ? [...new Set(list as WaitUntil[])] : [...WAIT_UNTIL];
  };
  const timeout = (): number | null | string => {
    const t = one('--timeout');
    if (t === null) return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : `--timeout ${t}: a number of seconds`;
  };
  const task = (): string | null => rest[0] ?? null;
  const exactly = (n: number, what: string): string | null => (rest.length === n ? null : `${cmd} takes ${what}`);

  switch (cmd) {
    case 'tasks':
    case 'scenarios': {
      const e = exactly(0, 'no arguments');
      return e ? { ok: false, error: e } : { ok: true, command: { cmd, json }, workspace };
    }
    case 'start': {
      const e = exactly(1, 'the task\'s text, in quotes');
      if (e) return { ok: false, error: e };
      const u = until();
      const t = timeout();
      if (typeof u === 'string') return { ok: false, error: u };
      if (typeof t === 'string') return { ok: false, error: t };
      if ((has('--until') || has('--timeout')) && !has('--wait')) return { ok: false, error: '--until and --timeout go with --wait' };
      const repos = (one('--repos') ?? '').split(',').map((r) => r.trim()).filter(Boolean);
      return { ok: true, command: { cmd, text: rest[0]!, scenario: one('--scenario'), repos, once: has('--once'), wait: has('--wait'), until: u, timeoutS: t, json }, workspace };
    }
    case 'status':
    case 'explain':
    case 'stop':
    case 'resume': {
      const e = exactly(1, 'a task id');
      return e ? { ok: false, error: e } : { ok: true, command: { cmd, taskId: task()!, json }, workspace };
    }
    case 'wait': {
      const e = exactly(1, 'a task id');
      const u = until();
      const t = timeout();
      if (e) return { ok: false, error: e };
      if (typeof u === 'string') return { ok: false, error: u };
      if (typeof t === 'string') return { ok: false, error: t };
      return { ok: true, command: { cmd, taskId: task()!, until: u, timeoutS: t, json }, workspace };
    }
    case 'answer': {
      const e = exactly(2, 'a task id and an option');
      return e ? { ok: false, error: e } : { ok: true, command: { cmd, taskId: rest[0]!, option: rest[1]!, feedback: one('--feedback'), yes: has('--yes'), json }, workspace };
    }
    case 'log': {
      const e = exactly(1, 'a task id');
      const lines = Number(one('--lines') ?? 40);
      if (e) return { ok: false, error: e };
      if (!Number.isInteger(lines) || lines < 1) return { ok: false, error: `--lines ${one('--lines')}: a number of lines` };
      return { ok: true, command: { cmd, taskId: task()!, follow: has('--follow'), lines }, workspace };
    }
    case 'daemon': {
      const [action] = rest;
      if (rest.length !== 1 || (action !== 'status' && action !== 'stop' && action !== 'ensure')) return { ok: false, error: 'daemon takes status, stop or ensure' };
      if (has('--when-idle') && action !== 'stop') return { ok: false, error: '--when-idle goes with daemon stop' };
      if (has('--print') && action !== 'ensure') return { ok: false, error: '--print goes with daemon ensure' };
      if (action === 'ensure') return { ok: true, command: { cmd, action, print: has('--print'), json }, workspace };
      return { ok: true, command: { cmd, action, whenIdle: has('--when-idle'), json }, workspace };
    }
    case 'handoff': {
      const [action, first, second] = rest;
      if (has('--to') && action !== 'send' && action !== 'offer') return { ok: false, error: '--to goes with handoff send or offer' };
      if (has('--tar') && action !== 'offer') return { ok: false, error: '--tar goes with handoff offer' };
      if (has('--to') && has('--tar')) return { ok: false, error: '--to offers the task, --tar sends what is offered: one of them' };
      if (has('--refused') && action !== 'taken') return { ok: false, error: '--refused goes with handoff taken' };
      if (action === 'receive' && rest.length === 2 && first) return { ok: true, command: { cmd, action, folder: first, json }, workspace };
      if (action === 'send' && rest.length === 2 && first) {
        const to = one('--to');
        return to ? { ok: true, command: { cmd, action, taskId: first, to, json }, workspace } : { ok: false, error: 'handoff send needs --to <machine>' };
      }
      if (action === 'settle' && rest.length === 3 && first && second) return { ok: true, command: { cmd, action, taskId: first, handoffId: second, json }, workspace };
      if (action === 'offer' && rest.length === 2 && first) return { ok: true, command: { cmd, action, taskId: first, to: one('--to'), tar: has('--tar'), json }, workspace };
      if (action === 'taken' && rest.length === 3 && first && second) return { ok: true, command: { cmd, action, taskId: first, handoffId: second, refused: has('--refused'), json }, workspace };
      return { ok: false, error: 'handoff takes receive and the folder the archive was unpacked in, send and a task, settle or taken, a task and a handoff id, or offer and a task' };
    }
    case 'telegram': {
      const [action] = rest;
      if (rest.length !== 1 || (action !== 'pair' && action !== 'status')) return { ok: false, error: 'telegram takes pair or status' };
      return { ok: true, command: { cmd, action, json }, workspace };
    }
    default:
      return { ok: false, error: `unknown command ${cmd}` };
  }
}

