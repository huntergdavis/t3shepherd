import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { requestsFor } from "../public/t3.js";

test("a question keeps its originating thread and offers only pending input requests", () => {
  const thread = { id: "t", projectId: "p" };
  const fields = [{ id: "format", question: "Which format?", options: [] }];
  const projection = {
    runtimeRequests: [
      { id: "q", kind: "user_input", status: "pending" },
      { id: "a", kind: "command", status: "pending" },
      { id: "old", kind: "user_input", status: "resolved" },
    ],
    turnItems: [
      { type: "user_input_request", requestId: "q", questions: fields },
    ],
  };
  const questions = requestsFor(thread, projection);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].id, "q");
  assert.deepEqual(questions[0].fields, fields);
  assert.equal(questions[0].thread, thread);
});
test("proxy preserves sign-in and limits framing; roles require the paired owner and persist independently", async () => {
  const envId = "pilot-environment";
  const upstream = http.createServer((req, res) => {
    if (req.url === "/api/auth/session") {
      res.setHeader("Content-Type", "application/json");
      const paired = req.headers.cookie === "paired";
      res.end(
        JSON.stringify({
          authenticated: paired || req.headers.cookie === "reader",
          permissions: paired ? ["access:write"] : [],
        }),
      );
      return;
    }
    if (req.url === "/.well-known/t3/environment") {
      res.end(JSON.stringify({ environmentId: envId }));
      return;
    }
    if (req.url === "/api/orchestration/shell") {
      res.end(
        JSON.stringify({
          projects: [
            {
              id: "p",
              title: "Pilot",
              repositoryIdentity: {
                displayName: "test/pilot",
                canonicalKey: "github.com/test/pilot",
              },
            },
          ],
        }),
      );
      return;
    }
    if (req.url.startsWith("/api/orchestration/threads/")) {
      res.end(JSON.stringify({ projection: { thread: { projectId: "p" } } }));
      return;
    }
    res.writeHead(200, {
      "content-security-policy": "frame-ancestors 'none'",
      "x-frame-options": "DENY",
      "content-type": "text/html",
    });
    res.end("workspace");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = "http://127.0.0.1:" + port,
    dir = await mkdtemp(path.join(os.tmpdir(), "t3shepherd-test-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      T3_URL: "http://127.0.0.1:" + upstream.address().port,
      PORT: String(port),
      DESK_DATA: dir,
    },
    stdio: "ignore",
  });
  try {
    const ready = Date.now() + 10000;
    while (Date.now() < ready) {
      try {
        if ((await fetch(origin + "/desk/")).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 40));
    }
    for (const [route, policy] of [
      ["/", "frame-ancestors 'self'"],
      ["/" + envId + "/thread-1", "frame-ancestors 'self'"],
      ["/oauth/authorize", "frame-ancestors 'none'"],
    ]) {
      const res = await fetch(origin + route);
      assert.equal(res.headers.get("content-security-policy"), policy);
    }
    assert.equal((await fetch(origin + "/desk/api/status")).status, 401);
    assert.equal(
      (
        await fetch(origin + "/desk/api/status", {
          headers: { cookie: "reader" },
        })
      ).status,
      403,
    );
    async function bind(role, thread, from = origin) {
      return fetch(origin + "/desk/api/role", {
        method: "POST",
        headers: {
          cookie: "paired",
          "content-type": "application/json",
          origin: from,
        },
        body: JSON.stringify({ role, thread, project: "p" }),
      });
    }
    assert.equal(
      (await bind("Coordinator", "original", "http://other.invalid")).status,
      403,
    );
    assert.equal((await bind("Coordinator", "original")).status, 200);
    assert.equal((await bind("Reviewer 1", "original")).status, 409);
    assert.equal((await bind("coordinator", "replacement")).status, 200);
    const state = await (
      await fetch(origin + "/desk/api/status", {
        headers: { cookie: "paired" },
      })
    ).json();
    assert.deepEqual(state.roles, [
      { role: "coordinator", project: "p", thread: "replacement" },
    ]);
    assert.equal(
      (
        await fetch(origin + "/desk/api/bootstrap", {
          headers: { cookie: "paired" },
        })
      ).status,
      200,
    );
    // Per-request approvals: the same owner-session/origin/JSON gate as every
    // other desk write, no session-wide vocabulary, and one audit row per attempt.
    const approval = (fields, headers = {}) =>
      fetch(origin + "/desk/api/approval", {
        method: "POST",
        headers: { cookie: "paired", "content-type": "application/json", ...headers },
        body: JSON.stringify(fields),
      });
    assert.equal(
      (await approval({ threadId: "original", requestId: "r1", decision: "accept" })).status,
      403,
      "no Origin: refused before any dispatch",
    );
    assert.equal(
      (
        await approval(
          { threadId: "original", requestId: "r1", decision: "accept" },
          { origin: "http://other.invalid" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(origin + "/desk/api/approval", {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({ threadId: "original", requestId: "r1", decision: "accept" }),
        })
      ).status,
      401,
      "pairing is required",
    );
    const wide = await approval(
      { threadId: "original", requestId: "r1", decision: "acceptForSession" },
      { origin },
    );
    assert.equal(wide.status, 400);
    assert.equal((await wide.json()).outcome, "refused");
    const store = new DatabaseSync(path.join(dir, "roles.db"), { readOnly: true });
    const audit = store
      .prepare("SELECT actor,source,project,thread,request,decision,outcome FROM approvals ORDER BY id DESC LIMIT 1")
      .get();
    store.close();
    assert.deepEqual({ ...audit }, {
      actor: "owner-desk-session",
      source: "desk-approval",
      project: null,
      thread: "original",
      request: "r1",
      decision: "acceptForSession",
      outcome: "refused",
    });
    // The one explicit re-projection is a write, so it carries the same gate as
    // every other desk write: same origin and JSON, not a bare navigation.
    const refreshBootstrap = (headers = {}) =>
      fetch(origin + "/desk/api/bootstrap", {
        method: "POST",
        headers: { cookie: "paired", "content-type": "application/json", ...headers },
        body: JSON.stringify({ refresh: true }),
      });
    assert.equal((await refreshBootstrap()).status, 403);
    assert.equal((await refreshBootstrap({ origin: "http://other.invalid" })).status, 403);
    assert.equal((await refreshBootstrap({ "content-type": "text/plain" })).status, 403);
    // The accepted shape: a 200 with the flag and the timestamp fields, and never
    // the settings map. The fixture T3 has no WS settings channel, so the read
    // itself can only fail here - the success path needs a live check.
    const acceptedResponse = await refreshBootstrap({ origin });
    assert.equal(acceptedResponse.status, 200);
    const accepted = await acceptedResponse.json();
    assert.equal(accepted.refreshed, true);
    assert.ok(
      accepted.identitiesCheckedAt === null ||
        typeof accepted.identitiesCheckedAt === "string",
      "the timestamp is a string or null, never the settings map",
    );
    assert.ok(
      accepted.identitiesError === null || typeof accepted.identitiesError === "string",
    );
    const acceptedBody = JSON.stringify(accepted);
    assert.ok(!acceptedBody.includes("providerInstances"));
    assert.ok(!acceptedBody.includes("binaryPath"));
    async function decision(operation, fields) {
      return fetch(origin + "/desk/api/decision/" + operation, {
        method: "POST",
        headers: {
          cookie: "paired",
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          issue: "https://github.com/test/pilot/issues/1",
          ...fields,
        }),
      });
    }
    const contenders = await Promise.all(
      ["first", "second"].map((answer) => decision("claim", { answer })),
    );
    assert.deepEqual(contenders.map((r) => r.status).sort(), [200, 409]);
    const index = contenders.findIndex((r) => r.ok);
    const { lease } = await contenders[index].json();
    const answer = ["first", "second"][index];
    assert.deepEqual(await (await decision("read", {})).json(), { answer });
    assert.equal((await decision("claim", { answer })).status, 409);
    await decision("release", { lease });
    assert.equal(
      (await decision("claim", { answer: "different" })).status,
      409,
    );
    assert.equal((await decision("claim", { answer })).status, 200);
    const queries = [
      "p",
      "Pilot",
      "test/pilot",
      "github.com/test/pilot",
      "another",
    ].map((project, id) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "team_directory",
          arguments: { project, role: "Coordinator" },
        },
      }),
    );
    const lookup = spawnSync(process.execPath, ["scripts/team-mcp.mjs"], {
      encoding: "utf8",
      env: { ...process.env, DESK_DATA: dir },
      input: queries.join("\n") + "\n",
    });
    assert.equal(lookup.status, 0, lookup.stderr);
    const results = lookup.stdout
      .trim()
      .split("\n")
      .map((line) =>
        JSON.parse(JSON.parse(line).result.content[0].text).map(
          (r) => r.thread,
        ),
      );
    assert.deepEqual(results, [
      ["replacement"],
      ["replacement"],
      ["replacement"],
      ["replacement"],
      [],
    ]);
  } finally {
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});
