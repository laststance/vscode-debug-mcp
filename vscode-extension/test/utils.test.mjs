import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";

const require = createRequire(import.meta.url);
const { describeStartError } = require("../dist/utils/describeStartError.js");
const { listWebpackModulePaths } = require("../dist/utils/listWebpackModulePaths.js");
const { matchesUrlFilter } = require("../dist/utils/matchesUrlFilter.js");
const { shortenVariable } = require("../dist/utils/shortenVariable.js");

describe("urlFilter matches the same pages as js-debug", () => {
  const cases = [
    ["https://app.example/*", "https://app.example/projects?page=2", true],
    ["https://app.example/*", "https://app.example", true],
    ["https://app.example/*", "https://login.app.example/", false],
    ["https://app.example/*", "https://login.example/?next=https://app.example/", false],
    ["http://localhost:3000", "http://localhost:3000/#/detail", true],
    ["http://localhost:3000", "http://localhost:3000/detail", false],
    ["*.example/projects*", "https://APP.example/projects/1", true],
    ["https://app.example/*", "https://appXexample/", false],
    ["file:///Users/me/my app/*", "file:///Users/me/my%20app/index.html", true],
  ];
  for (const [urlFilter, pageUrl, expected] of cases) {
    test(`${urlFilter} ${expected ? "accepts" : "rejects"} ${pageUrl}`, () => {
      assert.equal(matchesUrlFilter(urlFilter, pageUrl), expected);
    });
  }
});

describe("variable values are cut without losing what they are", () => {
  const cases = [
    ["a parameter default with parentheses", "ƒ add(a, b = max(1, 2)) {\n  return a;\n}", "ƒ add(a, b = max(1, 2)) …"],
    ["an arrow function without parentheses", "ƒ id => load(id)", "ƒ id …"],
    ["a class", "class List extends Component {\n  render() {}\n}", "class List extends Component …"],
  ];
  for (const [label, value, expected] of cases) {
    test(`${label} keeps its signature`, () => {
      // Act
      const variable = shortenVariable({ name: "x", value, type: "Function", variablesReference: 1 });

      // Assert
      assert.equal(variable.value, expected);
      assert.equal(variable.truncated, true);
    });
  }

  test("a long string is cut and marked", () => {
    // Act
    const variable = shortenVariable({ name: "x", value: "a".repeat(5000), type: "string", variablesReference: 0 });

    // Assert
    assert.equal(variable.value, `${"a".repeat(200)} …`);
    assert.equal(variable.truncated, true);
  });
});

describe("a failed start explains itself", () => {
  test("a port held by another window names the port and the way out", () => {
    // Arrange
    const error = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });

    // Act
    const reason = describeStartError(error, 7779);

    // Assert
    assert.equal(
      reason,
      "Port 7779 is in use, most likely by another VS Code window. Stop the bridge there, or change debugMcpBridge.port.",
    );
  });
});

describe("a source file is found under the path webpack gives its module", () => {
  const cases = [
    ["in webRoot", "/repo/web", "/repo/web/app/page.tsx", ["/./app/page.tsx", "/./page.tsx"]],
    [
      "in an app folder below webRoot",
      "/repo",
      "/repo/web/app/page.tsx",
      ["/./web/app/page.tsx", "/./app/page.tsx", "/./page.tsx"],
    ],
    ["in a shared package outside webRoot", "/repo/web", "/repo/ui/button.tsx", ["/../ui/button.tsx"]],
    ["in a dynamic route", "/web", "/web/app/[id]/page.tsx", ["/./app/[id]/page.tsx", "/./[id]/page.tsx", "/./page.tsx"]],
  ];
  for (const [place, webRoot, filePath, expected] of cases) {
    test(place, () => {
      assert.deepEqual(listWebpackModulePaths(webRoot, filePath), expected);
    });
  }
});
