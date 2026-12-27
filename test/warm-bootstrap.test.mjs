import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { createWarmBootstrap, loadWarmBootstrapBearer, warmBootstrapInitialDeadlineMs,
  warmBootstrapParseRetryFloorMs } from "../lib/warm-bootstrap.mjs";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

async function bounded(promise, label, timeoutMs = 2000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), timeoutMs); })]); }
  finally { clearTimeout(timer); }
}
function clock() {
  let time = 0, serial = 0;
  const timers = new Map();
  return {
    now: () => time,
    schedule(fn, delay) {
      const timer = { id: ++serial, at: time + delay, fn, unref() {} };
      timers.set(timer.id, timer);
      return timer;
    },
    cancel(timer) { if (timer) timers.delete(timer.id); },
    advance(ms) {
      const target = time + ms;
      while (true) {
        const next = [...timers.values()].filter(timer => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        timers.delete(next.id);
        time = next.at;
        next.fn();
      }
      time = target;
    },
  };
}
function harness(autoOpen = true) {
  const sockets = [], waiters = new Map();
  const waitForSocket = (index, timeoutMs = 1000) => {
    if (sockets[index]) return Promise.resolve(sockets[index]);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { waiters.delete(index); reject(new Error(`socket ${index} was not created`)); }, timeoutMs);
      waiters.set(index, socket => { clearTimeout(timeout); waiters.delete(index); resolve(socket); });
    });
  };
  class FixtureSocket {
    constructor(url) {
      this.url = String(url); this.readyState = 0; this.sent = [];
      const opened = Promise.withResolvers(); this.opened = opened.promise;
      const index = sockets.push(this) - 1; waiters.get(index)?.(this);
      if (autoOpen) queueMicrotask(() => { this.readyState = 1; this.onopen?.(); opened.resolve(); });
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    emit(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    emitRaw(data) { this.onmessage?.({ data }); }
    close() { this.readyState = 3; }
    drop() { this.readyState = 3; this.onclose?.(); }
  }
  return { sockets, waitForSocket, FixtureSocket };
}
const config = environmentId => ({ environment: { environmentId }, settings: { providerInstances: { p: { driver: "pi" } } } });
const shell = (count = 1, sequence = 1) => ({ schemaVersion: 1, snapshotSequence: sequence,
  projects: [{ id: "project", title: "Project", workspaceRoot: "/fixture" }],
  threads: Array.from({ length: count }, (_, i) => ({ id: `thread-${i}`, projectId: "project", providerInstanceId: "p" })),
  archivedThreads: [] });
function startFixture({ environmentId = "env-A", count = 1, random = () => 0, autoOpen = true } = {}) {
  const time = clock(), wire = harness(autoOpen);
  const manager = createWarmBootstrap({ t3: new URL("http://127.0.0.1:1"), bearerToken: "synthetic.bearer",
    fetcher: async () => Response.json({ ticket: "fixture" }), WebSocketClass: wire.FixtureSocket,
    now: time.now, schedule: time.schedule, cancel: time.cancel, random });
  manager.start();
  const ready = async (index = 0, env = environmentId, rows = shell(count)) => {
    const socket = await wire.waitForSocket(index);
    await socket.opened;
    socket.emit({ _tag: "Chunk", requestId: "config", values: [{ version: 1, type: "snapshot", config: config(env) }] });
    socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot", snapshot: rows }] });
    return socket;
  };
  return { manager, time, wire, ready };
}

test("warm bootstrap is opt-in and never reads FD 3 while off", () => {
  let statReads = 0, bearerReads = 0;
  assert.equal(loadWarmBootstrapBearer({}, { stat: () => { statReads++; }, read: () => { bearerReads++; } }), null);
  assert.deepEqual({ statReads, bearerReads }, { statReads: 0, bearerReads: 0 });
  assert.equal(loadWarmBootstrapBearer({ DESK_WARM_BOOTSTRAP: "1" }, {
    stat: () => ({ isFile: () => true, size: 10, mode: 0o100644 }), read: () => { bearerReads++; },
  }), null);
  assert.equal(bearerReads, 0, "an unsafe credential file is not read");
  assert.equal(loadWarmBootstrapBearer({ DESK_WARM_BOOTSTRAP: "1" }, {
    stat: () => ({ isFile: () => true, size: 20, mode: 0o100600 }), read: () => "fixture-token\n",
  }), "fixture-token");
});

test("3350-row generation follows the pinned shell reducer cursor and never caches request overlays", async t => {
  const f = startFixture({ count: 3350 }); t.after(() => f.manager.stop());
  const socket = await f.ready();
  let lease = f.manager.read("env-A");
  assert.equal(lease.bound.shell.threads.length, 3350);
  assert.equal(lease.bound.shell.snapshotSequence, 1);
  socket.emit({ _tag: "Pong" });
  assert.equal(f.manager.isCurrent(lease), true, "heartbeats keep the same state generation");
  lease.bound.shell.projects[0].title = "request overlay";
  lease.bound.shell.threads[0].projectId = "request overlay";
  assert.equal(f.manager.read("env-A").bound.shell.projects[0].title, "Project");
  assert.equal(f.manager.read("env-A").bound.shell.threads[0].projectId, "project");
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.updated", sequence: 4, location: "active",
    thread: { id: "new", projectId: "project", providerInstanceId: "p" } }] });
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.removed", sequence: 3, location: "active", threadId: "new" }] });
  lease = f.manager.read("env-A");
  assert.equal(lease.bound.shell.snapshotSequence, 4, "filtered application sequence gaps are valid");
  assert.equal(lease.bound.shell.threads.at(-1).id, "new");
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.removed", sequence: 5, location: "active", threadId: "new" }] });
  assert.equal(f.manager.read("env-A").bound.shell.snapshotSequence, 5);
  assert.equal(f.manager.read("env-A").bound.shell.threads.some(row => row.id === "new"), false);
});

