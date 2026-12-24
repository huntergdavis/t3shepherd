import test from "node:test";
import assert from "node:assert/strict";
import { t3SocketRequests } from "../lib/t3-socket.mjs";
import { readBoundSnapshot } from "../provider-identity.mjs";
import {
  DESK_BOOTSTRAP_FETCH_ABORT_MS, DESK_FETCH_ABORT_MS, DESK_FULL_SHELL_FETCH_ABORT_MS,
  NATIVE_QUESTIONS_DEADLINE_MS, deskFetchAbortMs,
} from "../public/t3.js";
import {
  DISPATCH_TIMEOUT_MS, FULL_SHELL_READ_TIMEOUT_MS, SERVER_WORST_CASE_MS, SHELL_READ_TIMEOUT_MS,
} from "../lib/shell-deadlines.mjs";
import { createApprovals, APPROVAL_SCHEMA } from "../approvals.mjs";
import { DatabaseSync } from "node:sqlite";

test("browser budgets outlast every full-shell route and nothing else changes", () => {
  assert.equal(SHELL_READ_TIMEOUT_MS, 30_000);
  assert.equal(FULL_SHELL_READ_TIMEOUT_MS, 120_000);
  assert.equal(DISPATCH_TIMEOUT_MS, 8_000);
  for (const [route, worst] of Object.entries(SERVER_WORST_CASE_MS))
    assert.ok(DESK_FULL_SHELL_FETCH_ABORT_MS >= worst + 30_000, `${route} ${worst}`);
  const full = DESK_FULL_SHELL_FETCH_ABORT_MS;
  assert.equal(deskFetchAbortMs("/desk/api/bootstrap"), DESK_BOOTSTRAP_FETCH_ABORT_MS);
  assert.equal(deskFetchAbortMs("/desk/api/bootstrap", { refresh: true }), full);
  assert.equal(deskFetchAbortMs("/desk/api/approval", {}), full);
  assert.equal(deskFetchAbortMs("/desk/api/approval/activity", {}), full);
  assert.equal(deskFetchAbortMs("/desk/api/role", {}), full);
  assert.equal(deskFetchAbortMs("/desk/api/status"), full);
  for (const [path, body] of [
    ["/desk/api/status?panel=host"], ["/desk/api/status?panel=project-disk"],
    ["/desk/api/decision/start", {}], ["/desk/api/role/revoke-approvals", {}],
    ["/desk/api/memory/search", {}], ["/api/auth/websocket-ticket/rpc", {}],
  ]) assert.equal(deskFetchAbortMs(path, body), DESK_FETCH_ABORT_MS, path);
  assert.equal(DESK_FETCH_ABORT_MS, 45_000);
  assert.equal(NATIVE_QUESTIONS_DEADLINE_MS, 50_000);
});

function fakeSocket(t, onFrame) {
  const before = globalThis.WebSocket;
  const sockets = [];
  globalThis.WebSocket = class {
    frames = [];
    constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()); }
    send(raw) { const frame = JSON.parse(raw); this.frames.push(frame); onFrame(this, frame); }
    close() {}
    reply(requestId, value) {
      this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value } }) });
    }
    chunk(requestId, snapshot) {
      this.onmessage?.({ data: JSON.stringify({ _tag: "Chunk", requestId, values: [{ kind: "snapshot", snapshot }] }) });
    }
  };
  t.after(() => { globalThis.WebSocket = before; });
  return sockets;
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const config = { environment: { environmentId: "env" } };

test("a shell request may wait up to its own 120 s while config keeps 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "x" }));
  const sockets = fakeSocket(t, (socket, frame) => { if (frame.tag === "server.getConfig") socket.reply("0", config); });
  const shell = { tag: "orchestration.subscribeShell", payload: {}, snapshot: true, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS };
  const read = t3SocketRequests(new URL("http://t3.test"), "c", "env", [shell], { timeoutMs: SHELL_READ_TIMEOUT_MS });
  await flush();
  t.mock.timers.tick(SHELL_READ_TIMEOUT_MS + 1000);
  await flush();
  t.mock.timers.tick(FULL_SHELL_READ_TIMEOUT_MS - SHELL_READ_TIMEOUT_MS - 2000);
  sockets[0].chunk("1", { projects: [], threads: [] });
  assert.deepEqual(await read, [{ projects: [], threads: [] }]);
});

