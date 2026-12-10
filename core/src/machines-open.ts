// Your other machines for the dashboard: ~/.claudestrator/machines.yaml, read at start and again as it changes, each
// machine reached over ssh (machines.ts). A mistake in the file goes to the log, by machine; the others connect.
import { promises as fs, watch, type FSWatcher } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Machines, machinesFile, parseMachines, realClock, sshProcess, type Ssh } from './machines';
import { ownTempRoot } from './files';

interface MachinesArgs {
  home?: string;
  ssh?: Ssh;
  /** Their tasks or state changed: the dashboard reads them again. */
  onChange: () => void;
  log: (level: 'info' | 'warn', message: string) => void;
}

export interface OpenMachines {
  machines: Machines;
  reload: () => Promise<void>;
  dispose: () => void;
}

export function openMachines({ home = os.homedir(), ssh = sshProcess(), onChange, log }: MachinesArgs): OpenMachines {
  // The forwarded sockets: a folder of yours in the temp folder, whose path stays short enough for a socket. One per
  // process: two windows reach the same machine, and one must not take the other's socket away.
  const socketDir = path.join(ownTempRoot(), `m${process.pid}`);
  const machines = new Machines({ ssh, clock: realClock, socketDir, onChange });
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
      void fs.rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
