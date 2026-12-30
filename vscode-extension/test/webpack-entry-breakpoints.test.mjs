import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createController, startPage, startSession } from "./fake-vscode.mjs";

/** Starts a Chrome attach with one page, and collects the breakpoints the bridge sets by itself. */
function startAttachedPage(rootConfiguration = { webRoot: "/web" }) {
  createController();
  const root = startSession({ id: "root", type: "pwa-chrome", configuration: rootConfiguration });
  const sent = [];
  const page = startPage({
    id: "page",
    parentSession: root.session,
    url: "http://localhost:3000/list",
    answers: {
      setBreakpoints: (request) => {
        sent.push(request);
        // VS Code shows the bridge's own requests to the tracker too
        page.receive({ type: "request", command: "setBreakpoints", arguments: request });
        return { breakpoints: [] };
      },
    },
  });
  /** Returns the breakpoints js-debug gets, because the bridge can add one to the request. */
  const setInEditor = (path, lines) => {
    const request = {
      type: "request",
      command: "setBreakpoints",
      arguments: { source: { path }, breakpoints: lines.map((line) => ({ line })) },
    };
    page.receive(request);
    return request.arguments.breakpoints;
  };
  return { sent, setInEditor };
}

describe("a breakpoint hits the first time its webpack module runs", () => {
  test("js-debug is told to pause at the start of the module, and to never stop there for the user", () => {
    // Arrange
    const { sent, setInEditor } = startAttachedPage();

    // Act
    setInEditor("/web/pages/detail.tsx", [4]);

    // Assert
    const entryBreakpoint = { line: 1, column: 1, hitCondition: "<1" };
    assert.deepEqual(sent, [
      { source: { path: "/./pages/detail.tsx" }, breakpoints: [entryBreakpoint] },
      { source: { path: "/./detail.tsx" }, breakpoints: [entryBreakpoint] },
    ]);
  });

  test("the pause goes away with the file's last breakpoint", () => {
    // Arrange
    const { sent, setInEditor } = startAttachedPage();
    setInEditor("/web/detail.tsx", [4]);
    sent.length = 0;

    // Act
    setInEditor("/web/detail.tsx", []);

    // Assert
    assert.deepEqual(sent, [{ source: { path: "/./detail.tsx" }, breakpoints: [] }]);
  });

  test("removing one page's breakpoints keeps the pause of another page with the same file name", () => {
    // Arrange
    const { sent, setInEditor } = startAttachedPage();
    setInEditor("/web/list/page.tsx", [4]);
    setInEditor("/web/detail/page.tsx", [4]);
    sent.length = 0;

    // Act
    setInEditor("/web/list/page.tsx", []);

    // Assert
    assert.deepEqual(sent, [{ source: { path: "/./list/page.tsx" }, breakpoints: [] }]);
  });

  test("a page without webRoot still accepts breakpoints", () => {
    // Arrange
    const { sent, setInEditor } = startAttachedPage({});

    // Act
    setInEditor("/web/pages/detail.tsx", [4]);

    // Assert
    assert.deepEqual(sent, []);
  });
});

describe("page loads stay fast after more breakpoints are added to a file", () => {
  const entryBreakpoint = { line: 1, column: 1, hitCondition: "<1" };

  test("js-debug gets an entry breakpoint with the second request, so it does not make its own twice", () => {
    // Arrange
    const { setInEditor } = startAttachedPage();

    // Act
    const first = setInEditor("/web/app/list/page.tsx", [4]);
    const second = setInEditor("/web/app/list/page.tsx", [4, 9]);

    // Assert
    assert.deepEqual(first, [{ line: 4 }]);
    assert.deepEqual(second, [{ line: 4 }, { line: 9 }, entryBreakpoint]);
  });

  test("breakpoints that are set again after all were removed count as a second request", () => {
    // Arrange
    const { setInEditor } = startAttachedPage();
    setInEditor("/web/app/list/page.tsx", [4]);

    // Act
    const removed = setInEditor("/web/app/list/page.tsx", []);
    const setAgain = setInEditor("/web/app/list/page.tsx", [9]);

    // Assert
    assert.deepEqual(removed, []);
    assert.deepEqual(setAgain, [{ line: 9 }, entryBreakpoint]);
  });

  test("the user's own breakpoint at the start of the file is enough", () => {
    // Arrange
    const { setInEditor } = startAttachedPage();
    setInEditor("/web/app/list/page.tsx", [4]);

    // Act
    const second = setInEditor("/web/app/list/page.tsx", [1, 4]);

    // Assert
    assert.deepEqual(second, [{ line: 1 }, { line: 4 }]);
  });

  test("a file with the same name in another folder starts with its own first request", () => {
    // Arrange
    const { setInEditor } = startAttachedPage();
    setInEditor("/web/app/list/page.tsx", [4]);

    // Act
    const first = setInEditor("/web/app/detail/page.tsx", [5]);

    // Assert
    assert.deepEqual(first, [{ line: 5 }]);
  });
});

test("a Node.js session gets only the breakpoints VS Code sets", () => {
  // Arrange
  createController();
  const root = startSession({ id: "root", type: "pwa-node", configuration: { webRoot: "/web" } });
  const sent = [];
  const child = startSession({
    id: "child",
    type: "pwa-node",
    parentSession: root.session,
    answers: { setBreakpoints: (request) => sent.push(request) },
  });

  // Act
  child.receive({
    type: "request",
    command: "setBreakpoints",
    arguments: { source: { path: "/web/server.ts" }, breakpoints: [{ line: 4 }] },
  });

  // Assert
  assert.deepEqual(sent, []);
});
