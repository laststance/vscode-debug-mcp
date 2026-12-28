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
  const setInEditor = (path, lines) =>
    page.receive({
      type: "request",
      command: "setBreakpoints",
      arguments: { source: { path }, breakpoints: lines.map((line) => ({ line })) },
    });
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
