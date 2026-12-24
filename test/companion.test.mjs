import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { requestsFor } from "../public/t3.js";
import { approvalRequestIdLimit, approvalSnapshot, matchApproval } from "../public/native-approval.js";
import { longApprovalId } from "./fixtures/long-approval-id.mjs";
import { APPROVAL_SCHEMA } from "../approvals.mjs";

test("server recovers an old interrupted evidence backfill once and preserves later clears", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "desk-migration-"));
  const database = path.join(dir, "roles.db");
  const original = new DatabaseSync(database);
  original.exec(`CREATE TABLE decisions(issue TEXT PRIMARY KEY, answer TEXT NOT NULL, lease TEXT, deadline INTEGER,
    content TEXT, delivery_started INTEGER NOT NULL DEFAULT 0, marker_seen INTEGER NOT NULL DEFAULT 0,
    claim_version INTEGER NOT NULL DEFAULT 0);
    INSERT INTO decisions VALUES('old-crash','old',NULL,NULL,'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',0,0,4);
    INSERT INTO decisions VALUES('later-clear','old',NULL,NULL,'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',0,0,4);`);
  original.close();
  // cb9d037 performed these same two statements as separate autocommits.
  // Kill the old process after its first statement, before its backfill.
  const old = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('ALTER TABLE decisions ADD COLUMN evidence_pending INTEGER NOT NULL DEFAULT 0');
    process.kill(process.pid, 'SIGKILL');
    db.exec('UPDATE decisions SET evidence_pending=1');
  `, database]);
  assert.equal(old.signal, "SIGKILL");
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/api/auth/session" ? { authenticated: true, permissions: ["access:write"] } : { environmentId: "fixture" }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  try {
    for (let restart = 0; restart < 2; restart++) {
      const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port),
        DESK_DATA: dir, T3_URL: `http://127.0.0.1:${upstream.address().port}` }, stdio: "ignore" });
      try {
        let ready = false;
        for (let n = 0; n < 100 && !ready; n++) {
          try { ready = (await fetch(origin + "/desk/")).ok; } catch {}
          if (!ready) await new Promise((resolve) => setTimeout(resolve, 40));
        }
        assert.ok(ready, "desk must start");
        const request = (operation, fields) => fetch(origin + "/desk/api/decision/" + operation, {
          method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" },
          body: JSON.stringify({ ...fields, expectedEnvironmentId: "fixture" }),
        });
        assert.deepEqual(await (await request("read", { issue: "old-crash" })).json(),
          { answer: null, legacyUnassigned: true });
        const migrated = new DatabaseSync(database, { readOnly: true });
        try {
          assert.equal(migrated.prepare("SELECT evidence_pending FROM decisions WHERE issue=?").get("old-crash").evidence_pending, 1);
          assert.equal(migrated.prepare("SELECT evidence_pending FROM decisions WHERE issue=?").get("later-clear").evidence_pending,
            restart === 0 ? 1 : 0);
        } finally { migrated.close(); }
        assert.equal((await request("claim", { issue: "old-crash", answer: "new", markerObserved: false,
          content: "sha256:" + "b".repeat(64) })).status, 409);
        if (restart === 0) {
          const db = new DatabaseSync(database);
          db.prepare("UPDATE decisions SET evidence_pending=0 WHERE issue=?").run("later-clear");
          db.close();
        }
      } finally {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
    }
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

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
  let envId = "pilot-environment";
  let workspaceRoot = "/nonexistent-project-a";
  let switchDuringShell = false, foreignTicket = false;
  let projectArchived = false, duplicateProject = false, duplicateThread = false, wrongDetailId = false;
  let descriptorGate = null, shellReads = 0;
  let delayedRoleLookup = null, approvalGate = null, activityFixture = false, homeFixture = false;
  const threadGates = new Map();
  const createdAt = "2026-11-21T12:00:00.000Z";
  const request = { id: "r1", kind: "command", nodeId: "n1", status: "pending", createdAt,
    responseCapability: { type: "live", providerSessionId: "owner-fixture-session" } };
  const card = { id: "approval-1", threadId: "original", requestId: request.id, requestKind: request.kind,
    nodeId: request.nodeId, type: "approval_request", status: "waiting", updatedAt: createdAt, title: "Fixture command" };
  const ownerFrames = [];
  const ownerProjection = (id) => ({ thread: { id, projectId: (activityFixture && ["approver", "vp"].includes(id)) || id === "h1" ? "home" : "p" }, runtimeRequests: [request], turnItems: [card] });
  const playRequests = [];
  const upstream = http.createServer((req, res) => {
    if (req.url === "/fixture-play?keep=1") {
      playRequests.push({ method: req.method, cookie: req.headers.cookie, auth: req.headers.authorization });
      res.writeHead(204);
      return res.end();
    }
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
      if (descriptorGate) {
        const gate = descriptorGate;
        descriptorGate = null;
        gate.started.resolve();
        gate.release.promise.then(() => res.end(JSON.stringify({ environmentId: envId })));
        return;
      }
      res.end(JSON.stringify({ environmentId: envId }));
      return;
    }
    if (req.url === "/api/auth/websocket-ticket/rpc") {
      if (req.headers.cookie !== "paired") { res.writeHead(401); return res.end(); }
      res.end(JSON.stringify({ ticket: foreignTicket ? "other-environment" : envId }));
      return;
    }
    if (req.url === "/api/orchestration/shell") {
      shellReads++;
      const shell = JSON.stringify({
          projects: [
            {
              id: "p",
              title: "Pilot",
              archivedAt: projectArchived ? "2026-01-01T00:00:00Z" : null,
              workspaceRoot,
              repositoryIdentity: {
                displayName: "test/pilot",
                canonicalKey: "github.com/test/pilot",
              },
            },
            ...(activityFixture || homeFixture ? [{ id: "home", title: "Home" }] : []),
            ...(duplicateProject ? [{ id: "p", title: "Archived duplicate", archivedAt: "2026-01-01T00:00:00Z" }] : []),
          ],
          threads: [...["original", "replacement", "rival", "late", "t1", "t2", "t3"].map((id) => ({ id, projectId: "p", providerInstanceId: "shared" })),
            ...(homeFixture ? [{ id: "h1", projectId: "home", providerInstanceId: "shared" }] : []),
            ...(activityFixture ? ["approver", "vp"].map(id => ({ id, projectId: "home", providerInstanceId: "shared" })) : []),
            ...(duplicateThread ? [{ id: "late", projectId: "other", providerInstanceId: "shared", archivedAt: "2026-01-01T00:00:00Z" }] : [])],
        });
      if (switchDuringShell) {
        switchDuringShell = false;
        setTimeout(() => { envId = "other-environment"; res.end(shell); }, 30);
      } else res.end(shell);
      return;
    }
    if (req.url.startsWith("/api/orchestration/threads/")) {
      const requested = decodeURIComponent(req.url.split("/").at(-1));
      const reply = () => res.end(JSON.stringify({ projection: ownerProjection(wrongDetailId ? "different" : requested) }));
      const gate = threadGates.get(requested);
      if (gate) {
        threadGates.delete(requested);
        gate.started.resolve();
        gate.release.promise.then(reply);
      } else if (req.url.endsWith("/late") && delayedRoleLookup) {
        delayedRoleLookup.started.resolve();
        delayedRoleLookup.release.promise.then(reply);
      } else if (approvalGate?.stage === "projection") {
        approvalGate.started.resolve();
        approvalGate.release.promise.then(reply);
      } else reply();
      return;
    }
    if (req.url === "/fixture/decision") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        ownerFrames.push(JSON.parse(body));
        const reply = () => res.end(JSON.stringify({ sequence: 17 }));
        if (approvalGate?.stage === "decision") {
          approvalGate.started.resolve();
          approvalGate.release.promise.then(reply);
        } else reply();
      });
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
  const prior = new DatabaseSync(path.join(dir, "roles.db"));
  prior.exec("CREATE TABLE bindings(id INTEGER PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, thread TEXT NOT NULL, since TEXT DEFAULT CURRENT_TIMESTAMP, until TEXT)");
  prior.prepare("INSERT INTO bindings(project,role,thread) VALUES(?,?,?)").run("p", "Legacy", "legacy-thread");
  prior.exec("CREATE TABLE decisions(issue TEXT PRIMARY KEY, answer TEXT NOT NULL, lease TEXT, deadline INTEGER, content TEXT, delivery_started INTEGER NOT NULL DEFAULT 0)");
  prior.prepare("INSERT INTO decisions(issue,answer,content,delivery_started) VALUES(?,?,?,?)").run("legacy-issue", "legacy answer", JSON.stringify(["previous title", "previous body"]), 1);
  prior.prepare("INSERT INTO decisions(issue,answer,content,delivery_started) VALUES(?,?,?,?)").run("legacy-unstarted", "legacy answer", JSON.stringify(["previous title", "previous body"]), 0);
  prior.exec(APPROVAL_SCHEMA.replace(/^  (?:environment_id|environment_verified|send_attempted).*\n/gm, ""));
  const legacyAudit = prior.prepare(`INSERT INTO approvals(decided_at,actor,source,project,thread,request,decision,outcome,attempt,detail)
    VALUES('old','owner-desk-session','desk-approval','p','original',?,?,?,?,?)`);
  for (const decision of ["accept", "decline"]) {
    const id = `legacy-${decision}`;
    legacyAudit.run(id, decision, "dispatching", id, null);
    legacyAudit.run(id, decision, "failed", id, "T3 is unavailable for approvals.");
  }
  prior.close();
  const mockSocket = "data:text/javascript;base64," + Buffer.from(`
    globalThis.WebSocket = class {
      constructor(url) {
        this.base = "http://" + url.host;
        this.environmentId = url.searchParams.get("wsTicket");
        queueMicrotask(() => this.onopen?.());
      }
      async send(raw) {
        const frame = JSON.parse(raw);
        if (frame._tag !== "Request") return; // Ack and Pong frames carry no reply.
        const { tag, id, payload } = frame;
        let reply;
        if (tag === "server.getConfig") {
          reply = { _tag: "Exit", requestId: id, exit: {
            _tag: "Success", value: { environment: { environmentId: this.environmentId }, settings: {} },
          } };
        } else if (tag === "orchestration.getThreadProjection") {
          const { projection } = await fetch(this.base + "/api/orchestration/threads/" + encodeURIComponent(payload.threadId)).then(res => res.json());
          reply = { _tag: "Exit", requestId: id, exit: { _tag: "Success", value: projection } };
        } else if (tag === "orchestration.subscribeShell") {
          const snapshot = await fetch(this.base + "/api/orchestration/shell").then(res => res.json());
          reply = { _tag: "Chunk", requestId: id, values: [{ kind: "snapshot", snapshot }] };
        } else if (tag === "orchestration.dispatchCommand") {
          const value = await fetch(this.base + "/fixture/decision", {
            method: "POST", body: JSON.stringify(payload),
          }).then(res => res.json());
          reply = { _tag: "Exit", requestId: id, exit: { _tag: "Success", value } };
        } else {
          throw new Error("Unexpected desk fixture command " + tag);
        }
        this.onmessage?.({ data: JSON.stringify(reply) });
      }
      close() {}
    };
  `).toString("base64");
  const playUrl = "http://127.0.0.1:" + upstream.address().port + "/fixture-play?keep=1";
  const startDesk = () => spawn(process.execPath, ["--import", mockSocket, "server.mjs"], {
    env: {
      ...process.env,
      T3_URL: "http://127.0.0.1:" + upstream.address().port,
      PORT: String(port),
      DESK_DATA: dir,
      OPENCODE_GO_API_KEY: "",
      OPENCODE_GO_API_KEY_FILE: path.join(dir, "missing-go-key"),
      DESK_CODEX_CREDITS_T3_DATA: "",
      DESK_CODEX_CREDITS_HOME: "",
      DESK_PLAY_URL: playUrl,
    },
    stdio: "ignore",
  });
  async function waitForDesk() {
    const ready = Date.now() + 10000;
    while (Date.now() < ready) {
      try {
        if ((await fetch(origin + "/desk/")).ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.fail("fixture desk did not start");
  }
  let child = startDesk();
  try {
    await waitForDesk();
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
    const diskStatus = origin + "/desk/api/status?panel=project-disk";
    assert.equal((await fetch(diskStatus)).status, 401);
    assert.equal((await fetch(diskStatus, { headers: { cookie: "reader" } })).status, 403);
    const diskRoot = await mkdtemp(path.join(dir, "project-disk-"));
    await writeFile(path.join(diskRoot, "data"), Buffer.alloc(8192, 42));
    const priorRoot = workspaceRoot;
    workspaceRoot = diskRoot;
    try {
      assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 200);
      const readsBeforeDisk = shellReads;
      let measured;
      for (let tries = 0; tries < 30; tries++) {
        const response = await fetch(diskStatus, { headers: { cookie: "paired" } });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const sample = await response.json();
        assert.equal(sample.environmentId, envId);
        measured = sample.workspaceUsage[diskRoot];
        if (!measured?.pending) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(measured?.bytes >= 8192, "reads the completed allocation for a verified workspace");
      assert.equal(shellReads, readsBeforeDisk, "project disk polling does not open a new shell");
      const priorEnv = envId;
      envId = "other-environment";
      const other = await fetch(diskStatus, { headers: { cookie: "paired" } }).then(res => res.json());
      envId = priorEnv;
      assert.deepEqual(other.workspaceUsage, {}, "an equal-path cache never crosses the T3 environment boundary");
    } finally { workspaceRoot = priorRoot; }
    async function bind(role, thread, from = origin, ifVacant, expectedEnvironmentId = envId) {
      return fetch(origin + "/desk/api/role", {
        method: "POST",
        headers: {
          cookie: "paired",
          "content-type": "application/json",
          origin: from,
        },
        body: JSON.stringify({ role, thread, project: "p", expectedEnvironmentId, ...(ifVacant === undefined ? {} : { ifVacant }) }),
      });
    }
    const usageUrl = origin + "/desk/api/opencode-go-usage";
    assert.equal((await fetch(usageUrl)).status, 401);
    assert.equal((await fetch(usageUrl, { headers: { cookie: "reader" } })).status, 403);
    const usageResponse = await fetch(usageUrl, { headers: { cookie: "paired" } });
    assert.equal(usageResponse.status, 200);
    assert.equal(usageResponse.headers.get("cache-control"), "no-store");
    assert.deepEqual(await usageResponse.json(), {
      environmentId: envId,
      usage: { unavailable: "Could not read the configured OpenCode Go key." },
    });
    const balanceUrl = origin + "/desk/api/codex-credit-balance";
    assert.equal((await fetch(balanceUrl)).status, 401);
    assert.equal((await fetch(balanceUrl, { headers: { cookie: "reader" } })).status, 403);
    const balance = await fetch(balanceUrl, { headers: { cookie: "paired" } });
    assert.equal(balance.status, 200);
    assert.equal(balance.headers.get("cache-control"), "no-store");
    assert.deepEqual(await balance.json(), { environmentId: envId, usage: { state: "not-configured" } });
    assert.equal(
      (await bind("Coordinator", "original", "http://other.invalid")).status,
      403,
    );
    assert.equal((await bind("Coordinator", "original")).status, 200);
    const aRoles = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.deepEqual(aRoles.roles, [{ project: "p", role: "Coordinator", thread: "original" }]);
    envId = "other-environment";
    assert.deepEqual((await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json()).roles, []);
    assert.deepEqual(await (await bind("Coordinator", "rival", origin, true)).json(), { saved: true });
    assert.deepEqual(await (await bind("Coordinator", "original", origin, true)).json(), { saved: false });
    envId = "pilot-environment";
    assert.deepEqual((await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json()).roles, [{ project: "p", role: "Coordinator", thread: "original" }]);
    wrongDetailId = true; assert.equal((await bind("Writer", "late", origin, true)).status, 400); wrongDetailId = false;
    assert.equal((await bind("Writer", "late", origin, true, "other-environment")).status, 409);
    assert.equal((await bind("Writer", "late", origin, true, "")).status, 400);
    envId = undefined;
    assert.equal((await bind("Writer", "late", origin, true, "pilot-environment")).status, 503);
    envId = "pilot-environment";
    assert.equal((await bind("Reviewer 1", "original")).status, 409);
    assert.equal((await bind("coordinator", "replacement")).status, 200);
    const skipped = await bind("Coordinator", "original", origin, true);
    assert.equal(skipped.status, 200);
    assert.deepEqual(await skipped.json(), { saved: false });
    const state = await (
      await fetch(origin + "/desk/api/status", {
        headers: { cookie: "paired" },
      })
    ).json();
    assert.deepEqual(state.roles, [
      { role: "coordinator", project: "p", thread: "replacement" },
    ]);
    assert.equal(state.play, playUrl);
    const headRequest = { method: "HEAD", cookie: undefined, auth: undefined };
    assert.deepEqual(playRequests, [headRequest]);
    const refreshPlay = (from) => fetch(origin + "/desk/api/play/refresh", {
      method: "POST",
      headers: { cookie: "paired", origin: from, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal((await refreshPlay("http://other.invalid")).status, 403);
    assert.deepEqual(playRequests, [headRequest]);
    const { checkedAt, ...refreshedPlay } = await (await refreshPlay(origin)).json();
    assert.deepEqual(refreshedPlay, { play: playUrl, playReason: null });
    assert.ok(Number.isFinite(Date.parse(checkedAt)));
    assert.deepEqual(playRequests, [headRequest, headRequest]);
    const inserted = await bind("Reviewer 1", "original", origin, true);
    assert.equal(inserted.status, 200);
    assert.deepEqual(await inserted.json(), { saved: true });
    delayedRoleLookup = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const delayed = bind("Researcher", "late", origin, true);
    await delayedRoleLookup.started.promise;
    assert.equal((await bind("researcher", "rival")).status, 200);
    delayedRoleLookup.release.resolve();
    assert.deepEqual(await (await delayed).json(), { saved: false });
    const afterRace = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.deepEqual(afterRace.roles.find((r) => r.role.toLowerCase() === "researcher"), { role: "researcher", project: "p", thread: "rival" });
    // #582: overlapping assignments resolve to the latest request even when their shell reads finish in reverse order.
    const hold = (thread) => { const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() }; threadGates.set(thread, gate); return gate; };
    const bindIn = (project, role, thread) => fetch(origin + "/desk/api/role", { method: "POST",
      headers: { cookie: "paired", "content-type": "application/json", origin },
      body: JSON.stringify({ role, thread, project, expectedEnvironmentId: envId }) });
    const boundTo = async (project, role) => (await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json())
      .roles.filter((entry) => entry.project === project && entry.role.toLowerCase() === role.toLowerCase()).map((entry) => entry.thread);
    homeFixture = true;
    {
      const first = hold("t1"), second = hold("t2");
      const older = bindIn("p", "Tester", "t1");
      await first.started.promise;
      const newer = bindIn("p", "Tester", "t2");
      await second.started.promise;
      second.release.resolve();
      assert.equal((await newer).status, 200);
      first.release.resolve();
      assert.equal((await older).status, 409, "the older response finishing last is rejected");
      assert.deepEqual(await boundTo("p", "Tester"), ["t2"], "reversed completion keeps the latest choice");
      // Different project, same role name, overlapping and reversed: each project keeps its own latest choice.
      const pOld = hold("t1"), hOnly = hold("h1");
      const pFirst = bindIn("p", "Scout", "t1");
      await pOld.started.promise;
      const homeBind = bindIn("home", "Scout", "h1");
      await hOnly.started.promise;
      const pNewer = hold("t3");
      const pSecond = bindIn("p", "Scout", "t3");
      await pNewer.started.promise;
      hOnly.release.resolve(); pNewer.release.resolve();
      assert.equal((await homeBind).status, 200);
      assert.equal((await pSecond).status, 200);
      pOld.release.resolve();
      assert.equal((await pFirst).status, 409);
      assert.deepEqual([await boundTo("p", "Scout"), await boundTo("home", "Scout")], [["t3"], ["h1"]], "projects stay independent");
      // The same thread repeated while its first read is still pending commits once and stays bound.
      const again = hold("t2");
      const repeatFirst = bindIn("p", "Tester", "t2");
      await again.started.promise;
      assert.equal((await bindIn("p", "Tester", "t2")).status, 200);
      again.release.resolve();
      assert.equal((await repeatFirst).status, 409);
      assert.deepEqual(await boundTo("p", "Tester"), ["t2"]);
      // A failed newer choice leaves the older one standing and the user can retry.
      const slow = hold("t1");
      const stale = bindIn("p", "Tester", "t1");
      await slow.started.promise;
      assert.equal((await bindIn("p", "Tester", "missing-thread")).status, 400);
      slow.release.resolve();
      assert.equal((await stale).status, 200);
      assert.equal((await bindIn("p", "Tester", "t3")).status, 409, "t3 already fills Scout");
      assert.equal((await bindIn("p", "Tester", "t2")).status, 200, "retry after the error succeeds");
      assert.deepEqual(await boundTo("p", "Tester"), ["t2"]);
    }
    homeFixture = false;
    { const cleanup = new DatabaseSync(path.join(dir, "roles.db")); cleanup.exec("DELETE FROM bindings WHERE role IN ('Tester','Scout')"); cleanup.close(); }
    delayedRoleLookup = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const archivedRace = bind("Writer", "late", origin, true);
    await delayedRoleLookup.started.promise;
    projectArchived = true;
    const archivedSnapshot = await (await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).json();
    assert.ok(archivedSnapshot.shell.projects[0].archivedAt);
    assert.ok(Array.isArray(archivedSnapshot.desk.roleHistory), "the owner bootstrap carries the replaced-binding history the Questions audit reads");
    assert.ok(archivedSnapshot.desk.roleHistory.every((entry) => Object.keys(entry).sort().join() === "project,role,since,thread,until"));
    delayedRoleLookup.release.resolve();
    assert.equal((await archivedRace).status, 400);
    projectArchived = false; delayedRoleLookup = null;
    duplicateProject = true; assert.equal((await bind("Writer", "late", origin, true)).status, 400); duplicateProject = false;
    duplicateThread = true; assert.equal((await bind("Writer", "late", origin, true)).status, 400); duplicateThread = false;
    const afterArchive = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.equal(afterArchive.roles.some((entry) => entry.role.toLowerCase() === "writer"), false);
    assert.equal(
      (
        await fetch(origin + "/desk/api/bootstrap", {
          headers: { cookie: "paired" },
        })
      ).status,
      200,
    );
    // A pending first descriptor must prevent the shell read from starting.
    // Switch upstream while it is held, then verify the response is B/B.
    const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    descriptorGate = gate;
    const previousShellReads = shellReads;
    const pendingBootstrap = fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
    try {
      await gate.started.promise;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(shellReads, previousShellReads, "shell must wait for the first descriptor");
      envId = "other-environment";
      workspaceRoot = "/nonexistent-project-b";
    } finally {
      gate.release.resolve();
    }
    const ordered = await pendingBootstrap;
    assert.equal(ordered.status, 200);
    const orderedBody = await ordered.json();
    assert.equal(orderedBody.env.environmentId, "other-environment");
    assert.equal(orderedBody.shell.projects[0].workspaceRoot, "/nonexistent-project-b");
    envId = "pilot-environment";
    workspaceRoot = "/nonexistent-project-a";
    foreignTicket = true;
    const beforeForeignTicket = shellReads;
    const wrongUpstream = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
    assert.equal(wrongUpstream.status, 503);
    assert.match((await wrongUpstream.json()).error, /environment changed/i);
    assert.equal(shellReads, beforeForeignTicket, "A metadata cannot be populated from an intervening B socket");
    foreignTicket = false;
    switchDuringShell = true;
    assert.equal((await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).status, 503);
    envId = "pilot-environment";
    const beforeSwitch = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.ok(Object.hasOwn(beforeSwitch.workspaceUsage, "/nonexistent-project-a"));
    envId = "other-environment";
    workspaceRoot = "/nonexistent-project-b";
    const afterSwitch = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.ok(Object.hasOwn(afterSwitch.workspaceUsage, "/nonexistent-project-b"));
    assert.equal(Object.hasOwn(afterSwitch.workspaceUsage, "/nonexistent-project-a"), false);
    envId = "pilot-environment";
    workspaceRoot = "/nonexistent-project-a";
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
    const shellReadsBeforeForeignApproval = shellReads;
    for (const decision of ["accept", "decline"]) {
      const wrong = await approval(
        { threadId: "original", requestId: "r1", decision, expectedEnvironmentId: "other-environment", expectedProjectId: "p", reviewedCard: "a".repeat(64) },
        { origin },
      );
      assert.equal(wrong.status, 502);
      assert.match((await wrong.json()).error, /environment changed/i);
    }
    assert.equal(shellReads, shellReadsBeforeForeignApproval, "foreign owner decisions never reach the shell or dispatch");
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
    // T3 records one decision per request, so each decision reviews its own request.
    for (const decision of ["accept", "decline"]) {
      const reply = await approval(reviewApproval(`r1-${decision}`, decision), { origin });
      assert.equal(reply.status, 200, JSON.stringify(await reply.clone().json()));
      const result = await reply.json();
      assert.equal(result.sequence, 17);
      const disk = new DatabaseSync(path.join(dir, "roles.db"), { readOnly: true });
      try {
        const row = disk.prepare("SELECT environment_id,environment_verified,send_attempted,attempt FROM approvals WHERE id=?")
          .get(result.auditId);
        assert.deepEqual(Object.values(row), [envId, 1, 1, ownerFrames.at(-1).commandId]);
      } finally { disk.close(); }
    }
    assert.deepEqual(ownerFrames.map(frame => frame.decision), ["accept", "decline"]);
    function reviewApproval(requestId, decision) {
      request.id = card.requestId = requestId;
      const reviewedCard = createHash("sha256").update(approvalSnapshot(matchApproval(ownerProjection("original"), {
        projectId: "p", threadId: "original", requestId,
      }))).digest("hex");
      return { threadId: "original", requestId, decision,
        expectedEnvironmentId: envId, expectedProjectId: "p", reviewedCard };
    }
    for (const decision of ["accept", "decline"]) {
      const retry = await approval(reviewApproval(`legacy-${decision}`, decision), { origin });
      assert.equal(retry.status, 400);
      assert.match((await retry.json()).error, /prior decision may have been sent/);
    }
    assert.equal(ownerFrames.length, 2, "legacy unknown failures cannot send a fresh decision");
    for (const stage of ["projection", "decision"]) {
      for (const decision of ["accept", "decline"]) {
        const requestId = `crash-${stage}-${decision}`;
        const fields = reviewApproval(requestId, decision);
        const gate = { stage, started: Promise.withResolvers(), release: Promise.withResolvers() };
        approvalGate = gate;
        const before = ownerFrames.length;
        const interrupted = approval(fields, { origin }).then(response => response.status, error => error);
        try {
          await Promise.race([gate.started.promise, interrupted.then(result => {
            assert.fail(`approval finished before the ${stage} gate: ${result}`);
          })]);
          const stopped = once(child, "exit");
          child.kill("SIGKILL");
          assert.deepEqual(await stopped, [null, "SIGKILL"]);
          assert.ok(await interrupted instanceof Error);
        } finally {
          approvalGate = null;
          gate.release.resolve();
        }
        const sent = stage === "decision";
        assert.equal(ownerFrames.length, before + Number(sent));
        child = startDesk();
        await waitForDesk();
        const disk = new DatabaseSync(path.join(dir, "roles.db"), { readOnly: true });
        try {
          const rows = disk.prepare("SELECT outcome,send_attempted,environment_verified FROM approvals WHERE request=? ORDER BY id")
            .all(requestId).map(Object.values);
          assert.deepEqual(rows, sent
            ? [["dispatching", 0, 0], ["send-pending", 1, 1], ["dispatch-unknown", 1, 1]]
            : [["dispatching", 0, 0], ["failed", 0, 0]]);
        } finally { disk.close(); }
        const retry = await approval(fields, { origin });
        assert.equal(retry.status, sent ? 400 : 200);
        if (sent) assert.match((await retry.json()).error, /prior decision may have been sent/);
        assert.equal(ownerFrames.length, before + 1, "recovery never replays a possible send");
      }
    }
    const recoveredAudit = new DatabaseSync(path.join(dir, "roles.db"), { readOnly: true });
    try {
      for (const decision of ["accept", "decline"]) {
        const rows = recoveredAudit.prepare(`SELECT outcome,decided_at,send_attempted,environment_id,detail
          FROM approvals WHERE attempt=? ORDER BY id`).all(`legacy-${decision}`);
        assert.deepEqual(rows.map(row => [row.outcome, row.send_attempted, row.environment_id]),
          [["dispatching", null, null], ["failed", null, null], ["dispatch-unknown", null, null]]);
        assert.equal(rows[0].decided_at, "old");
        assert.equal(rows[1].decided_at, "old");
        assert.equal(rows[1].detail, "T3 is unavailable for approvals.");
      }
    } finally { recoveredAudit.close(); }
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
          expectedEnvironmentId: envId,
          ...(operation === "claim" ? { markerObserved: false } : {}), ...fields,
        }),
      });
    }
    const fingerprint = (title, body = "") => "sha256:" + createHash("sha256").update(JSON.stringify([title, body])).digest("hex");
    assert.deepEqual(await (await decision("read", { issue: "legacy-issue" })).json(), { answer: null, legacyUnassigned: true });
    assert.deepEqual(await (await decision("read", { issue: "legacy-unstarted" })).json(), { answer: null, legacyUnassigned: true });
    assert.equal((await decision("claim", { answer: "answer", content: "unbounded content" })).status, 400);
    const oldContent = fingerprint("old question"), newContent = fingerprint("x".repeat(20000)), newerContent = fingerprint("newer question");
    const sameIssue = "https://github.com/test/pilot/issues/77";
    const a = await (await decision("claim", { issue: sameIssue, answer: "only A", content: oldContent })).json();
    assert.ok(a.lease);
    envId = "other-environment";
    assert.equal((await decision("read", { issue: sameIssue, expectedEnvironmentId: "pilot-environment" })).status, 409);
    assert.equal((await (await decision("read", { issue: sameIssue })).json()).answer, null);
    assert.equal((await decision("start", { issue: sameIssue, lease: a.lease, content: oldContent })).status, 409);
    const b = await (await decision("claim", { issue: sameIssue, answer: "only B", content: oldContent })).json();
    assert.ok(b.lease);
    assert.equal((await (await decision("read", { issue: sameIssue })).json()).answer, "only B");
    assert.deepEqual(await (await decision("read", { issue: "legacy-issue" })).json(), { answer: null, legacyUnassigned: true });
    envId = "pilot-environment";
    assert.equal((await (await decision("read", { issue: sameIssue })).json()).answer, "only A");
    assert.equal((await decision("start", { issue: sameIssue, lease: a.lease, content: oldContent })).status, 200);
    const contenders = await Promise.all(
      ["first", "second"].map((answer) => decision("claim", { answer, content: oldContent })),
    );
    assert.deepEqual(contenders.map((r) => r.status).sort(), [200, 409]);
    const index = contenders.findIndex((r) => r.ok);
    const { lease } = await contenders[index].json();
    const answer = ["first", "second"][index];
    assert.deepEqual(await (await decision("read", {})).json(), { answer, content: oldContent, deliveryStarted: false, markerSeen: true });
    assert.equal((await decision("claim", { answer, content: oldContent })).status, 409);
    assert.equal((await decision("clear-uncertainty", { lease, content: oldContent })).status, 200);
    await decision("release", { lease });
    assert.equal(
      (await decision("claim", { answer: "different", content: oldContent })).status,
      409,
    );
    const replacement = await decision("claim", { answer: "new answer", content: newContent });
    assert.equal(replacement.status, 200);
    const replacementLease = (await replacement.json()).lease;
    assert.equal((await decision("start", { lease: replacementLease, content: oldContent })).status, 409);
    assert.equal((await decision("start", { lease: replacementLease, content: newContent })).status, 200);
    await decision("release", { lease: replacementLease });
    assert.equal((await decision("claim", { answer: "newer", content: newerContent })).status, 409);
    assert.equal((await decision("claim", { answer: "new answer", content: newContent })).status, 200);
    const uncertain = await (await decision("claim", { issue: "uncertain-change", answer: "yes", content: oldContent })).json();
    await decision("release", { issue: "uncertain-change", lease: uncertain.lease });
    assert.equal((await decision("claim", { issue: "uncertain-change", answer: "new", content: newContent })).status, 409);
    const firstObserved = await (await decision("claim", { issue: "marker-evidence", answer: "yes", content: oldContent, markerObserved: true })).json();
    assert.deepEqual({ priorStarted: firstObserved.priorStarted, previousVersion: firstObserved.previousVersion, claimVersion: firstObserved.claimVersion, markerSeen: firstObserved.markerSeen }, { priorStarted: false, previousVersion: 0, claimVersion: 1, markerSeen: true });
    await decision("release", { issue: "marker-evidence", lease: firstObserved.lease });
    assert.equal((await (await decision("read", { issue: "marker-evidence" })).json()).markerSeen, true);
    const staleFirst = await (await decision("claim", { issue: "stale-claim", answer: "yes", content: oldContent })).json();
    assert.equal((await decision("observe", { issue: "stale-claim", lease: "wrong", content: oldContent })).status, 409);
    assert.equal((await decision("observe", { issue: "stale-claim", lease: staleFirst.lease, content: oldContent })).status, 200);
    assert.equal((await (await decision("read", { issue: "stale-claim" })).json()).markerSeen, true);
    await decision("start", { issue: "stale-claim", lease: staleFirst.lease, content: oldContent });
    await decision("release", { issue: "stale-claim", lease: staleFirst.lease });
    const staleSecond = await (await decision("claim", { issue: "stale-claim", answer: "yes", content: oldContent })).json();
    assert.deepEqual({ priorStarted: staleSecond.priorStarted, previousVersion: staleSecond.previousVersion, claimVersion: staleSecond.claimVersion }, { priorStarted: true, previousVersion: 1, claimVersion: 2 });
    assert.equal((await decision("clear-uncertainty", { issue: "stale-claim", lease: staleSecond.lease, content: oldContent })).status, 409);
    const clearCase = await (await decision("claim", { issue: "clear-case", answer: "yes", content: oldContent })).json();
    assert.equal((await (await decision("read", { issue: "clear-case" })).json()).markerSeen, true);
    assert.equal((await decision("clear-uncertainty", { issue: "clear-case", lease: clearCase.lease, content: oldContent })).status, 200);
    assert.equal((await (await decision("read", { issue: "clear-case" })).json()).markerSeen, false);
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
    async function teamLookup(queryLines = queries) {
      const lookup = spawn(process.execPath, ["scripts/team-mcp.mjs"], { env: { ...process.env, DESK_DATA: dir, T3_URL: "http://127.0.0.1:" + upstream.address().port } });
      let stdout = "", stderr = "";
      lookup.stdout.on("data", (data) => { stdout += data; }); lookup.stderr.on("data", (data) => { stderr += data; });
      lookup.stdin.end(queryLines.join("\n") + "\n");
      const [exitCode] = await once(lookup, "close"); assert.equal(exitCode, 0, stderr);
      return stdout.trim().split("\n").map((line) => {
        const response = JSON.parse(line);
        assert.ok(response.result?.content, `team directory response in ${envId}: ${line}`);
        return JSON.parse(response.result.content[0].text).map((r) => r.thread);
      });
    }
    const results = await teamLookup();
    assert.deepEqual(results, [
      ["replacement"],
      ["replacement"],
      ["replacement"],
      ["replacement"],
      [],
    ]);
    envId = "other-environment";
    const otherResults = await teamLookup();
    assert.deepEqual(otherResults[0], ["rival"]);
    envId = "pilot-environment";
    activityFixture = true;
    request.id = card.requestId = longApprovalId();
    const post = (route, body, cookie = "paired") => fetch(origin + "/desk/api/" + route, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin },
      body: JSON.stringify(body),
    });
    const role = (name, thread, project, approvalAuthority) => post("role", {
      role: name, thread, project, expectedEnvironmentId: envId, approvalAuthority,
    });
    assert.equal((await role("VP", "vp", "home")).status, 200);
    assert.equal((await role("Approvals", "approver", "home")).status, 400);
    assert.equal((await role("Approvals", "vp", "home", true)).status, 409);
    assert.equal((await role("Approvals", "approver", "home", true)).status, 200);
    assert.equal((await role("Approvals", "late", "p", true)).status, 409);
    const registered = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.deepEqual(registered.roles.filter(row => row.project === "home"), [
      { project: "home", role: "Approvals", thread: "approver", approvalAuthority: 1 },
      { project: "home", role: "VP", thread: "vp" },
    ]);
    const approvalsLookup = [JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "team_directory", arguments: { project: "p", role: "approvals" } },
    })];
    assert.deepEqual(await teamLookup(approvalsLookup), [["approver"]]);
    const activity = { expectedEnvironmentId: envId, projectId: "p", threadId: "original", requestId: request.id,
      reviewedCard: createHash("sha256").update(approvalSnapshot(matchApproval(ownerProjection("original"), {
        projectId: "p", threadId: "original", requestId: request.id,
      }))).digest("hex"), approverThreadId: "approver" };
    const beforeActivity = ownerFrames.length;
    assert.equal((await post("approval/activity", activity, "reader")).status, 403);
    assert.equal((await post("approval/activity", { ...activity, approverThreadId: "vp" })).status, 409);
    assert.equal((await post("approval/activity", { ...activity, reviewedCard: "0".repeat(64) })).status, 409);
    assert.equal(ownerFrames.length, beforeActivity);
    for (let retry = 0; retry < 2; retry++) {
      const reply = await post("approval/activity", activity);
      assert.equal(reply.status, 200, JSON.stringify(await reply.clone().json()));
      assert.deepEqual(await reply.json(), { sequence: 17 });
    }
    const [first, second] = ownerFrames.slice(beforeActivity);
    assert.deepEqual(first, second, "same activity retry uses the same native command identity");
    assert.equal(first.type, "message.dispatch");
    assert.equal(first.threadId, "approver");
    assert.equal(JSON.parse(first.text.slice(first.text.indexOf("{"))).requestId, activity.requestId);
    assert.equal(first.decision, undefined);
    const boundary = String.fromCharCode(92).repeat(approvalRequestIdLimit);
    request.id = card.requestId = boundary;
    const boundaryInput = { ...activity, requestId: boundary,
      reviewedCard: createHash("sha256").update(approvalSnapshot(matchApproval(ownerProjection("original"), {
        projectId: "p", threadId: "original", requestId: boundary,
      }))).digest("hex") };
    const oversized = boundary + "x";
    assert.equal((await post("approval/activity", { ...boundaryInput, requestId: oversized })).status, 400);
    const ownerInput = { threadId: "original", requestId: boundary, expectedEnvironmentId: envId,
      expectedProjectId: "p", reviewedCard: boundaryInput.reviewedCard, decision: "decline" };
    assert.ok(Buffer.byteLength(JSON.stringify(ownerInput)) > 16_384);
    assert.equal((await post("approval", { ...ownerInput, requestId: oversized })).status, 400);
    assert.equal((await post("approval", { ...ownerInput, requestId: "x".repeat(32_768) })).status, 413);
    assert.equal(ownerFrames.length, beforeActivity + 2);
    assert.equal((await post("approval/activity", boundaryInput)).status, 200);
    assert.equal(JSON.parse(ownerFrames.at(-1).text.slice(ownerFrames.at(-1).text.indexOf("{"))).requestId, boundary);
    assert.equal((await post("approval", ownerInput)).status, 200);
    assert.equal(ownerFrames.at(-1).requestId, boundary);
    assert.equal(ownerFrames.at(-1).decision, "decline");
    envId = "other-environment";
    assert.deepEqual(await teamLookup(approvalsLookup), [[]]);
    assert.equal((await post("approval/activity", { ...activity, expectedEnvironmentId: envId })).status, 409);
    assert.equal(ownerFrames.length, beforeActivity + 4);
    envId = "pilot-environment";
    assert.equal((await post("role/revoke-approvals", { expectedEnvironmentId: envId, project: "home", thread: "vp" })).status, 409);
    assert.equal((await post("role/revoke-approvals", { expectedEnvironmentId: envId, project: "home", thread: "approver" })).status, 200);
    assert.equal((await post("approval/activity", activity)).status, 409);
    assert.deepEqual(await teamLookup(approvalsLookup), [[]]);
    const revoked = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.deepEqual(revoked.roles.filter(row => row.project === "home"), [{ project: "home", role: "VP", thread: "vp" }]);
    // A VP holding approval authority keeps its VP binding when the authority is revoked.
    const grant = new DatabaseSync(path.join(dir, "roles.db"));
    grant.prepare("UPDATE bindings SET approval_authority=1 WHERE project='home' AND thread='vp' AND until IS NULL").run();
    grant.close();
    assert.equal((await post("role/revoke-approvals", { expectedEnvironmentId: envId, project: "home", thread: "vp" })).status, 200);
    const vpKept = await (await fetch(origin + "/desk/api/status", { headers: { cookie: "paired" } })).json();
    assert.deepEqual(vpKept.roles.filter(row => row.project === "home"), [{ project: "home", role: "VP", thread: "vp" }]);
    const vpDisk = new DatabaseSync(path.join(dir, "roles.db"), { readOnly: true });
    assert.equal(vpDisk.prepare("SELECT approval_authority FROM bindings WHERE project='home' AND thread='vp' AND until IS NULL").get().approval_authority, 0);
    vpDisk.close();
    assert.equal((await post("role/revoke-approvals", { expectedEnvironmentId: envId, project: "home", thread: "vp" })).status, 409);


  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});
