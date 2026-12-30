#!/usr/bin/env node

/**
 * End-to-end test for a bridge that activates while a debug session is already paused.
 *
 * It starts its own VS Code with an empty profile, pauses a program, installs the
 * bridge into the running window, and compares what the bridge says with the debugger.
 * The VS Code windows you have open are not touched.
 *
 * Prerequisites:
 * 1. `pnpm package` has built the .vsix
 * 2. The `code` command is on the PATH, or VSCODE_CLI holds its path
 *
 * @example
 * node late-activation-test.mjs
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CODE = process.env.VSCODE_CLI ?? "code";
// Not 7779, so a bridge you use stays reachable
const BRIDGE_PORT = 7790;
const DRIVER_PORT = 7791;
const FOLDER = fileURLToPath(new URL("./late-activation", import.meta.url));
const APP_FILE = join(FOLDER, "app.js");
const BREAKPOINT_LINE = 6;

const manifest = JSON.parse(readFileSync(new URL("../vscode-extension/package.json", import.meta.url), "utf8"));
const vsixFile = fileURLToPath(
  new URL(`../vscode-extension/${manifest.name}-${manifest.version}.vsix`, import.meta.url),
);
if (!existsSync(vsixFile)) {
  console.error(`❌ ${vsixFile} does not exist. Run pnpm package first.`);
  process.exit(1);
}

let failed = 0;
function assertEqual(label, actual, expected) {
  const isEqual = actual === expected;
  console.log(`  ${isEqual ? "✅" : "❌"} ${label}`);
  if (!isEqual) {
    failed++;
    console.log(`     expected: ${JSON.stringify(expected)}, got: ${JSON.stringify(actual)}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function bridge(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${BRIDGE_PORT}${path}`, {
    method,
    body: body && JSON.stringify(body),
  });
  return response.json();
}

/** Asks the driver extension to do something in the VS Code window. */
async function driver(action, options = {}) {
  const response = await fetch(`http://127.0.0.1:${DRIVER_PORT}`, {
    method: "POST",
    body: JSON.stringify({ action, ...options }),
  });
  const { result, error } = await response.json();
  if (error) throw new Error(`${action}: ${error}`);
  return result;
}

/** Repeats a check until it returns something other than undefined, null or false. */
async function waitFor(label, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const answer = await check().catch(() => undefined);
    if (answer) return answer;
    await sleep(200);
  }
  throw new Error(`Timed out: ${label}`);
}

const profile = mkdtempSync(join(tmpdir(), "late-"));
const profileArgs = ["--user-data-dir", join(profile, "user"), "--extensions-dir", join(profile, "ext")];
mkdirSync(join(profile, "user", "User"), { recursive: true });
writeFileSync(
  join(profile, "user", "User", "settings.json"),
  JSON.stringify({
    "debugMcpBridge.port": BRIDGE_PORT,
    // Together with --skip-welcome: no sign-in dialog in front of the editor
    "chat.disableAIFeatures": true,
    "security.workspace.trust.enabled": false,
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "workbench.startupEditor": "none",
  }),
);
// Set when this runs inside another VS Code or Electron app, and would start VS Code as plain Node.js
const { ELECTRON_RUN_AS_NODE: _unused, ...env } = process.env;

console.log("\n🔬 E2E Test: the bridge activates during a debug session\n");
const window = spawn(
  CODE,
  [...profileArgs, `--extensionDevelopmentPath=${join(FOLDER, "driver")}`, "--skip-welcome", "--new-window", "--wait", FOLDER],
  { env: { ...env, LATE_ACTIVATION_DRIVER_PORT: String(DRIVER_PORT) }, stdio: "ignore" },
);
window.on("error", (error) => {
  console.error(`❌ Cannot start ${CODE}: ${error.message}`);
  process.exit(1);
});

try {
  console.log("── Pause a program without the bridge ──");
  await waitFor("VS Code starts", async () => {
    await driver("readPausedLine");
    return true;
  });
  await driver("setBreakpoint", { file: APP_FILE, line: BREAKPOINT_LINE });
  await driver("startDebugging", {
    config: { type: "node", request: "launch", name: "Late activation", program: APP_FILE },
  });
  assertEqual(
    "The program pauses at the breakpoint",
    await waitFor("the breakpoint hits", () => driver("readPausedLine")),
    BREAKPOINT_LINE,
  );

  console.log("\n── Install the bridge into the running window ──");
  execFileSync(CODE, [...profileArgs, "--install-extension", vsixFile], { env, stdio: "ignore" });
  await waitFor("the bridge starts", async () => (await bridge("GET", "/health")).status === "ok");
  assertEqual("The state is stopped", (await bridge("GET", "/state")).state, "stopped");

  console.log("\n── Step over through the bridge ──");
  // Remove it well before Continue, or the program can pause here again before the debugger knows
  await bridge("DELETE", "/breakpoint", { file: APP_FILE, line: BREAKPOINT_LINE });
  assertEqual("The step succeeds", (await bridge("POST", "/debug/stepOver")).success, true);
  await waitFor("the step ends", async () => (await driver("readPausedLine")) === BREAKPOINT_LINE + 1);
  assertEqual("The state is still stopped", (await bridge("GET", "/state")).state, "stopped");
  assertEqual(
    "The call stack shows the next line",
    (await bridge("GET", "/debug/callstack")).frames[0]?.line,
    BREAKPOINT_LINE + 1,
  );

  console.log("\n── Continue and pause in the VS Code UI ──");
  await driver("runCommand", { command: "workbench.action.debug.continue" });
  await waitFor("the program runs", async () => (await driver("readPausedLine")) === null);
  assertEqual("The state is running after Continue", (await bridge("GET", "/state")).state, "running");

  const waiting = bridge("GET", "/state?wait=stopped&timeoutMs=10000");
  await driver("runCommand", { command: "workbench.action.debug.pause" });
  assertEqual("A waiting request ends at Pause", (await waiting).state, "stopped");

  await bridge("POST", "/debug/stop");
} catch (error) {
  failed++;
  console.error(`❌ ${error.message}`);
} finally {
  // The window closes itself, so the answer may never come
  await driver("runCommand", { command: "workbench.action.quit" }).catch(() => undefined);
  await Promise.race([new Promise((resolve) => window.on("exit", resolve)), sleep(10_000)]);
  window.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(failed === 0 ? "\nAll checks passed\n" : `\n${failed} checks failed\n`);
process.exit(failed === 0 ? 0 : 1);
