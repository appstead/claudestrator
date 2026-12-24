// The files you attach to a task (a screenshot, a log): checked, named safely and kept in the task's folder, where its
// agents read them with the ticket.
import * as fs from 'fs';
import * as path from 'path';
import { EngineError } from './errors';
import type { AttachedFile } from './wire';

const MAX_FILES = 10;
const MAX_BYTES = 10 * 1024 * 1024;

interface Attachment {
  /** Where it goes, in the task's folder: `files/screen.png`. */
  path: string;
  bytes: Buffer;
}

/** A file's name as a path may hold it: its own letters, no folder, no leading dot, its extension kept. */
function safeName(name: string): string {
  const { name: stem, ext } = path.parse(path.basename(name.replace(/\\/g, '/')));
  const clean = (s: string) => s.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[.-]+/, '');
  return `${clean(stem).slice(0, 80) || 'file'}${ext ? `.${clean(ext.slice(1)).slice(0, 12)}` : ''}`;
}

/** The files as they will be kept, two of one name told apart. An error names the one that cannot be attached. */
function attachments(files: readonly AttachedFile[]): Attachment[] {
  if (files.length > MAX_FILES) throw new EngineError('bad_file', `at most ${MAX_FILES} files can be attached to a task`);
  const taken = new Set<string>();
  return files.map(({ name, data }) => {
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length) throw new EngineError('bad_file', `${name} is empty`);
    if (bytes.length > MAX_BYTES) throw new EngineError('bad_file', `${name} is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    const { name: stem, ext } = path.parse(safeName(name));
    let free = `${stem}${ext}`;
    for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${stem}-${n}${ext}`;
    taken.add(free.toLowerCase());
    return { path: `files/${free}`, bytes };
  });
}

async function writeAttachments(dir: string, files: readonly Attachment[]): Promise<void> {
  if (!files.length) return;
  await fs.promises.mkdir(path.join(dir, 'files'), { recursive: true });
  for (const f of files) await fs.promises.writeFile(path.join(dir, f.path), f.bytes);
}

export type { Attachment };
export { attachments, writeAttachments };
