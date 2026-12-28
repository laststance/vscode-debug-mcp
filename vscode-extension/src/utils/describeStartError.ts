/**
 * Turns a listen error into a reason a person can act on. `extension.ts` calls it when the bridge cannot start.
 *
 * @param error - What {@link BridgeServer.start} rejected with.
 * @param port - Port the bridge tried to use.
 * @returns
 * - what to do when another process holds the port
 * - the error text otherwise
 * @example
 * describeStartError(Object.assign(new Error("listen"), { code: "EADDRINUSE" }), 7779)
 * // => "Port 7779 is in use, most likely by another VS Code window. Stop the bridge there, or change debugMcpBridge.port."
 */
export function describeStartError(error: unknown, port: number): string {
  if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
    return `Port ${port} is in use, most likely by another VS Code window. Stop the bridge there, or change debugMcpBridge.port.`;
  }
  return String(error);
}
