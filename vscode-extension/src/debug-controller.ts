import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  LAUNCH_TIMEOUT_GRACE_MS,
  MAX_WAIT_MS,
  PAGE_URL_TIMEOUT_MS,
  THREAD_STATE_TIMEOUT_MS,
  EARLIER_SESSION_POLL_MS,
} from "./constants";
import { matchesUrlFilter } from "./utils/matchesUrlFilter";
import { type DebugVariable, shortenVariable } from "./utils/shortenVariable";
import { withTimeout } from "./utils/withTimeout";
import { WebpackEntryBreakpoints } from "./webpack-entry-breakpoints";

/** DAP requests that resume execution, so the target session stops being paused. */
type ResumeCommand = "continue" | "next" | "stepIn" | "stepOut";

/** js-debug session types whose root session only waits for browser pages and has no threads. */
const BROWSER_SESSION_TYPES = new Set([
  "chrome",
  "pwa-chrome",
  "msedge",
  "pwa-msedge",
  "editor-browser",
  "pwa-editor-browser",
]);

/** Other js-debug session types. Only js-debug is known to give `timeout` in milliseconds. */
const NODE_SESSION_TYPES = new Set([
  "node",
  "pwa-node",
  "node-terminal",
  "extensionHost",
  "pwa-extensionHost",
]);

/** The DAP message fields that {@link DebugController} reads from the tracker. */
interface AdapterMessage {
  type: string;
  event?: string;
  command?: string;
  success?: boolean;
  message?: string;
  body?: {
    threadId?: number;
    error?: { format?: string; variables?: Record<string, string> };
  };
}

/** A launch that VS Code has not finished yet. */
interface PendingLaunch {
  configName: string;
  /** Configs it starts: its own, or those a compound lists. */
  members: LaunchMember[];
  /** Root sessions it has created and that VS Code has not reported as started. */
  rootIds: Set<string>;
}

/** One config that a launch starts. */
interface LaunchMember {
  name: string;
  /** Name of the workspace folder, when a compound gives one. */
  folder?: string;
  /** Whether its session has arrived. Another session with the same name is then not ours. */
  hasSession: boolean;
}

/** What we know about a session from before the activation, which sends us no events. */
interface EarlierSession {
  /** Newest list of its threads. Answers of any other thread come too late: that thread is gone. */
  threads: { read: number; ids: number[] };
  /** Newest answer of each thread. `read` numbers the question, because slow answers overtake each other. */
  answers: Map<number, { read: number; isPaused: boolean }>;
  /** Questions from before the last step describe the old pause, so their answers do not count. */
  oldestRead: number;
  /** Thread of the last step. It stays selected when the debugger pauses all threads. */
  steppedThread?: number;
}

/** What `POST /debug/launch` returns. */
interface LaunchResult {
  success: boolean;
  error?: string;
  /** The launch still waits, and starts later by itself. */
  pending?: boolean;
  /** Session that waits. Stopping it cancels this launch and no other. */
  sessionId?: string;
}

/** Session and thread that DAP requests go to. `threadId` is null while the session runs. */
interface DebugTarget {
  session: vscode.DebugSession;
  threadId: number | null;
}

/** Why a launch has no session. VS Code does not tell extensions which of the two it is. */
const NO_SESSION_YET =
  "VS Code has not created the session yet: a preLaunchTask still runs, or VS Code shows a dialog that needs an answer";

/** What `GET /state` returns. */
export interface DebugStateReport {
  /** `waiting`: a launch has no session yet, or a browser session has no page that fits. `reason` says why. */
  state: "inactive" | "waiting" | "running" | "stopped";
  threadId: number | null;
  sessionId: string | null;
  /** Label js-debug gave the followed session. It can lag behind the page, so trust `url`. */
  sessionName: string | null;
  /** URL the followed page shows now. Null for sessions that are not browser pages. */
  url: string | null;
  reason?: string;
  sessions: SessionReport[];
}

/** One live session in {@link DebugStateReport}. Its `id` is what callers pass as `sessionId`. */
interface SessionReport {
  id: string;
  name: string;
  /** Null for a session the user or an agent launched. js-debug runs the program in children of it. */
  parentId: string | null;
  state: "running" | "stopped";
  threadId: number | null;
  url: string | null;
}

/**
 * Wraps the vscode.debug API to provide a clean interface for external control.
 * Tracks debug session state via event listeners and exposes methods for
 * all debugging operations (breakpoints, stepping, variables, etc.).
 *
 * @example
 * const controller = new DebugController();
 * controller.activate(context);
 * await controller.setBreakpoint("/path/to/file.ts", 42);
 * await controller.launchDebug({ type: "node", request: "launch", program: "app.js" });
 */
export class DebugController {
  /**
   * Every live debug session, keyed by session id.
   *
   * js-debug (Chrome and Node) never runs a single session: it starts a
   * thread-less parent plus one child session per debug target, and every page
   * navigation terminates the old child and starts a new one. Holding one
   * session in a field goes stale within seconds of real use, which makes
   * `customRequest` fail with "No debugger available".
   */
  private sessions = new Map<string, vscode.DebugSession>();

  /** Thread each paused session stopped on. A missing entry means that session is running. */
  private stoppedThreads = new Map<string, number>();

  /**
   * Sessions whose events we receive. VS Code asks for a tracker only when a session
   * starts, so a session from before the activation is never in here.
   */
  private trackedSessionIds = new Set<string>();

  /** Sessions that have ended. A child can live on and still name one of them as its parent. */
  private endedSessionIds = new Set<string>();

  /** Sessions from before the activation, keyed by session id. */
  private earlierSessions = new Map<string, EarlierSession>();

  /** Earlier sessions that did not answer the last question in time. */
  private silentSessionIds = new Set<string>();

  /** Number of the newest question to an earlier session. */
  private lastRead = 0;

  /** Session VS Code currently focuses. In js-debug this is often the thread-less parent. */
  private activeSessionId: string | null = null;

  /** Last URL each browser page reported, keyed by session id. */
  private pageUrls = new Map<string, string>();

  /** Launches VS Code has not finished yet, oldest first. */
  private pendingLaunches = new Set<PendingLaunch>();

