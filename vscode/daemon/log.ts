// The background engine's log: lines appended in order to engine.log, which starts again (the last one kept as
// engine.log.1) once it passes 5 MB.
import * as fs from 'fs';

const ROTATE_BYTES = 5 * 1024 * 1024;

export type LogLevel = 'info' | 'warn' | 'error';

interface WriteArgs {
  level: LogLevel;
  message: string;
  taskId?: string | undefined;
}

export class EngineLog {
  readonly #file: string;
  readonly #max: number;
  #queue: Promise<void> = Promise.resolve();

  constructor(file: string, maxBytes = ROTATE_BYTES) {
    this.#file = file;
    this.#max = maxBytes;
  }

  write({ level, message, taskId }: WriteArgs): void {
    const line = `${new Date().toISOString()} ${level.toUpperCase()}${taskId ? ` ${taskId}` : ''} ${message.replace(/\n/g, '\n    ')}\n`;
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => undefined);
  }

  /** Settles once every line written so far is on disk. */
  flushed(): Promise<void> {
    return this.#queue;
  }

  async #append(line: string): Promise<void> {
    const size = await fs.promises.stat(this.#file).then((s) => s.size, () => 0);
    if (size + line.length > this.#max && size > 0) await fs.promises.rename(this.#file, `${this.#file}.1`);
    await fs.promises.appendFile(this.#file, line, { mode: 0o600 });
  }
}
