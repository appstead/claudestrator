// The extension's own settings, as every part of the window reads them.
import * as vscode from 'vscode';

const settings = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('claudestrator');

export { settings };