test("the shell read still fails closed at 120 s and the config stage at 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "x" }));
  let answerConfig = true;
  fakeSocket(t, (socket, frame) => { if (frame.tag === "server.getConfig" && answerConfig) socket.reply("0", config); });
  const shell = { tag: "orchestration.subscribeShell", payload: {}, snapshot: true, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS };
  const slow = t3SocketRequests(new URL("http://t3.test"), "c", "env", [shell], { timeoutMs: SHELL_READ_TIMEOUT_MS });
  const slowOutcome = assert.rejects(slow, /did not confirm/);
  await flush();
  t.mock.timers.tick(FULL_SHELL_READ_TIMEOUT_MS);
  await slowOutcome;
  answerConfig = false;
  const stuck = t3SocketRequests(new URL("http://t3.test"), "c", "env", [shell], { timeoutMs: SHELL_READ_TIMEOUT_MS });
  const stuckOutcome = assert.rejects(stuck, /did not confirm/);
  await flush();
  t.mock.timers.tick(SHELL_READ_TIMEOUT_MS);
  await stuckOutcome;
});

test("approval handoff: snapshot waits 120 s, projections and dispatch get no more than the original 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "x" }));
  const sockets = fakeSocket(t, (socket, frame) => { if (frame.tag === "server.getConfig") socket.reply("0", config); });
  const requests = [
    { tag: "orchestration.subscribeShell", payload: {}, snapshot: true, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS },
    { tag: "orchestration.dispatchCommand", payload: {} },
  ];
  const run = t3SocketRequests(new URL("http://t3.test"), "c", "env", requests,
    { timeoutMs: SHELL_READ_TIMEOUT_MS, afterSnapshotTimeoutMs: SHELL_READ_TIMEOUT_MS });
  const outcome = assert.rejects(run, /did not confirm/);
  await flush();
  t.mock.timers.tick(FULL_SHELL_READ_TIMEOUT_MS - 1000);
  sockets[0].chunk("1", { projects: [], threads: [] });
  await flush();
  assert.equal(sockets[0].frames.at(-1).tag, "orchestration.dispatchCommand");
  t.mock.timers.tick(SHELL_READ_TIMEOUT_MS - 1);
  await flush();
  t.mock.timers.tick(1);
  await outcome;
});

test("identity refresh waits 120 s for the snapshot only; capabilities flag is not consulted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "x" }));
  const requests = [];
  fakeSocket(t, (socket, frame) => {
    requests.push(frame.tag);
    if (frame.id === "config") socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "config", exit: { _tag: "Success", value: config } }) });
  });
  const read = readBoundSnapshot(new URL("http://t3.test"), "c", SHELL_READ_TIMEOUT_MS, undefined, undefined, FULL_SHELL_READ_TIMEOUT_MS);
  const outcome = assert.rejects(read);
  await flush();
  t.mock.timers.tick(SHELL_READ_TIMEOUT_MS + 1);
  await flush();
  assert.ok(requests.includes("orchestration.subscribeShell"));
  t.mock.timers.tick(FULL_SHELL_READ_TIMEOUT_MS - SHELL_READ_TIMEOUT_MS - 2);
  await flush();
  t.mock.timers.tick(10);
  await outcome;
  assert.deepEqual(requests.filter(tag => tag === "orchestration.subscribeShell"), ["orchestration.subscribeShell"]);
});

function approvals(dispatch) {
  const db = new DatabaseSync(":memory:");
  db.exec(APPROVAL_SCHEMA);
  return createApprovals({ db, dispatch });
}
const decision = (service, extra = {}) => service.decide({
  actor: "owner-desk-session", source: "desk-approval", cookie: "c", environmentId: "env", reviewedCard: "a".repeat(64),
  threadId: "thread", requestId: "request", decision: "accept",
  scope: new Set(["project"]), resolveThread: async () => ({ projectId: "project" }), ...extra,
});

test("a browser that gave up cannot cause a second dispatch while or after the server finishes", async () => {
  let release, dispatches = 0;
  const service = approvals(async (command, cookie, environment, project, card, verified, attempted) => {
    dispatches++;
    verified(); attempted();
    await new Promise(resolve => { release = resolve; });
    return { sequence: 7 };
  });
  const first = decision(service);
  await new Promise(resolve => setImmediate(resolve));
  // Repeat press while the first is still sending (the browser already aborted).
  const repeat = await decision(service);
  assert.equal(repeat.outcome, "refused");
  assert.match(repeat.detail, /already in flight/);
  release();
  assert.equal((await first).outcome, "accepted");
  assert.equal(dispatches, 1);
});

test("an ambiguous send is not retried even after the first attempt settles", async () => {
  let dispatches = 0;
  const service = approvals(async (command, cookie, environment, project, card, verified, attempted) => {
    dispatches++;
    verified(); attempted();
    throw new Error("T3 did not confirm the request.");
  });
  assert.equal((await decision(service)).outcome, "dispatch-unknown");
  const retry = await decision(service);
  assert.equal(retry.outcome, "refused");
  assert.match(retry.detail, /may have been sent/);
  assert.equal(dispatches, 1);
});

