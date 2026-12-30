#!/usr/bin/env node

/**
 * MCP Server for VSCode Debugging.
 * Exposes debugging operations (breakpoints, stepping, inspection) as MCP tools.
 * Communicates with the VSCode Debug MCP Bridge extension via HTTP.
 *
 * @example
 * // Configure in Claude Code settings:
 * // { "mcpServers": { "vscode-debugger": { "command": "node", "args": ["dist/index.js"] } } }
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { VSCodeClient } from "./vscode-client.js";

const port = parseInt(process.env.VSCODE_DEBUG_PORT ?? "7779", 10);
const client = new VSCodeClient(port);

const server = new McpServer({
  name: "vscode-debugger",
  version: "0.2.0",
});

// ─── Connection check helper ─────────────────────────────────────────

/** Turns true once the bridge has shown that it knows `sessionId`. */
let isSessionIdSupported = false;

/**
 * Throws when a tool call cannot do what it was asked to. Every tool calls it first.
 *
 * @param sessionId - Session the caller chose. A bridge older than 0.3.0 ignores it and would move another session.
 */
async function ensureConnected(sessionId?: string): Promise<void> {
  const connected = await client.isConnected();
  if (!connected) {
    throw new Error(
      "VSCode Debug MCP Bridge extension is not running. " +
      "Please open VSCode and ensure the 'Debug MCP Bridge' extension is installed and activated. " +
      "The 'Debug MCP' item in the VSCode status bar shows whether it is stopped and why; click it to start. " +
      "You can also start it via Command Palette: 'Debug MCP Bridge: Start Server'.",
    );
  }
  if (sessionId !== undefined && !isSessionIdSupported) {
    const state = await client.get<Record<string, unknown>>("/state");
    isSessionIdSupported = "sessionId" in state;
    if (!isSessionIdSupported) {
      throw new Error(
        "The installed Debug MCP Bridge extension does not know sessionId. Update it to 0.3.0 or later.",
      );
    }
  }
}

/** Input that every tool for one session shares. */
const sessionIdInput = {
  sessionId: z
    .string()
    .optional()
    .describe(
      "Session to use: an id from sessions in get_debug_state. The id of a parent also covers the sessions below it and stays valid when a page navigates. " +
        "Default: the paused session, the focused one if several are paused.",
    ),
};

/** Adds the chosen session to a GET path. */
function withSession(path: string, sessionId?: string): string {
  return sessionId === undefined ? path : `${path}?${new URLSearchParams({ sessionId })}`;
}

// ─── Tools ───────────────────────────────────────────────────────────

server.tool(
  "get_debug_state",
  "Get the current debug state: inactive, waiting (a launch is not finished, or no page matches urlFilter; see reason), running, or stopped at a breakpoint. " +
    "Also returns the URL of the followed page and all sessions, each with its own state. Set waitForStopped to block until a breakpoint hits (or the last session ends) instead of polling.",
  {
    waitForStopped: z.boolean().optional().describe("Wait until the debugger stops or timeoutMs passes, then return the state"),
    timeoutMs: z.number().int().positive().max(50_000).optional().describe("Longest wait in milliseconds, used with waitForStopped (default 15000)"),
    ...sessionIdInput,
  },
  async ({ waitForStopped, timeoutMs, sessionId }) => {
    await ensureConnected(sessionId);
    const query = new URLSearchParams();
    if (sessionId !== undefined) query.set("sessionId", sessionId);
    if (waitForStopped) {
      query.set("wait", "stopped");
      if (timeoutMs !== undefined) query.set("timeoutMs", String(timeoutMs));
    }
    const state = await client.get(query.size > 0 ? `/state?${query}` : "/state");
    return { content: [{ type: "text", text: JSON.stringify(state, null, 2) }] };
  },
);

