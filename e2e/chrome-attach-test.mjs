#!/usr/bin/env node

/**
 * End-to-end test for Chrome attach: which page the bridge follows, and how long it makes the caller wait.
 *
 * Prerequisites:
 * 1. VS Code is open with the extension active and no debug session running
 * 2. Chrome runs with remote debugging and at least one tab, for example:
 *    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=/tmp/debug-mcp-e2e about:blank
 *
 * The test serves its own pages: the app on port 43100, a login host on port 43101.
 *
 * @example
 * node chrome-attach-test.mjs
 */

import { readFile } from "node:fs/promises";
import http from "node:http";

const BRIDGE = "http://127.0.0.1:7779";
const CHROME = "http://127.0.0.1:9222";
const APP = "http://localhost:43100";
const LOGIN = "http://localhost:43101";
const DETAIL_FILE = new URL("./chrome-app/detail.js", import.meta.url).pathname;
const DETAIL_LINE = 4;
const SETTINGS_FILE = new URL("./chrome-app/settings.jsx", import.meta.url).pathname;
const SETTINGS_LINE = 3;

const attachConfig = {
  type: "chrome",
  request: "attach",
  name: "E2E Chrome attach",
  port: 9222,
  webRoot: new URL("./chrome-app", import.meta.url).pathname,
  urlFilter: `${APP}/*`,
  timeout: 2000,
};

let failed = 0;
function assert(label, condition, actual) {
  console.log(`  ${condition ? "✅" : "❌"} ${label}`);
  if (!condition) {
    failed++;
    console.log(`     got: ${JSON.stringify(actual)}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function bridge(method, path, body) {
  const response = await fetch(`${BRIDGE}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return response.json();
}

/** Asks for the state until it fits, because Chrome needs a moment to load a page. */
async function stateWhen(isExpected) {
  let state;
  for (let attempt = 0; attempt < 40; attempt++) {
    state = await bridge("GET", "/state");
    if (isExpected(state)) break;
    await sleep(100);
  }
  return state;
}

/** Sends one CDP command to the first tab. Does not wait long: a paused page never answers. */
async function sendToTab(method, params) {
  const targets = await (await fetch(`${CHROME}/json/list`)).json();
  const socket = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve) => (socket.onopen = resolve));
  const answered = new Promise((resolve) => (socket.onmessage = resolve));
  socket.send(JSON.stringify({ id: 1, method, params }));
  await Promise.race([answered, sleep(1000)]);
  socket.close();
}

/** Runs an expression in the page and counts how often the debugger pauses it. */
async function countPauses(expression) {
  const targets = await (await fetch(`${CHROME}/json/list`)).json();
  const socket = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve) => (socket.onopen = resolve));
  let pauses = 0;
  const evaluated = new Promise((resolve) => {
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === "Debugger.paused") pauses++;
      if (message.id === 2) resolve();
    };
  });
  socket.send(JSON.stringify({ id: 1, method: "Debugger.enable" }));
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression } }));
  await Promise.race([evaluated, sleep(10_000)]);
  socket.close();
  return pauses;
}

const openPage = (url) => sendToTab("Page.navigate", { url });
const runInPage = (expression) => sendToTab("Runtime.evaluate", { expression });

/** Wraps settings.jsx the way webpack's `eval-source-map` does: a chunk that evals the module. */
async function buildSettingsChunk() {
  const source = await readFile(SETTINGS_FILE, "utf8");
  const sourceMap = {
    version: 3,
    sources: ["webpack:///./settings.jsx"],
    sourcesContent: [source],
    // Every line maps to the same line of the source
    mappings: `AAAA${";AACA".repeat(source.split("\n").length - 1)}`,
  };
  const encodedMap = Buffer.from(JSON.stringify(sourceMap)).toString("base64");
  const evaluatedModule = [
    source,
    "//# sourceURL=webpack-internal:///./settings.jsx",
    `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${encodedMap}`,
  ].join("\n");
  return `eval(${JSON.stringify(evaluatedModule)});`;
}

