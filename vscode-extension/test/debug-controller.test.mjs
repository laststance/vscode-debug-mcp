import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  createController,
  createEarlierSession,
  endSession,
  fakeVscode,
  focusSession,
  holdLaunches,
  startPage,
  startSession,
} from "./fake-vscode.mjs";

const APP_FILTER = "https://app.example/*";

/** Starts the js-debug root session of a Chrome attach. */
function startChromeAttach({ isWaiting = false } = {}) {
  return startSession({
    isWaiting,
    id: "root",
    name: "attach",
    type: "pwa-chrome",
    configuration: { type: "pwa-chrome", request: "attach", urlFilter: APP_FILTER },
  }).session;
}

describe("Chrome attach follows the page that matches urlFilter", () => {
  test("state is waiting, not running, while no page is attached", async () => {
    // Arrange
    const controller = createController();
    startChromeAttach();

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "waiting");
    assert.equal(state.sessionName, null);
    assert.equal(state.reason, 'Waiting for a page that matches urlFilter "https://app.example/*"');
  });

  test("state turns to waiting when the attached page leaves for a login host", async () => {
    // Arrange
    const controller = createController();
    const page = startPage({
      id: "page",
      name: "Projects « attach",
      parentSession: startChromeAttach(),
      url: "https://app.example/projects",
    });
    const stateInApp = await controller.getState();

    // Act
    page.url = "https://login.app.example/authorize";
    const stateOnLogin = await controller.getState();

    // Assert
    assert.equal(stateInApp.state, "running");
    assert.equal(stateInApp.url, "https://app.example/projects");
    assert.equal(stateOnLogin.state, "waiting");
    assert.equal(
      stateOnLogin.reason,
      'No attached page matches urlFilter "https://app.example/*". Attached: https://login.app.example/authorize',
    );
  });

  test("a login page that stays attached does not hide the app page", async () => {
    // Arrange
    const controller = createController();
    const root = startChromeAttach();
    startPage({ id: "login", name: "Login", parentSession: root, url: "https://login.app.example/" });
    startPage({ id: "app", name: "Projects", parentSession: root, url: "https://app.example/projects" });

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.sessionName, "Projects");
    assert.deepEqual(state.sessions, [
      { id: "root", name: "attach", parentId: null, state: "running", threadId: null, url: null },
      { id: "login", name: "Login", parentId: "root", state: "running", threadId: null, url: "https://login.app.example/" },
      { id: "app", name: "Projects", parentId: "root", state: "running", threadId: null, url: "https://app.example/projects" },
    ]);
  });

  test("the newest of several matching pages is followed", async () => {
    // Arrange
    const controller = createController();
    const root = startChromeAttach();
    startPage({ id: "old", name: "Projects", parentSession: root, url: "https://app.example/projects" });
    startPage({ id: "new", name: "Detail", parentSession: root, url: "https://app.example/projects/1" });

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.sessionName, "Detail");
    assert.equal(state.url, "https://app.example/projects/1");
  });

  test("url shows the new page after a client-side transition that keeps the session", async () => {
    // Arrange
    const controller = createController();
    const page = startPage({
      id: "page",
      name: "Projects",
      parentSession: startChromeAttach(),
      url: "https://app.example/projects",
    });
    await controller.getState();

    // Act
    page.url = "https://app.example/projects/1";
    const state = await controller.getState();

    // Assert
    assert.equal(state.url, "https://app.example/projects/1");
  });

  test("a request without a matching page fails with the reason", async () => {
    // Arrange
    const controller = createController();
    startPage({
      id: "login",
      parentSession: startChromeAttach(),
      url: "https://login.app.example/",
    });

    // Act
    const callStack = await controller.getCallStack();

    // Assert
    assert.equal(
      callStack.error,
      'No attached page matches urlFilter "https://app.example/*". Attached: https://login.app.example/',
    );
  });

  test("an attach that still waits for its page can be stopped", async () => {
    // Arrange
    const controller = createController();
    startChromeAttach();

    // Act
    const result = await controller.stopDebugging();

    // Assert
    assert.deepEqual(result, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["root"]);
  });
});

describe("a Node.js session keeps working without urlFilter", () => {
  test("the child that runs the program is followed, not the thread-less parent", async () => {
    // Arrange
    const controller = createController();
    const root = startSession({ id: "root", name: "node", type: "pwa-node" }).session;
    startSession({ id: "program", name: "app.js", type: "pwa-node", parentSession: root });

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.sessionName, "app.js");
    assert.equal(state.url, null);
  });
});

describe("a VS Code extension under debug is not mistaken for a browser page", () => {
  test("no expression runs inside the extension host when the state is read", async () => {
    // Arrange
    const controller = createController();
    const root = startSession({ id: "root", type: "pwa-extensionHost" }).session;
    let evaluateCount = 0;
    startSession({
      id: "host",
      name: "Extension Host",
      type: "pwa-chrome",
      parentSession: root,
      answers: { evaluate: () => ({ result: String(++evaluateCount) }) },
    });

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.sessionName, "Extension Host");
    assert.equal(evaluateCount, 0);
  });
});

describe("a waiting launch next to a running session", () => {
  /** Runs a focused Node.js server, then launches a Chrome attach that finds no page. */
  async function launchChromeNextToServer() {
    const controller = createController();
    const server = startSession({ id: "server", name: "server", type: "pwa-node" }).session;
    focusSession(server);
    holdLaunches(() => startChromeAttach({ isWaiting: true }));
    await controller.launchDebug({ type: "chrome", request: "attach", name: "attach", timeout: 10 });
    return controller;
  }

  test("state reports the waiting launch, not the running server", async () => {
    // Arrange
    const controller = await launchChromeNextToServer();

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "waiting");
    assert.match(state.reason, /Waiting for a page that matches urlFilter/);
  });

  test("stop cancels the waiting launch and leaves the server running", async () => {
    // Arrange
    const controller = await launchChromeNextToServer();

    // Act
    const result = await controller.stopDebugging();

    // Assert
    assert.deepEqual(result, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["root"]);
  });
});

