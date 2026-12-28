import * as vscode from "vscode";

/**
 * Shows in the status bar and the "Debug MCP Bridge" log whether the bridge listens, and why not.
 *
 * Without it a failed auto-start leaves only a refused connection, which an agent
 * cannot fix and a person cannot see. `extension.ts` calls it after every start and stop.
 */
export class BridgeStatus {
  private item: vscode.StatusBarItem;
  private log: vscode.LogOutputChannel;

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem("status", vscode.StatusBarAlignment.Right);
    this.item.name = "Debug MCP Bridge";
    this.log = vscode.window.createOutputChannel("Debug MCP Bridge", { log: true });
    context.subscriptions.push(this.item, this.log);
  }

  /** The bridge listens. No click action, so nobody stops it by accident. */
  showRunning(port: number): void {
    this.item.text = `$(debug-alt) Debug MCP: ${port}`;
    this.item.tooltip = `Debug MCP Bridge listens on 127.0.0.1:${port}`;
    this.item.command = undefined;
    this.item.backgroundColor = undefined;
    this.item.show();
    this.log.info(`Listening on 127.0.0.1:${port}`);
  }

  /** The bridge could not start. A click tries again. */
  showFailed(reason: string): void {
    this.showNotListening(`Debug MCP Bridge failed to start. ${reason}`);
    this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
    this.log.error(`Failed to start. ${reason}`);
  }

  /** A person stopped the bridge. A click starts it again. */
  showStopped(): void {
    this.showNotListening("Debug MCP Bridge was stopped by command.");
    this.item.backgroundColor = undefined;
    this.log.info("Stopped by command");
  }

  private showNotListening(explanation: string): void {
    this.item.text = "$(debug-disconnect) Debug MCP: stopped";
    this.item.tooltip = `${explanation}\n\nClick to start.`;
    this.item.command = "debugMcpBridge.start";
    this.item.show();
  }
}