server.tool(
  "set_breakpoint",
  "Set a breakpoint at a specific file and line number. Optionally add a condition expression.",
  {
    file: z.string().describe("Absolute path to the source file"),
    line: z.number().int().positive().describe("Line number (1-indexed)"),
    condition: z.string().optional().describe("Conditional expression — breakpoint only hits when this evaluates to true"),
    hitCondition: z.string().optional().describe("Hit count expression — breakpoint hits after this many passes"),
    logMessage: z.string().optional().describe("Log message instead of breaking (logpoint). Use {expression} for interpolation."),
  },
  async ({ file, line, condition, hitCondition, logMessage }) => {
    await ensureConnected();
    const result = await client.post("/breakpoint", { file, line, condition, hitCondition, logMessage });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "remove_breakpoint",
  "Remove all breakpoints at a specific file and line number",
  {
    file: z.string().describe("Absolute path to the source file"),
    line: z.number().int().positive().describe("Line number (1-indexed)"),
  },
  async ({ file, line }) => {
    await ensureConnected();
    const result = await client.delete("/breakpoint", { file, line });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "list_breakpoints",
  "List all currently set breakpoints with their file paths, line numbers, and conditions",
  {},
  async () => {
    await ensureConnected();
    const result = await client.get("/breakpoints");
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "launch_debug",
  "Start a debug session. Provide either a launch.json config name or an inline debug configuration object. " +
    "Answers within 50 seconds; with pending: true the launch still waits (e.g. for a page that matches urlFilter), so check get_debug_state, or cancel with stop_debugging. Do not launch again.",
  {
    configName: z.string().optional().describe("Name of a launch configuration from .vscode/launch.json"),
    config: z.object({
      type: z.string().describe("Debugger type (e.g., 'node', 'python', 'cppdbg')"),
      request: z.enum(["launch", "attach"]).describe("Launch or attach to a process"),
      name: z.string().describe("Configuration name"),
      program: z.string().optional().describe("Path to the program to debug"),
      args: z.array(z.string()).optional().describe("Command-line arguments"),
      cwd: z.string().optional().describe("Working directory"),
      env: z.record(z.string()).optional().describe("Environment variables"),
      runtimeExecutable: z.string().optional().describe("Runtime executable (e.g., 'node', 'python')"),
      runtimeArgs: z.array(z.string()).optional().describe("Arguments for the runtime executable"),
      port: z.number().optional().describe("Port to attach to (for attach requests)"),
      stopOnEntry: z.boolean().optional().describe("Stop at the first line of the program"),
      url: z.string().optional().describe("Page to open or attach to (chrome, msedge)"),
      urlFilter: z.string().optional().describe("Only follow pages whose URL matches, e.g. 'http://localhost:3000/*' (chrome, msedge)"),
      webRoot: z.string().optional().describe("Absolute path of the folder the web server serves (chrome, msedge)"),
      timeout: z.number().optional().describe("Milliseconds to wait for the session to start (node, chrome, msedge; default 30000)"),
      // Every debugger has its own options, so pass on the ones not listed here
    }).passthrough().optional().describe("Inline debug configuration"),
  },
  async ({ configName, config }) => {
    await ensureConnected();
    const body: Record<string, unknown> = {};
    if (configName) body.configName = configName;
    if (config) body.config = config;
    const result = await client.post("/debug/launch", body);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "stop_debugging",
  "Stop the debug session, or cancel a launch that still waits",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/stop", { sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "debug_continue",
  "Continue execution (resume from a breakpoint or pause)",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/continue", { sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "debug_step_over",
  "Step over the next statement (execute without entering function calls)",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/stepOver", { sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "debug_step_into",
  "Step into the next function call",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/stepInto", { sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "debug_step_out",
  "Step out of the current function (return to caller)",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/stepOut", { sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "debug_pause",
  "Pause execution of the running program",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/pause", { sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "get_call_stack",
  "Get the current call stack (list of stack frames with file paths and line numbers)",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.get(withSession("/debug/callstack", sessionId));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "get_variables",
  "Get variables in the current scope. Long values and function bodies are cut (truncated: true). Large scopes such as Module and Global are left out and listed in omittedScopes. Use expand_variable for children.",
  {
    frameId: z.number().int().optional().describe("Stack frame ID (from get_call_stack). Defaults to the top frame."),
    scope: z.string().optional().describe("Scope name filter (e.g., 'Local', 'Global', 'Closure'). Shows all scopes except the large ones if omitted."),
    full: z.boolean().optional().describe("Return values as the debugger gives them, including function source. Use evaluate_expression for a string longer than 1000 characters."),
    ...sessionIdInput,
  },
  async ({ frameId, scope, full, sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/variables", { frameId, scope, full, sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "evaluate_expression",
  "Evaluate an expression in the context of the current debug frame. Useful for inspecting values, calling methods, or testing conditions.",
  {
    expression: z.string().describe("Expression to evaluate (e.g., 'myVar.length', 'arr.filter(x => x > 0)')"),
    frameId: z.number().int().optional().describe("Stack frame ID to evaluate in. Defaults to the top frame."),
    context: z.enum(["watch", "repl", "hover"]).optional().describe("Evaluation context. 'repl' allows side effects, 'watch' is read-only, 'hover' is for tooltips."),
    ...sessionIdInput,
  },
  async ({ expression, frameId, context, sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/evaluate", { expression, frameId, context, sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "expand_variable",
  "Expand a complex variable (object, array) to see its child properties. Use the variablesReference from get_variables or evaluate_expression, and the same sessionId.",
  {
    variablesReference: z.number().int().describe("The variablesReference ID of the variable to expand (from get_variables or evaluate_expression results)"),
    full: z.boolean().optional().describe("Return values as the debugger gives them, including function source. Use evaluate_expression for a string longer than 1000 characters."),
    ...sessionIdInput,
  },
  async ({ variablesReference, full, sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.post("/debug/expand", { variablesReference, full, sessionId });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "get_threads",
  "List all threads in the current debug session",
  sessionIdInput,
  async ({ sessionId }) => {
    await ensureConnected(sessionId);
    const result = await client.get(withSession("/debug/threads", sessionId));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

// ─── Start ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`VSCode Debug MCP Server running on stdio (bridge port: ${port})`);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