describe("a launch that never gets a session", () => {
  test("state and stop work while a preLaunchTask or a dialog holds it", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    holdLaunches();
    const launching = controller.launchDebug({ type: "unknown", request: "launch", name: "x" });
    context.mock.timers.tick(30_000);

    // Act
    const launch = await launching;
    const state = await controller.getState();
    const stop = await controller.stopDebugging();
    const stateAfterStop = await controller.getState();

    // Assert
    assert.match(launch.error, /a preLaunchTask still runs, or VS Code shows a dialog/);
    // It would reach another program, if the launch settles before the caller sends it
    assert.doesNotMatch(launch.error, /POST \/debug\/stop/);
    assert.equal(state.state, "waiting");
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["everything"]);
    assert.equal(stateAfterStop.state, "inactive");
  });

  test("stop does not end other sessions to cancel it", async () => {
    // Arrange
    const controller = createController();
    startSession({ id: "server", name: "server", type: "pwa-node" });
    holdLaunches();
    await controller.launchDebug({ type: "node", request: "launch", name: "x", timeout: 10 });

    // Act
    const stop = await controller.stopDebugging();

    // Assert
    assert.equal(stop.success, false);
    assert.match(stop.error, /other sessions are running/);
    assert.deepEqual(fakeVscode.stoppedSessions, []);
  });
});

describe("launch answers in bounded time and says why it failed", () => {
  const config = { type: "chrome", request: "attach", name: "attach", urlFilter: APP_FILTER, timeout: 10 };

  test("a launch without a matching page returns the reason and stays pending", async () => {
    // Arrange
    const controller = createController();
    holdLaunches(() => startChromeAttach({ isWaiting: true }));

    // Act
    const result = await controller.launchDebug(config);

    // Assert
    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.match(result.error, /Waiting for a page that matches urlFilter "https:\/\/app\.example\/\*"/);
    assert.match(result.error, /cancel with POST \/sessions\/root\/debug\/stop/);
    assert.equal(result.sessionId, "root");
  });

  test("a refused connection is reported while VS Code still shows its error dialog", async () => {
    // Arrange
    const controller = createController();
    holdLaunches(() => {
      const { session, emit } = startSession({ id: "root", name: "attach", type: "pwa-chrome", isWaiting: true });
      emit({
        type: "response",
        command: "attach",
        success: false,
        body: { error: { format: "Cannot connect to the target at localhost:9222" } },
      });
      return session;
    });

    // Act
    const result = await controller.launchDebug(config);

    // Assert
    assert.deepEqual(result, {
      success: false,
      error: "Cannot connect to the target at localhost:9222",
    });
  });

  test("a launch that gets through right after its time limit is not reported as pending", async () => {
    // Arrange
    const controller = createController();
    let answerUrl;
    const launches = holdLaunches(() => {
      const root = startChromeAttach({ isWaiting: true });
      startPage({
        id: "page",
        parentSession: root,
        answers: { evaluate: () => new Promise((resolve) => (answerUrl = resolve)) },
      });
      return root;
    });
    const launching = controller.launchDebug(config);
    while (!answerUrl) await new Promise((resolve) => setTimeout(resolve, 5));

    // Act
    launches[0].settle(true);
    answerUrl({ result: "'https://app.example/'" });

    // Assert
    assert.deepEqual(await launching, { success: true });
  });

  test("placeholders in the adapter's error are filled in", async () => {
    // Arrange
    const controller = createController();
    holdLaunches(() => {
      const { session, emit } = startSession({ id: "root", name: "attach", type: "pwa-node", isWaiting: true });
      emit({
        type: "response",
        command: "launch",
        success: false,
        body: { error: { format: "'{path}' does not exist", variables: { path: "/app.js" } } },
      });
      return session;
    });

    // Act
    const result = await controller.launchDebug(config);

    // Assert
    assert.equal(result.error, "'/app.js' does not exist");
  });

  test("a launch does not fail with the error of another launch that runs at the same time", async () => {
    // Arrange
    const controller = createController();
    let finishServer;
    fakeVscode.startDebugging = (_folder, launchedConfig) => {
      if (launchedConfig.name === "server") return new Promise((resolve) => (finishServer = resolve));
      const { emit } = startSession({ id: "root", name: "attach", type: "pwa-chrome", isWaiting: true });
      emit({ type: "response", command: "attach", success: false, message: "Cannot connect" });
      return new Promise(() => {});
    };

    // Act
    const server = controller.launchDebug({ type: "node", request: "launch", name: "server" });
    const chrome = await controller.launchDebug(config);
    finishServer(true);

    // Assert
    assert.deepEqual(chrome, { success: false, error: "Cannot connect" });
    assert.deepEqual(await server, { success: true });
  });

  for (const [label, launchedConfig, limitMs] of [
    ["a 2 minute timeout is cut to 50 seconds, before MCP clients give up", { type: "chrome", timeout: 120_000 }, 50_000],
    ["a timeout in seconds (lldb-dap) is not read as milliseconds", { type: "lldb-dap", timeout: 30 }, 30_000],
  ]) {
    test(label, async (context) => {
      // Arrange
      context.mock.timers.enable({ apis: ["setTimeout"] });
      const controller = createController();
      holdLaunches();
      let answer;
      const launching = controller
        .launchDebug({ request: "launch", name: "x", ...launchedConfig })
        .then((result) => (answer = result));

      // Act
      context.mock.timers.tick(limitMs - 1);
      await Promise.resolve();
      const answerBeforeLimit = answer;
      context.mock.timers.tick(1);
      await launching;

      // Assert
      assert.equal(answerBeforeLimit, undefined);
      assert.equal(answer.pending, true);
    });
  }

  test("a launch that VS Code cancels carries an error", async () => {
    // Arrange
    const controller = createController();
    fakeVscode.startDebugging = async () => false;

    // Act
    const result = await controller.launchDebug(config);

    // Assert
    assert.deepEqual(result, { success: false, error: "VS Code did not start the debug session" });
  });
});

