// Your other machines for the dashboard: ~/.claudestrator/machines.yaml, read at start and again as it changes, each
// machine reached over ssh (core/src/machines.ts). A mistake in the file goes to the log, by machine; the others connect.
import { promises as fs, watch, type FSWatcher } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Machines, parseMachines, realClock, sshProcess, type Ssh } from '../../../core/src/machines';
import { ownTempRoot } from '../../../core/src/files';

interface MachinesArgs {
  home?: string;
  ssh?: Ssh;
  /** Their tasks or state changed: the dashboard reads them again. */
  onChange: () => void;
  log: (level: 'info' | 'warn', message: string) => void;
}

export const machinesFile = (home = os.homedir()): string => path.join(home, '.claudestrator', 'machines.yaml');

export function openMachines({ home = os.homedir(), ssh = sshProcess(), onChange, log }: MachinesArgs): { machines: Machines; reload: () => Promise<void>; dispose: () => void } {
  // The forwarded sockets: a folder of yours in the temp folder, whose path stays short enough for a socket.
  const machines = new Machines({ ssh, clock: realClock, socketDir: path.join(ownTempRoot(), 'm'), onChange });
  const file = machinesFile(home);
  const reload = async (): Promise<void> => {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    const { machines: configs, errors } = parseMachines(text);
    for (const e of errors) log('warn', `${file}: ${e}`);
    machines.set(configs);
  };
  let watcher: FSWatcher | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    watcher = watch(path.dirname(file), (_event, name) => {
      if (name !== path.basename(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), 300);
    });
  } catch {
    // No ~/.claudestrator yet: the file is read again at the next start.
  }
  return {
    machines,
    reload,
    dispose: () => {
      watcher?.close();
      clearTimeout(timer);
      machines.dispose();
    },
  };
}