function servePages(port) {
  const server = http.createServer(async (request, response) => {
    if (request.url.endsWith(".js")) {
      response.setHeader("Content-Type", "text/javascript");
      if (request.url === "/settings.js") return response.end(await buildSettingsChunk());
      response.end(await readFile(new URL(`./chrome-app${request.url}`, import.meta.url)));
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><title>${request.url}</title><body><script src="/list.js"></script>`);
  });
  return new Promise((resolve) => server.listen(port, "localhost", () => resolve(server)));
}

async function main() {
  const servers = [await servePages(43100), await servePages(43101)];

  console.log("\n── Launch while only the login page is open ──");
  await openPage(`${LOGIN}/login`);
  const startedAt = Date.now();
  const launch = await bridge("POST", "/debug/launch", { config: attachConfig });
  const elapsedMs = Date.now() - startedAt;
  assert("Launch answers soon after its 2 second timeout", elapsedMs < 5000, elapsedMs);
  assert("Launch says it still waits", launch.success === false && launch.pending === true, launch);
  assert("Launch names the urlFilter it waits for", launch.error?.includes(`${APP}/*`), launch);
  const onLogin = await bridge("GET", "/state");
  assert("State is 'waiting' with a reason", onLogin.state === "waiting" && Boolean(onLogin.reason), onLogin);

  console.log("\n── Log in ──");
  await openPage(`${APP}/list`);
  const onList = await stateWhen((state) => state.state === "running");
  assert("The app page is followed without a new launch", onList.url === `${APP}/list`, onList);

  console.log("\n── Client-side transition ──");
  await bridge("POST", "/breakpoint", { file: DETAIL_FILE, line: DETAIL_LINE });
  await sleep(500);
  const waiting = bridge("GET", "/state?wait=stopped&timeoutMs=10000");
  await runInPage("openDetail()");
  const onDetail = await waiting;
  assert("The breakpoint of the new page hits, seen without polling", onDetail.state === "stopped", onDetail);
  assert("State shows the new page's URL", onDetail.url === `${APP}/detail`, onDetail);

  console.log("\n── Variables ──");
  const variables = await bridge("POST", "/debug/variables", {});
  const responseSize = JSON.stringify(variables).length;
  assert("Local values are there", variables.variables.some(({ value }) => value === "'detail1'"), variables);
  assert("The default answer is below 10 KB", responseSize < 10_000, responseSize);
  assert("Global is left out and named", variables.omittedScopes?.includes("Global"), variables.omittedScopes);
  const globals = await bridge("POST", "/debug/variables", { scope: "Global" });
  const shortSource = globals.variables.find(({ name }) => name === "renderDetail");
  assert("A function has no body by default", shortSource?.value === "ƒ renderDetail(detailId) …", shortSource);
  const fullGlobals = await bridge("POST", "/debug/variables", { scope: "Global", full: true });
  const fullSource = fullGlobals.variables.find(({ name }) => name === "renderDetail");
  assert("full: true returns the function body", fullSource?.value.includes("dataset.label"), fullSource);
  await bridge("POST", "/debug/continue");

  console.log("\n── First run of a webpack module ──");
  await openPage(`${APP}/list`);
  await stateWhen((state) => state.url === `${APP}/list`);
  await bridge("POST", "/breakpoint", { file: SETTINGS_FILE, line: SETTINGS_LINE });
  await sleep(500);
  const waitingForSettings = bridge("GET", "/state?wait=stopped&timeoutMs=5000");
  await runInPage("openSettings()");
  const onSettings = await waitingForSettings;
  assert("The breakpoint hits although the chunk has the same name", onSettings.state === "stopped", onSettings);
  const { frames } = await bridge("GET", "/debug/callstack");
  assert("It stops at the line that was asked for", frames[0]?.line === SETTINGS_LINE, frames[0]);
  const { breakpoints } = await bridge("GET", "/breakpoints");
  assert("Only the caller's breakpoints are listed", breakpoints.length === 2, breakpoints);
  await bridge("DELETE", "/breakpoint", { file: SETTINGS_FILE, line: SETTINGS_LINE });
  await bridge("POST", "/debug/continue");

  console.log("\n── More breakpoints in the same file ──");
  // js-debug matches by file name only while it has not seen the file, so load a page without it
  await openPage(`${APP}/list`);
  await sleep(500);
  await bridge("POST", "/breakpoint", { file: SETTINGS_FILE, line: SETTINGS_LINE - 1 });
  await sleep(300);
  await bridge("POST", "/breakpoint", { file: SETTINGS_FILE, line: SETTINGS_LINE });
  await sleep(500);
  const pauses = await countPauses("runModulesNamedLikeSettings()");
  assert("js-debug does not pause every module with a similar name", pauses <= 1, pauses);
  await bridge("DELETE", "/breakpoint", { file: SETTINGS_FILE, line: SETTINGS_LINE - 1 });
  await bridge("DELETE", "/breakpoint", { file: SETTINGS_FILE, line: SETTINGS_LINE });

  console.log("\n── Session expires: back to the login page ──");
  await openPage(`${LOGIN}/login`);
  const expired = await stateWhen((state) => state.state === "waiting");
  assert("State is 'waiting', not 'running'", expired.state === "waiting", expired);
  assert("The reason names the attached login page", expired.reason?.includes(`${LOGIN}/login`), expired);
  await openPage(`${APP}/list`);
  await stateWhen((state) => state.state === "running");
  await sleep(500);
  const waitingAgain = bridge("GET", "/state?wait=stopped&timeoutMs=10000");
  await runInPage("openDetail()");
  const hitAgain = await waitingAgain;
  assert("After a new login the breakpoint hits again", hitAgain.state === "stopped", hitAgain);
  await bridge("POST", "/debug/continue");

  console.log("\n── Stop ──");
  await bridge("POST", "/debug/stop");
  const stopped = await stateWhen((state) => state.state === "inactive");
  assert("State is 'inactive'", stopped.state === "inactive", stopped);
  await openPage(`${LOGIN}/login`);
  await sleep(300);
  const waitingLaunch = await bridge("POST", "/debug/launch", { config: attachConfig });
  await bridge("POST", `/sessions/${waitingLaunch.sessionId}/debug/stop`);
  const cancelledById = await stateWhen((state) => state.state === "inactive");
  assert("A launch that still waits can be stopped by its session", cancelledById.state === "inactive", cancelledById);
  await bridge("POST", "/debug/launch", { config: attachConfig });
  const stopWhileWaiting = await bridge("POST", "/debug/stop");
  const cancelled = await stateWhen((state) => state.state === "inactive");
  assert("A launch that still waits can be stopped", stopWhileWaiting.success && cancelled.state === "inactive", cancelled);

  await bridge("DELETE", "/breakpoint", { file: DETAIL_FILE, line: DETAIL_LINE });
  for (const server of servers) server.closeAllConnections();
  console.log(failed === 0 ? "\n  All checks passed\n" : `\n  ${failed} checks failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error("Fatal:", error);
  process.exit(1);
});
