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

function assertResolvedWorkspaceRoot({ path, load }) {
  assert.equal(path, "/");
  assert.equal(load, true);
  const origin = "https://desk.example";
  const iframe = new URL(path, origin);
  const anchor = new URL(origin + path);
  assert.equal(iframe.href, origin + "/");
  assert.equal(anchor.href, iframe.href);
}

test("an unsafe workspace path resolves the iframe and anchor to the desk root", () => {
  for (const path of ["//evil.example", "//env/thread", "/\\evil.example", "/env//thread", "/env/thread//", "/env/", "https://evil.example"]) {
    assertResolvedWorkspaceRoot(workspaceRoute(null, path, "/env/old"));
    assertResolvedWorkspaceRoot(workspaceRoute(null, null, path));
    assertResolvedWorkspaceRoot(workspaceRoute(path, "/env/current", "/env/old"));
  }
});

test("a missing environment ID resolves the iframe and anchor to the desk root", () => {
  for (const id of ["", null, undefined]) {
    const requested = workspaceThreadPath(id, "thread");
    assertResolvedWorkspaceRoot(workspaceRoute(requested, "/env/current", "/env/old"));
  }
});

test("an empty or missing thread ID resolves the iframe and anchor to the desk root", () => {
  for (const id of ["", null, undefined]) {
    const requested = workspaceThreadPath("env", id);
    assertResolvedWorkspaceRoot(workspaceRoute(requested, "/env/current", "/env/old"));
  }
});

test("bare Workspace resumes a live thread with one trailing slash", () => {
  assert.deepEqual(workspaceRoute(null, "/env/thread/", "/env/thread"), {
    path: "/env/thread", load: false,
  });
});

test("bare Workspace resumes the iframe attribute with one trailing slash", () => {
  assert.deepEqual(workspaceRoute(null, null, "/env/thread/"), {
    path: "/env/thread", load: false,
  });
});

test("an explicit thread path with one trailing slash resumes the matching document", () => {
  assert.deepEqual(workspaceRoute("/env/thread/", "/env/thread", "/env/old"), {
    path: "/env/thread", load: false,
  });
});
