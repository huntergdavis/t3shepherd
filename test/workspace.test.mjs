import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceRoute, workspaceThreadPath } from "../public/workspace.js";

test("bare Workspace resumes the live path without loading", () => {
  assert.deepEqual(workspaceRoute(null, "/env/current", "/env/old"), {
    path: "/env/current", load: false,
  });
  assert.deepEqual(workspaceRoute(null, null, "/env/old"), {
    path: "/env/old", load: false,
  });
  assert.deepEqual(workspaceRoute(null, null, null), { path: "/", load: true });
});

test("an explicit path matching the live document is a no-op", () => {
  assert.deepEqual(workspaceRoute("/env/current", "/env/current", "/env/old"), {
    path: "/env/current", load: false,
  });
});

test("an explicit path differing from the live document loads that path", () => {
  assert.deepEqual(workspaceRoute("/env/next", "/env/current", "/env/current"), {
    path: "/env/next", load: true,
  });
});

test("reselecting the original src still navigates after the frame changes thread", () => {
  assert.deepEqual(workspaceRoute("/env/old", "/env/current", "/env/old"), {
    path: "/env/old", load: true,
  });
  assert.deepEqual(workspaceRoute("/env/old", null, "/env/old"), {
    path: "/env/old", load: false,
  });
});

test("untrusted thread ids stay in one same-origin path segment", () => {
  const origin = "https://desk.example";
  for (const id of [
    "//evil.com", "https://evil.com", "javascript:alert(1)", "../..",
    "a/b", "?x=1", "\\evil.com", "%2e%2e%2f", ".", "..",
  ]) {
    const path = workspaceThreadPath("env", id);
    const url = new URL(path, origin);
    assert.equal(url.origin, origin, id);
    assert.equal(url.pathname, path, id);
    assert.match(url.pathname, /^\/env\/[^/]+$/, id);
    assert.equal(url.search + url.hash, "", id);
  }
});
