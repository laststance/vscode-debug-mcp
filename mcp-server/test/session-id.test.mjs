import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_FILE = fileURLToPath(new URL("../dist/index.js", import.meta.url));

/**
 * Starts the MCP server as an MCP client does, against a stand-in for the bridge.
 * `requests` collects what the bridge carries out. One from before 0.3.0 answers 404 to paths for one session.
 */
async function connect({ port, isOldBridge = false }) {
  const connection = { requests: [], isOldBridge };
  const { requests } = connection;
  const bridge = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (connection.isOldBridge && request.url.startsWith("/sessions/")) {
      response.writeHead(404);
      return response.end(JSON.stringify({ error: "Error: Unknown route" }));
    }
    if (request.url !== "/health") requests.push(`${request.method} ${request.url}${body && ` ${body}`}`);
    response.end("{}");
  });
  await new Promise((resolve) => bridge.listen(port, "127.0.0.1", resolve));
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_FILE],
      env: { VSCODE_DEBUG_PORT: String(port) },
      stderr: "ignore",
    }),
  );
  const close = async () => {
    await client.close();
    bridge.close();
  };
  return Object.assign(connection, { client, close });
}

describe("a bridge that knows sessionId gets it from every tool for one session", () => {
  let connection;
  before(async () => {
    connection = await connect({ port: 17795 });
  });
  after(() => connection.close());

  test("the chosen session reaches the bridge", async () => {
    // Arrange
    const { client, requests } = connection;
    const call = (name, input = {}) =>
      client.callTool({ name, arguments: { ...input, sessionId: "server" } });

    // Act
    await call("get_debug_state");
    await call("get_debug_state", { waitForStopped: true, timeoutMs: 300 });
    await call("get_call_stack");
    await call("get_threads");
    await call("debug_continue");
    await call("debug_step_over");
    await call("debug_step_into");
    await call("debug_step_out");
    await call("debug_pause");
    await call("stop_debugging");
    await call("get_variables");
    await call("evaluate_expression", { expression: "1" });
    await call("expand_variable", { variablesReference: 5 });

    // Assert
    assert.deepEqual(requests, [
      "GET /sessions/server/state",
      "GET /sessions/server/state?wait=stopped&timeoutMs=300",
      "GET /sessions/server/debug/callstack",
      "GET /sessions/server/debug/threads",
      "POST /sessions/server/debug/continue {}",
      "POST /sessions/server/debug/stepOver {}",
      "POST /sessions/server/debug/stepInto {}",
      "POST /sessions/server/debug/stepOut {}",
      "POST /sessions/server/debug/pause {}",
      "POST /sessions/server/debug/stop {}",
      "POST /sessions/server/debug/variables {}",
      'POST /sessions/server/debug/evaluate {"expression":"1"}',
      'POST /sessions/server/debug/expand {"variablesReference":5}',
    ]);
  });
});

describe("a sessionId that would change the path of the request", () => {
  let connection;
  before(async () => {
    connection = await connect({ port: 17797 });
  });
  after(() => connection.close());

  test("is refused, because /sessions/../debug/stop would stop another session", async () => {
    // Arrange
    const { client, requests } = connection;

    // Act
    const results = await Promise.all(
      ["..", "", "a/../.."].map((sessionId) =>
        client.callTool({ name: "stop_debugging", arguments: { sessionId } }).catch(() => ({ isError: true })),
      ),
    );

    // Assert
    assert.deepEqual(results.map(({ isError }) => isError), [true, true, true]);
    assert.deepEqual(requests, []);
  });
});

describe("a bridge that is too old for sessionId", () => {
  let connection;
  before(async () => {
    connection = await connect({ port: 17796, isOldBridge: true });
  });
  after(() => connection.close());

  test("a step for a chosen session is refused, because the bridge would step another one", async () => {
    // Arrange
    const { client, requests } = connection;

    // Act
    const result = await client.callTool({ name: "debug_step_over", arguments: { sessionId: "server" } });

    // Assert
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Update it to 0\.3\.0 or later/);
    assert.deepEqual(requests, []);
  });

  test("a step is refused after a window with an older extension took over the port", async () => {
    // Arrange
    const { client, requests } = connection;
    const step = () => client.callTool({ name: "debug_step_over", arguments: { sessionId: "server" } });
    connection.isOldBridge = false;
    await step();
    requests.length = 0;

    // Act
    connection.isOldBridge = true;
    const result = await step();

    // Assert
    assert.equal(result.isError, true);
    assert.deepEqual(requests, []);
  });

  test("a step without sessionId works as before", async () => {
    // Arrange
    const { client, requests } = connection;
    requests.length = 0;

    // Act
    const result = await client.callTool({ name: "debug_step_over", arguments: {} });

    // Assert
    assert.notEqual(result.isError, true);
    assert.deepEqual(requests, ["POST /debug/stepOver {}"]);
  });
});