describe("waiting for a breakpoint without polling", () => {
  test("the wait ends as soon as the debugger stops", async () => {
    // Arrange
    const controller = createController();
    const page = startPage({
      id: "page",
      parentSession: startChromeAttach(),
      url: "https://app.example/projects",
    });

    // Act
    const waiting = controller.waitForStopped(5_000);
    page.emit({ type: "event", event: "stopped", body: { threadId: 7 } });
    const state = await waiting;

    // Assert
    assert.equal(state.state, "stopped");
    assert.equal(state.threadId, 7);
    assert.equal(state.url, "https://app.example/projects");
  });

  // The time limit fails the test when the wait misses the end and runs to its own limit
  test("the wait ends when the program ends, because nothing is left that could pause", { timeout: 5_000 }, async () => {
    // Arrange
    const controller = createController();
    const { session } = startSession({ id: "root", type: "pwa-node" });

    // Act
    const waiting = controller.waitForStopped(60_000);
    endSession(session);
    const state = await waiting;

    // Assert
    assert.equal(state.state, "inactive");
  });

  test("a wait that began before the first session ends with that session", { timeout: 5_000 }, async () => {
    // Arrange
    const controller = createController();

    // Act
    const waiting = controller.waitForStopped(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    const { session } = startSession({ id: "root", type: "pwa-node" });
    endSession(session);
    const state = await waiting;

    // Assert
    assert.equal(state.state, "inactive");
  });

  test("the wait returns the running state when the time limit passes", async () => {
    // Arrange
    const controller = createController();
    startPage({ id: "page", parentSession: startChromeAttach(), url: "https://app.example/" });

    // Act
    const state = await controller.waitForStopped(20);

    // Assert
    assert.equal(state.state, "running");
  });
});

describe("a session that ran before the extension activated keeps a correct state", () => {
  test("state stays stopped after a step that pauses on the next line", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [1] });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const step = await controller.stepOver();
    const state = await controller.getState();

    // Assert
    assert.deepEqual(step, { success: true });
    assert.equal(state.state, "stopped");
    assert.equal(state.threadId, 1);
  });

  test("state turns to running after Continue in the VS Code UI", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [1] });
    const controller = createController({ activeSession: earlier.session });
    assert.equal((await controller.getState()).state, "stopped");

    // Act
    earlier.pausedThreads.clear();
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.threadId, null);
  });

  test("a wait ends when someone pauses the program in the VS Code UI", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [] });
    const controller = createController({ activeSession: earlier.session });
    assert.equal((await controller.getState()).state, "running");

    // Act
    const waiting = controller.waitForStopped(5_000);
    earlier.pausedThreads.add(1);
    const state = await waiting;

    // Assert
    assert.equal(state.state, "stopped");
  });

  test("a wait returns the running state at its time limit", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [] });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const state = await controller.waitForStopped(20);

    // Assert
    assert.equal(state.state, "running");
  });

  test("state stays stopped while the paused thread is slow to answer", async (context) => {
    // Arrange
    let isSlow = false;
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        stackTrace: () => (isSlow ? new Promise(() => {}) : { stackFrames: [{ id: 1 }] }),
      },
    });
    const controller = createController({ activeSession: earlier.session });
    assert.equal((await controller.getState()).state, "stopped");
    context.mock.timers.enable({ apis: ["setTimeout"] });

    // Act
    isSlow = true;
    const answer = controller.getState();
    // The time limit of stackTrace starts once the answer to threads is there
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(1_000);
    const state = await answer;

    // Assert
    assert.equal(state.state, "stopped");
  });

  test("a pause is seen although the debug adapter needs longer than the time limit", { timeout: 5_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        stackTrace: () => new Promise((resolve) => setTimeout(resolve, 1_300, { stackFrames: [{ id: 1 }] })),
      },
    });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const state = await controller.waitForStopped(4_000);

    // Assert
    assert.equal(state.state, "stopped");
  });

  test("a thread that never answers does not hide that the paused one runs again", async (context) => {
    // Arrange
    const running = new Set();
    const earlier = createEarlierSession({
      id: "earlier",
      threadIds: [1, 2],
      answers: {
        stackTrace: ({ threadId }) => {
          if (threadId === 2) return new Promise(() => {});
          if (running.has(1)) throw new Error("Thread is not paused");
          return { stackFrames: [{ id: 1 }] };
        },
      },
    });
    const controller = createController({ activeSession: earlier.session });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const readState = async () => {
      const answer = controller.getState();
      await new Promise((resolve) => setImmediate(resolve));
      context.mock.timers.tick(1_000);
      return (await answer).state;
    };
    const before = await readState();

    // Act
    running.add(1);
    const after = await readState();

    // Assert
    assert.equal(before, "stopped");
    assert.equal(after, "running");
  });

  test("a late answer about an old pause does not replace a newer one", async () => {
    // Arrange
    let answerFirst;
    const answers = [
      new Promise((resolve) => {
        answerFirst = () => resolve({ stackFrames: [{ id: 1 }] });
      }),
      Promise.reject(new Error("Thread is not paused")),
    ];
    answers[1].catch(() => {});
    const earlier = createEarlierSession({ id: "earlier", answers: { stackTrace: () => answers.shift() ?? {} } });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const first = controller.getState();
    await new Promise((resolve) => setImmediate(resolve));
    const second = await controller.getState();
    answerFirst();

    // Assert
    assert.equal(second.state, "running");
    assert.equal((await first).state, "running");
  });

  test("an answer from before a step does not bring the old pause back", async () => {
    // Arrange
    let answerSlowly;
    let isSlow = false;
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        stackTrace: () => {
          if (!isSlow) return { stackFrames: [{ id: 1 }] };
          isSlow = false;
          return new Promise((resolve) => {
            answerSlowly = () => resolve({ stackFrames: [{ id: 1 }] });
          });
        },
        continue: () => ({}),
      },
    });
    const controller = createController({ activeSession: earlier.session });
    await controller.getState();

    // Act
    isSlow = true;
    const pending = controller.getState();
    await new Promise((resolve) => setImmediate(resolve));
    earlier.session.customRequest = async (command) => {
      if (command === "threads") return { threads: [{ id: 1 }] };
      if (command === "stackTrace") throw new Error("Thread is not paused");
      return {};
    };
    await controller.continue_("earlier");
    answerSlowly();

    // Assert
    assert.equal((await pending).state, "running");
  });

  test("a slow pause is seen although another thread answers fast that it runs", { timeout: 6_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({
      id: "earlier",
      threadIds: [1, 2],
      answers: {
        stackTrace: async ({ threadId }) => {
          if (threadId === 1) throw new Error("Thread is not paused");
          await new Promise((resolve) => setTimeout(resolve, 1_600));
          return { stackFrames: [{ id: 1 }] };
        },
      },
    });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const state = await controller.waitForStopped(5_000);

    // Assert
    assert.equal(state.state, "stopped");
    assert.equal(state.threadId, 2);
  });

  test("a paused thread that is gone does not keep the state stopped", async (context) => {
    // Arrange
    let threads = [{ id: 1 }, { id: 2 }];
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        threads: () => ({ threads }),
        stackTrace: ({ threadId }) => (threadId === 1 ? { stackFrames: [{ id: 1 }] } : new Promise(() => {})),
      },
    });
    const controller = createController({ activeSession: earlier.session });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const readState = async () => {
      const answer = controller.getState();
      await new Promise((resolve) => setImmediate(resolve));
      context.mock.timers.tick(1_000);
      return (await answer).state;
    };
    assert.equal(await readState(), "stopped");

    // Act
    threads = [{ id: 2 }];
    const state = await readState();

    // Assert
    assert.equal(state, "running");
  });

  test("a wait sees a short pause of a new session while an earlier one does not answer", { timeout: 4_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", answers: { threads: () => new Promise(() => {}) } });
    const controller = createController({ activeSession: earlier.session });
    const later = startSession({ id: "later", type: "node" });
    const startedAt = Date.now();

    // Act
    const waiting = controller.waitForStopped(60_000);
    later.emit({ type: "event", event: "stopped", body: { threadId: 1 } });
    later.emit({ type: "event", event: "continued", body: { threadId: 1 } });
    await waiting;

    // Assert
    assert.ok(Date.now() - startedAt < 2_500, "the wait missed the pause");
  });

  test("a wait keeps its time limit although an earlier session does not answer", { timeout: 4_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", answers: { threads: () => new Promise(() => {}) } });
    const controller = createController({ activeSession: earlier.session });
    const startedAt = Date.now();

    // Act
    await controller.waitForStopped(50);

    // Assert
    assert.ok(Date.now() - startedAt < 1_500, "the wait took longer than its limit and one state read");
  });

  test("a parent's id does not reach another child while the focused one does not answer", async () => {
    // Arrange
    const parent = createEarlierSession({ id: "parent", threadIds: [] });
    const silent = createEarlierSession({
      id: "silent",
      parentSession: parent.session,
      answers: { stackTrace: () => new Promise(() => {}) },
    });
    const controller = createController({ activeSession: silent.session });
    const sent = [];
    const other = startSession({
      id: "other",
      type: "node",
      parentSession: parent.session,
      answers: { evaluate: (request) => sent.push(request) && { result: "1" }, stackTrace: { stackFrames: [{ id: 1 }] } },
    });
    other.emit({ type: "event", event: "stopped", body: { threadId: 1 } });

    // Act
    const evaluated = await controller.evaluate("count = 0", undefined, "repl", "parent");

    // Assert
    assert.match(evaluated.error, /debugger of "silent" does not say whether it is paused/);
    assert.deepEqual(sent, []);
  });

  test("a program known to be paused can be stepped although its debugger answers slowly", { timeout: 6_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        stackTrace: () => new Promise((resolve) => setTimeout(resolve, 1_200, { stackFrames: [{ id: 1 }] })),
      },
    });
    const controller = createController({ activeSession: earlier.session });
    await controller.waitForStopped(3_000);

    // Act
    const step = await controller.stepOver();

    // Assert
    assert.deepEqual(step, { success: true });
    assert.ok(earlier.requests.includes("next"));
  });

  test("a silent program does not hand an operation over to its paused child", async () => {
    // Arrange
    const parent = createEarlierSession({ id: "parent", answers: { stackTrace: () => new Promise(() => {}) } });
    const controller = createController({ activeSession: parent.session });
    const child = startSession({ id: "child", type: "node", parentSession: parent.session, answers: { next: {} } });
    child.emit({ type: "event", event: "stopped", body: { threadId: 1 } });

    // Act
    const step = await controller.stepOver("parent");

    // Assert
    assert.match(step.error, /debugger of "parent" does not say whether it is paused/);
  });

  test("state says so when a program does not tell whether it is paused", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const earlier = createEarlierSession({ id: "earlier", answers: { stackTrace: () => new Promise(() => {}) } });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const answer = controller.getState();
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(1_000);
    const state = await answer;

    // Assert
    assert.equal(state.state, "running");
    assert.match(state.reason, /debugger of "earlier" does not say whether it is paused/);
  });

  test("a wait that runs out says so too when the program does not tell whether it is paused", { timeout: 5_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", answers: { stackTrace: () => new Promise(() => {}) } });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const state = await controller.waitForStopped(1_300);

    // Assert
    assert.equal(state.state, "running");
    assert.match(state.reason, /debugger of "earlier" does not say whether it is paused/);
  });

  test("stop does not guess when a program recorded as paused does not answer", async (context) => {
    // Arrange
    let isSilent = false;
    const earlier = createEarlierSession({
      id: "earlier",
      answers: { stackTrace: () => (isSilent ? new Promise(() => {}) : { stackFrames: [{ id: 1 }] }) },
    });
    const controller = createController({ activeSession: earlier.session });
    await controller.getState();
    const later = startSession({ id: "later", type: "node" });
    focusSession(later.session);
    context.mock.timers.enable({ apis: ["setTimeout"] });

    // Act
    isSilent = true;
    const stopping = controller.stopDebugging();
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(1_000);
    const stop = await stopping;

    // Assert
    assert.equal(stop.success, false);
    assert.match(stop.error, /debugger of "earlier" does not say whether it is paused/);
    assert.deepEqual(fakeVscode.stoppedSessions, []);
  });

  test("an earlier session that restarts is no longer recorded as paused", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [1] });
    const controller = createController({ activeSession: earlier.session });
    assert.equal((await controller.getState()).state, "stopped");

    // Act
    startSession({ id: "earlier", type: "node" });
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "running");
  });

  test("an old answer does not bring back the pause of a thread that is gone", async () => {
    // Arrange
    let threads = [{ id: 1 }];
    let answerLate;
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        threads: () => ({ threads }),
        stackTrace: ({ threadId }) =>
          threadId === 1
            ? new Promise((resolve) => (answerLate = () => resolve({ stackFrames: [{ id: 1 }] })))
            : Promise.reject(new Error("Thread is not paused")),
      },
    });
    const controller = createController({ activeSession: earlier.session });
    const first = controller.getState();
    await new Promise((resolve) => setImmediate(resolve));

    // Act
    threads = [{ id: 2 }];
    await controller.getState();
    answerLate();

    // Assert
    assert.equal((await first).state, "running");
  });

  test("a new child makes its earlier parent known", async () => {
    // Arrange
    const controller = createController();
    const parent = createEarlierSession({ id: "parent", threadIds: [] });
    startSession({ id: "child", type: "node", parentSession: parent.session });

    // Act
    const state = await controller.getState("parent");

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.sessionId, "child");
  });

  test("cancelling a launch leaves a program that the user started meanwhile", async () => {
    // Arrange
    const controller = createController();
    holdLaunches();
    void controller.launchDebug({ type: "node", request: "launch", name: "app", timeout: 1 });
    startSession({ id: "mine", name: "my script", type: "node" });
    startSession({ id: "same-name", name: "app", type: "node" });

    // Act
    const stop = await controller.stopDebugging();

    // Assert
    assert.equal(stop.success, false);
    assert.deepEqual(fakeVscode.stoppedSessions, []);
  });

  test("cancelling a compound stops every session it waits for, and nothing else", async (context) => {
    // Arrange
    // The time limit of a launch by name would keep the test process alive for 30 seconds
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    fakeVscode.compounds = [{ name: "Full stack", configurations: ["Server", { name: "Client", folder: "web" }] }];
    holdLaunches();
    void controller.launchDebug({ type: "node", request: "launch", name: "worker", timeout: 1 });
    void controller.launchDebug("Full stack");
    startSession({ id: "server", name: "Server", type: "node", isWaiting: true });
    startSession({ id: "client", name: "Client", type: "pwa-chrome", workspaceFolder: { name: "web" }, isWaiting: true });
    startSession({ id: "mine", name: "my script", type: "node" });

    // Act
    const stop = await controller.stopDebugging();

    // Assert
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["server", "client"]);
  });

  test("a compound whose one session fails can still be cancelled", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    fakeVscode.compounds = [{ name: "Full stack", configurations: ["Server", "Client"] }];
    holdLaunches();
    const launching = controller.launchDebug("Full stack");
    const server = startSession({ id: "server", name: "Server", type: "node", isWaiting: true });
    startSession({ id: "client", name: "Client", type: "pwa-chrome", isWaiting: true });
    server.emit({ type: "response", command: "launch", success: false, message: "Cannot find app.js" });
    const launch = await launching;
    endSession(server.session);
    const other = startSession({ id: "other", name: "my script", type: "node" });
    other.emit({ type: "event", event: "stopped", body: { threadId: 1 } });

    // Act
    const stop = await controller.stopDebugging();

    // Assert
    assert.deepEqual(launch, { success: false, error: "Cannot find app.js", pending: true, sessionId: "client" });
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["client"]);
  });

  test("a compound and a launch of one of its members keep their own sessions", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    fakeVscode.compounds = [{ name: "Full stack", configurations: ["Server", "Client"] }];
    holdLaunches();
    void controller.launchDebug("Full stack");
    startSession({ id: "member", name: "Server", type: "node", isWaiting: true });
    void controller.launchDebug({ type: "node", request: "launch", name: "Server", timeout: 1 });
    startSession({ id: "alone", name: "Server", type: "node", isWaiting: true });

    // Act
    await controller.stopDebugging();

    // Assert
    assert.deepEqual(fakeVscode.stoppedSessions, ["alone"]);
  });

  test("a launch can be cancelled again after VS Code failed to stop it", async () => {
    // Arrange
    const controller = createController();
    startSession({ id: "server", type: "node" });
    holdLaunches(() => startChromeAttach({ isWaiting: true }));
    void controller.launchDebug({ type: "pwa-chrome", request: "attach", name: "attach", timeout: 1 });
    fakeVscode.stopError = new Error("terminate failed");
    await assert.rejects(controller.stopDebugging(), /terminate failed/);

    // Act
    fakeVscode.stopError = undefined;
    const stop = await controller.stopDebugging();

    // Assert
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["root"]);
  });

  test("the id of one waiting session cancels its whole compound", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    fakeVscode.compounds = [{ name: "Full stack", configurations: ["Server", "Client"] }];
    holdLaunches();
    void controller.launchDebug("Full stack");
    startSession({ id: "server", name: "Server", type: "node", isWaiting: true });
    startSession({ id: "client", name: "Client", type: "node", isWaiting: true });

    // Act
    const stop = await controller.stopDebugging("client");

    // Assert
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["server", "client"]);
  });

  test("cancelling a compound says so when a session of it can still start", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    fakeVscode.compounds = [{ name: "Full stack", configurations: ["Server", "Client"] }];
    holdLaunches();
    void controller.launchDebug("Full stack");
    startSession({ id: "server", name: "Server", type: "node", isWaiting: true });

    // Act
    const stop = await controller.stopDebugging();

    // Assert
    assert.equal(stop.success, false);
    assert.match(stop.error, /Stopped 1 of the 2 sessions of "Full stack"/);
    assert.deepEqual(fakeVscode.stoppedSessions, ["server"]);
  });

  test("a compound does not take a session of the same name from another folder, or a second one", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = createController();
    fakeVscode.compounds = [{ name: "Full stack", configurations: [{ name: "Server", folder: "api" }, "Client"] }];
    holdLaunches();
    void controller.launchDebug("Full stack");
    const start = (id, name, folder) =>
      startSession({ id, name, type: "node", workspaceFolder: { name: folder }, isWaiting: true });
    start("other-folder", "Server", "web");
    start("server", "Server", "api");
    start("client", "Client", "web");
    start("second-client", "Client", "web");

    // Act
    await controller.stopDebugging();

    // Assert
    assert.deepEqual(fakeVscode.stoppedSessions, ["server", "client"]);
  });

  test("cancelling a launch leaves an earlier program that the user focused meanwhile", async () => {
    // Arrange
    const controller = createController();
    const parent = createEarlierSession({ id: "parent", threadIds: [] });
    const child = createEarlierSession({ id: "child", parentSession: parent.session });
    holdLaunches();
    void controller.launchDebug({ type: "node", request: "launch", name: "app", timeout: 1 });

    // Act
    focusSession(child.session);
    const stop = await controller.stopDebugging();

    // Assert
    assert.equal(stop.success, false);
    assert.deepEqual(fakeVscode.stoppedSessions, []);
  });

  test("a wait does not end with the old pause of a program that runs again", { timeout: 5_000 }, async () => {
    // Arrange
    let isRunning = false;
    const other = createEarlierSession({ id: "other", pausedThreads: [1] });
    const earlier = createEarlierSession({
      id: "earlier",
      answers: {
        stackTrace: async () => {
          if (!isRunning) return { stackFrames: [{ id: 1 }] };
          // Slower than the other session, which wakes up the wait first
          await new Promise((resolve) => setTimeout(resolve, 30));
          throw new Error("Thread is not paused");
        },
      },
    });
    const controller = createController({ activeSession: earlier.session });
    focusSession(other.session);
    assert.equal((await controller.getState("earlier")).state, "stopped");
    isRunning = true;
    const startedAt = Date.now();

    // Act
    const state = await controller.waitForStopped(300, "earlier");

    // Assert
    assert.equal(state.state, "running");
    assert.ok(Date.now() - startedAt >= 290, "the wait ended early");
  });

  test("a wait works with the parent of a session the user focuses", { timeout: 5_000 }, async () => {
    // Arrange
    const controller = createController();
    const parent = createEarlierSession({ id: "parent", threadIds: [] });
    const child = createEarlierSession({ id: "child", parentSession: parent.session, pausedThreads: [] });
    focusSession(child.session);

    // Act
    const waiting = controller.waitForStopped(4_000, "parent");
    await new Promise((resolve) => setTimeout(resolve, 20));
    child.pausedThreads.add(1);
    const state = await waiting;

    // Assert
    assert.equal(state.state, "stopped");
    assert.equal(state.sessionId, "child");
  });

  test("a wait ends when the earlier program ends", { timeout: 5_000 }, async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [] });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const waiting = controller.waitForStopped(60_000);
    endSession(earlier.session);
    const state = await waiting;

    // Assert
    assert.equal(state.state, "inactive");
  });

  test("an earlier session is followed once the user focuses it", async () => {
    // Arrange
    const controller = createController();
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [1] });

    // Act
    focusSession(earlier.session);
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "stopped");
    assert.equal(state.sessionName, "earlier");
  });

  test("the stepped thread stays selected when the debugger pauses all threads", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", threadIds: [1, 5], pausedThreads: [5] });
    const controller = createController({ activeSession: earlier.session });
    assert.equal((await controller.getState()).threadId, 5);

    // Act
    await controller.stepOver();
    earlier.pausedThreads.add(1);
    const state = await controller.getState();

    // Assert
    assert.equal(state.threadId, 5);
  });

  test("the paused child is found although its js-debug parent has no threads", async () => {
    // Arrange
    const parent = createEarlierSession({
      id: "parent",
      answers: {
        threads: () => {
          throw new Error("Unknown request: threads");
        },
      },
    });
    const child = createEarlierSession({
      id: "child",
      parentSession: parent.session,
      pausedThreads: [1],
    });
    const controller = createController({ activeSession: child.session });

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.state, "stopped");
    assert.equal(state.sessionName, "child");
  });

  test("state answers although the debug adapter never does", async (context) => {
    // Arrange
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const earlier = createEarlierSession({
      id: "earlier",
      answers: { threads: () => new Promise(() => {}) },
    });
    const controller = createController({ activeSession: earlier.session });

    // Act
    const answer = controller.getState();
    context.mock.timers.tick(1_000);
    const state = await answer;

    // Assert
    assert.equal(state.state, "running");
  });

  test("stop ends the paused earlier session, not the running one", async () => {
    // Arrange
    const earlier = createEarlierSession({ id: "earlier", pausedThreads: [1] });
    const controller = createController({ activeSession: earlier.session });
    const { session: later } = startSession({ id: "later", type: "pwa-node" });
    focusSession(later);

    // Act
    await controller.stopDebugging();

    // Assert
    assert.deepEqual(fakeVscode.stoppedSessions, ["earlier"]);
  });

  test("a session that started after activation gets no extra requests", async () => {
    // Arrange
    const controller = createController();
    const requests = [];
    const record = (command) => () => {
      requests.push(command);
      return {};
    };
    startSession({
      id: "later",
      type: "pwa-node",
      answers: { threads: record("threads"), stackTrace: record("stackTrace") },
    });

    // Act
    await controller.getState();

    // Assert
    assert.deepEqual(requests, []);
  });
});

