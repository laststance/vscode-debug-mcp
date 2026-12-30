import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";

const require = createRequire(import.meta.url);
const { BridgeServer } = require("../dist/http-server.js");
const { isLocalClientRequest } = require("../dist/utils/isLocalClientRequest.js");

const PORT = 17791;

/** Sends a raw request, because `fetch` does not let callers set `Host` or `Origin`. */
function send({ method = "GET", path = "/health", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port: PORT, method, path, headers, agent: false },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

describe("bridge refuses requests that come from a web page", () => {
  const launchedConfigs = [];
  const controller = {
    launchDebug: async (config) => {
      launchedConfigs.push(config);
      return { success: true };
    },
  };
  const server = new BridgeServer(controller, PORT);
  const launchBody = JSON.stringify({ config: { type: "node", request: "launch", name: "x" } });

  before(() => server.start());
  after(() => server.stop());

  test("a cross-origin text/plain POST cannot start a debug session", async () => {
    // Arrange
    launchedConfigs.length = 0;
    const headers = { "Content-Type": "text/plain", Origin: "https://evil.example" };

    // Act
    const response = await send({ method: "POST", path: "/debug/launch", headers, body: launchBody });

    // Assert
    assert.equal(response.status, 403);
    assert.deepEqual(launchedConfigs, []);
  });

  test("a sandboxed page that sends Origin: null is refused", async () => {
    // Act
    const response = await send({ headers: { Origin: "null" } });

    // Assert
    assert.equal(response.status, 403);
  });

  test("a DNS rebinding request that carries the attacker's Host is refused", async () => {
    // Act
    const response = await send({ path: "/state", headers: { Host: "evil.example:17791" } });

    // Assert
    assert.equal(response.status, 403);
  });

  test("a request for another port on localhost is refused", async () => {
    // Act
    const response = await send({ headers: { Host: "localhost:3000" } });

    // Assert
    assert.equal(response.status, 403);
  });

  test("local tools reach the bridge through 127.0.0.1 and localhost", async () => {
    // Act
    const viaAddress = await send({ headers: { Host: "127.0.0.1:17791" } });
    const viaName = await send({ headers: { Host: "localhost:17791" } });

    // Assert
    assert.equal(viaAddress.status, 200);
    assert.equal(viaName.status, 200);
  });

  test("a bridge on port 80 accepts the Host header without a port, as HTTP clients send it", () => {
    assert.equal(isLocalClientRequest({ host: "127.0.0.1" }, 80), true);
    assert.equal(isLocalClientRequest({ host: "evil.example" }, 80), false);
    assert.equal(isLocalClientRequest({ host: "127.0.0.1" }, 7779), false);
  });

  test("the fetch client of the MCP server can still launch a session", async () => {
    // Arrange
    launchedConfigs.length = 0;

    // Act
    const response = await fetch("http://127.0.0.1:17791/debug/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: launchBody,
    });

    // Assert
    assert.equal(response.status, 200);
    assert.deepEqual(launchedConfigs, [{ type: "node", request: "launch", name: "x" }]);
  });
});

describe("GET /state?wait=stopped holds the answer until a pause", () => {
  const PORT_FOR_WAIT = 17792;
  const waits = [];
  const controller = {
    waitForStopped: (timeoutMs) => {
      waits.push(timeoutMs);
      return timeoutMs === 40_000 ? new Promise(() => {}) : Promise.resolve({ state: "stopped" });
    },
  };
  const server = new BridgeServer(controller, PORT_FOR_WAIT);
  const base = `http://127.0.0.1:${PORT_FOR_WAIT}`;

  before(() => server.start());
  after(() => server.stop());

  test("the caller's time limit is used, and 15 seconds without one", async () => {
    // Arrange
    waits.length = 0;

    // Act
    const withLimit = await fetch(`${base}/state?wait=stopped&timeoutMs=300`);
    await fetch(`${base}/state?wait=stopped`);

    // Assert
    assert.deepEqual(await withLimit.json(), { state: "stopped" });
    assert.deepEqual(waits, [300, 15_000]);
  });

  test("a wait value or time limit the bridge cannot honor is refused", async () => {
    // Act
    const unknownWait = await fetch(`${base}/state?wait=running`);
    const tooLong = await fetch(`${base}/state?wait=stopped&timeoutMs=60000`);
    const notANumber = await fetch(`${base}/state?wait=stopped&timeoutMs=soon`);

    // Assert
    assert.deepEqual([unknownWait.status, tooLong.status, notANumber.status], [400, 400, 400]);
  });

  test("Stop Server does not hang on a caller that still waits", async () => {
    // Arrange
    const secondServer = new BridgeServer(controller, 17793);
    await secondServer.start();
    const waiting = fetch("http://127.0.0.1:17793/state?wait=stopped&timeoutMs=40000").catch(() => "cut");
    while (waits.at(-1) !== 40_000) await new Promise((resolve) => setTimeout(resolve, 5));

    // Act
    await secondServer.stop();

    // Assert
    assert.equal(await waiting, "cut");
  });
});

