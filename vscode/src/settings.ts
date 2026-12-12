// The extension's own settings, as every part of the window reads them.
import * as vscode from 'vscode';

const settings = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('claudestrator');

/** Where one of the extension's settings is set: your user settings, a workspace's (a repo's `.vscode/settings.json`), or nowhere. */
function settingOrigin(key: string): 'user' | 'workspace' | null {
  const seen = settings().inspect(key);
  if (seen?.workspaceFolderValue !== undefined || seen?.workspaceValue !== undefined) return 'workspace';
  return seen?.globalValue !== undefined ? 'user' : null;
}

/** A setting of VS Code's or of another extension as your user settings hold it: a repo's workspace settings never count. */
function userSetting<T>(key: string): T | undefined {
  return vscode.workspace.getConfiguration().inspect<T>(key)?.globalValue;
}

export { settings, settingOrigin, userSetting };