// Offline measurement of why 45 s / 50 s remain for everything else (no live T3):
// the only server paths that ever wait on the full shell are the five routes the
// browser budget covers, and every shell snapshot request carries the 120 s window.
test("only the full-shell routes read the shell, so the 45 s and 50 s budgets stay for the rest", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const calls = source.split("\n").flatMap((line, i) =>
    /\b(readT3Shell|readBoundSnapshot)\(/.test(line) && !/^\s*(async )?function|export/.test(line) ? [i + 1] : []);
  // status, approval decision, role, bootstrap cold read, bootstrap refresh
  assert.equal(calls.length, 5, `shell readers: ${calls}`);
  for (const request of source.split("\n").filter(line => line.includes('tag: "orchestration.subscribeShell"')))
    assert.match(request, /timeoutMs: FULL_SHELL_READ_TIMEOUT_MS/);
  const client = await readFile(new URL("../public/t3.js", import.meta.url), "utf8");
  // Native Questions talk to T3 over the browser socket, not the desk shell reader.
  assert.match(client, /NATIVE_QUESTIONS_DEADLINE_MS = DESK_FETCH_ABORT_MS \+ 5000/);
});

// #578: GET status alone may ask for the filtered shell, and only if this socket's own verified config says so.
for (const [label, extra, expected] of [
  ["advertised", { shellThreadFamilies: true }, { omitIdleSubagents: true }],
  ["absent", {}, {}],
  ["false", { shellThreadFamilies: false }, {}],
  ["not literally true", { shellThreadFamilies: "true" }, {}],
]) {
  test(`a capability-gated shell payload is decided from the verified config: ${label}`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "x" }));
    const sockets = fakeSocket(t, (socket, frame) => {
      if (frame.tag === "server.getConfig") socket.reply("0", { ...config, ...extra });
      if (frame.tag === "orchestration.subscribeShell") socket.chunk("1", { projects: [], threads: [] });
    });
    const shell = { tag: "orchestration.subscribeShell", snapshot: true, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS,
      payload: verified => verified?.shellThreadFamilies === true ? { omitIdleSubagents: true } : {} };
    await t3SocketRequests(new URL("http://t3.test"), "c", "env", [shell], { timeoutMs: SHELL_READ_TIMEOUT_MS });
    assert.deepEqual(sockets[0].frames.find(frame => frame.tag === "orchestration.subscribeShell").payload, expected);
  });
}

test("a filtered status read keeps the unchanged 30 s config and 120 s snapshot deadlines", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ticket: "x" }));
  const sockets = fakeSocket(t, (socket, frame) => { if (frame.tag === "server.getConfig") socket.reply("0", { ...config, shellThreadFamilies: true }); });
  const shell = { tag: "orchestration.subscribeShell", payload: () => ({ omitIdleSubagents: true }), snapshot: true, timeoutMs: FULL_SHELL_READ_TIMEOUT_MS };
  const read = t3SocketRequests(new URL("http://t3.test"), "c", "env", [shell], { timeoutMs: SHELL_READ_TIMEOUT_MS });
  const outcome = assert.rejects(read, /did not confirm/);
  await flush();
  t.mock.timers.tick(FULL_SHELL_READ_TIMEOUT_MS - 1);
  await flush();
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  await outcome;
});

test("only GET status opts into the filtered shell; approval, activity, role, bootstrap and refresh stay full", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const lines = source.split("\n");
  const opted = lines.flatMap((line, i) => line.includes("projectsOnly: true") ? [i + 1] : []);
  assert.equal(opted.length, 1, `projectsOnly callers: ${opted}`);
  assert.match(lines[opted[0] - 1], /readT3Shell\(sessionHeaders\.cookie, environment\.environmentId, undefined, \{ projectsOnly: true \}\)/);
  assert.equal(source.includes("omitIdleSubagents"), true);
  assert.equal(source.split("omitIdleSubagents").length - 1, 1, "the option name appears once, in the gated payload");
  for (const file of ["../provider-identity.mjs", "../lib/warm-bootstrap.mjs", "../lib/approval-activity.mjs", "../approvals.mjs", "../completion-shell-wake.mjs", "../lib/approval-shell-watcher.mjs"])
    assert.equal((await readFile(new URL(file, import.meta.url), "utf8")).includes("omitIdleSubagents"), false, file);
  // The status route's only shell consumer is the projects list.
  const start = lines.findIndex(line => line.includes('if (route === "status") {'));
  const end = lines.findIndex((line, i) => i > start && line.includes('if (route === "status") return json(res, desk);'));
  const region = lines.slice(start, end).join("\n").replace(/shell\.projects/g, "");
  assert.doesNotMatch(region, /shell\.(threads|archivedThreads)|shellThreads\(/);
});
