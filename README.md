# vscode-debug-mcp

Let AI agents drive the VS Code debugger.

<img src="docs/images/debug-mcp-demo.gif" width="100%" alt="Three steps in VS Code: add the MCP server to your agent, ask why cart.js prints the wrong total, then watch the agent set a breakpoint, read the variables and find the price that is a string.">

A two-part toolkit that gives coding agents (Claude Code, Cursor, Codex, or plain `curl`) full control of VS Code's debugging engine: set breakpoints, launch/attach sessions, step through code, inspect call stacks and variables, and evaluate expressions in the paused frame — all inside the editor the human is already looking at.

```
AI Agent ──(stdio MCP)──> MCP Server ──(HTTP 127.0.0.1:7779)──> VS Code Extension ──> vscode.debug API
   └──────────────(or plain curl, no MCP config needed)──────────────┘
```

| Package | Where | What |
|---|---|---|
| [`laststance.vscode-debug-mcp-bridge`](vscode-extension/) | VS Code Marketplace / Open VSX | Extension exposing `vscode.debug` over a local HTTP bridge |
| [`vscode-debug-mcp`](mcp-server/) | [npm](https://www.npmjs.com/package/vscode-debug-mcp) | Stdio MCP server translating MCP tool calls to bridge HTTP calls |

Why an editor bridge instead of a standalone DAP client? The debug session lives in the user's VS Code window: breakpoints are visible, the paused file opens at the exact line, and the human can take over the Run and Debug UI at any moment. Agent and human share one debugging surface.

## Primary use case: feature tours

This toolkit is built to be used primarily with the [pr-tour](https://github.com/laststance/skills/tree/main/skills/pr-tour) agent skill, together with the [`vscode-debug-mcp`](https://www.npmjs.com/package/vscode-debug-mcp) npm package. The skill turns freshly written code into a live, runtime-verified walkthrough:

1. It curates "tour stops" from a diff (branch, PR, or commit range): the mount line of a new component, its user-facing handlers, the data dispatch point.
2. It boots the target app, drives the real UI with playwright-cli, and attaches VS Code's debugger to the same browser through this bridge — via the `vscode-debug-mcp` MCP server or plain HTTP.
3. At each stop the editor pauses on the exact line while the agent narrates in chat what the UI just did, mapping every UI moment to a file:line, then writes a replayable Markdown tour artifact.

The bridge is not tied to the skill: any agent that speaks MCP or can run `curl` gets the same debugging capabilities — see [MCP tools](#mcp-tools) and [Zero-config HTTP mode](#zero-config-http-mode).

## Setup

### 1. Install the VS Code extension

From the Marketplace / Open VSX (search "Debug MCP Bridge"), or from a local build:

```bash
code --install-extension vscode-debug-mcp-bridge-<version>.vsix   # cursor --install-extension works too
```

The bridge auto-starts when a window opens and binds `127.0.0.1:7779` (change via the `debugMcpBridge.port` setting). Command Palette: `Debug MCP Bridge: Start Server` / `Stop Server`.

The status bar shows `Debug MCP: 7779` while the bridge listens. When it could not start, the item turns red and says `Debug MCP: stopped`: hover to see why, click to try again. The same reason is in the Output panel under `Debug MCP Bridge`.

Verify:

```bash
curl http://127.0.0.1:7779/health
# → {"status":"ok","version":"0.3.0"}
```

### 2. Configure the MCP server (optional)

Skip this if you prefer driving the bridge with plain HTTP — see [Zero-config HTTP mode](#zero-config-http-mode).

Claude Code:

```bash
claude mcp add vscode-debugger -- npx -y vscode-debug-mcp
```

Or write it into `~/.claude.json` or the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "vscode-debugger": {
      "command": "npx",
      "args": ["-y", "vscode-debug-mcp"]
    }
  }
}
```

Cursor (`~/.cursor/mcp.json` or project `.cursor/mcp.json`) uses the same shape. Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.vscode-debugger]
command = "npx"
args = ["-y", "vscode-debug-mcp"]
```

Optional: set a custom bridge port with the `VSCODE_DEBUG_PORT` env var (default `7779`).

## MCP tools

| Tool | Description |
|------|-------------|
| `set_breakpoint` | Set a breakpoint (optional condition / hit count / logpoint) |
| `remove_breakpoint` | Remove breakpoints at a file:line |
| `list_breakpoints` | List all breakpoints |
| `launch_debug` | Start a debug session (inline config or launch.json name); answers when it starts or fails, or once `timeout` passes |
| `stop_debugging` | Stop the debug session, or cancel a launch that still waits |
| `debug_continue` | Continue execution |
| `debug_step_over` | Step over next statement |
| `debug_step_into` | Step into function call |
| `debug_step_out` | Step out of current function |
| `debug_pause` | Pause execution |
| `get_debug_state` | Get current state (inactive/waiting/running/stopped), page URL and sessions; can wait until stopped |
| `get_call_stack` | Get call stack frames |
| `get_variables` | Get variables in scope, long values cut (`full` returns them whole) |
| `evaluate_expression` | Evaluate an expression in the paused frame |
| `expand_variable` | Expand object/array children by variablesReference |
| `get_threads` | List active threads |

Tools that act on one session take an optional `sessionId`, so an agent can debug a server and its client at the same time. It needs version 0.3.0 or later of the extension. See [Several sessions](#several-sessions).

## Zero-config HTTP mode

Everything the MCP server does is also reachable directly — useful for agents that can run shell commands but have no MCP configuration:

| Purpose | HTTP |
|---|---|
| Health check | `GET /health` |
| Set breakpoint | `POST /breakpoint {"file":"<abs path>","line":N}` (opt: `condition`, `hitCondition`, `logMessage`) |
| Remove breakpoint | `DELETE /breakpoint {"file":"<abs path>","line":N}` |
| List breakpoints | `GET /breakpoints` |
| Launch/attach | `POST /debug/launch {"config":{...}}` or `{"configName":"<launch.json name>"}` |
| Get state | `GET /state` → `{"state":"stopped","threadId":1,"sessionId":"...","url":"http://localhost:3000/list",...}` |
| Wait for a pause | `GET /state?wait=stopped&timeoutMs=15000` → same answer, sent at the first pause, when the last session ends, or at the time limit (max `50000`; up to a second more if a page does not answer, for example behind an `alert()`) |
| Call stack | `GET /debug/callstack` |
| Variables | `POST /debug/variables {}` (opt: `frameId`, `scope`, `full`) |
| Evaluate | `POST /debug/evaluate {"expression":"..."}` (opt: `frameId`, `context`) |
| Expand variable | `POST /debug/expand {"variablesReference":N}` (opt: `full`) |
| Continue / step | `POST /debug/continue`, `/debug/stepOver`, `/debug/stepInto`, `/debug/stepOut`, `/debug/pause` |
| Threads | `GET /debug/threads` |
| Stop the session, or cancel a waiting launch | `POST /debug/stop` |

Put `/sessions/<id>` in front of the path to choose the session, for example `POST /sessions/<id>/debug/stepOver`. This works for everything except the health check, the breakpoints and the launch. See [Several sessions](#several-sessions).

A body that is not a JSON object gets `400`, and so does a `sessionId` in the body or the query.

Example — attach to a running Chrome and break on a click handler:

```bash
curl -s -X POST http://127.0.0.1:7779/debug/launch -H "Content-Type: application/json" -d '{
  "config": {
    "type": "chrome", "request": "attach", "name": "agent attach",
    "port": 9222, "webRoot": "/abs/path/to/project",
    "urlFilter": "http://localhost:3000/*"
  }
}'
curl -s -X POST http://127.0.0.1:7779/breakpoint -d '{"file":"/abs/path/src/App.tsx","line":42}'
curl -s "http://127.0.0.1:7779/state?wait=stopped&timeoutMs=15000"   # click in the page meanwhile
```

### State

| `state` | Meaning |
|---|---|
| `inactive` | No debug session |
| `waiting` | A launch is not finished, or no attached Chrome / Edge page matches `urlFilter`. `reason` says what it waits for |
| `running` | The followed session runs. With a `reason`: its debugger did not say whether it is paused |
| `stopped` | Paused at a breakpoint |

`sessionId` is the session the answer is about, and `url` is the address its page shows now. `sessions` lists every session with `id`, `name`, `parentId`, `state`, `threadId` and `url`. `sessionName` is js-debug's label and can keep the old page title after a client-side transition, so rely on `url`.

### Several sessions

By default, the bridge talks to the paused session, and to the focused one if several are paused. To debug two programs at once, for example a Next.js server and its client, look up their `id` in `sessions` and put it in the path:

```bash
curl -s "http://127.0.0.1:7779/sessions/<server id>/state?wait=stopped"
curl -s -X POST http://127.0.0.1:7779/sessions/<server id>/debug/stepOver   # the client stays where it is
```

- Use the `id` of the session you launched: its `parentId` is `null` and its `name` is the name of the config. With js-debug (Node.js, Chrome, Edge) it also covers the sessions below it, where the program runs. A page that navigates gets a new session there, but the launched one keeps its `id`. Any other `id` means that session alone, also with debuggers such as debugpy, where the launched session is a process itself.
- `frameId` and `variablesReference` belong to the session that is paused. If several sessions below the launched one can pause, use its own id with them: the `sessionId` in the answer of `GET /state`.
- `POST /sessions/<id>/debug/stop` stops the launched session that one belongs to, with everything below it. While a compound still waits, it cancels all of its sessions.
- When the session is gone, operations return an `error`, and its state is `inactive` with a `reason`.

### Launch time limit

`POST /debug/launch` answers within about 2 seconds after the config's `timeout` passes, and after 50 seconds at most. `timeout` is in milliseconds and counts for Node.js, Chrome and Edge; without it, and for other debuggers, the limit is 30 seconds. If the answer has `"pending": true`, the launch is still waiting, for example for you to log in. It attaches by itself once a page matches, so check `GET /state` and do not launch again. To cancel it, stop the `sessionId` of the answer: `POST /sessions/<id>/debug/stop`. An answer without one means that VS Code has not created the session yet, for example while a `preLaunchTask` runs: wait for the session, or cancel the task in VS Code.

### Variables

Function bodies and long values are cut and marked `"truncated": true`; send `"full": true` to get them as the debugger gives them. js-debug itself shortens strings inside a scope or object to 1,000 characters; `POST /debug/evaluate` returns the whole string. Without `scope`, large scopes such as `Module` and `Global` are left out and named in `omittedScopes`; send `"scope":"Global"` to read one.

## Operational notes

- **One window owns the port.** The bridge binds `7779` per VS Code window; with multiple windows open, the first to activate wins. Paused files open in the owning window. Find the owner with `ps -p $(lsof -t -iTCP:7779 -sTCP:LISTEN) -o command=` (the workspace name appears in the process title), then stop/start the bridge via the Command Palette in the window you want.
- **The bridge can start during a debug session**, for example when you install the extension while a program is paused. VS Code sends it no events for that session, so it asks the debugger for the state on every request. If the debugger does not answer within a second, `POST /debug/stop` without a session refuses, because it could stop the wrong program. VS Code also names only the focused session, so any other earlier session appears in `sessions` once you select it in the CALL STACK view.
- **Chrome / Edge: the bridge follows the newest page that matches `urlFilter`.** When the page leaves for a login host, the state turns to `waiting`, and back to `running` when it returns. No new launch needed.
- **webpack dev server: breakpoints in the first render of a lazily loaded page hit from 0.2.1 on.** js-debug alone misses them ([microsoft/vscode-js-debug#2564](https://github.com/microsoft/vscode-js-debug/issues/2564)), so the bridge tells it to pause at the start of the module and bind them. Set `webRoot` to the app's folder or a folder above it. No other option or helper breakpoint is needed.
- The bridge listens on `127.0.0.1` only and is never exposed externally. A request with an `Origin` header (every cross-origin POST from a web page), or with a `Host` other than `127.0.0.1:<port>` / `localhost:<port>`, gets `403`.

## Development

```bash
pnpm install          # workspace root
pnpm typecheck        # both packages
pnpm test             # unit tests
pnpm build            # both packages
pnpm package          # build the .vsix (vscode-extension/)

# E2E (requires a VS Code window with this repo open and the bridge running)
cd e2e && node e2e-test.mjs

# Chrome attach E2E (also requires Chrome with --remote-debugging-port=9222)
node chrome-attach-test.mjs

# Late activation E2E (starts its own VS Code; run pnpm package first)
node late-activation-test.mjs
```

## Releasing

### Extension

The [Release workflow](.github/workflows/release.yml) publishes the same VSIX to the VS Code Marketplace and Open VSX with trusted publishing (OIDC), so it needs no stored token.

1. Open a pull request titled `chore(release): vscode-debug-mcp-bridge@<version>` that updates `version` in `vscode-extension/package.json` and adds a `## <version>` entry to `vscode-extension/CHANGELOG.md`.
2. Merge it and keep the title. The title starts the release.
3. Approve the `release` environment on the run page. The workflow then publishes to both stores and creates the `vscode-debug-mcp-bridge@<version>` tag and GitHub Release.

If a job fails, use **Re-run failed jobs**; a store that already has the version is skipped.

Both stores trust only `release.yml` in the `release` environment of this repository. Renaming either one stops publishing until the store settings match again.

If the workflow cannot publish, `pnpm publish:stores` publishes from a maintainer machine. `.env.1password` maps `VSCE_PAT` / `OVSX_PAT` to 1Password items, and `op run` injects them. Microsoft [retires global Personal Access Tokens on January 27, 2027](https://devblogs.microsoft.com/devops/retirement-of-global-personal-access-tokens-in-azure-devops/), so `VSCE_PAT` stops working then.

### MCP server

```bash
pnpm publish:npm
```

This uses your logged-in npm account (`npm login` first).

## License

[MIT](LICENSE) © [Laststance.io](https://github.com/laststance)