describe("sessionId reaches every operation that talks to one session", () => {
  const PORT_FOR_SESSIONS = 17794;
  const calls = [];
  const operations = [
    "getState", "waitForStopped", "stopDebugging", "continue_", "stepOver", "stepInto", "stepOut",
    "pause", "getCallStack", "getVariables", "evaluate", "expandVariable", "getThreads",
  ];
  const controller = Object.fromEntries(
    operations.map((name) => [
      name,
      async (...args) => {
        calls.push(`${name}: ${args.at(-1)}`);
        return {};
      },
    ]),
  );
  const server = new BridgeServer(controller, PORT_FOR_SESSIONS);
  const base = `http://127.0.0.1:${PORT_FOR_SESSIONS}`;
  const post = (path, body) => fetch(base + path, { method: "POST", body: JSON.stringify(body) });

  before(() => server.start());
  after(() => server.stop());

  test("the chosen session is passed on by every route", async () => {
    // Arrange
    calls.length = 0;

    // Act
    await fetch(`${base}/sessions/server/state`);
    await fetch(`${base}/sessions/server/state?wait=stopped`);
    await fetch(`${base}/sessions/server/debug/callstack`);
    await fetch(`${base}/sessions/server/debug/threads`);
    for (const action of ["stop", "continue", "stepOver", "stepInto", "stepOut", "pause", "variables"]) {
      await post(`/sessions/server/debug/${action}`, {});
    }
    await post("/sessions/server/debug/evaluate", { expression: "1" });
    await post("/sessions/server/debug/expand", { variablesReference: 1 });

    // Assert
    assert.deepEqual(calls, [
      "getState: server",
      "waitForStopped: server",
      "getCallStack: server",
      "getThreads: server",
      "stopDebugging: server",
      "continue_: server",
      "stepOver: server",
      "stepInto: server",
      "stepOut: server",
      "pause: server",
      "getVariables: server",
      "evaluate: server",
      "expandVariable: server",
    ]);
  });

  test("a sessionId outside the path is refused, so no other session moves", async () => {
    // Arrange
    calls.length = 0;

    // Act
    const inBody = await post("/debug/stop", { sessionId: "server" });
    const nullInBody = await post("/debug/stop", { sessionId: null });
    const inQuery = await fetch(`${base}/state?sessionId=server`);
    const afterQuestionMark = await fetch(`${base}/state?note=why?&sessionId=server`);

    // Assert
    assert.deepEqual(
      [inBody.status, nullInBody.status, inQuery.status, afterQuestionMark.status],
      [400, 400, 400, 400],
    );
    assert.match((await inBody.json()).error, /\/sessions\/<id>\/debug\/stop/);
    assert.deepEqual(calls, []);
  });

  test("a sessionId for an operation of all of VS Code is refused without naming a path that does not exist", async () => {
    // Act
    const breakpoint = await post("/breakpoint", { file: "/app.js", line: 1, sessionId: "server" });
    const launch = await post("/debug/launch", { configName: "app", sessionId: "server" });

    // Assert
    assert.deepEqual([breakpoint.status, launch.status], [400, 400]);
    for (const response of [breakpoint, launch]) {
      const { error } = await response.json();
      assert.match(error, /belongs to all of VS Code and takes no sessionId/);
      assert.doesNotMatch(error, /\/sessions\//);
    }
  });

  test("a broken body is refused, so a mistyped stop does not end a session", async () => {
    // Arrange
    calls.length = 0;
    const stop = (body) => fetch(`${base}/debug/stop`, { method: "POST", body });

    // Act
    const broken = await stop('{"sessionId":"server"');
    const notAnObject = await stop("null");
    const list = await stop('[{"sessionId":"server"}]');

    // Assert
    assert.deepEqual([broken.status, notAnObject.status, list.status], [400, 400, 400]);
    assert.deepEqual(calls, []);
  });

  test("a path with dots never turns into a path for the default session", async () => {
    // Arrange
    calls.length = 0;
    // fetch would resolve the dots itself
    const sendRaw = (path) =>
      new Promise((resolve, reject) => {
        http
          .request({ host: "127.0.0.1", port: PORT_FOR_SESSIONS, method: "POST", path, agent: false }, (response) => {
            response.resume();
            response.on("end", () => resolve(response.statusCode));
          })
          .on("error", reject)
          .end();
      });

    // Act
    const dots = await sendRaw("/sessions/../debug/stop");
    const encodedDots = await sendRaw("/sessions/%2e%2e/debug/stop");
    const brokenEncoding = await sendRaw("/sessions/%/debug/stop");

    // Assert
    assert.deepEqual([dots, encodedDots, brokenEncoding], [200, 200, 400]);
    assert.deepEqual(calls, ["stopDebugging: ..", "stopDebugging: .."]);
  });

  test("a request without a body works", async () => {
    // Arrange
    calls.length = 0;

    // Act
    const response = await fetch(`${base}/debug/stop`, { method: "POST" });

    // Assert
    assert.equal(response.status, 200);
    assert.deepEqual(calls, ["stopDebugging: undefined"]);
  });

  test("operations that belong to all of VS Code have no path for one session", async () => {
    // Act
    const health = await fetch(`${base}/sessions/server/health`);
    const launch = await post("/sessions/server/debug/launch", { configName: "app" });

    // Assert
    assert.deepEqual([health.status, launch.status], [404, 404]);
  });
});