test("slow initial baselines get 120 seconds independent of serving freshness and Pongs", async () => {
  const slow = startFixture();
  const slowSocket = await slow.wire.waitForSocket(0); await slowSocket.opened;
  slow.time.advance(warmBootstrapInitialDeadlineMs - 1);
  await slow.ready();
  assert.ok(slow.manager.read("env-A"), "a valid slow baseline remains eligible");
  slow.manager.stop();

  const missing = startFixture();
  const missingSocket = await missing.wire.waitForSocket(0); await missingSocket.opened;
  missing.time.advance(warmBootstrapInitialDeadlineMs - 1);
  missingSocket.emit({ _tag: "Pong" });
  missing.time.advance(1);
  assert.equal(missingSocket.readyState, 3, "Pongs cannot mask a missing initial baseline");
  assert.equal(missing.manager.read("env-A"), null);
  missing.manager.stop();

  const unopened = startFixture({ autoOpen: false });
  const unopenedSocket = await unopened.wire.waitForSocket(0);
  unopened.time.advance(warmBootstrapInitialDeadlineMs);
  assert.equal(unopenedSocket.readyState, 3, "the same bound covers a WebSocket that never opens");
  unopened.manager.stop();
});

test("repository enrichment follows the pinned project merge without changing the cursor", async t => {
  const f = startFixture(); t.after(() => f.manager.stop());
  const rows = shell();
  rows.projects = [
    { id: "resolved", workspaceRoot: "/resolved", repositoryIdentity: { name: "old" } },
    { id: "moved", workspaceRoot: "/ours", repositoryIdentity: { name: "ours" } },
    { id: "fill-null", workspaceRoot: "/fill", repositoryIdentity: null },
    { id: "keep-ours", workspaceRoot: "/keep", repositoryIdentity: { name: "ours" } },
  ];
  const socket = await f.ready(0, "env-A", rows);
  const before = f.manager.read("env-A");
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot", resolvedRepositoryIdentityRoots: ["/resolved"],
    snapshot: { ...shell(0, 99), projects: [
      { id: "resolved", workspaceRoot: "/resolved", repositoryIdentity: { name: "theirs" } },
      { id: "moved", workspaceRoot: "/theirs", repositoryIdentity: { name: "theirs" } },
      { id: "fill-null", workspaceRoot: "/fill", repositoryIdentity: { name: "theirs" } },
      { id: "keep-ours", workspaceRoot: "/keep", repositoryIdentity: { name: "theirs" } },
    ] } }] });
  const enriched = f.manager.read("env-A");
  assert.deepEqual(enriched.bound.shell.projects.map(project => project.repositoryIdentity),
    [{ name: "theirs" }, { name: "ours" }, { name: "theirs" }, { name: "ours" }]);
  assert.equal(enriched.bound.shell.snapshotSequence, 1, "global enrichment sequence never replaces our update cursor");
  assert.equal(f.manager.isCurrent(before), false);
  f.time.advance(1000);
  assert.equal(f.wire.sockets.length, 1, "valid enrichment does not start reconnect backoff");
});