  /** Emits `paused` with the session's id, `ended` when a session ends, and `launchFailed` when an adapter refuses to start. */
  private events = new EventEmitter().setMaxListeners(0);

  private disposables: vscode.Disposable[] = [];

  /**
   * Registers debug event listeners to track session state.
   * Must be called during extension activation.
   */
  activate(context: vscode.ExtensionContext): void {
    this.disposables.push(
      vscode.debug.onDidStartDebugSession((s) => {
        this.rememberWithParents(s);
        // It has started, so cancelling a launch that still waits must not stop it
        for (const { rootIds } of this.pendingLaunches) rootIds.delete(s.id);
      }),
      vscode.debug.onDidTerminateDebugSession((s) => {
        // Only forget the session that actually ended. Dropping every session
        // here would discard a live child whenever a sibling target closes.
        this.forgetSession(s.id);
      }),
      vscode.debug.onDidChangeActiveDebugSession((s) => {
        this.activeSessionId = s?.id ?? null;
        if (s) this.rememberWithParents(s);
      }),
    );

    // Track stopped events per session. The tracker factory hands us the owning
    // session, so a `stopped` event is attributed to the session that emitted it
    // instead of whichever session happened to be focused at the time.
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker: (session: vscode.DebugSession) => {
          // A restart brings a session back with the same id. What we knew about it is over
          this.endedSessionIds.delete(session.id);
          this.earlierSessions.delete(session.id);
          this.silentSessionIds.delete(session.id);
          this.stoppedThreads.delete(session.id);
          this.rememberWithParents(session);
          this.trackedSessionIds.add(session.id);
          this.assignToLaunch(session);
          const webRoot: unknown = rootOf(session).configuration.webRoot;
          const webpackEntryBreakpoints =
            isPageSession(session) && typeof webRoot === "string"
              ? new WebpackEntryBreakpoints(session, webRoot)
              : undefined;
          return {
            onWillReceiveMessage: (msg) => webpackEntryBreakpoints?.onEditorMessage(msg),
            onDidSendMessage: (msg: AdapterMessage) => {
              if (msg.type === "event" && msg.event === "stopped") {
                this.markStopped(session.id, msg.body?.threadId ?? 1);
              } else if (msg.type === "event" && msg.event === "continued") {
                this.stoppedThreads.delete(session.id);
              } else if (
                msg.type === "response" &&
                (msg.command === "launch" || msg.command === "attach") &&
                msg.success === false
              ) {
                this.events.emit(
                  "launchFailed",
                  session,
                  readAdapterError(msg),
                );
              }
            },
            onWillStopSession: () => this.forgetSession(session.id),
          };
        },
      }),
    );

    context.subscriptions.push(...this.disposables);

    // Handle the case where a debug session is already active when the extension
    // activates (e.g., the user installs it AFTER F5). The onDidStartDebugSession
    // event has already fired and won't replay. refreshEarlierSessions reads its state.
    const existingSession = vscode.debug.activeDebugSession;
    if (existingSession) {
      this.activeSessionId = existingSession.id;
      this.rememberWithParents(existingSession);
    }
  }

  /**
   * Records a session that starts or that VS Code focuses. One from before the activation is new to us,
   * and so can its parents be. Its siblings stay unknown, because VS Code has no list of sessions.
   */
  private rememberWithParents(session: vscode.DebugSession): void {
    for (
      let current: vscode.DebugSession | undefined = session;
      current;
      current = current.parentSession
    ) {
      const isKnown = this.sessions.has(current.id) || this.endedSessionIds.has(current.id);
      if (!isKnown) this.sessions.set(current.id, current);
    }
  }

  /**
   * Records which launch a new root session belongs to. The tracker factory calls it for every new session,
   * so a session from before the activation, or one the user starts meanwhile, never counts as launched.
   */
  private assignToLaunch(session: vscode.DebugSession): void {
    if (session.parentSession) return;
    // Launches with the same name get their sessions in the order they were started
    for (const launch of this.pendingLaunches) {
      const member = launch.members.find((candidate) => !candidate.hasSession && isMember(candidate, session));
      if (!member) continue;
      member.hasSession = true;
      launch.rootIds.add(session.id);
      return;
    }
  }

  /** Drops a session and any paused state recorded for it. */
  private forgetSession(sessionId: string): void {
    const didExist = this.sessions.delete(sessionId);
    this.stoppedThreads.delete(sessionId);
    this.trackedSessionIds.delete(sessionId);
    this.earlierSessions.delete(sessionId);
    this.silentSessionIds.delete(sessionId);
    this.pageUrls.delete(sessionId);
    if (this.activeSessionId === sessionId) this.activeSessionId = null;
    this.endedSessionIds.add(sessionId);
    if (didExist) this.events.emit("ended");
  }

  /** Records a pause and wakes up callers of {@link waitForStopped}. */
  private markStopped(sessionId: string, threadId: number): void {
    this.stoppedThreads.set(sessionId, threadId);
    this.events.emit("paused", sessionId);
  }

  /**
   * Picks the session and thread that DAP requests should target.
   *
   * A paused session always wins, because `stackTrace`, `scopes`, and `evaluate`
   * only work on a paused thread, and a paused page stays frozen until resumed.
   * When nothing is paused we follow a running session, never a js-debug parent
   * that has no threads of its own.
   *
   * @param sessionId - Session the caller chose. {@link isChosen} says which sessions it covers.
   * @returns
   * - the session and thread to talk to
   * - an `error` that says why there is none
   */
  private async resolveTarget(sessionId?: string): Promise<DebugTarget | { error: string }> {
    const unanswered = await this.refreshEarlierSessions(sessionId);
    // One that is silent and not known to be paused could still be, and would then be the one the caller means
    for (const id of [sessionId, this.activeSessionId]) {
      if (id && unanswered.has(id) && !this.stoppedThreads.has(id)) {
        return { error: describeSilentSession(this.sessions.get(id)) };
      }
    }
    // A paused session wins whatever its URL is, so save the round trip
    if (this.resolvePausedSessionId(sessionId) == null) await this.refreshPageUrls();
    return this.pickTarget(sessionId);
  }

  /** Same as {@link resolveTarget}, for callers that have just called {@link refreshPageUrls}. */
  private pickTarget(sessionId?: string): DebugTarget | { error: string } {
    const pausedId = this.resolvePausedSessionId(sessionId);
    const pausedSession = pausedId != null ? this.sessions.get(pausedId) : undefined;
    if (pausedSession) {
      return {
        session: pausedSession,
        threadId: this.stoppedThreads.get(pausedSession.id) ?? null,
      };
    }

    if (sessionId !== undefined) {
      const chosen = this.sessions.get(sessionId);
      if (!chosen) return { error: describeUnknownSession(sessionId) };
      return isJsDebugRoot(chosen) ? this.pickRunning(chosen) : { session: chosen, threadId: null };
    }

    const pendingLaunch = this.resolvePendingLaunch();
    const root = pendingLaunch
      ? this.findLaunchedRoot(pendingLaunch)
      : this.resolveFollowedRoot();
    if (!root) return { error: pendingLaunch ? NO_SESSION_YET : "No active debug session" };
    return this.pickRunning(root);
  }

  /** What to talk to while nothing is paused: the session itself, or for a root the session below it that runs the program. */
  private pickRunning(session: vscode.DebugSession): DebugTarget | { error: string } {
    if (session.parentSession) return { session, threadId: null };
    // Only a browser root can be alive without a session worth talking to
    if (isBrowserSession(session)) return this.pickPage(session);
    return { session: this.pickRunningSession(session), threadId: null };
  }

  /**
   * Id of the paused session, preferring the one the user focused in the CALL STACK view.
   *
   * @param withinId - Look only at this session and the ones below it. It comes first if it is paused itself.
   *   Nothing is found once it has ended, although a child can live on.
   */
  private resolvePausedSessionId(withinId?: string): string | null {
    if (withinId !== undefined && !this.sessions.has(withinId)) return null;
    const pausedIds = [...this.stoppedThreads.keys()].filter((id) => {
      const session = this.sessions.get(id);
      return session && this.isChosen(session, withinId);
    });
    return (
      pausedIds.find((id) => id === withinId) ??
      pausedIds.find((id) => id === this.activeSessionId) ??
      pausedIds[0] ??
      null
    );
  }

  /**
   * Whether a request for `sessionId` is about this session. The id of a session launched with js-debug
   * covers everything below it, because the program runs there. Any other id means that session alone:
   * with debugpy, the launched session is a process of its own and its children are further processes.
   */
  private isChosen(session: vscode.DebugSession, sessionId?: string): boolean {
    if (sessionId === undefined || session.id === sessionId) return true;
    const chosen = this.sessions.get(sessionId);
    return chosen !== undefined && isJsDebugRoot(chosen) && isWithin(session, sessionId);
  }

  /** Launch the caller most likely asks about: the newest one that is not finished. */
  private resolvePendingLaunch(): PendingLaunch | undefined {
    return [...this.pendingLaunches].at(-1);
  }

  /** Root session a launch waits for, or undefined while VS Code has not created it. */
  private findLaunchedRoot(launch: PendingLaunch): vscode.DebugSession | undefined {
    return this.findLaunchedRoots(launch)[0];
  }

  /** Every root session a launch waits for. A compound can have several. */
  private findLaunchedRoots(launch: PendingLaunch): vscode.DebugSession[] {
    return [...this.sessions.values()].filter(({ id }) => launch.rootIds.has(id));
  }

  /** Session tree to follow: the focused one, else the one that started last. */
  private resolveFollowedRoot(): vscode.DebugSession | undefined {
    const active =
      this.activeSessionId != null ? this.sessions.get(this.activeSessionId) : undefined;
    const followed = active ?? [...this.sessions.values()].at(-1);
    return followed && this.liveRootOf(followed);
  }

  /**
   * Picks the newest page that fits `urlFilter`. js-debug keeps a page attached
   * after it navigates away (e.g. to a login host), so we check the URL it shows
   * now instead of trusting that it matched once.
   */
  private pickPage(root: vscode.DebugSession): DebugTarget | { error: string } {
    const urlFilter: unknown = root.configuration.urlFilter;
    // Direct children only, so an iframe or a worker never counts as a page. Oldest first.
    const pages = [...this.sessions.values()].filter(
      (session) => session.parentSession?.id === root.id && isPageSession(session),
    );

    // No filter: any page will do
    if (typeof urlFilter !== "string" || urlFilter === "") {
      const newestPage = pages.at(-1);
      return newestPage
        ? { session: newestPage, threadId: null }
        : { error: "Waiting for the browser to open a page" };
    }

    const matchingPage = pages.findLast((page) => {
      const pageUrl = this.pageUrls.get(page.id);
      return pageUrl !== undefined && matchesUrlFilter(urlFilter, pageUrl);
    });
    if (matchingPage) return { session: matchingPage, threadId: null };

    if (pages.length === 0) {
      return { error: `Waiting for a page that matches urlFilter "${urlFilter}"` };
    }
    const attachedUrls = pages.map((page) => this.pageUrls.get(page.id) ?? "(URL not known yet)");
    return {
      error: `No attached page matches urlFilter "${urlFilter}". Attached: ${attachedUrls.join(", ")}`,
    };
  }

  /** Asks every page for its current URL. A page that cannot answer keeps its last known URL. */
  private async refreshPageUrls(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].filter(isPageSession).map(async (page) => {
        try {
          const response = await withTimeout(
            page.customRequest("evaluate", { expression: "location.href", context: "watch" }),
            PAGE_URL_TIMEOUT_MS,
          );
          // js-debug returns strings in quotes
          const pageUrl = response?.result?.replace(/^(['"`])(.*)\1$/, "$2");
          if (pageUrl && this.sessions.has(page.id)) this.pageUrls.set(page.id, pageUrl);
        } catch {
          // The page is navigating or closing — the next call asks again
        }
      }),
    );
  }

  /** Best session of a tree outside a browser to talk to while nothing is paused (breakpoint sync, thread listing). */
  private pickRunningSession(root: vscode.DebugSession): vscode.DebugSession {
    const active =
      this.activeSessionId != null ? this.sessions.get(this.activeSessionId) : undefined;
    const start = active && rootOf(active).id === root.id ? active : root;
    return this.findChildOf(start.id) ?? start;
  }

  /** First direct child of the given session, if js-debug spawned one for a target. */
  private findChildOf(sessionId: string): vscode.DebugSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.parentSession?.id === sessionId) return session;
    }
    return undefined;
  }

  /**
   * Reads the paused state of the sessions from before the activation, because
   * their `stopped` and `continued` events never reach us. Everything that
   * depends on the state calls it first.
   *
   * @param withinId - Read only this session and the ones below it.
   * @returns Ids of the sessions that have not answered yet. A slow answer still counts when it arrives.
   */
  private async refreshEarlierSessions(withinId?: string): Promise<Set<string>> {
    const unanswered = new Set<string>();
    await Promise.all(
      [...this.sessions.values()]
        .filter(({ id }) => !this.trackedSessionIds.has(id))
        .filter((session) => this.isChosen(session, withinId))
        .map(async (session) => {
          const hasAnswered = await withTimeout(this.readThreads(session), THREAD_STATE_TIMEOUT_MS);
          if (hasAnswered) {
            this.silentSessionIds.delete(session.id);
          } else if (this.sessions.has(session.id)) {
            unanswered.add(session.id);
            this.silentSessionIds.add(session.id);
          }
        }),
    );
    return unanswered;
  }

  /**
   * Asks an earlier session which of its threads are paused, and records every answer as it arrives.
   *
   * @returns Whether the session has told us its state.
   */
  private async readThreads(session: vscode.DebugSession): Promise<boolean> {
    const read = ++this.lastRead;
    const earlier: EarlierSession = this.earlierSessions.get(session.id) ?? {
      threads: { read: 0, ids: [] },
      answers: new Map(),
      oldestRead: 0,
    };
    this.earlierSessions.set(session.id, earlier);
    let ids: number[];
    try {
      const response = await session.customRequest("threads", {});
      ids = (response?.threads ?? []).map(({ id }: { id: number }) => id);
    } catch {
      // A js-debug parent has no threads. One that was paused before has some, and only failed to answer
      return !this.stoppedThreads.has(session.id);
    }
    if (read < earlier.oldestRead) return true;
    if (read > earlier.threads.read) earlier.threads = { read, ids };
    for (const threadId of earlier.answers.keys()) {
      if (!earlier.threads.ids.includes(threadId)) earlier.answers.delete(threadId);
    }
    this.recordEarlierPause(session.id, earlier);

    await Promise.all(
      ids.map(async (threadId) => {
        const isPaused = await isThreadPaused(session, threadId);
        const newestRead = earlier.answers.get(threadId)?.read ?? earlier.oldestRead;
        if (read < newestRead || !earlier.threads.ids.includes(threadId)) return;
        // The session can have restarted meanwhile, and then sends us its events
        if (this.earlierSessions.get(session.id) !== earlier) return;
        earlier.answers.set(threadId, { read, isPaused });
        this.recordEarlierPause(session.id, earlier);
        if (isPaused) this.events.emit("paused", session.id);
      }),
    );
    return true;
  }

  /** Works out the paused thread of an earlier session from the newest answers. */
  private recordEarlierPause(sessionId: string, { answers, steppedThread }: EarlierSession): void {
    // While we asked, the session ended, or restarted and now sends us its events
    if (!this.sessions.has(sessionId) || this.trackedSessionIds.has(sessionId)) return;
    const knownThread = this.stoppedThreads.get(sessionId);
    const pausedThreads = [...answers.keys()].filter((id) => answers.get(id)?.isPaused);
    const pausedThread =
      pausedThreads.find((id) => id === steppedThread) ??
      pausedThreads.find((id) => id === knownThread) ??
      pausedThreads[0];
    if (pausedThread === undefined) this.stoppedThreads.delete(sessionId);
    else this.stoppedThreads.set(sessionId, pausedThread);
  }

  /** Keeps asking the earlier sessions until {@link waitForStopped} aborts the signal. */
  private async pollEarlierSessions(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.refreshEarlierSessions();
      // Rejects when the wait is over
      await sleep(EARLIER_SESSION_POLL_MS, undefined, { signal }).catch(() => undefined);
    }
  }

  /**
   * Reports what the debugger does now and which page or session it follows.
   * `GET /state` calls it.
   *
   * @param sessionId - Report on this session instead of the one the bridge would follow.
   */
  async getState(sessionId?: string): Promise<DebugStateReport> {
    await Promise.all([this.refreshEarlierSessions(), this.refreshPageUrls()]);
    return this.describeState(sessionId);
  }

  /** Builds the report from what is known right now, without asking the debugger. */
  private describeState(sessionId?: string): DebugStateReport {
    const target = this.pickTarget(sessionId);
    const sessions = [...this.sessions.values()].map((session): SessionReport => {
      const threadId = this.stoppedThreads.get(session.id) ?? null;
      return {
        id: session.id,
        name: session.name,
        parentId: session.parentSession?.id ?? null,
        state: threadId === null ? "running" : "stopped",
        threadId,
        url: this.pageUrls.get(session.id) ?? null,
      };
    });

    if ("error" in target) {
      const isWaiting =
        sessionId === undefined
          ? sessions.length > 0 || this.pendingLaunches.size > 0
          : this.sessions.has(sessionId);
      return {
        state: isWaiting ? "waiting" : "inactive",
        threadId: null,
        sessionId: null,
        sessionName: null,
        url: null,
        // Without a chosen session, "inactive" already says all there is to say
        ...((isWaiting || sessionId !== undefined) && { reason: target.error }),
        sessions,
      };
    }
    const isGuess = target.threadId == null && this.silentSessionIds.has(target.session.id);
    return {
      state: target.threadId != null ? "stopped" : "running",
      threadId: target.threadId,
      sessionId: target.session.id,
      sessionName: target.session.name,
      url: this.pageUrls.get(target.session.id) ?? null,
      ...(isGuess && { reason: describeSilentSession(target.session) }),
      sessions,
    };
  }

  /**
   * Holds the answer until a session pauses, so an agent does not have to poll.
   * `GET /state?wait=stopped` calls it.
   *
   * @param timeoutMs - Longest time to wait.
   * @param sessionId - Wait for this session only.
   * @returns The state at the first pause, when the chosen or the last session ends, or at the time limit.
   */
  async waitForStopped(timeoutMs: number, sessionId?: string): Promise<DebugStateReport> {
    const isInScope = (id: string) => {
      const session = this.sessions.get(id);
      return session !== undefined && this.isChosen(session, sessionId);
    };
    const polling = new AbortController();
    let isTimeUp = false;
    await new Promise<void>((endWait) => {
      const timer = setTimeout(() => {
        isTimeUp = true;
        endWait();
      }, timeoutMs);
      const onPaused = (id: string) => {
        if (isInScope(id)) endWait();
      };
      const onEnded = () => {
        const isChosenGone = sessionId !== undefined && !this.sessions.has(sessionId);
        // Without sessions, nothing is left that could pause
        if (isChosenGone || this.sessions.size === 0) endWait();
      };
      this.events.on("paused", onPaused).on("ended", onEnded);
      polling.signal.addEventListener("abort", () => {
        this.events.off("paused", onPaused).off("ended", onEnded);
        clearTimeout(timer);
      });

      const isChosenUnknown = sessionId !== undefined && !this.sessions.has(sessionId);
      // An earlier session can still be recorded as paused, although it runs again. Its next answer decides
      const pausedIds = [...this.stoppedThreads.keys()].filter((id) => this.trackedSessionIds.has(id));
      if (isChosenUnknown || pausedIds.some(isInScope)) endWait();
      else void this.pollEarlierSessions(polling.signal);
    });
    polling.abort();
    if (isTimeUp) {
      // The polling has kept the pauses fresh. Only the pages have to say where they are
      await this.refreshPageUrls();
      return this.describeState(sessionId);
    }
    return this.getState(sessionId);
  }

  /**
   * Sets a breakpoint at the given file path and line number.
   * Optionally accepts a condition expression and hit count.
   */
  async setBreakpoint(
    filePath: string,
    line: number,
    options?: { condition?: string; hitCondition?: string; logMessage?: string },
  ): Promise<{ success: boolean }> {
    const uri = vscode.Uri.file(filePath);
    const position = new vscode.Position(line - 1, 0); // VSCode is 0-indexed
    const location = new vscode.Location(uri, position);
    const bp = new vscode.SourceBreakpoint(
      location,
      true,
      options?.condition,
      options?.hitCondition,
      options?.logMessage,
    );
    vscode.debug.addBreakpoints([bp]);
    return { success: true };
  }

  /**
   * Removes all breakpoints at the given file path and line number.
   */
  async removeBreakpoint(filePath: string, line: number): Promise<{ removed: number }> {
    const uri = vscode.Uri.file(filePath);
    const toRemove = vscode.debug.breakpoints.filter((bp) => {
      if (bp instanceof vscode.SourceBreakpoint) {
        return (
          bp.location.uri.fsPath === uri.fsPath &&
          bp.location.range.start.line === line - 1
        );
      }
      return false;
    });
    vscode.debug.removeBreakpoints(toRemove);
    return { removed: toRemove.length };
  }

  /**
   * Lists all currently set breakpoints with their file paths and line numbers.
   */
  listBreakpoints(): {
    breakpoints: Array<{
      file: string;
      line: number;
      enabled: boolean;
      condition?: string;
    }>;
  } {
    const bps = vscode.debug.breakpoints
      .filter((bp): bp is vscode.SourceBreakpoint => bp instanceof vscode.SourceBreakpoint)
      .map((bp) => ({
        file: bp.location.uri.fsPath,
        line: bp.location.range.start.line + 1, // Convert back to 1-indexed
        enabled: bp.enabled,
        condition: bp.condition,
      }));
    return { breakpoints: bps };
  }

  /**
   * Launches a debug session with the given configuration.
   * Accepts either a launch.json config name or an inline debug configuration.
   *
   * `startDebugging` settles only when a browser attach finds its page, or when a
   * person closes VS Code's error dialog. Both can take forever, so the answer
   * also comes from the adapter's own error and from a time limit.
   *
   * @returns
   * - `success: true` when the session started
   * - `success: false` with `error` when it did not
   * - the same plus `pending: true` when it is still waiting; it starts later by itself.
   *   `sessionId` then names the session to cancel, once VS Code has created one
   */
  async launchDebug(config: vscode.DebugConfiguration | string): Promise<LaunchResult> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const timeoutMs = readLaunchTimeoutMs(config, folder);
    const launch: PendingLaunch = {
      configName: typeof config === "string" ? config : config.name,
      members:
        typeof config === "string"
          ? readLaunchMembers(config, folder)
          : [{ name: config.name, hasSession: false }],
      rootIds: new Set(),
    };
    this.pendingLaunches.add(launch);

    let onLaunchFailed: ((session: vscode.DebugSession, error: string) => void) | undefined;
    const adapterError = new Promise<LaunchResult>((resolve) => {
      onLaunchFailed = (session, error) => {
        if (!launch.rootIds.has(session.id)) return;
        // `startDebugging` stays open behind VS Code's error dialog, but this session is over
        launch.rootIds.delete(session.id);
        const isCompound = launch.members.length > 1;
        // With another launch of this name, it can be that one's session. VS Code settles the right one
        const hasTwin = [...this.pendingLaunches].some(
          (other) => other !== launch && other.members.some((member) => isMember(member, session)),
        );
        if (!isCompound && !hasTwin) this.pendingLaunches.delete(launch);
        // The other sessions of a compound go on
        const waitingId = this.findLaunchedRoot(launch)?.id;
        resolve({
          success: false,
          error,
          ...(isCompound && { pending: true, ...(waitingId !== undefined && { sessionId: waitingId }) }),
        });
      };
      this.events.on("launchFailed", onLaunchFailed);
    });

    try {
      const starting = this.startDebugging(folder, config, launch);
      const outcome = await withTimeout(Promise.race([adapterError, starting]), timeoutMs);
      if (outcome) return outcome;

      await this.refreshPageUrls();
      // It can have ended while the pages answered
      if (!this.pendingLaunches.has(launch)) return await Promise.race([adapterError, starting]);
      const sessionId = this.findLaunchedRoot(launch)?.id;
      // POST /debug/stop could reach another program, if this launch settles before the caller sends it
      const howToCancel =
        sessionId === undefined
          ? "once it has a session, that one can be stopped; until then only VS Code can cancel it"
          : `or cancel with POST /sessions/${sessionId}/debug/stop`;
      return {
        success: false,
        pending: true,
        ...(sessionId !== undefined && { sessionId }),
        error:
          `Not started after ${timeoutMs} ms. ${this.describeLaunchWait(launch)}. ` +
          `It keeps waiting: poll GET /state, ${howToCancel}. Do not launch again.`,
      };
    } finally {
      if (onLaunchFailed) this.events.off("launchFailed", onLaunchFailed);
    }
  }

  /** Runs VS Code's launch to its end, however long that takes, and then drops it from the pending ones. */
  private async startDebugging(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration | string,
    launch: PendingLaunch,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const success = await vscode.debug.startDebugging(folder, config);
      return success
        ? { success }
        : { success, error: "VS Code did not start the debug session" };
    } catch (err) {
      return { success: false, error: String(err) };
    } finally {
      this.pendingLaunches.delete(launch);
      // With several launches of one name, a session that still waits belongs to another one
      for (const root of this.findLaunchedRoots(launch)) {
        const { name } = root.configuration;
        const others = [...this.pendingLaunches].filter(({ members }) => members.some((member) => isMember(member, root)));
        const other =
          others.find((candidate) => !this.findLaunchedRoots(candidate).some(({ configuration }) => configuration.name === name)) ??
          others.at(-1);
        other?.rootIds.add(root.id);
      }
    }
  }

  /** Says what a launch that passed its time limit is waiting for. Needs fresh page URLs. */
  private describeLaunchWait(launch: PendingLaunch): string {
    const root = this.findLaunchedRoot(launch);
    if (!root) return NO_SESSION_YET;
    if (!isBrowserSession(root)) return "The debug adapter has not answered yet";
    const target = this.pickPage(root);
    return "error" in target ? target.error : "The page is attached, but not ready yet";
  }

  /**
   * Stops one launched session with everything below it: that of the newest launch that still waits,
   * else the paused one, else the followed one. Cancelling a launch cancels all sessions it waits for.
   *
   * @param sessionId - Stop the launched session this one belongs to instead.
   */
  async stopDebugging(sessionId?: string): Promise<{ success: boolean; error?: string }> {
    if (sessionId !== undefined) {
      const chosen = this.sessions.get(sessionId);
      if (!chosen) return { success: false, error: describeUnknownSession(sessionId) };
      const root = this.liveRootOf(chosen);
      const launch = [...this.pendingLaunches].find(({ rootIds }) => rootIds.has(root.id));
      if (launch) return this.cancelLaunch(launch);
      await vscode.debug.stopDebugging(root);
      return { success: true };
    }

    const pendingLaunch = this.resolvePendingLaunch();
    if (pendingLaunch) return this.cancelLaunch(pendingLaunch);

    const unanswered = await this.refreshEarlierSessions();
    // A silent one could be paused, and this stop would then mean it
    const [silentId] = unanswered;
    if (silentId !== undefined) {
      return { success: false, error: describeSilentSession(this.sessions.get(silentId)) };
    }
    const pausedId = this.resolvePausedSessionId();
    const pausedSession = pausedId != null ? this.sessions.get(pausedId) : undefined;
    const root = pausedSession ? this.liveRootOf(pausedSession) : this.resolveFollowedRoot();
    if (!root) {
      return { success: false, error: "No active debug session" };
    }
    await vscode.debug.stopDebugging(root);
    return { success: true };
  }

  /** Topmost session of the tree that is still alive. A child can live on after its parent. */
  private liveRootOf(session: vscode.DebugSession): vscode.DebugSession {
    let root = session;
    while (root.parentSession && this.sessions.has(root.parentSession.id)) root = root.parentSession;
    return root;
  }

  /** Cancels a launch VS Code has not finished, without touching other sessions. */
  private async cancelLaunch(launch: PendingLaunch): Promise<{ success: boolean; error?: string }> {
    const roots = this.findLaunchedRoots(launch);
    // Without a session, VS Code can only stop everything at once
    if (roots.length === 0 && this.sessions.size > 0) {
      return {
        success: false,
        error: `${NO_SESSION_YET}. Cancel it in VS Code, because other sessions are running`,
      };
    }
    // VS Code settles the launch, and with it our record. Called without a session, it also cancels a running preLaunchTask
    if (roots.length === 0) await vscode.debug.stopDebugging();
    await Promise.all(
      roots.map(async (root) => {
        // VS Code can settle the launch before it reports the end of the session, so give it up now
        launch.rootIds.delete(root.id);
        try {
          await vscode.debug.stopDebugging(root);
        } catch (err) {
          // It still waits, so the caller can try again
          launch.rootIds.add(root.id);
          throw err;
        }
      }),
    );
    if (roots.length > 0 && launch.members.some(({ hasSession }) => !hasSession)) {
      return {
        success: false,
        error:
          `Stopped ${roots.length} of the ${launch.members.length} sessions of "${launch.configName}". ` +
          "VS Code has not created the others yet, and can still start them. Poll GET /state",
      };
    }
    return { success: true };
  }

  /**
   * Sends a continue request to resume execution.
   */
  async continue_(sessionId?: string): Promise<{ success: boolean; error?: string }> {
    return this.resume("continue", sessionId);
  }

  /**
   * Steps over the next statement in the current function.
   */
  async stepOver(sessionId?: string): Promise<{ success: boolean; error?: string }> {
    return this.resume("next", sessionId);
  }

  /**
   * Steps into the next function call.
   */
  async stepInto(sessionId?: string): Promise<{ success: boolean; error?: string }> {
    return this.resume("stepIn", sessionId);
  }

  /**
   * Steps out of the current function.
   */
  async stepOut(sessionId?: string): Promise<{ success: boolean; error?: string }> {
    return this.resume("stepOut", sessionId);
  }

  /**
   * Pauses execution at the current point.
   */
  async pause(sessionId?: string): Promise<{ success: boolean; error?: string }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { success: false, error: target.error };
    }
    try {
      await target.session.customRequest("pause", { threadId: target.threadId ?? 1 });
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  }

  /**
   * Returns the current call stack (list of stack frames) for the stopped thread.
   */
  async getCallStack(sessionId?: string): Promise<{
    frames: Array<{
      id: number;
      name: string;
      source?: string;
      line?: number;
      column?: number;
    }>;
    error?: string;
  }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { frames: [], error: target.error };
    }
    try {
      const response = await target.session.customRequest("stackTrace", {
        threadId: target.threadId ?? 1,
        startFrame: 0,
        levels: 50,
      });
      const frames = (response.stackFrames ?? []).map(
        (f: { id: number; name: string; source?: { path?: string }; line?: number; column?: number }) => ({
          id: f.id,
          name: f.name,
          source: f.source?.path,
          line: f.line,
          column: f.column,
        }),
      );
      return { frames };
    } catch (err) {
      return { frames: [], error: String(err) };
    }
  }

  /**
   * Returns variables for the given scope in the given frame.
   * `POST /debug/variables` calls it.
   *
   * @param frameId - Frame to read. Defaults to the top frame.
   * @param scopeName - Part of a scope name. Without it, large scopes (see
   *   {@link isScopeShownByDefault}) are left out and listed in `omittedScopes`.
   * @param full - Return values as the adapter gives them, function source included.
   */
  async getVariables(
    frameId?: number,
    scopeName?: string,
    full = false,
    sessionId?: string,
  ): Promise<{
    variables: DebugVariable[];
    omittedScopes?: string[];
    error?: string;
  }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { variables: [], error: target.error };
    }
    try {
      // Get top frame if not specified
      let targetFrameId = frameId;
      if (targetFrameId === undefined) {
        const stackResponse = await target.session.customRequest("stackTrace", {
          threadId: target.threadId ?? 1,
          startFrame: 0,
          levels: 1,
        });
        targetFrameId = stackResponse.stackFrames?.[0]?.id;
        if (targetFrameId === undefined) {
          return { variables: [], error: "No stack frame available" };
        }
      }

      // Get scopes for the frame
      const scopesResponse = await target.session.customRequest("scopes", {
        frameId: targetFrameId,
      });
      const scopes: Array<{ name: string; variablesReference: number; expensive?: boolean }> =
        scopesResponse.scopes ?? [];

      // Filter by scope name if specified
      const targetScopes = scopeName
        ? scopes.filter((s) => s.name.toLowerCase().includes(scopeName.toLowerCase()))
        : scopes.filter(isScopeShownByDefault);
      const omittedScopes = scopeName
        ? []
        : scopes.filter((scope) => !targetScopes.includes(scope)).map((scope) => scope.name);

      // Get variables for each scope
      const allVars: DebugVariable[] = [];
      for (const scope of targetScopes) {
        const varsResponse = await target.session.customRequest("variables", {
          variablesReference: scope.variablesReference,
        });
        allVars.push(...toDebugVariables(varsResponse.variables, full));
      }
      return { variables: allVars, ...(omittedScopes.length > 0 && { omittedScopes }) };
    } catch (err) {
      return { variables: [], error: String(err) };
    }
  }

  /**
   * Evaluates an expression in the context of the current stopped frame.
   */
  async evaluate(
    expression: string,
    frameId?: number,
    context?: string,
    sessionId?: string,
  ): Promise<{ result: string; type?: string; variablesReference?: number; error?: string }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { result: "", error: target.error };
    }
    try {
      let targetFrameId = frameId;
      if (targetFrameId === undefined) {
        const stackResponse = await target.session.customRequest("stackTrace", {
          threadId: target.threadId ?? 1,
          startFrame: 0,
          levels: 1,
        });
        targetFrameId = stackResponse.stackFrames?.[0]?.id;
      }

      const response = await target.session.customRequest("evaluate", {
        expression,
        frameId: targetFrameId,
        context: context ?? "repl",
      });
      return {
        result: response.result,
        type: response.type,
        variablesReference: response.variablesReference,
      };
    } catch (err) {
      return { result: "", error: String(err) };
    }
  }

  /**
   * Expands a variable reference to show child properties.
   * Useful for inspecting objects, arrays, and nested structures.
   *
   * @param variablesReference - Reference from an earlier variables or evaluate answer.
   * @param full - Return values as the adapter gives them, function source included.
   */
  async expandVariable(
    variablesReference: number,
    full = false,
    sessionId?: string,
  ): Promise<{
    variables: DebugVariable[];
    error?: string;
  }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { variables: [], error: target.error };
    }
    try {
      const response = await target.session.customRequest("variables", {
        variablesReference,
      });
      return { variables: toDebugVariables(response.variables, full) };
    } catch (err) {
      return { variables: [], error: String(err) };
    }
  }

  /**
   * Returns the list of active threads in the debug session.
   */
  async getThreads(sessionId?: string): Promise<{
    threads: Array<{ id: number; name: string }>;
    error?: string;
  }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { threads: [], error: target.error };
    }
    try {
      const response = await target.session.customRequest("threads", {});
      return { threads: response.threads ?? [] };
    } catch (err) {
      return { threads: [], error: String(err) };
    }
  }

  /** Resumes the paused session and marks it running without waiting for the `continued` event. */
  private async resume(
    command: ResumeCommand,
    sessionId?: string,
  ): Promise<{ success: boolean; error?: string }> {
    const target = await this.resolveTarget(sessionId);
    if ("error" in target) {
      return { success: false, error: target.error };
    }
    const targetId = target.session.id;
    const pausedThread = this.stoppedThreads.get(targetId);
    // Clear before sending, not after. A step that lands on the next breakpoint
    // can emit `stopped` before this request resolves, and clearing afterwards
    // would erase that fresh pause and leave the state stuck on "running".
    this.stoppedThreads.delete(targetId);
    const earlier = this.earlierSessions.get(targetId);
    if (earlier) {
      earlier.answers.clear();
      earlier.oldestRead = this.lastRead + 1;
      earlier.steppedThread = pausedThread;
    }
    try {
      await target.session.customRequest(command, { threadId: target.threadId ?? 1 });
      return { success: true };
    } catch (err) {
      // The request never landed, so the session is still paused where it was —
      // unless a newer `stopped` already recorded a more accurate thread.
      if (pausedThread !== undefined && !this.stoppedThreads.has(targetId)) {
        this.stoppedThreads.set(targetId, pausedThread);
      }
      return { success: false, error: String(err) };
    }
  }
}

