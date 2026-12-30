import type * as vscode from "vscode";
import { listWebpackModulePaths } from "./utils/listWebpackModulePaths";

/** The fields of a DAP `setBreakpoints` request that {@link WebpackEntryBreakpoints} reads. */
interface EditorMessage {
  command?: string;
  arguments?: { source?: { path?: string }; breakpoints?: SourceBreakpoint[] };
}

/** The position of a breakpoint in a DAP `setBreakpoints` request. */
interface SourceBreakpoint {
  line: number;
  column?: number;
  hitCondition?: string;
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
 * js-debug also makes a second one for the same file when more breakpoints are added, and then
 * loses track of the first. That one pauses every module whose URL contains the file's name, on
 * every page load: over 200 modules for a `page.tsx` in the Next.js App Router.
 *
 * @see https://github.com/microsoft/vscode-js-debug/issues/2564
 * @example
 * const entryBreakpoints = new WebpackEntryBreakpoints(pageSession, "/repo/web");
 * entryBreakpoints.onEditorMessage(setBreakpointsRequest);
 */
export class WebpackEntryBreakpoints {
  /** Module paths of every file that has breakpoints, keyed by the file's path. */
  private modulePathsByFile = new Map<string, string[]>();

  /** Files that have had breakpoints in this session, so js-debug has made its entry breakpoint for them. */
  private seenFiles = new Set<string>();

  /** Paths we have sent. Our own requests pass the same tracker as VS Code's. */
  private sentPaths = new Set<string>();

  constructor(
    private readonly session: Pick<vscode.DebugSession, "customRequest">,
    private readonly webRoot: string,
  ) {}

  /** Follows the breakpoints VS Code sets and removes. Can add one to the message before js-debug gets it. */
  onEditorMessage(message: EditorMessage): void {
    const filePath = message.arguments?.source?.path;
    if (message.command !== "setBreakpoints" || !filePath || this.sentPaths.has(filePath)) return;

    const breakpoints = message.arguments?.breakpoints;
    if (breakpoints?.length) {
      // js-debug makes no entry breakpoint for a file that has one at its start. VS Code reads the
      // answer in the order of its own breakpoints, so it never sees an extra one at the end.
      if (this.seenFiles.has(filePath) && !breakpoints.some(isAtStart)) {
        breakpoints.push({ ...ENTRY_BREAKPOINT });
      }
      this.seenFiles.add(filePath);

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

/** Whether js-debug takes the breakpoint for one at the start of the file. */
function isAtStart({ line, column = 1 }: SourceBreakpoint): boolean {
  return line === 1 && column === 1;
}
