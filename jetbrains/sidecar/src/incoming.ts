import { isRecord } from '../../../core/src/narrow';
import type { Incoming, Settings } from './protocol';

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** One line from the plugin, narrowed once here: a line that is not a message of the protocol is dropped, not thrown on. */
export function parseIncoming(line: string): Incoming | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'init':
      if (!isStrings(raw.workspaceFolders) || !isRecord(raw.settings)) return null;
      if (typeof raw.storageDir !== 'string' || typeof raw.globalStorageDir !== 'string' || typeof raw.extensionDir !== 'string' || typeof raw.version !== 'string') return null;
      return { type: 'init', workspaceFolders: raw.workspaceFolders, settings: raw.settings as Settings, storageDir: raw.storageDir, globalStorageDir: raw.globalStorageDir, extensionDir: raw.extensionDir, version: raw.version, firstTerminal: typeof raw.firstTerminal === 'number' && Number.isSafeInteger(raw.firstTerminal) && raw.firstTerminal > 0 ? raw.firstTerminal : 1 };
    case 'settings':
      if (!isRecord(raw.settings) || !isStrings(raw.changed)) return null;
      return { type: 'settings', settings: raw.settings as Settings, changed: raw.changed };
    case 'page':
      return { type: 'page', msg: raw.msg };
    case 'dashboard':
      return {
        type: 'dashboard',
        ...(isRecord(raw.route) && typeof raw.route.name === 'string' ? { route: raw.route } : {}),
        ...(typeof raw.reveal === 'boolean' ? { reveal: raw.reveal } : {}),
      };
    case 'dashboardClosed':
      return { type: 'dashboardClosed' };
    case 'dashboardShown':
    case 'taskList':
      if (typeof raw.shown !== 'boolean') return null;
      return { type: raw.type, shown: raw.shown };
    case 'call':
      if (typeof raw.id !== 'number' || typeof raw.method !== 'string') return null;
      return { type: 'call', id: raw.id, method: raw.method, ...(isRecord(raw.params) ? { params: raw.params } : {}) };
    case 'res':
      if (typeof raw.id !== 'number' || typeof raw.ok !== 'boolean') return null;
      return {
        type: 'res',
        id: raw.id,
        ok: raw.ok,
        ...(raw.data !== undefined ? { data: raw.data } : {}),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
      };
    case 'terminalClosed':
      if (typeof raw.id !== 'number') return null;
      return { type: 'terminalClosed', id: raw.id, ...(typeof raw.code === 'number' ? { code: raw.code } : {}) };
    case 'shutdown':
      return { type: 'shutdown' };
    default:
      return null;
  }
}