/** Topmost session of the tree the given session belongs to. */
function rootOf(session: vscode.DebugSession): vscode.DebugSession {
  let root = session;
  while (root.parentSession) root = root.parentSession;
  return root;
}

/** Whether the session is the given one, or somewhere below it. */
function isWithin(session: vscode.DebugSession, ancestorId: string): boolean {
  for (let current: vscode.DebugSession | undefined = session; current; current = current.parentSession) {
    if (current.id === ancestorId) return true;
  }
  return false;
}

/** Says why a `sessionId` leads nowhere. An agent that kept a page's id sees this after a navigation. */
function describeUnknownSession(sessionId: string): string {
  return (
    `No debug session with id "${sessionId}". It may have ended, and a page that navigates gets a new session. ` +
    "GET /state lists the live ones in sessions; the id of the launched one (parentId null) stays valid"
  );
}

/** Says that a session from before the activation keeps its state to itself, and what the caller can do. */
function describeSilentSession(session: vscode.DebugSession | undefined): string {
  return (
    `The debugger of "${session?.name}" does not say whether it is paused. ` +
    "Choose a session: GET /state lists them, and /sessions/<id> goes in front of the path"
  );
}

/** Whether the thread is paused. Adapters refuse `stackTrace` for a running thread, or return no frames. */
async function isThreadPaused(session: vscode.DebugSession, threadId: number): Promise<boolean> {
  try {
    const response = await session.customRequest("stackTrace", {
      threadId,
      startFrame: 0,
      levels: 1,
    });
    return (response?.stackFrames?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

/** Whether this is a session launched with js-debug. It has no threads; the program runs in sessions below it. */
function isJsDebugRoot(session: vscode.DebugSession): boolean {
  const isJsDebug = BROWSER_SESSION_TYPES.has(session.type) || NODE_SESSION_TYPES.has(session.type);
  return !session.parentSession && isJsDebug;
}

/** Whether js-debug drives a browser through this session. */
function isBrowserSession(session: vscode.DebugSession): boolean {
  return BROWSER_SESSION_TYPES.has(session.type);
}

/** Whether the session is a browser tab, not the js-debug root, an iframe, or a worker. */
function isPageSession(session: vscode.DebugSession): boolean {
  // An extension host's child also has type pwa-chrome, but runs Node.js and has no `location`
  if (!session.parentSession || !isBrowserSession(rootOf(session))) return false;
  // js-debug names the kind of target in the child's configuration
  const targetType: unknown = session.configuration.__browserTargetType;
  return targetType === undefined || targetType === "page";
}

/**
 * Leaves out scopes the adapter marks as expensive: `Global` holds over 1,000 entries in a browser.
 * The innermost scope stays, because at the top level of an ES module that is the expensive `Module`.
 * A lone scope is `Global` itself.
 */
function isScopeShownByDefault(
  scope: { expensive?: boolean },
  index: number,
  scopes: ReadonlyArray<unknown>,
): boolean {
  return !scope.expensive || (index === 0 && scopes.length > 1);
}

/** Error text of a failed `launch` or `attach` response, with its `{placeholders}` filled in. */
function readAdapterError(message: AdapterMessage): string {
  const error = message.body?.error;
  if (!error?.format) return message.message ?? "The debug adapter refused to start";
  return error.format.replace(
    /\{(\w+)\}/g,
    (placeholder, name: string) => error.variables?.[name] ?? placeholder,
  );
}

/** Configs that a launch by name starts: those of a compound, else the one with that name. */
function readLaunchMembers(name: string, folder: vscode.WorkspaceFolder | undefined): LaunchMember[] {
  const compounds = vscode.workspace
    .getConfiguration("launch", folder)
    .get<Array<{ name: string; configurations?: Array<string | { name: string; folder?: string }> }>>("compounds", []);
  const listed = compounds.find((compound) => compound.name === name)?.configurations ?? [name];
  return listed.map((member) => ({
    ...(typeof member === "string" ? { name: member } : member),
    hasSession: false,
  }));
}

/** Whether VS Code created the session for this config. */
function isMember({ name, folder }: LaunchMember, session: vscode.DebugSession): boolean {
  const isInFolder = folder === undefined || session.workspaceFolder?.name === folder;
  return session.configuration.name === name && isInFolder;
}

/** Launch time limit: js-debug's own `timeout`, else our default. Never longer than MCP clients wait. */
function readLaunchTimeoutMs(
  config: vscode.DebugConfiguration | string,
  folder: vscode.WorkspaceFolder | undefined,
): number {
  const configuration =
    typeof config === "string"
      ? vscode.workspace
          .getConfiguration("launch", folder)
          .get<vscode.DebugConfiguration[]>("configurations", [])
          .find((candidate) => candidate.name === config)
      : config;
  const type = configuration?.type ?? "";
  const timeoutMs: unknown = configuration?.timeout;
  // Other debuggers use other units (lldb-dap: seconds), and js-debug reads 0 as "no limit"
  const hasUsableTimeout =
    (BROWSER_SESSION_TYPES.has(type) || NODE_SESSION_TYPES.has(type)) &&
    typeof timeoutMs === "number" &&
    timeoutMs > 0;
  return hasUsableTimeout
    ? Math.min(timeoutMs + LAUNCH_TIMEOUT_GRACE_MS, MAX_WAIT_MS)
    : DEFAULT_LAUNCH_TIMEOUT_MS;
}

/** Keeps the variable fields agents use, and cuts long values unless `full` is set. */
function toDebugVariables(variables: DebugVariable[] | undefined, full: boolean): DebugVariable[] {
  return (variables ?? []).map(({ name, value, type, variablesReference }) => {
    const variable = { name, value, type, variablesReference };
    return full ? variable : shortenVariable(variable);
  });
}
