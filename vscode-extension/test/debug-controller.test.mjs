import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createController, fakeVscode, startPage, startSession } from "./fake-vscode.mjs";

const APP_FILTER = "https://app.example/*";

/** Starts the js-debug root session of a Chrome attach. */
function startChromeAttach() {
  return startSession({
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
      { id: "root", name: "attach", url: null },
      { id: "login", name: "Login", url: "https://login.app.example/" },
      { id: "app", name: "Projects", url: "https://app.example/projects" },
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

describe("launch answers in bounded time and says why it failed", () => {
  const config = { type: "chrome", request: "attach", name: "attach", urlFilter: APP_FILTER, timeout: 10 };

  test("a launch without a matching page returns the reason and stays pending", async () => {
    // Arrange
    const controller = createController();
    fakeVscode.startDebugging = () => {
      startChromeAttach();
      return new Promise(() => {});
    };

    // Act
    const result = await controller.launchDebug(config);

    // Assert
    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.match(result.error, /Waiting for a page that matches urlFilter "https:\/\/app\.example\/\*"/);
  });

  test("a refused connection is reported while VS Code still shows its error dialog", async () => {
    // Arrange
    const controller = createController();
    fakeVscode.startDebugging = () => {
      const { emit } = startSession({ id: "root", type: "pwa-chrome" });
      emit({
        type: "response",
        command: "attach",
        success: false,
        body: { error: { format: "Cannot connect to the target at localhost:9222" } },
      });
      return new Promise(() => {});
    };

    // Act
    const result = await controller.launchDebug(config);

    // Assert
    assert.deepEqual(result, {
      success: false,
      error: "Cannot connect to the target at localhost:9222",
    });
  });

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
