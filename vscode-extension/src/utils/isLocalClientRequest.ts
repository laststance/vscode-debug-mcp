import type { IncomingHttpHeaders } from "node:http";

/**
 * Tells local tools (MCP server, `curl`) apart from web pages, so a site the developer visits cannot drive the debugger.
 * {@link BridgeServer} calls it on every request before it reads the body.
 *
 * @param headers - Request headers as Node.js parsed them (lower-case keys).
 * @param port - Port the bridge listens on.
 * @returns
 * - `true` when `Host` names this bridge and no `Origin` header is present
 * - `false` for another `Host` (DNS rebinding) or any `Origin` (browsers add it to every cross-origin POST)
 * @example
 * isLocalClientRequest({ host: "127.0.0.1:7779" }, 7779) // => true
 * isLocalClientRequest({ host: "evil.example:7779" }, 7779) // => false
 * isLocalClientRequest({ host: "127.0.0.1:7779", origin: "https://evil.example" }, 7779) // => false
 */
export function isLocalClientRequest(headers: IncomingHttpHeaders, port: number): boolean {
  const isBridgeHost =
    headers.host === `127.0.0.1:${port}` || headers.host === `localhost:${port}`;
  return isBridgeHost && headers.origin === undefined;
}