test("recorded scrubbed baseline, newer enrichment, then lower updates retain one connection", async t => {
  const recorded = JSON.parse(await readFile(new URL("./fixtures/warm-bootstrap-real-sequence.json", import.meta.url)));
  assert.equal(recorded.provenance.kind, "recorded-scrubbed-t3-shell-sequence");
  const [baseline, enrichment, ...updates] = recorded.frames;
  assert.ok(enrichment.snapshot.snapshotSequence > updates.at(-1).sequence);
  assert.ok(updates.every(frame => frame.kind === "thread.updated"));
  const rows = {
    schemaVersion: baseline.snapshot.schemaVersion, snapshotSequence: baseline.snapshot.snapshotSequence,
    projects: baseline.snapshot.projects.map(project => ({ id: project.id, workspaceRoot: project.root,
      repositoryIdentity: project.identity === null ? null : { scrubbed: "baseline" } })),
    threads: Array.from({ length: baseline.snapshot.threads }, (_, index) =>
      ({ id: `recorded-baseline-${index}`, projectId: baseline.snapshot.projects[0].id, providerInstanceId: "p" })),
    archivedThreads: [],
  };
  const f = startFixture(); t.after(() => f.manager.stop());
  const socket = await f.ready(0, "env-A", rows);
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: enrichment.kind,
    resolvedRepositoryIdentityRoots: enrichment.resolvedRepositoryIdentityRoots,
    snapshot: { schemaVersion: enrichment.snapshot.schemaVersion, snapshotSequence: enrichment.snapshot.snapshotSequence,
      projects: enrichment.snapshot.projects.map(project => ({ id: project.id, workspaceRoot: project.root,
        repositoryIdentity: { scrubbed: "enrichment" } })), threads: [], archivedThreads: [] },
  }] });
  assert.equal(f.manager.read("env-A").bound.shell.snapshotSequence, baseline.snapshot.snapshotSequence,
    "the recorded newer enrichment does not advance our cursor");
  for (const update of updates) socket.emit({ _tag: "Chunk", requestId: "shell", values: [{
    kind: update.kind, sequence: update.sequence, location: update.location,
    thread: { id: update.threadId, projectId: update.projectId, providerInstanceId: "p" },
  }] });
  const result = f.manager.read("env-A");
  assert.equal(result.bound.shell.snapshotSequence, updates.at(-1).sequence);
  assert.deepEqual(result.bound.shell.projects.find(project => project.id === enrichment.snapshot.projects[0].id).repositoryIdentity,
    { scrubbed: "enrichment" });
  assert.equal(socket.readyState, 1);
  assert.equal(f.wire.sockets.length, 1);
});

