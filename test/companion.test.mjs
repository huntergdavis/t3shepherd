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
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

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
  let backend = { id: envId, name: "Agent A" };
  let onTicket;
  let descriptorHook;
  let authGate;
  let documentGate;
  let partialWorkspace;
  let cancelledWorkspaceRequests = 0;
  let upstreamConnections = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url.startsWith("/" + envId + "/cancel-probe-")) cancelledWorkspaceRequests++;
    if (req.url === "/api/auth/session") {
      res.setHeader("Content-Type", "application/json");
      const paired = req.headers.cookie === "paired" || req.headers.cookie === "paired-slow";
      const answer = JSON.stringify({
          authenticated: paired || req.headers.cookie === "reader",
          permissions: paired ? ["access:write"] : [],
        });
      if (req.headers.cookie === "paired-slow" && authGate) {
        const gate = authGate; authGate = null;
        gate.started.resolve();
        gate.release.promise.then(() => res.end(answer));
      } else res.end(answer);
      return;
    }
    if (req.url === "/.well-known/t3/environment") {
      const captured = backend;
      if (captured.descriptorUnavailable) { res.writeHead(503); res.end(); return; }
      if (descriptorHook?.(captured, res)) return;
      if (captured.descriptorGate) {
        captured.descriptorStarted?.();
        captured.descriptorGate.then(() => res.end(JSON.stringify({ environmentId: captured.id })));
      } else res.end(JSON.stringify({ environmentId: captured.id }));
      return;
    }
    if (req.url === "/api/auth/websocket-ticket/rpc") {
      if (onTicket) { const switchBackend = onTicket; onTicket = null; switchBackend(); }
      res.end(JSON.stringify({ ticket: "fixture" }));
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
    if (partialWorkspace?.has(req.url)) {
      const slot = partialWorkspace.get(req.url);
      slot.response = res;
      res.on("close", () => slot.closed.resolve());
      res.writeHead(200, { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "content-type": "text/html" });
      res.flushHeaders();
      res.write("partial");
      slot.started.resolve();
      return;
    }
    if (documentGate && req.url === "/" + envId + "/thread-1") {
      const gate = documentGate; documentGate = null;
      gate.started.resolve();
      gate.release.promise.then(() => {
        res.writeHead(200, { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "content-type": "text/html" });
        res.end("workspace");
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
  upstream.on("connection", () => { upstreamConnections++; });
  installBoundWebSocket(upstream, () => ({
    environment: { environmentId: backend.noEnvironment ? undefined : backend.id, orchestrationProtocolVersion: 2, capabilities: {} },
    settings: Object.hasOwn(backend, "settingsOverride") ? backend.settingsOverride : { providerInstances: backend.instances ?? { shared: { driver: "pi", displayName: backend.name } } },
    shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot", marker: backend.id, repositoryIdentity: { displayName: "test/pilot", canonicalKey: "github.com/test/pilot" } }], threads: [{ id: "t", projectId: "p", providerInstanceId: Object.hasOwn(backend, "providerId") ? backend.providerId : "shared" }] },
    gate: backend.gate,
    onConfig: backend.onConfig,
  }));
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
    for (const mode of ["cancelled-valid", "cancelled-failure", "active-valid"]) {
      const cancelOld = mode !== "active-valid";
      const aSlot = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
      const bSlot = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
      partialWorkspace = new Map([["/" + envId + "/held-old", aSlot], ["/environment-B/held-new", bSlot]]);
      const oldDescriptor = { started: Promise.withResolvers(), release: Promise.withResolvers(), finished: Promise.withResolvers() };
      const newDescriptor = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      const counts = new Map();
      descriptorHook = (captured, res) => {
        const count = (counts.get(captured.id) || 0) + 1;
        counts.set(captured.id, count);
        if (count !== 2) return false;
        const gate = captured.id === envId ? oldDescriptor : newDescriptor;
        res.once("finish", () => gate.finished?.resolve());
        gate.started.resolve();
        gate.release.promise.then(() => {
          if (gate === oldDescriptor && mode === "cancelled-failure") res.writeHead(503);
          res.end(JSON.stringify({ environmentId: captured.id }));
        });
        return true;
      };
      backend = { id: envId, name: "Agent A" };
      const oldResponse = Promise.withResolvers();
      const oldRequest = http.get(origin + "/" + envId + "/held-old", oldResponse.resolve);
      oldRequest.on("error", (error) => { if (!cancelOld) oldResponse.reject(error); });
      await aSlot.started.promise;
      await oldDescriptor.started.promise;
      backend = { id: "environment-B", name: "Agent B" };
      const newResponse = fetch(origin + "/environment-B/held-new");
      await bSlot.started.promise;
      await newDescriptor.started.promise;
      if (cancelOld) {
        oldRequest.destroy();
        await aSlot.closed.promise; // observes cancellation at the upstream document socket
      } else aSlot.response.end("-done");
      oldDescriptor.release.resolve();
      await oldDescriptor.finished.promise;
      if (cancelOld) await new Promise((resolve) => setTimeout(resolve, 100));
      else {
        const response = await oldResponse.promise;
        assert.equal(response.headers["content-security-policy"], "frame-ancestors 'none'");
        response.resume();
      }
      bSlot.response.end("-done");
      newDescriptor.release.resolve();
      const response = await newResponse;
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-security-policy"), cancelOld ? "frame-ancestors 'self'" : "frame-ancestors 'none'");
      assert.equal(await response.text(), "partial-done");
      descriptorHook = null;
      partialWorkspace = null;
    }
    for (const succeeds of [true, false]) {
      const started = Promise.withResolvers(), release = Promise.withResolvers(), descriptorFinished = Promise.withResolvers();
      descriptorHook = (captured, res) => {
        res.setHeader("connection", "close");
        res.once("finish", descriptorFinished.resolve);
        started.resolve();
        release.promise.then(() => {
          if (!succeeds) res.writeHead(503);
          res.end(JSON.stringify({ environmentId: captured.id }));
        });
        return true;
      };
      const request = http.get(origin + "/" + envId + "/cancel-probe-" + succeeds);
      request.on("error", () => {});
      const closed = new Promise((resolve) => request.once("close", resolve));
      await started.promise;
      const connectionsBeforeRelease = upstreamConnections;
      request.destroy();
      await closed;
      // Let the accepted server socket observe the client's close before the
      // independent descriptor connection is released.
      await new Promise((resolve) => setTimeout(resolve, 50));
      descriptorHook = null;
      release.resolve();
      await descriptorFinished.promise;
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(upstreamConnections, connectionsBeforeRelease, "no new upstream TCP connection after cancellation");
      assert.equal(cancelledWorkspaceRequests, 0, "no upstream document request after client cancellation");
    }
    backend = { id: "desk.prod", name: "Dotted environment" };
    const dottedBootstrap = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
    assert.equal(dottedBootstrap.status, 200);
    assert.equal((await dottedBootstrap.json()).env.environmentId, "desk.prod");
    const dottedRoot = await fetch(origin + "/");
    assert.equal(dottedRoot.status, 200);
    assert.equal(dottedRoot.headers.get("content-security-policy"), "frame-ancestors 'self'");
    assert.equal(dottedRoot.headers.get("x-frame-options"), "SAMEORIGIN");
    const dottedPath = await fetch(origin + "/desk.prod/thread-1", { headers: { accept: "text/html" } });
    assert.equal(dottedPath.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(dottedPath.headers.get("x-frame-options"), "DENY");
    backend = { id: envId, name: "Agent A", descriptorUnavailable: true };
    const oauth = await fetch(origin + "/oauth/authorize", { headers: { accept: "text/html" } });
    assert.equal(oauth.status, 200);
    assert.equal(await oauth.text(), "workspace");
    assert.equal(oauth.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(oauth.headers.get("x-frame-options"), "DENY");
    backend = { id: envId, name: "Agent A" };
    let timedDescriptor;
    descriptorHook = (_captured, res) => { timedDescriptor = res; return true; };
    const timedOAuth = await fetch(origin + "/oauth/authorize", { headers: { accept: "text/html" } });
    descriptorHook = null;
    timedDescriptor.end();
    assert.equal(timedOAuth.status, 200);
    assert.equal(await timedOAuth.text(), "workspace");
    assert.equal(timedOAuth.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(timedOAuth.headers.get("x-frame-options"), "DENY");
    backend = { id: "environment-B", name: "Agent B" };
    const newDocument = await fetch(origin + "/environment-B/thread-1");
    assert.equal(newDocument.headers.get("content-security-policy"), "frame-ancestors 'self'");
    const oldDocument = await fetch(origin + "/" + envId + "/thread-1");
    assert.equal(oldDocument.headers.get("content-security-policy"), "frame-ancestors 'none'");
    const descriptorGate = Promise.withResolvers(), descriptorStarted = Promise.withResolvers();
    backend = { id: envId, name: "Agent A", descriptorGate: descriptorGate.promise, descriptorStarted: descriptorStarted.resolve };
    const delayedDocument = fetch(origin + "/" + envId + "/thread-1");
    await descriptorStarted.promise;
    backend = { id: "environment-B", name: "Agent B" };
    const currentDocument = await fetch(origin + "/environment-B/thread-1");
    descriptorGate.resolve();
    assert.equal(currentDocument.headers.get("content-security-policy"), "frame-ancestors 'self'");
    assert.equal((await delayedDocument).headers.get("content-security-policy"), "frame-ancestors 'none'");
    backend = { id: envId, name: "Agent A" };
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
    const getBootstrap = async () => {
      const response = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
      assert.equal(response.status, 200);
      return response.json();
    };
    const a = await getBootstrap();
    assert.equal(a.env.environmentId, envId);
    assert.equal(a.desk.identities.shared.displayName, "Agent A");
    const invalidEntries = [null, [], { driver: 17 }, { driver: "" }, { driver: "bad slug" },
      { driver: "a".repeat(65) }, { driver: "pi", displayName: 17 }, { driver: "pi", displayName: " " },
      { driver: "pi", accentColor: [] }, { driver: "pi", enabled: "yes" },
      { driver: "pi", environment: 42 }, { driver: "pi", environment: [null] },
      { driver: "pi", environment: [{ name: "1BAD", value: "" }] },
      { driver: "pi", environment: [{ name: "T O K E N", value: "" }] },
      { driver: "pi", environment: [{ name: "A".repeat(129), value: "" }] },
      { driver: "pi", environment: [{ name: "TOKEN", value: 42 }] },
      { driver: "pi", environment: [{ name: "TOKEN", sensitive: "yes" }] },
      { driver: "pi", environment: [{ name: "TOKEN", valueRedacted: "yes" }] },
      { driver: "pi", environment: [{ name: "TOKEN", secret: { provider: "bad slug", reference: "path" } }] },
      { driver: "pi", environment: [{ name: "TOKEN", secret: { provider: "a".repeat(65), reference: "path" } }] },
      { driver: "pi", environment: [{ name: "TOKEN", secret: { provider: "ok", reference: "x".repeat(1025) } }] },
      { driver: "pi", environment: [{ name: "TOKEN", secret: { provider: "ok", reference: "bad\npath" } }] }];
    for (const invalid of invalidEntries) {
      backend = { id: "environment-B", instances: { shared: invalid } };
      const get = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
      assert.equal(get.status, 503);
      const post = await fetch(origin + "/desk/api/bootstrap", {
        method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" },
        body: JSON.stringify({ refresh: true }),
      });
      assert.equal(post.status, 503);
    }
    for (const providerId of [undefined, null, 17, "bad slug", "x".repeat(65)]) {
      backend = { id: "environment-B", providerId };
      assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 503);
      assert.equal((await fetch(origin + "/desk/api/bootstrap", {
        method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
      })).status, 503);
    }
    for (const settingsOverride of [null, [], { providerInstances: null }, { providerInstances: [] }, { providerInstances: 42 }]) {
      backend = { id: "environment-B", settingsOverride };
      assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 503);
      assert.equal((await fetch(origin + "/desk/api/bootstrap", {
        method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
      })).status, 503);
    }
    backend = { id: envId, name: "Agent A" };
    await getBootstrap();
    const heldDocument = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    documentGate = heldDocument;
    const validDocument = fetch(origin + "/" + envId + "/thread-1");
    await heldDocument.started.promise;
    backend = { id: " \n\t ", name: "Agent B" };
    assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 503);
    assert.equal((await fetch(origin + "/desk/api/bootstrap", {
      method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
    })).status, 503);
    backend = { id: "environment-B", instances: { shared: { driver: "pi", environment: 42 } } };
    assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 503);
    assert.equal((await fetch(origin + "/desk/api/bootstrap", {
      method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
    })).status, 503);
    backend = { id: envId, name: "Agent A" };
    heldDocument.release.resolve();
    assert.equal((await validDocument).headers.get("content-security-policy"), "frame-ancestors 'self'", "invalid IDs did not publish an environment");
    backend = { id: "  " + envId + " \n", name: "Agent A" };
    assert.equal((await getBootstrap()).env.environmentId, envId);
    assert.equal((await fetch(origin + "/desk/api/bootstrap", {
      method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
    })).status, 200);
    assert.equal((await fetch(origin + "/" + envId + "/thread-1")).headers.get("content-security-policy"), "frame-ancestors 'self'");
    backend = { id: "environment-B", instances: {} };
    const absent = await getBootstrap();
    assert.equal(absent.env.environmentId, "environment-B");
    assert.deepEqual(absent.desk.identities, {}, "a missing referenced instance remains an honest fallback");
    backend = { id: "environment-B", settingsOverride: {} };
    const omitted = await getBootstrap();
    assert.deepEqual(omitted.desk.identities, {}, "omitted providerInstances uses the native empty default");
    assert.equal((await fetch(origin + "/desk/api/bootstrap", {
      method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
    })).status, 200);
    backend = { id: "environment-B", providerId: "  shared \n", instances: { " shared ": {
      driver: " ".repeat(70) + "pi \n", displayName: "  Named  ", environment: [{ name: " TOKEN ", value: "", secret: { provider: " 1password ", reference: " vault/item \n" } }],
    } } };
    const padded = await getBootstrap();
    assert.equal(padded.shell.threads[0].providerInstanceId, "shared");
    assert.deepEqual(padded.desk.identities.shared, { id: "shared", driver: "pi", displayName: "Named" });
    assert.equal((await fetch(origin + "/desk/api/bootstrap", {
      method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
    })).status, 200);
    backend = { id: "environment-B", instances: { shared: { driver: "pi" }, " shared ": { driver: "pi" } } };
    assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 503, "ambiguous normalized keys fail closed");
    backend = { id: "environment-B", instances: { shared: { driver: "pi", displayName: "Named", config: 42, environment: [
      { name: "_TOKEN", value: "", sensitive: true, valueRedacted: true, secret: { provider: "1password", reference: "vault/item" } },
      { name: "PLAIN" },
    ] } } };
    const valid = await getBootstrap();
    assert.equal(valid.desk.identities.shared.displayName, "Named");
    assert.doesNotMatch(JSON.stringify(valid.desk.identities), /vault|TOKEN|config/);
    assert.equal((await fetch(origin + "/desk/api/bootstrap", {
      method: "POST", headers: { cookie: "paired", origin, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }),
    })).status, 200);
    backend = { id: envId, name: "Agent A" };
    await getBootstrap();
    for (const method of ["GET", "POST"]) {
      const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      authGate = gate;
      backend = { id: envId, name: "Agent A" };
      const headers = { cookie: "paired-slow" };
      const options = { method, headers };
      if (method === "POST") {
        headers.origin = origin; headers["content-type"] = "application/json";
        options.body = JSON.stringify({ refresh: true });
      }
      const oldRequest = fetch(origin + "/desk/api/bootstrap", options);
      await gate.started.promise;
      backend = { id: "environment-B", name: "Agent B" };
      assert.equal((await getBootstrap()).env.environmentId, "environment-B");
      backend = { id: envId, name: "Agent A" };
      gate.release.resolve();
      assert.equal((await oldRequest).status, 503, method + " started before the B bootstrap");
    }
    backend = { id: envId, name: "Agent A" };
    await getBootstrap();
    let descriptorCount = 0;
    const gateSecond = Promise.withResolvers(), heldSecond = Promise.withResolvers();
    descriptorHook = (captured, res) => {
      if (++descriptorCount !== 2) return false;
      heldSecond.resolve();
      gateSecond.promise.then(() => res.end(JSON.stringify({ environmentId: captured.id })));
      return true;
    };
    const oldWorkspace = fetch(origin + "/" + envId + "/thread-1");
    await heldSecond.promise;
    descriptorHook = null;
    backend = { id: "environment-B", name: "Agent B" };
    assert.equal((await getBootstrap()).env.environmentId, "environment-B");
    gateSecond.resolve();
    assert.equal((await oldWorkspace).headers.get("content-security-policy"), "frame-ancestors 'none'");

    backend = { id: envId, name: "Agent A" };
    await getBootstrap();
    descriptorCount = 0;
    const sameGate = Promise.withResolvers(), sameHeld = Promise.withResolvers();
    descriptorHook = (captured, res) => {
      if (++descriptorCount !== 2) return false;
      sameHeld.resolve();
      sameGate.promise.then(() => res.end(JSON.stringify({ environmentId: captured.id })));
      return true;
    };
    const firstDocument = fetch(origin + "/" + envId + "/thread-1");
    await sameHeld.promise;
    descriptorHook = null;
    const secondDocument = await fetch(origin + "/" + envId + "/thread-2");
    sameGate.resolve();
    assert.equal(secondDocument.headers.get("content-security-policy"), "frame-ancestors 'self'");
    assert.equal((await firstDocument).headers.get("content-security-policy"), "frame-ancestors 'self'");
    backend = { id: "environment-B", name: "Agent B" };
    const b = await getBootstrap();
    assert.equal(b.env.environmentId, "environment-B");
    assert.equal(b.shell.projects[0].marker, "environment-B");
    assert.equal(b.desk.identities.shared.displayName, "Agent B");
    const late = Promise.withResolvers();
    const lateStarted = Promise.withResolvers();
    backend = { id: envId, name: "Agent A", gate: late.promise, onConfig: lateStarted.resolve };
    const pendingA = fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
    await lateStarted.promise;
    backend = { id: "environment-B", name: "Agent B" };
    const newerB = await getBootstrap();
    late.resolve();
    assert.equal((await pendingA).status, 503);
    assert.equal(newerB.env.environmentId, "environment-B");
    assert.equal((await getBootstrap()).desk.identities.shared.displayName, "Agent B");
    backend = { id: envId, name: "Agent A" };
    onTicket = () => { backend = { id: "environment-B", name: "Agent B" }; };
    const switchedDuringTicket = await getBootstrap();
    assert.equal(switchedDuringTicket.env.environmentId, "environment-B");
    assert.equal(switchedDuringTicket.shell.projects[0].marker, "environment-B");
    assert.equal(switchedDuringTicket.desk.identities.shared.displayName, "Agent B");
    backend = { id: "environment-B", name: "Agent B", noEnvironment: true };
    assert.equal((await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } })).status, 503);
    backend = { id: "environment-B", name: "Agent B" };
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
    assert.equal(accepted.env.environmentId, backend.id);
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
    backend = { id: "environment-B", name: "Agent B", noEnvironment: true };
    assert.equal((await refreshBootstrap({ origin })).status, 503);
    backend = { id: envId, name: "Agent A" };
    assert.equal((await refreshBootstrap({ origin })).status, 200);
    backend = { id: "environment-B", name: "Agent B" };
    const afterPost = await getBootstrap();
    assert.equal(afterPost.env.environmentId, "environment-B");
    assert.equal(afterPost.desk.identities.shared.displayName, "Agent B");
    const delayedPost = Promise.withResolvers();
    const postStarted = Promise.withResolvers();
    backend = { id: envId, name: "Agent A", gate: delayedPost.promise, onConfig: postStarted.resolve };
    const oldPost = refreshBootstrap({ origin });
    await postStarted.promise;
    backend = { id: "environment-B", name: "Agent B" };
    assert.equal((await getBootstrap()).desk.identities.shared.displayName, "Agent B");
    delayedPost.resolve();
    assert.equal((await oldPost).status, 503);
    assert.equal((await getBootstrap()).desk.identities.shared.displayName, "Agent B");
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
