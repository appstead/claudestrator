// The dashboard in the webview panel VS Code shows it in: one panel, routed inside (home, task, agents, repos,
// settings, setup). What the page asks and hears is its page session's (panel.ts).
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import type { Route } from '../../core/src/wire';
import type { Orchestrator } from './orchestrator';
import { PageSession, PAGE_SCRIPTS } from './panel';

interface ShowArgs {
  context: vscode.ExtensionContext;
  orch: Orchestrator;
  route?: Route | undefined;
}

/** The dashboard in a VS Code webview panel: one, shown again rather than opened twice. */
class DashboardPanel extends PageSession {
  static current: DashboardPanel | undefined;
  panel: vscode.WebviewPanel;

  static show({ context, orch, route }: ShowArgs): DashboardPanel {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.reveal(DashboardPanel.current.panel.viewColumn);
      if (route) DashboardPanel.current.navigate(route);
      return DashboardPanel.current;
    }
    orch.reachMachines();
    DashboardPanel.current = new DashboardPanel(context, orch, route);
    return DashboardPanel.current;
  }

  constructor(context: vscode.ExtensionContext, orch: Orchestrator, route?: Route) {
    // The page (core/page) as the build lays it out: its compiled scripts, stylesheet and tab icon.
    const page = vscode.Uri.joinPath(context.extensionUri, 'dist', 'page');
    const panel = vscode.window.createWebviewPanel('claudestrator.dashboard', 'Claudestrator', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [page],
    });
    super({ context, orch, route, view: { get visible() { return panel.visible; }, post: (msg) => panel.webview.postMessage(msg) } });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(page, 'tab-icon-orchestra.svg');
    panel.webview.html = this.html(page);
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.onDidChangeViewState((e) => e.webviewPanel.visible && this.shown(), null, this.disposables);
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
  }

  override dispose(): void {
    super.dispose();
    DashboardPanel.current = undefined;
  }

  html(page: vscode.Uri): string {
    const webview = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(page, 'app.css'));
    const tags = PAGE_SCRIPTS.map((name) => `  <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(page, name))}"></script>`).join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource}; script-src 'nonce-${nonce}'; frame-src ${frameSources()};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${css}">
  <title>Claudestrator</title>
</head>
<body>
  <div id="app"><div class="boot"><div class="spinner"></div></div></div>
  <div id="toasts" aria-live="polite"></div>
  <div id="modal-root"></div>
${tags}
</body>
</html>`;
  }
}

export { DashboardPanel };

/**
 * Where a plugin's page may be framed from: its backend, on this machine. In VS Code Remote the frame reaches it
 * through the port VS Code forwards: on localhost, or in a browser (Codespaces) at an https address of the forward.
 */
function frameSources(): string {
  return vscode.env.remoteName ? 'http://127.0.0.1:* http://localhost:* https:' : 'http://127.0.0.1:*';
}
