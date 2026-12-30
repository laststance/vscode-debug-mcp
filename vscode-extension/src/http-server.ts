import * as http from "node:http";
import { DEFAULT_STATE_WAIT_MS, MAX_WAIT_MS } from "./constants";
import { DebugController } from "./debug-controller";
import { isLocalClientRequest } from "./utils/isLocalClientRequest";

// Read from the manifest so /health can be used to confirm which build is live
// after reinstalling the extension.
const { version: EXTENSION_VERSION } = require("../package.json") as { version: string };

/** Paths of operations that are not about one session, so they take no session id. */
const VS_CODE_PATHS = new Set(["/health", "/breakpoint", "/breakpoints", "/debug/launch"]);

/**
 * HTTP bridge server that exposes DebugController methods as REST endpoints.
 * Runs on localhost only — never exposed externally — and checks `Host` and
 * `Origin` to keep web pages out (see {@link isLocalClientRequest}).
 * The MCP server communicates with this server to control VSCode debugging.
 *
 * @example
 * const server = new BridgeServer(controller, 7779);
 * await server.start();
 * // POST http://localhost:7779/breakpoint { file, line }
 * await server.stop();
 */
export class BridgeServer {
  private server: http.Server | null = null;

  constructor(
    private controller: DebugController,
    private port: number,
  ) {}

  /**
   * Starts the HTTP server on localhost.
   * Routes are mapped to DebugController methods.
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        res.setHeader("Content-Type", "application/json");

        // Check before reading the body: /debug/launch can run code
        if (!isLocalClientRequest(req.headers, this.port)) {
          req.resume();
          res.writeHead(403);
          res.end(JSON.stringify({ error: "Forbidden: use 127.0.0.1 or localhost, without an Origin header" }));
          return;
        }

        try {
          const body = await readBody(req);
          const result = await this.route(req.method ?? "", req.url ?? "", body);
          res.writeHead(200);
          res.end(JSON.stringify(result));
        } catch (err) {
          const statusCode = err instanceof RouteError ? err.statusCode : 500;
          res.writeHead(statusCode);
          res.end(JSON.stringify({ error: String(err) }));
        }
      });

      this.server.on("error", reject);
      this.server.listen(this.port, "127.0.0.1", () => {
        resolve();
      });
    });
  }

  /**
   * Stops the HTTP server. Cuts open connections, because a caller that waits
   * for a pause would otherwise keep the port busy for up to {@link MAX_WAIT_MS}.
   */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private async route(
    method: string,
    requestTarget: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    // Not through URL, which would turn "/sessions/../debug/stop" into "/debug/stop"
    const [pathname] = requestTarget.split("?", 1);
    const searchParams = new URLSearchParams(requestTarget.slice(pathname.length));
    const { sessionId, url } = readSessionPath(pathname);
    // Ignoring it would move another session than the caller meant
    if ("sessionId" in body || searchParams.has("sessionId")) {
      throw new RouteError(
        400,
        VS_CODE_PATHS.has(url)
          ? `${url} belongs to all of VS Code and takes no sessionId`
          : `Put the session into the path: /sessions/<id>${url}`,
      );
    }

    // Breakpoints and launches belong to all of VS Code, so these have no path for one session
    if (sessionId === undefined) {
      const answer = this.routeForVsCode(method, url, body);
      if (answer !== undefined) return answer;
    }

    // Debug state
    if (url === "/state" && method === "GET") {
      const waitFor = searchParams.get("wait");
      if (waitFor === null) return this.controller.getState(sessionId);
      if (waitFor !== "stopped") {
        throw new RouteError(400, `Unknown wait value: ${waitFor}. Use wait=stopped`);
      }
      return this.controller.waitForStopped(readWaitTimeoutMs(searchParams), sessionId);
    }

    // Debug session control
    if (url === "/debug/stop" && method === "POST") {
      return this.controller.stopDebugging(sessionId);
    }

    // Stepping
    if (url === "/debug/continue" && method === "POST") {
      return this.controller.continue_(sessionId);
    }
    if (url === "/debug/stepOver" && method === "POST") {
      return this.controller.stepOver(sessionId);
    }
    if (url === "/debug/stepInto" && method === "POST") {
      return this.controller.stepInto(sessionId);
    }
    if (url === "/debug/stepOut" && method === "POST") {
      return this.controller.stepOut(sessionId);
    }
    if (url === "/debug/pause" && method === "POST") {
      return this.controller.pause(sessionId);
    }

    // Inspection
    if (url === "/debug/callstack" && method === "GET") {
      return this.controller.getCallStack(sessionId);
    }

    if (url === "/debug/variables" && method === "POST") {
      return this.controller.getVariables(
        body.frameId as number | undefined,
        body.scope as string | undefined,
        body.full === true,
        sessionId,
      );
    }

    if (url === "/debug/evaluate" && method === "POST") {
      return this.controller.evaluate(
        requireString(body, "expression"),
        body.frameId as number | undefined,
        body.context as string | undefined,
        sessionId,
      );
    }

    if (url === "/debug/expand" && method === "POST") {
      return this.controller.expandVariable(
        requireNumber(body, "variablesReference"),
        body.full === true,
        sessionId,
      );
    }

    if (url === "/debug/threads" && method === "GET") {
      return this.controller.getThreads(sessionId);
    }

    throw new RouteError(404, `Unknown route: ${method} ${pathname}`);
  }