test("provider, keybinding and theme config noise refreshes the socket without replacing the generation", async t => {
  const f = startFixture(); t.after(() => f.manager.stop());
  const socket = await f.ready(), lease = f.manager.read("env-A");
  for (const type of ["providerStatuses", "providerStatusDeltas", "keybindingsUpdated", "environmentThemesUpdated"]) {
    f.time.advance(14_000);
    socket.emit({ _tag: "Chunk", requestId: "config", values: [{ version: 1, type, payload: {} }] });
    assert.equal(f.manager.isCurrent(lease), true, `${type} keeps the generation`);
  }
  assert.equal(socket.sent.filter(frame => frame._tag === "Ack" && frame.requestId === "config").length, 5);
  assert.ok(f.manager.read("env-A"), "ignored config noise refreshes serving freshness");
});

test("synchronized is status-only while snapshot-required still drops", async t => {
  const f = startFixture(); t.after(() => f.manager.stop());
  const socket = await f.ready(), lease = f.manager.read("env-A");
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "synchronized" }] });
  assert.equal(f.manager.isCurrent(lease), true);
  socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot-required" }] });
  assert.equal(f.manager.read("env-A"), null);
});

test("socket parse failures wait at least 60 seconds before rebuilding", async () => {
  for (const corrupt of [
    socket => socket.emitRaw("{"),
    socket => socket.emit({ _tag: "Chunk", requestId: "shell", values: [{ kind: "future.update", sequence: 2 }] }),
  ]) {
    const f = startFixture({ random: () => 0.999 });
    const socket = await f.ready();
    corrupt(socket);
    assert.equal(f.manager.read("env-A"), null);
    f.time.advance(warmBootstrapParseRetryFloorMs - 1);
    assert.equal(f.wire.sockets.length, 1, "jitter cannot rebuild below the parse-failure floor");
    f.time.advance(1);
    await f.wire.waitForSocket(1);
    assert.equal(f.wire.sockets.length, 2);
    f.manager.stop();
  }
});

test("config changes, malformed updates, snapshot-required and stale heartbeat drop immediately", async () => {
  for (const invalid of [
    { requestId: "config", values: [{ version: 1, type: "settingsUpdated", payload: { settings: {} } }] },
    { requestId: "config", values: [{ version: 1, type: "snapshot", config: config("env-A") }] },
    { requestId: "config", values: [{ version: 1, type: "futureConfig", payload: {} }] },
    { requestId: "config", values: [{ version: 2, type: "providerStatuses", payload: {} }] },
    { requestId: "shell", values: [{ kind: "snapshot-required" }] },
    { requestId: "shell", values: [{ kind: "future.update", sequence: 2 }] },
  ]) {
    const f = startFixture();
    const socket = await f.ready();
    assert.ok(f.manager.read("env-A"));
    socket.emit({ _tag: "Chunk", ...invalid });
    assert.equal(f.manager.read("env-A"), null);
    f.manager.stop();
  }
  const stale = startFixture();
  await stale.ready();
  stale.time.advance(15_000);
  assert.equal(stale.manager.read("env-A"), null);
  stale.manager.stop();
});

test("drop/restart replaces the generation and an environment switch cannot serve the old one", async t => {
  const f = startFixture(); t.after(() => f.manager.stop());
  const first = await f.ready();
  const old = f.manager.read("env-A");
  first.drop();
  assert.equal(f.manager.read("env-A"), null);
  f.time.advance(1000);
  const second = await f.ready(1, "env-B", shell(2, 9));
  assert.equal(f.wire.sockets.length, 2);
  assert.equal(f.manager.read("env-A"), null);
  assert.equal(f.manager.read("env-B").bound.shell.snapshotSequence, 9);
  assert.equal(f.manager.isCurrent(old), false);

  second.drop();
  f.time.advance(1999); assert.equal(f.wire.sockets.length, 2, "quick failures retain exponential backoff");
  f.time.advance(1); const third = await f.ready(2, "env-B", shell(2, 10));
  for (let i = 0; i < 4; i++) { f.time.advance(14_000); third.emit({ _tag: "Pong" }); }
  f.time.advance(4000); third.drop();
  f.time.advance(999); assert.equal(f.wire.sockets.length, 3);
  f.time.advance(1); await f.ready(3, "env-B", shell(2, 11));
  assert.equal(f.wire.sockets.length, 4, "60 seconds verified resets reconnect backoff");
});

