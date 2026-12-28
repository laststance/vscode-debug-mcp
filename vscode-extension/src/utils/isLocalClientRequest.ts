import type { IncomingHttpHeaders } from "node:http";

/** HTTP clients leave this port out of the `Host` header. */
const DEFAULT_HTTP_PORT = 80;

/**
 * Checks `Host` and `Origin`, so a site the developer visits cannot drive the debugger or read its state.
 * {@link BridgeServer} calls it on every request before it reads the body.
 *
 * @param headers - Request headers as Node.js parsed them (lower-case keys).
 * @param port - Port the bridge listens on.
 * @returns
 * - `true` when `Host` names this bridge and no `Origin` header is present
 * - `false` for another `Host` (DNS rebinding) or any `Origin` (browsers add it to every cross-origin POST)
 *
 * A page can still send a `no-cors` GET, which has no `Origin`. GET routes change nothing and the page cannot read the answer.
 * @example
 * isLocalClientRequest({ host: "127.0.0.1:7779" }, 7779) // => true
 * isLocalClientRequest({ host: "evil.example:7779" }, 7779) // => false
 * isLocalClientRequest({ host: "127.0.0.1:7779", origin: "https://evil.example" }, 7779) // => false
 */
export function isLocalClientRequest(headers: IncomingHttpHeaders, port: number): boolean {
  const portSuffix = port === DEFAULT_HTTP_PORT ? "" : `:${port}`;
  const isBridgeHost =
    headers.host === `127.0.0.1${portSuffix}` || headers.host === `localhost${portSuffix}`;
  return isBridgeHost && headers.origin === undefined;
}
