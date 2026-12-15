import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

// Disposable desk against a fixture T3: bootstrap identity projection and the explicit
// agent-name refresh. The fixture is a hand-written peer, not a native T3 server.
test("bootstrap projects only referenced provider identities and fails closed on malformed settings", async () => {
  let backend = { id: "environment-A", name: "Agent A" };
  let shellReads = 0;
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") {
      const paired = req.headers.cookie === "paired";
      return res.end(JSON.stringify({ authenticated: paired, permissions: paired ? ["access:write"] : [] }));
    }
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: backend.id }));
    if (req.url === "/api/auth/websocket-ticket/rpc") return res.end(JSON.stringify({ ticket: "fixture" }));
    res.end("{}");
  });
  installBoundWebSocket(upstream, () => {
    shellReads++;
    const b = backend;
    return {
      environment: { environmentId: b.id },
      settings: "settingsOverride" in b ? b.settingsOverride : { providerInstances: b.instances ?? { shared: { driver: "pi", displayName: b.name } } },
      shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot" }],
        threads: [{ id: "t1", projectId: "p", providerInstanceId: "providerId" in b ? b.providerId : "shared" }] },
    };
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = "http://127.0.0.1:" + port, dir = await mkdtemp(path.join(os.tmpdir(), "lane-identity-"));
  const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port), DESK_DATA: dir,
    T3_URL: "http://127.0.0.1:" + upstream.address().port }, stdio: "ignore" });
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
    }
    const get = () => fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "paired" } });
    const refresh = (headers = {}) => fetch(origin + "/desk/api/bootstrap", { method: "POST",
      headers: { cookie: "paired", origin, "content-type": "application/json", ...headers }, body: JSON.stringify({ refresh: true }) });
    const ok = await (await get()).json();
    assert.equal(ok.env.environmentId, "environment-A");
    assert.deepEqual(ok.desk.identities.shared, { id: "shared", driver: "pi", displayName: "Agent A" });

    for (const invalid of [null, [], { driver: 17 }, { driver: "" }, { driver: "bad slug" }, { driver: "a".repeat(65) },
      { driver: "pi", displayName: 17 }, { driver: "pi", environment: 42 },
      { driver: "pi", environment: [{ name: "1BAD", value: "" }] }, { driver: "pi", environment: [{ name: "TOKEN", value: 42 }] },
      { driver: "pi", environment: [{ name: "TOKEN", secret: { provider: "ok", reference: "bad\npath" } }] }]) {
      backend = { id: "environment-A", instances: { shared: invalid } };
      assert.equal((await get()).status, 503, JSON.stringify(invalid));
      assert.equal((await refresh()).status, 503, JSON.stringify(invalid));
    }
    for (const providerId of [undefined, null, 17, "bad slug", "x".repeat(65)]) {
      backend = { id: "environment-A", providerId };
      assert.equal((await get()).status, 503);
    }
    for (const settingsOverride of [null, [], { providerInstances: null }, { providerInstances: [] }, { providerInstances: 42 }]) {
      backend = { id: "environment-A", settingsOverride };
      assert.equal((await get()).status, 503);
    }
    backend = { id: "environment-A", instances: { shared: { driver: "pi" }, " shared ": { driver: "pi" } } };
    assert.equal((await get()).status, 503, "ambiguous normalized keys fail closed");

    backend = { id: "environment-A", instances: {} };
    assert.deepEqual((await (await get()).json()).desk.identities, {}, "a missing referenced instance is an honest fallback");
    backend = { id: "environment-A", settingsOverride: {} };
    assert.deepEqual((await (await get()).json()).desk.identities, {}, "omitted providerInstances uses the native empty default");
    backend = { id: "environment-A", providerId: "  shared \n", instances: { " shared ": { driver: "  pi \n", displayName: "  Named  ",
      environment: [{ name: " TOKEN ", value: "", secret: { provider: " 1password ", reference: " vault/item \n" } }] } } };
    const padded = await (await get()).json();
    assert.equal(padded.shell.threads[0].providerInstanceId, "shared");
    assert.deepEqual(padded.desk.identities.shared, { id: "shared", driver: "pi", displayName: "Named" });
    backend = { id: "environment-A", instances: { shared: { driver: "pi", displayName: "Named", config: 42, environment: [
      { name: "_TOKEN", value: "", sensitive: true, valueRedacted: true, secret: { provider: "1password", reference: "vault/item" } }, { name: "PLAIN" }] } } };
    assert.doesNotMatch(JSON.stringify((await (await get()).json()).desk.identities), /vault|TOKEN|config/);

    backend = { id: "environment-A", name: "Agent A" };
    const accepted = await refresh();
    assert.equal(accepted.status, 200);
    const body = await accepted.json();
    assert.deepEqual({ ...body, identitiesCheckedAt: typeof body.identitiesCheckedAt }, { refreshed: true, env: { environmentId: "environment-A" },
      identitiesCheckedAt: "string", identitiesError: null });
    assert.equal((await refresh({ origin: "http://other.invalid" })).status, 403);
    assert.equal((await refresh({ "content-type": "text/plain" })).status, 403);
    const unpaired = await fetch(origin + "/desk/api/bootstrap", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{\"refresh\":true}" });
    assert.deepEqual(await unpaired.json(), { paired: false }, "an unpaired refresh reads nothing and reveals nothing");
    assert.ok(shellReads > 0);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});