test("GET bootstrap refreshes ordered advances and falls cold on an uncertain final lease", async t => {
  let environmentId = "env-A", warmConfig = 0, warmShell = 0, bearerTickets = 0, cookieTickets = 0, descriptorReads = 0;
  let liveShell = shell(2), warmPeer, updateAck, heldDescriptor;
  const cookieTicketEnvironments = [];
  const upstreamSockets = new Set();
  const upstream = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") {
      const owner = req.headers.cookie === "owner";
      return res.end(JSON.stringify({ authenticated: owner, permissions: owner ? ["access:write"] : [] }));
    }
    if (req.url === "/.well-known/t3/environment") {
      descriptorReads++;
      if (descriptorReads === heldDescriptor?.at) { heldDescriptor.seen.resolve(); await heldDescriptor.release.promise; }
      return res.end(JSON.stringify({ environmentId }));
    }
    if (req.url === "/api/auth/websocket-ticket/rpc") {
      if (req.headers.authorization) bearerTickets++;
      else { cookieTickets++; cookieTicketEnvironments.push(environmentId); }
      return res.end(JSON.stringify({ ticket: "fixture" }));
    }
    res.end("{}");
  });
  upstream.on("connection", socket => { upstreamSockets.add(socket); socket.on("close", () => upstreamSockets.delete(socket)); });
  installBoundWebSocket(upstream, () => {
    let peer;
    const socketEnvironment = environmentId;
    return { environment: { environmentId: socketEnvironment },
      settings: config(socketEnvironment).settings, shell: liveShell,
      onConnected: connected => { peer = connected; },
      onAck: requestId => { if (requestId === "shell") updateAck?.resolve(); },
      onSubscribeConfig: () => { warmPeer = peer; warmConfig++; }, onShell: () => warmShell++ };
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const reserve = http.createServer(); reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), "warm-bootstrap-route-"));
  const repo = path.join(dir, "poolrad");
  await mkdir(path.join(repo, "docs", "readable"), { recursive: true });
  await writeFile(path.join(repo, "docs/readable/names.csv"), "name,kind,id,confidence\n" + Array.from({ length: 381 }, (_, i) => `name_${i},routine,${i},proven\n`).join(""));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q"); git("add", "docs/readable/names.csv");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Progress fixture");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gateDir = path.join(dir, "poolrad-gate"), binDir = path.join(dir, "bin");
  await mkdir(gateDir, { recursive: true }); await mkdir(binDir, { recursive: true });
  await writeFile(path.join(binDir, "git"), `#!/bin/sh
if [ -f ${JSON.stringify(gateDir + "/gate")} ] && [ "$1" = "-C" ] && [ "$3" = "show" ] && [ "$4" = "refs/remotes/origin/main:docs/readable/names.csv" ]; then
  trap '' TERM
  echo started > ${JSON.stringify(gateDir + "/started")}
  while [ ! -f ${JSON.stringify(gateDir + "/release")} ]; do sleep 0.02; done
  rm -f ${JSON.stringify(gateDir + "/gate")} ${JSON.stringify(gateDir + "/started")} ${JSON.stringify(gateDir + "/release")}
fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
  const credential = path.join(dir, "reader"); await writeFile(credential, "synthetic-reader", { mode: 0o600 });
  const fd = openSync(credential, "r");
  const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port), DESK_DATA: dir,
    DESK_POOLRAD_REPO: repo, PATH: binDir + ":" + process.env.PATH,
    DESK_WARM_BOOTSTRAP: "1", T3_URL: `http://127.0.0.1:${upstream.address().port}` },
    stdio: ["ignore", "ignore", "ignore", fd] });
  const exited = once(child, "exit");
  closeSync(fd);
  t.after(async () => {
    child.kill("SIGTERM");
    await exited;
    for (const socket of upstreamSockets) socket.destroy();
    await new Promise(resolve => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200 && !(warmConfig && warmShell); i++) {
    try { await fetch(origin + "/desk/"); } catch {}
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(warmConfig && warmShell && bearerTickets === 1);
  const signedOut = await (await fetch(origin + "/desk/api/bootstrap")).json();
  assert.deepEqual(signedOut, { paired: false });
  assert.equal(cookieTickets, 0, "signed-out GET opens no owner socket");
  const owner = await (await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } })).json();
  assert.equal(owner.paired, true);
  assert.equal(owner.shell.threads.length, 2);
  assert.equal(cookieTickets, 0, "warm owner GET needs no cold socket");

  heldDescriptor = { at: descriptorReads + 4, seen: Promise.withResolvers(), release: Promise.withResolvers() };
  const pending = fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } });
  await bounded(heldDescriptor.seen.promise, "final descriptor was not reached");
  liveShell = shell(3, 2);
  updateAck = Promise.withResolvers();
  warmPeer.send({ _tag: "Chunk", requestId: "shell", values: [{ kind: "thread.updated", sequence: 2, location: "active",
    thread: liveShell.threads[2] }] });
  await bounded(updateAck.promise, "warm update was not acknowledged");
  heldDescriptor.release.resolve();
  const advanced = await pending;
  assert.equal(advanced.status, 200);
  assert.equal((await advanced.json()).shell.threads.length, 3);
  assert.equal(cookieTickets, 0, "an ordered warm advance refreshes the lease without a cold socket");

  heldDescriptor = { at: descriptorReads + 4, seen: Promise.withResolvers(), release: Promise.withResolvers() };
  const beforeUncertainReconnect = warmConfig, beforeUncertainReconnectShell = warmShell;
  const uncertainPending = fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } });
  await bounded(heldDescriptor.seen.promise, "uncertain final descriptor was not reached");
  updateAck = Promise.withResolvers();
  warmPeer.send({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot-required" }] });
  await bounded(updateAck.promise, "invalid warm update was not acknowledged");
  heldDescriptor.release.resolve();
  const uncertain = await uncertainPending;
  assert.equal(uncertain.status, 200); assert.equal((await uncertain.json()).shell.threads.length, 3);
  assert.equal(cookieTickets, 1, "an invalidated final lease falls back to one owner socket");

  const waitForWarmReconnect = async (previousConfig, previousShell) => {
    for (let i = 0; i < 150 && (warmConfig <= previousConfig || warmShell <= previousShell); i++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(warmConfig > previousConfig && warmShell > previousShell, "warm source did not reconnect");
  };
  await waitForWarmReconnect(beforeUncertainReconnect, beforeUncertainReconnectShell);

  const beforeSameEnvironment = descriptorReads;
  heldDescriptor = { at: descriptorReads + 4, seen: Promise.withResolvers(), release: Promise.withResolvers() };
  const sameEnvironmentPending = fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } });
  await bounded(heldDescriptor.seen.promise, "same-environment final descriptor was not reached");
  assert.ok(descriptorReads >= beforeSameEnvironment + 4, "warm A was bracketed through the final descriptor");
  const beforeReconnect = warmConfig, beforeReconnectShell = warmShell;
  updateAck = Promise.withResolvers();
  warmPeer.send({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot-required" }] });
  await bounded(updateAck.promise, "same-environment invalidation was not acknowledged");
  heldDescriptor.release.resolve();
  const sameEnvironment = await sameEnvironmentPending;
  assert.equal(sameEnvironment.status, 200);
  assert.equal((await sameEnvironment.json()).env.environmentId, "env-A");
  assert.equal(cookieTickets, 2, "lost warm A falls back to one cold A read");
  assert.equal(cookieTicketEnvironments.at(-1), "env-A");
  await waitForWarmReconnect(beforeReconnect, beforeReconnectShell);

  heldDescriptor = { at: descriptorReads + 4, seen: Promise.withResolvers(), release: Promise.withResolvers() };
  const switchedPending = fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } });
  await bounded(heldDescriptor.seen.promise, "switch final descriptor was not reached");
  updateAck = Promise.withResolvers();
  warmPeer.send({ _tag: "Chunk", requestId: "shell", values: [{ kind: "snapshot-required" }] });
  await bounded(updateAck.promise, "switch invalidation was not acknowledged");
  environmentId = "env-B";
  heldDescriptor.release.resolve();
  const switched = await switchedPending;
  assert.equal(switched.status, 503);
  assert.match((await switched.json()).error, /environment changed/i);
  assert.equal(cookieTickets, 2, "switching A to B after owner auth opens no cold B socket");
  assert.equal(cookieTicketEnvironments.includes("env-B"), false);
  environmentId = "env-A";

  await writeFile(path.join(gateDir, "gate"), "");
  const nonblocking = await bounded(fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner" } }),
    "bootstrap waited for the Poolrad background reader");
  assert.equal(nonblocking.status, 200);
  assert.equal((await nonblocking.json()).env.environmentId, "env-A");
  assert.equal(existsSync(path.join(gateDir, "started")), false,
    "bootstrap must use the cached Poolrad snapshot instead of starting a git read");
});

