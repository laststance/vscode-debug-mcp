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
