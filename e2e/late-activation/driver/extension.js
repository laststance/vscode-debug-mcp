const http = require("node:http");
const vscode = require("vscode");

/**
 * Lets late-activation-test.mjs act as the person at the VS Code window while the bridge is not installed yet.
 * VS Code loads it through `--extensionDevelopmentPath`.
 */
const actions = {
  /** Sets a breakpoint. */
  async setBreakpoint({ file, line }) {
    const location = new vscode.Location(vscode.Uri.file(file), new vscode.Position(line - 1, 0));
    vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(location)]);
  },
  /** Starts a debug session, as F5 does. */
  startDebugging: ({ config }) => vscode.debug.startDebugging(undefined, config),
  /** Runs a VS Code command, as a click in the debug toolbar does. */
  async runCommand({ command }) {
    await vscode.commands.executeCommand(command);
  },
  /** Line the focused session is paused on, or null. Asks the debugger itself, so it does not depend on the bridge. */
  async readPausedLine() {
    const session = vscode.debug.activeDebugSession;
    try {
      const { threads } = await session.customRequest("threads", {});
      const { stackFrames } = await session.customRequest("stackTrace", { threadId: threads[0].id, levels: 1 });
      return stackFrames[0].line;
    } catch {
      return null;
    }
  },
};

exports.activate = (context) => {
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    try {
      const { action, ...options } = JSON.parse(Buffer.concat(chunks).toString());
      response.end(JSON.stringify({ result: (await actions[action](options)) ?? null }));
    } catch (error) {
      response.writeHead(500);
      response.end(JSON.stringify({ error: String(error) }));
    }
  });
  server.listen(Number(process.env.LATE_ACTIVATION_DRIVER_PORT), "127.0.0.1");
  context.subscriptions.push({ dispose: () => server.close() });
};
