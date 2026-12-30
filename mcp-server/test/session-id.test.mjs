import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_FILE = fileURLToPath(new URL("../dist/index.js", import.meta.url));

/**
 * Starts the MCP server as an MCP client does, against a stand-in for the bridge.
 * `state` is what the bridge answers to `GET /state`; a test can change it on the connection.
 * `requests` collects what reaches the bridge, without the health and support checks.
 */
async function connect({ port, state }) {
  const connection = { requests: [], state };
  const { requests } = connection;
  const bridge = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (request.url !== "/health" && request.url !== "/state") {
      requests.push(`${request.method} ${request.url}${body && ` ${body}`}`);
    }
    response.end(JSON.stringify(request.url === "/state" ? connection.state : {}));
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
    connection = await connect({ port: 17795, state: { state: "stopped", sessionId: "server", sessions: [] } });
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
      "GET /state?sessionId=server",
      "GET /state?sessionId=server&wait=stopped&timeoutMs=300",
      "GET /debug/callstack?sessionId=server",
      "GET /debug/threads?sessionId=server",
      'POST /debug/continue {"sessionId":"server"}',
      'POST /debug/stepOver {"sessionId":"server"}',
      'POST /debug/stepInto {"sessionId":"server"}',
      'POST /debug/stepOut {"sessionId":"server"}',
      'POST /debug/pause {"sessionId":"server"}',
      'POST /debug/stop {"sessionId":"server"}',
      'POST /debug/variables {"sessionId":"server"}',
      'POST /debug/evaluate {"expression":"1","sessionId":"server"}',
      'POST /debug/expand {"variablesReference":5,"sessionId":"server"}',
    ]);
  });
});

describe("a bridge that is too old for sessionId", () => {
  let connection;
  before(async () => {
    connection = await connect({ port: 17796, state: { state: "stopped", sessions: [] } });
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
    connection.state = { state: "stopped", sessionId: "server", sessions: [] };
    await step();
    requests.length = 0;

    // Act
    connection.state = { state: "stopped", sessions: [] };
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