test("warm GET binds the owner verdict to the environment before serving cached bytes", async t => {
  let environmentId = "env-B", switchAfterAuth = false, warmConfig = 0, warmShell = 0, cookieTickets = 0;
  const upstreamSockets = new Set();
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") {
      const cookie = req.headers.cookie || "";
      const authenticated = cookie === `owner-${environmentId.at(-1).toLowerCase()}`;
      const body = { authenticated, permissions: authenticated ? ["access:write"] : [] };
      if (switchAfterAuth && environmentId === "env-A" && cookie === "owner-a") environmentId = "env-B";
      return res.end(JSON.stringify(body));
    }
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId }));
    if (req.url === "/api/auth/websocket-ticket/rpc") {
      if (!req.headers.authorization) cookieTickets++;
      return res.end(JSON.stringify({ ticket: "fixture" }));
    }
    res.end("{}");
  });
  upstream.on("connection", socket => { upstreamSockets.add(socket); socket.on("close", () => upstreamSockets.delete(socket)); });
  installBoundWebSocket(upstream, () => ({ environment: { environmentId: "env-B" }, settings: config("env-B").settings,
    shell: shell(2), onSubscribeConfig: () => warmConfig++, onShell: () => warmShell++ }));
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const reserve = http.createServer(); reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), "warm-bootstrap-auth-"));
  const credential = path.join(dir, "reader"); await writeFile(credential, "synthetic-reader", { mode: 0o600 });
  const fd = openSync(credential, "r");
  const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port), DESK_DATA: dir,
    DESK_WARM_BOOTSTRAP: "1", T3_URL: `http://127.0.0.1:${upstream.address().port}` }, stdio: ["ignore", "ignore", "ignore", fd] });
  const exited = once(child, "exit"); closeSync(fd);
  t.after(async () => { child.kill("SIGTERM"); await exited; for (const socket of upstreamSockets) socket.destroy();
    await new Promise(resolve => upstream.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200 && !(warmConfig && warmShell); i++) {
    try { await fetch(origin + "/desk/"); } catch {} await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(warmConfig && warmShell);
  const normal = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner-b" } });
  assert.equal(normal.status, 200); assert.equal((await normal.json()).env.environmentId, "env-B");
  assert.deepEqual(await (await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner-a" } })).json(), { paired: false });

  environmentId = "env-A"; switchAfterAuth = true;
  const switched = await fetch(origin + "/desk/api/bootstrap", { headers: { cookie: "owner-a" } });
  assert.equal(switched.status, 401, "an A-only cookie cannot authorize warm B");
  assert.match((await switched.json()).error, /pair/i);
  assert.equal(cookieTickets, 0, "denial happens before a cold socket or warm response");
});
