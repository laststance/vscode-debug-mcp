# Changelog

## 0.3.0

- Debug several programs at once, such as a Next.js server and its client. Put `/sessions/<id>` in front of a path to choose the session, for example `POST /sessions/<id>/debug/stepOver`, or send `sessionId` with the MCP tools. `GET /sessions/<id>/state?wait=stopped` waits for that session only. The paths without it work as before. The MCP server needs version 0.3.0 for it ([#20](https://github.com/laststance/vscode-debug-mcp/issues/20)).
- `GET /state` returns the `sessionId` it is about, and `parentId`, `state` and `threadId` for every session in `sessions` ([#20](https://github.com/laststance/vscode-debug-mcp/issues/20)).
- The state stays correct when the extension is installed, enabled or updated during a debug session. Before, it said `running` after the first step, although the program was paused ([#19](https://github.com/laststance/vscode-debug-mcp/issues/19)).
- A launch that still waits answers with the `sessionId` of its session, so you can cancel that launch and no other. Cancelling a compound stops every session it waits for.
- **Changed:** a request whose body is not a JSON object gets `400`. Before, the bridge ignored the broken body, so a mistyped `POST /debug/stop` still stopped a session.
- webpack dev server: page loads stay fast after more breakpoints are added to a file. In the Next.js App Router, two breakpoints in a `page.jsx` paused the page over 200 times per load ([#13](https://github.com/laststance/vscode-debug-mcp/issues/13)).

## 0.2.2

- New extension icon: a loupe over a breakpoint line.

## 0.2.1

- Breakpoints hit the first time a lazily loaded webpack dev server module runs, for example in the first render of a Next.js page after a client-side navigation. js-debug uses up its own entry breakpoint on a chunk with the same name ([microsoft/vscode-js-debug#2564](https://github.com/microsoft/vscode-js-debug/issues/2564)). The bridge now sets one for the module itself, in Chrome and Edge sessions that have a `webRoot`. The workaround with `"perScriptSourcemaps": "yes"` and a second breakpoint is no longer needed ([#9](https://github.com/laststance/vscode-debug-mcp/issues/9)).

## 0.2.0

- Chrome / Edge attach follows the newest page that matches `urlFilter`, and checks the URL the page shows now. `GET /state` returns the new state `waiting` with a `reason` while no page matches, instead of `running`. It also returns the page's `url` and all `sessions` ([#5](https://github.com/laststance/vscode-debug-mcp/issues/5)).
- `POST /debug/launch` answers soon after the config's `timeout` passes (default 30 seconds, 50 at most) and says what it waits for. With `pending: true` the launch keeps waiting and attaches later. A failed connection returns the adapter's error, without waiting for someone to close VS Code's error dialog ([#6](https://github.com/laststance/vscode-debug-mcp/issues/6)).
- `POST /debug/stop` cancels a launch that still waits, before it stops any other session.
- `GET /state?wait=stopped&timeoutMs=15000` holds the answer until a pause, the end of the last session, or the time limit, so callers do not have to poll.
- **Changed:** `POST /debug/variables` and `/debug/expand` cut function bodies and long values (`truncated: true`). Without `scope`, large scopes such as `Module` and `Global` are left out and named in `omittedScopes`. Send `full: true` for values as the debugger gives them, or `scope` for one scope.
- A status bar item and a `Debug MCP Bridge` log show whether the bridge listens, and why not.

## 0.1.4

- Security: check the `Host` and `Origin` headers. The bridge answers `403` unless `Host` is `127.0.0.1:<port>` or `localhost:<port>`, and to every request that carries an `Origin` header. Before this, any website could send a cross-origin `POST /debug/launch` and run code as the user, and DNS rebinding could read responses. The MCP server and `curl` work as before ([#4](https://github.com/laststance/vscode-debug-mcp/issues/4)).

## 0.1.3

- Fix every session-backed endpoint (`call stack`, `variables`, `evaluate`, stepping) failing with `No debugger available, can not send 'stackTrace'` during Chrome and Node debugging. js-debug runs a thread-less parent session plus one child per target and swaps the child on each page navigation, so the single tracked session went stale. Sessions are now tracked in a map, `stopped` events are attributed to the session that emitted them via the tracker's session argument, and `onDidTerminateDebugSession` only forgets the session that actually ended.
- Route DAP requests to the paused session, preferring the one focused in the CALL STACK view, and fall back to a child session so a thread-less js-debug parent is never targeted.
- `stop` now terminates the root session instead of leaving a js-debug parent running after its child is stopped.
- Clear the paused-thread record before sending a resume request rather than after, so a `stopped` event that arrives while `continue`/`next`/`stepIn`/`stepOut` is still in flight is not erased. Previously a stepped-into breakpoint could leave `/state` reporting `running` even though the session was paused.
- `/health` reports the installed extension version instead of a hardcoded `0.1.0`, so it can confirm which build is live after a reinstall.

## 0.1.1

- Add the Debug MCP Bridge extension icon.

## 0.1.0

Initial release.

- **VS Code extension (`laststance.vscode-debug-mcp-bridge`)**: exposes the `vscode.debug` API over a local HTTP bridge (`127.0.0.1:7779`, configurable via `debugMcpBridge.port`). Auto-starts on window launch; manual control via `Debug MCP Bridge: Start Server` / `Stop Server` commands.
- **MCP server (`vscode-debug-mcp` on npm)**: stdio MCP server with 17 tools — breakpoints (set/remove/list, conditions, hit counts, logpoints), session control (launch/attach/stop), stepping (continue/over/into/out/pause), and inspection (state, call stack, variables, expression evaluation, variable expansion, threads).
- Works with any MCP client (Claude Code, Cursor, Codex), or driven directly over HTTP with `curl` — no MCP configuration required.