describe("sessionId chooses between sessions that are paused at the same time", () => {
  /** Starts two js-debug launches, each with a thread-less root and the child that runs the program. Both are paused, and VS Code focuses the client. */
  function startServerAndClient() {
    const requests = [];
    const answer = (sessionId, command) => () => {
      requests.push(`${sessionId}: ${command}`);
      return command === "stackTrace" ? { stackFrames: [{ id: 1, name: sessionId }] } : {};
    };
    const startProgram = (name, threadId) => {
      const { session: root } = startSession({ id: `${name}-root`, name, type: "pwa-node" });
      const program = startSession({
        id: name,
        name: `${name}.js`,
        type: "pwa-node",
        parentSession: root,
        answers: Object.fromEntries(
          ["next", "continue", "stackTrace", "threads", "variables"].map((command) => [command, answer(name, command)]),
        ),
      });
      program.emit({ type: "event", event: "stopped", body: { threadId } });
      return program;
    };
    const controller = createController();
    const server = startProgram("server", 1);
    const client = startProgram("client", 2);
    focusSession(client.session);
    return { controller, server, client, requests };
  }

  test("the session that is not focused can be stepped, and the other one stays paused", async () => {
    // Arrange
    const { controller, requests } = startServerAndClient();

    // Act
    const step = await controller.stepOver("server");

    // Assert
    assert.deepEqual(step, { success: true });
    assert.deepEqual(requests, ["server: next"]);
    assert.equal((await controller.getState("server")).state, "running");
    assert.equal((await controller.getState("client")).state, "stopped");
  });

  test("without sessionId the focused session is used, as before", async () => {
    // Arrange
    const { controller, requests } = startServerAndClient();

    // Act
    await controller.stepOver();

    // Assert
    assert.deepEqual(requests, ["client: next"]);
  });

  test("the session list shows which sessions are paused, and their parents", async () => {
    // Arrange
    const { controller } = startServerAndClient();
    await controller.continue_("server");

    // Act
    const state = await controller.getState();

    // Assert
    assert.equal(state.sessionId, "client");
    assert.deepEqual(state.sessions, [
      { id: "server-root", name: "server", parentId: null, state: "running", threadId: null, url: null },
      { id: "server", name: "server.js", parentId: "server-root", state: "running", threadId: null, url: null },
      { id: "client-root", name: "client", parentId: null, state: "running", threadId: null, url: null },
      { id: "client", name: "client.js", parentId: "client-root", state: "stopped", threadId: 2, url: null },
    ]);
  });

  test("the id of the launched session reaches the child that is paused", async () => {
    // Arrange
    const { controller } = startServerAndClient();

    // Act
    const state = await controller.getState("server-root");
    const stack = await controller.getCallStack("server-root");

    // Assert
    assert.equal(state.state, "stopped");
    assert.equal(state.sessionId, "server");
    assert.equal(stack.frames[0].name, "server");
  });

  test("a paused process is chosen by its own id, although its child process is paused and focused", async () => {
    // Arrange
    const controller = createController();
    const parent = startSession({ id: "parent-process", type: "pwa-node" });
    const child = startSession({ id: "child-process", type: "pwa-node", parentSession: parent.session });
    parent.emit({ type: "event", event: "stopped", body: { threadId: 1 } });
    child.emit({ type: "event", event: "stopped", body: { threadId: 2 } });
    focusSession(child.session);

    // Act
    const state = await controller.getState("parent-process");

    // Assert
    assert.equal(state.sessionId, "parent-process");
    assert.equal(state.threadId, 1);
  });

  test("a process that runs again does not hand its frame over to a paused child process", async () => {
    // Arrange
    const { controller, server, requests } = startServerAndClient();
    const worker = startSession({ id: "worker", type: "pwa-node", parentSession: server.session });
    worker.emit({ type: "event", event: "stopped", body: { threadId: 3 } });
    server.emit({ type: "event", event: "continued", body: { threadId: 1 } });

    // Act
    const state = await controller.getState("server");
    const launchState = await controller.getState("server-root");

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.sessionId, "server");
    assert.equal(launchState.sessionId, "worker");
    assert.deepEqual(requests, []);
  });

  test("a Python process that runs again does not hand its frame over to a paused subprocess", async () => {
    // Arrange
    const controller = createController();
    const sent = [];
    const answers = { evaluate: (request) => sent.push(request), stackTrace: { stackFrames: [{ id: 1 }] } };
    const main = startSession({ id: "main", type: "debugpy" });
    const subprocess = startSession({ id: "subprocess", type: "debugpy", parentSession: main.session, answers });
    subprocess.emit({ type: "event", event: "stopped", body: { threadId: 1 } });

    // Act
    const state = await controller.getState("main");
    await controller.evaluate("count = 0", 1, "repl", "main");

    // Assert
    assert.equal(state.sessionId, "main");
    assert.equal(state.state, "running");
    assert.deepEqual(sent, []);
  });

  test("children of a variable are read from the session that owns it", async () => {
    // Arrange
    const { controller, requests } = startServerAndClient();

    // Act
    await controller.expandVariable(5, false, "server");

    // Assert
    assert.deepEqual(requests, ["server: variables"]);
  });

  test("the id of a Chrome launch keeps working after the page gets a new session", async () => {
    // Arrange
    const controller = createController();
    const root = startChromeAttach();
    const first = startPage({ id: "first", parentSession: root, url: "https://app.example/list" });
    endSession(first.session);
    startPage({ id: "second", parentSession: root, url: "https://app.example/detail" });

    // Act
    const state = await controller.getState("root");

    // Assert
    assert.equal(state.state, "running");
    assert.equal(state.sessionId, "second");
    assert.equal(state.url, "https://app.example/detail");
  });

  test("a wait for one session does not end when another one pauses", { timeout: 5_000 }, async () => {
    // Arrange
    const { controller, server, client } = startServerAndClient();
    await controller.continue_("server");
    await controller.continue_("client");

    // Act
    let isOver = false;
    const waiting = controller.waitForStopped(4_000, "server").finally(() => {
      isOver = true;
    });
    client.emit({ type: "event", event: "stopped", body: { threadId: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const isOverAfterClientPause = isOver;
    server.emit({ type: "event", event: "stopped", body: { threadId: 1 } });
    const state = await waiting;

    // Assert
    assert.equal(isOverAfterClientPause, false);
    assert.equal(state.sessionId, "server");
    assert.equal(state.state, "stopped");
  });

  test("a wait for one session ends when that session ends", { timeout: 5_000 }, async () => {
    // Arrange
    const { controller, server } = startServerAndClient();
    await controller.continue_("server");

    // Act
    const waiting = controller.waitForStopped(60_000, "server");
    endSession(server.session);
    const state = await waiting;

    // Assert
    assert.equal(state.state, "inactive");
    assert.match(state.reason, /No debug session with id "server"/);
  });

  test("an unknown id moves nothing and says why", async () => {
    // Arrange
    const { controller, requests } = startServerAndClient();

    // Act
    const step = await controller.stepOver("gone");
    const stop = await controller.stopDebugging("gone");

    // Assert
    assert.equal(step.success, false);
    assert.match(step.error, /No debug session with id "gone"/);
    assert.equal(stop.success, false);
    assert.deepEqual(requests, []);
    assert.deepEqual(fakeVscode.stoppedSessions, []);
  });

  test("stop ends the launch of the chosen session and leaves the other one", async () => {
    // Arrange
    const { controller } = startServerAndClient();

    // Act
    const stop = await controller.stopDebugging("server");

    // Assert
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["server-root"]);
  });

  test("the id of an ended session does not reach a child that lives on", async () => {
    // Arrange
    const { controller, requests } = startServerAndClient();
    const serverRoot = { id: "server-root" };
    endSession(serverRoot);

    // Act
    const step = await controller.stepOver("server-root");

    // Assert
    assert.equal(step.success, false);
    assert.match(step.error, /No debug session with id "server-root"/);
    assert.deepEqual(requests, []);
  });

  test("an ended session does not come back with a new child below it", async () => {
    // Arrange
    const { controller, server, requests } = startServerAndClient();
    endSession({ id: "server-root" });

    // Act
    startSession({ id: "worker", type: "pwa-node", parentSession: server.session });
    const step = await controller.stepOver("server-root");

    // Assert
    assert.equal(step.success, false);
    assert.deepEqual(requests, []);
  });

  test("stop reaches a child that lives on after its launch has ended", async () => {
    // Arrange
    const { controller } = startServerAndClient();
    endSession({ id: "server-root" });

    // Act
    await controller.stopDebugging("server");

    // Assert
    assert.deepEqual(fakeVscode.stoppedSessions, ["server"]);
  });

  describe("two launches with the same name", () => {
    /** Starts both launches. Their root sessions arrive in the given order; VS Code knows which launch each belongs to. */
    function launchTwice(rootIds) {
      const controller = createController();
      const launches = holdLaunches();
      for (let count = 0; count < 2; count++) {
        void controller.launchDebug({ type: "pwa-chrome", request: "attach", name: "app", timeout: 1 });
      }
      for (const id of rootIds) {
        const { session } = startSession({
          id,
          name: "app",
          type: "pwa-chrome",
          configuration: { urlFilter: APP_FILTER },
          isWaiting: true,
        });
        launches[id === "older" ? 0 : 1].root = session;
      }
      const other = startSession({ id: "other", type: "node" });
      other.emit({ type: "event", event: "stopped", body: { threadId: 1 } });
      /** Stops a session and reports its end, as VS Code does. */
      const stop = async (sessionId) => {
        const before = fakeVscode.stoppedSessions.length;
        const result = await controller.stopDebugging(sessionId);
        for (const id of fakeVscode.stoppedSessions.slice(before)) endSession({ id });
        await new Promise((resolve) => setImmediate(resolve));
        return result;
      };
      return { controller, stop };
    }

    test("three of them, started in reverse order, are cancelled one by one", async () => {
      // Arrange
      const controller = createController();
      const launches = holdLaunches();
      const ids = ["first", "second", "third"];
      for (const _id of ids) void controller.launchDebug({ type: "node", request: "launch", name: "app", timeout: 1 });
      for (const index of [2, 1, 0]) {
        launches[index].root = startSession({ id: ids[index], name: "app", type: "node", isWaiting: true }).session;
      }

      // Act
      const stoppedAtOnce = [];
      for (let count = 0; count < 3; count++) {
        const before = fakeVscode.stoppedSessions.length;
        await controller.stopDebugging();
        const stopped = fakeVscode.stoppedSessions.slice(before);
        stoppedAtOnce.push(stopped.length);
        for (const id of stopped) endSession({ id });
        await new Promise((resolve) => setImmediate(resolve));
      }

      // Assert
      assert.deepEqual(stoppedAtOnce, [1, 1, 1]);
      assert.deepEqual([...fakeVscode.stoppedSessions].sort(), ["first", "second", "third"]);
    });

    test("a failure of one keeps the other one cancellable", async () => {
      // Arrange
      const controller = createController();
      const launches = holdLaunches();
      const launchApp = () => controller.launchDebug({ type: "node", request: "launch", name: "app", timeout: 1 });
      const older = launchApp();
      void launchApp();
      // The sessions arrive in reverse order, so the bridge takes the first one for the older launch's
      const newerRoot = startSession({ id: "newer", name: "app", type: "node", isWaiting: true });
      const olderRoot = startSession({ id: "older", name: "app", type: "node", isWaiting: true });
      launches[0].root = olderRoot.session;
      launches[1].root = newerRoot.session;
      newerRoot.emit({ type: "response", command: "launch", success: false, message: "Cannot find app.js" });
      await older;
      endSession(newerRoot.session);
      launches[1].settle(false);
      const other = startSession({ id: "other", type: "node" });
      other.emit({ type: "event", event: "stopped", body: { threadId: 1 } });
      await new Promise((resolve) => setImmediate(resolve));

      // Act
      await controller.stopDebugging();

      // Assert
      assert.deepEqual(fakeVscode.stoppedSessions, ["older"]);
    });

    for (const rootIds of [["older", "newer"], ["newer", "older"]]) {
      test(`stopping one keeps the other one cancellable (${rootIds.join(" session first, then ")})`, async () => {
        // Arrange
        const { stop } = launchTwice(rootIds);

        // Act
        await stop("older");
        await stop();

        // Assert
        assert.deepEqual(fakeVscode.stoppedSessions, ["older", "newer"]);
      });

      test(`cancelling twice stops both, and no other program (${rootIds.join(" session first, then ")})`, async () => {
        // Arrange
        const { stop } = launchTwice(rootIds);

        // Act
        await stop();
        await stop();

        // Assert
        assert.deepEqual([...fakeVscode.stoppedSessions].sort(), ["newer", "older"]);
      });
    }
  });

  test("stop with an id leaves a launch that still waits", async () => {
    // Arrange
    const { controller } = startServerAndClient();
    holdLaunches();
    void controller.launchDebug({ type: "chrome", request: "attach", name: "waiting", timeout: 1 });

    // Act
    await controller.stopDebugging("server");

    // Assert
    assert.deepEqual(fakeVscode.stoppedSessions, ["server-root"]);
  });

  test("stop with the id of a launch that still waits for its page cancels it", async () => {
    // Arrange
    const controller = createController();
    holdLaunches(() => startChromeAttach({ isWaiting: true }));
    void controller.launchDebug({ type: "pwa-chrome", request: "attach", name: "attach", timeout: 1 });

    // Act
    const stop = await controller.stopDebugging("root");
    endSession({ id: "root" });
    const state = await controller.getState();

    // Assert
    assert.deepEqual(stop, { success: true });
    assert.deepEqual(fakeVscode.stoppedSessions, ["root"]);
    assert.equal(state.state, "inactive");
  });
});

describe("variables stay small enough for an agent to read", () => {
  const componentSource = `ƒ Detail({ id }) {\n${"  renderRow();\n".repeat(500)}}`;

  /** Pauses a page whose frame has a local scope with a component and a Global scope. */
  function pauseInComponent() {
    const controller = createController();
    const page = startPage({
      id: "page",
      parentSession: startChromeAttach(),
      url: "https://app.example/",
      answers: {
        stackTrace: { stackFrames: [{ id: 1 }] },
        scopes: {
          scopes: [
            { name: "Local", variablesReference: 10, expensive: false },
            { name: "Global", variablesReference: 20, expensive: true },
          ],
        },
        variables: ({ variablesReference }) => ({
          variables:
            variablesReference === 10
              ? [
                  { name: "mode", value: "'detail'", type: "string", variablesReference: 0 },
                  { name: "Detail", value: componentSource, type: "Function", variablesReference: 11 },
                ]
              : [{ name: "alert", value: "ƒ alert() { [native code] }", type: "Function", variablesReference: 21 }],
        }),
      },
    });
    page.emit({ type: "event", event: "stopped", body: { threadId: 1 } });
    return controller;
  }

  test("function bodies and the Global scope are left out by default", async () => {
    // Arrange
    const controller = pauseInComponent();

    // Act
    const result = await controller.getVariables();

    // Assert
    assert.deepEqual(result, {
      variables: [
        { name: "mode", value: "'detail'", type: "string", variablesReference: 0 },
        {
          name: "Detail",
          value: "ƒ Detail({ id }) …",
          type: "Function",
          variablesReference: 11,
          truncated: true,
        },
      ],
      omittedScopes: ["Global"],
    });
  });

  test("the variables of an ES module are returned at its top level", async () => {
    // Arrange
    const controller = createController();
    const program = startSession({
      id: "program",
      type: "pwa-node",
      answers: {
        stackTrace: { stackFrames: [{ id: 1 }] },
        scopes: {
          scopes: [
            { name: "Module", variablesReference: 10, expensive: true },
            { name: "Global", variablesReference: 20, expensive: true },
          ],
        },
        variables: ({ variablesReference }) => ({
          variables: [{ name: `from ${variablesReference}`, value: "1", type: "number", variablesReference: 0 }],
        }),
      },
    });
    program.emit({ type: "event", event: "stopped", body: { threadId: 1 } });

    // Act
    const result = await controller.getVariables();

    // Assert
    assert.deepEqual(result.variables.map((variable) => variable.name), ["from 10"]);
    assert.deepEqual(result.omittedScopes, ["Global"]);
  });

  test("the Global scope is returned when asked for by name", async () => {
    // Arrange
    const controller = pauseInComponent();

    // Act
    const result = await controller.getVariables(undefined, "Global");

    // Assert
    assert.deepEqual(result.variables.map((variable) => variable.name), ["alert"]);
  });

  test("function source is returned when asked for in full", async () => {
    // Arrange
    const controller = pauseInComponent();

    // Act
    const inScope = await controller.getVariables(undefined, "Local", true);
    const expanded = await controller.expandVariable(10, true);

    // Assert
    assert.equal(inScope.variables[1].value, componentSource);
    assert.equal(expanded.variables[1].value, componentSource);
  });
});
