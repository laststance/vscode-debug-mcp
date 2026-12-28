import type * as vscode from "vscode";
import { listWebpackModulePaths } from "./utils/listWebpackModulePaths";

/** The fields of a DAP `setBreakpoints` request that {@link WebpackEntryBreakpoints} reads. */
interface EditorMessage {
  command?: string;
  arguments?: { source?: { path?: string }; breakpoints?: unknown[] };
}

/**
 * js-debug pauses a module at line 1, column 1 to bind the breakpoints inside it, and then goes on
 * by itself. The hit count can never be below 1, so this breakpoint never stops for the user.
 */
const ENTRY_BREAKPOINT = { line: 1, column: 1, hitCondition: "<1" };

/**
 * Makes breakpoints hit the first time a webpack dev server module runs, in one browser page.
 * {@link DebugController} creates one per page session and passes it what VS Code sends to js-debug.
 *
 * js-debug sets an entry breakpoint too, but only once and by file name without folder. The chunk
 * `detail.js` loads before the module `detail.jsx` and uses it up, so the module runs before its
 * breakpoints are bound. Ours names the module, so nothing else can use it up.
 *
 * @see https://github.com/microsoft/vscode-js-debug/issues/2564
 * @example
 * const entryBreakpoints = new WebpackEntryBreakpoints(pageSession, "/repo/web");
 * entryBreakpoints.onEditorMessage(setBreakpointsRequest);
 */
export class WebpackEntryBreakpoints {
  /** Module paths of every file that has breakpoints, keyed by the file's path. */
  private modulePathsByFile = new Map<string, string[]>();

  /** Paths we have sent. Our own requests pass the same tracker as VS Code's. */
  private sentPaths = new Set<string>();

  constructor(
    private readonly session: Pick<vscode.DebugSession, "customRequest">,
    private readonly webRoot: string,
  ) {}

  /** Follows the breakpoints VS Code sets and removes. */
  onEditorMessage(message: EditorMessage): void {
    const filePath = message.arguments?.source?.path;
    if (message.command !== "setBreakpoints" || !filePath || this.sentPaths.has(filePath)) return;

    if (message.arguments?.breakpoints?.length) {
      const modulePaths = listWebpackModulePaths(this.webRoot, filePath);
      this.modulePathsByFile.set(filePath, modulePaths);
      for (const modulePath of modulePaths) void this.send(modulePath, [ENTRY_BREAKPOINT]);
      return;
    }

    const formerPaths = this.modulePathsByFile.get(filePath) ?? [];
    this.modulePathsByFile.delete(filePath);
    // Files with the same name can share a path, so keep what another file still needs
    const neededPaths = new Set([...this.modulePathsByFile.values()].flat());
    for (const modulePath of formerPaths) {
      if (!neededPaths.has(modulePath)) void this.send(modulePath, []);
    }
  }

  /** Sets the breakpoints of one module path. js-debug ignores a request that changes nothing. */
  private async send(
    modulePath: string,
    breakpoints: Array<typeof ENTRY_BREAKPOINT>,
  ): Promise<void> {
    this.sentPaths.add(modulePath);
    try {
      await this.session.customRequest("setBreakpoints", { source: { path: modulePath }, breakpoints });
    } catch {
      // The page is closing, so there is no module left to pause
    }
  }
}