  /** Runs the operations that are not about one session. Returns undefined when the route is another one. */
  private routeForVsCode(
    method: string,
    url: string,
    body: Record<string, unknown>,
  ): unknown {
    // Health check
    if (url === "/health" && method === "GET") {
      return { status: "ok", version: EXTENSION_VERSION };
    }

    // Breakpoint operations
    if (url === "/breakpoint" && method === "POST") {
      return this.controller.setBreakpoint(
        requireString(body, "file"),
        requireNumber(body, "line"),
        {
          condition: body.condition as string | undefined,
          hitCondition: body.hitCondition as string | undefined,
          logMessage: body.logMessage as string | undefined,
        },
      );
    }

    if (url === "/breakpoint" && method === "DELETE") {
      return this.controller.removeBreakpoint(
        requireString(body, "file"),
        requireNumber(body, "line"),
      );
    }

    if (url === "/breakpoints" && method === "GET") {
      return this.controller.listBreakpoints();
    }

    // Start a session
    if (url === "/debug/launch" && method === "POST") {
      const config = body.configName
        ? (body.configName as string)
        : (body.config as import("vscode").DebugConfiguration);
      if (!config) {
        throw new RouteError(400, "Provide either configName or config");
      }
      return this.controller.launchDebug(config);
    }

    return undefined;
  }
}

class RouteError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Reads the JSON object of a request. No body counts as an empty one. */
function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      if (!raw) {
        resolve({});
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        resolve(body as Record<string, unknown>);
      } else {
        reject(new RouteError(400, "The body must be a JSON object"));
      }
    });
  });
}

/** Reads `timeoutMs` of a waiting request, and refuses values the caller's own HTTP timeout would cut short. */
function readWaitTimeoutMs(searchParams: URLSearchParams): number {
  const rawTimeout = searchParams.get("timeoutMs");
  if (rawTimeout === null) return DEFAULT_STATE_WAIT_MS;
  const timeoutMs = Number(rawTimeout);
  if (!(timeoutMs > 0 && timeoutMs <= MAX_WAIT_MS)) {
    throw new RouteError(400, `timeoutMs must be between 1 and ${MAX_WAIT_MS}`);
  }
  return timeoutMs;
}

/**
 * Splits `/sessions/<id>/debug/stop` into the id and `/debug/stop`.
 *
 * The id is in the path, not in the body or query: a bridge that does not know it answers 404,
 * where it would ignore an unknown field and move another session.
 */
function readSessionPath(pathname: string): { sessionId?: string; url: string } {
  const match = /^\/sessions\/([^/]+)(\/.+)$/.exec(pathname);
  if (!match) return { url: pathname };
  try {
    return { sessionId: decodeURIComponent(match[1]), url: match[2] };
  } catch {
    throw new RouteError(400, "The session id is not a valid part of a URL");
  }
}

function requireString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (typeof val !== "string") {
    throw new RouteError(400, `Missing required string field: ${key}`);
  }
  return val;
}

function requireNumber(body: Record<string, unknown>, key: string): number {
  const val = body[key];
  if (typeof val !== "number") {
    throw new RouteError(400, `Missing required number field: ${key}`);
  }
  return val;
}
