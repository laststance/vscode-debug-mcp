import { createRequire, registerHooks } from "node:module";

/**
 * Stands in for the `vscode` module, which exists only inside VS Code.
 * Tests drive the debugger from the outside through {@link startSession} and the session's `emit`.
 */
export const fakeVscode = {
  startDebugging: async () => true,
  stoppedSessions: [],
  compounds: [],
};

/** Launches that {@link holdLaunches} keeps waiting, oldest first. */
let heldLaunches = [];

const listeners = { start: [], terminate: [], active: [] };
let trackerFactory;
const subscribe = (name) => (listener) => {
  listeners[name].push(listener);
  return { dispose() {} };
};

globalThis.fakeVscodeModule = {
  debug: {
    activeDebugSession: undefined,
    onDidStartDebugSession: subscribe("start"),
    onDidTerminateDebugSession: subscribe("terminate"),
    onDidChangeActiveDebugSession: subscribe("active"),
    registerDebugAdapterTrackerFactory: (_type, factory) => {
      trackerFactory = factory;
      return { dispose() {} };
    },
    startDebugging: (...args) => fakeVscode.startDebugging(...args),
    stopDebugging: async (session) => {
      if (fakeVscode.stopError) throw fakeVscode.stopError;
      fakeVscode.stoppedSessions.push(session?.id ?? "everything");
      for (const launch of heldLaunches) {
        if (!session || launch.root === session) launch.settle(false);
      }
    },
  },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({
      get: (key, fallback) => (key === "compounds" ? fakeVscode.compounds : fallback),
    }),
  },
};

registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier === "vscode"
      ? { url: "fake:vscode", format: "commonjs", shortCircuit: true }
      : nextResolve(specifier, context),
  load: (url, context, nextLoad) =>
    url === "fake:vscode"
      ? {
          format: "commonjs",
          source: "module.exports = globalThis.fakeVscodeModule;",
          shortCircuit: true,
        }
      : nextLoad(url, context),
});

const { DebugController } = createRequire(import.meta.url)("../dist/debug-controller.js");

/**
 * Builds a controller that already listens to the fake debugger.
 * `activeSession` is the session VS Code focuses while the extension activates.
 */
export function createController({ activeSession } = {}) {
  globalThis.fakeVscodeModule.debug.activeDebugSession = activeSession;
  for (const name of Object.keys(listeners)) listeners[name].length = 0;
  fakeVscode.startDebugging = async () => true;
  fakeVscode.stoppedSessions = [];
  fakeVscode.compounds = [];
  fakeVscode.stopError = undefined;
  heldLaunches = [];
  const controller = new DebugController();
  controller.activate({ subscriptions: [] });
  return controller;
}

/**
 * Makes every launch wait, as a Chrome attach without a page or a preLaunchTask does. VS Code settles
 * such a launch when it stops the launch's root session, or everything.
 *
 * @param createRoot - Called with the config of each launch. Returns its root session, if it gets one at once.
 * @returns The launches, oldest first. A test can set `root` later.
 */
export function holdLaunches(createRoot = () => undefined) {
  fakeVscode.startDebugging = (_folder, config) =>
    new Promise((settle) => {
      const launch = { settle };
      heldLaunches.push(launch);
      launch.root = createRoot(config);
    });
  return heldLaunches;
}

/**
 * Starts a debug session the way VS Code does: tracker first, then the start event.
 * The event stays out with `isWaiting`, because VS Code sends it only once the launch is through.
 * `answers` maps a DAP command to its response, or to a function of the arguments.
 * `emit` sends a message from the adapter, `receive` one from VS Code to the adapter.
 */
export function startSession({ id, name = id, type, parentSession, workspaceFolder, configuration = {}, answers = {}, isWaiting = false }) {
  const session = {
    id,
    name,
    type,
    parentSession,
    workspaceFolder,
    // VS Code puts the name of the config into the configuration of the session it creates
    configuration: { name, ...configuration },
    customRequest: async (command, args) => {
      const answer = answers[command];
      if (answer === undefined) throw new Error(`Unknown request: ${command}`);
      return typeof answer === "function" ? answer(args) : answer;
    },
  };
  const tracker = trackerFactory.createDebugAdapterTracker(session);
  if (!isWaiting) for (const listener of listeners.start) listener(session);
  return {
    session,
    emit: (message) => tracker.onDidSendMessage(message),
    receive: (message) => tracker.onWillReceiveMessage(message),
  };
}

/**
 * Builds a session that ran before the extension activated, so VS Code never asks for its tracker.
 * `pausedThreads` holds the ids of the paused threads. The test changes it to pause and resume.
 */
export function createEarlierSession({ id, name = id, type = "node", parentSession, threadIds = [1], pausedThreads, answers = {} }) {
  const earlier = { pausedThreads: new Set(pausedThreads), requests: [] };
  earlier.session = {
    id,
    name,
    type,
    parentSession,
    configuration: {},
    customRequest: async (command, args) => {
      earlier.requests.push(command);
      if (answers[command]) return answers[command](args);
      if (command === "threads") return { threads: threadIds.map((threadId) => ({ id: threadId })) };
      if (command === "stackTrace") {
        if (!earlier.pausedThreads.has(args.threadId)) throw new Error("Thread is not paused");
        return { stackFrames: [{ id: 1 }] };
      }
      return {};
    },
  };
  return earlier;
}

/** Ends a session the way VS Code reports it. */
export function endSession(session) {
  for (const listener of listeners.terminate) listener(session);
}

/** Selects a session in the CALL STACK view. */
export function focusSession(session) {
  for (const listener of listeners.active) listener(session);
}

/** Starts a js-debug page session whose URL the test can change through `page.url`. */
export function startPage({ id, name, parentSession, url, answers = {} }) {
  const page = { url };
  const started = startSession({
    id,
    name,
    type: "pwa-chrome",
    parentSession,
    configuration: { __browserTargetType: "page" },
    answers: { evaluate: () => ({ result: `'${page.url}'` }), ...answers },
  });
  return Object.assign(page, started);
}