test("bootstrap keeps body and guards when poolrad is concurrent with a delayed snapshot", async () => {
  const backend = { id: "env-A" };
  let socketEnv = "env-A";
  let configGate = null;
  let onConfig = null;
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") {
      const paired = req.headers.cookie === "paired";
      return res.end(JSON.stringify({ authenticated: paired, permissions: paired ? ["access:write"] : [] }));
    }
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: backend.id }));
    if (req.url === "/api/auth/websocket-ticket/rpc") return res.end(JSON.stringify({ ticket: "fixture" }));
    res.end("{}");
  });
  installBoundWebSocket(upstream, () => ({
    environment: { environmentId: socketEnv },
    settings: { providerInstances: { shared: { driver: "pi", displayName: "Agent A" } } },
    shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot" }],
      threads: [{ id: "t1", projectId: "p", providerInstanceId: "shared" }] },
    gate: configGate,
    onConfig: () => onConfig?.(),
  }));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = "http://127.0.0.1:" + port, dir = await mkdtemp(path.join(os.tmpdir(), "poolrad-bootstrap-"));
  const repo = path.join(dir, "poolrad");
  await mkdir(path.join(repo, "docs", "re"), { recursive: true });
  await writeFile(path.join(repo, "docs/re/progress.json"), JSON.stringify({ merged_c_callables: 381, locked_denominator: 813 }));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "docs/re/progress.json");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Progress fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gateDir = path.join(dir, "poolrad-gate");
  const binDir = path.join(dir, "bin");
  await mkdir(gateDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(gateDir, "gate"), "");
  await writeFile(path.join(binDir, "git"), `#!/bin/sh
if [ -f ${JSON.stringify(gateDir + "/gate")} ] && [ "$1" = "-C" ] && [ "$3" = "show" ] && [ "$4" = "refs/remotes/origin/main:docs/re/progress.json" ]; then
  trap '' TERM
  echo started > ${JSON.stringify(gateDir + "/started")}
  while [ ! -f ${JSON.stringify(gateDir + "/release")} ]; do sleep 0.02; done
  rm -f ${JSON.stringify(gateDir + "/gate")} ${JSON.stringify(gateDir + "/started")} ${JSON.stringify(gateDir + "/release")}
fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
  const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port), DESK_DATA: dir,
    DESK_POOLRAD_REPO: repo, PATH: binDir + ":" + process.env.PATH,
    T3_URL: "http://127.0.0.1:" + upstream.address().port }, stdio: "ignore" });
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
    }
    const get = (cookie = "paired") => fetch(origin + "/desk/api/bootstrap", { headers: cookie ? { cookie } : {} });
    const waitFor = async (predicate, ms = 3000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { if (predicate()) return true; await new Promise((r) => setTimeout(r, 20)); }
      return predicate();
    };

    // Signed-out still paired:false.
    assert.deepEqual(await (await get(null)).json(), { paired: false });

    // Poolrad is held; the snapshot read must still complete before Poolrad is released.
    const gate = Promise.withResolvers();
    configGate = gate.promise;
    const seen = Promise.withResolvers();
    onConfig = () => seen.resolve();
    const pending = get();
    pending.catch(() => {});
    assert.equal(await waitFor(() => existsSync(path.join(gateDir, "started"))), true, "poolrad git should have started");
    assert.equal(await Promise.race([seen.promise.then(() => true), new Promise((r) => setTimeout(() => r(false), 1500))]), true,
      "snapshot read should start while poolrad is still pending");
    gate.resolve();
    configGate = null;
    onConfig = null;
    const settledEarly = await Promise.race([pending.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 300))]);
    assert.equal(settledEarly, false, "bootstrap response must wait for held poolrad after snapshot completes");
    await writeFile(path.join(gateDir, "release"), "");
    const delayed = await (await pending).json();
    assert.equal(delayed.paired, true);
    assert.equal(delayed.env.environmentId, "env-A");
    assert.equal(delayed.desk.poolradPercent, 381 * 100 / 813);
    assert.deepEqual(delayed.desk.identities.shared, { id: "shared", driver: "pi", displayName: "Agent A" });
    assert.equal(delayed.shell.projects[0].title, "Pilot");

    // Poolrad failure still yields the same null field.
    git("update-ref", "-d", "refs/remotes/origin/main");
    const failed = await (await get()).json();
    assert.equal(failed.paired, true);
    assert.equal(failed.env.environmentId, "env-A");
    assert.equal(failed.desk.poolradPercent, null);

    // Environment change still 503 (socket environment disagrees with descriptor).
    socketEnv = "env-B";
    const mismatch = await get();
    assert.equal(mismatch.status, 503);
    assert.match((await mismatch.json()).error, /environment changed|cannot be verified/i);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
