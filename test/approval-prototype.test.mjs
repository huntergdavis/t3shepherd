import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createConnection } from "node:net";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { approvalSocketRequestLimit, approvalSocketLimit, approvalSocket, listenApprovalSocket, sendApproval } from "../prototypes/approval-socket.mjs";
import { localT3ApprovalAdapter } from "../prototypes/approval-t3-adapter.mjs";
import { createApprovalPrototype } from "../prototypes/approval-broker.mjs";
import { approvalRequestIdLimit, validApprovalRequestId } from "../public/native-approval.js";
import { longApprovalId } from "./fixtures/long-approval-id.mjs";
import { approvalActivityId, approvalDigest } from "../lib/approval-activity.mjs";
import { approvalRoleRegistry } from "../lib/approval-role-registry.mjs";
import { encodeApprovalRequestId } from "../lib/approval-request-token.mjs";
import { promisify } from "node:util";
import { migrateEvidencePending } from "../lib/decision-migration.mjs";

test("interrupted evidence migration rolls back schema and quarantines nonzero legacy claims on restart", (t) => {
  const directory = mkdtempSync(join(process.cwd(), ".decision-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "roles.db");
  let db = new DatabaseSync(file);
  db.exec("CREATE TABLE decisions(issue TEXT, claim_version INTEGER, marker_seen INTEGER); INSERT INTO decisions VALUES('legacy',4,0)");
  db.close();
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE; ALTER TABLE decisions ADD COLUMN evidence_pending INTEGER NOT NULL DEFAULT 0');
    process.exit(0);
  `, file], { encoding: "utf8" });
  assert.equal(crash.status, 0, crash.stderr);
  for (let i = 0; i < 2; i++) {
    db = new DatabaseSync(file);
    migrateEvidencePending(db);
    assert.deepEqual({ ...db.prepare("SELECT claim_version,marker_seen,evidence_pending FROM decisions").get() },
      { claim_version: 4, marker_seen: 0, evidence_pending: 1 });
    db.close();
  }
});

// Filesystem Unix sockets have a byte limit independent of the checkout path.
function socketFixtureDirectory() {
  return mkdtempSync("/tmp/t3b-");
}

const target = { environmentId: "fixture", projectId: "project", threadId: "thread", requestId: "request", claimedActor: "registered-vp" };
const bindings = [
  { project: "vp-project", role: "VP", thread: target.claimedActor },
  { project: target.projectId, role: "Coordinator", thread: target.threadId },
];
const capability = { type: "live", providerSessionId: "disposable-provider" };
const createdAt = "2026-11-21T12:00:00.000Z";
const cardUpdatedAt = "2026-11-21T12:00:01.000Z";
const pending = { ...target, kind: "command", status: "pending", cardStatus: "waiting",
  title: "Read fixture file", responseCapability: capability, createdAt, cardUpdatedAt };

function authorized(dispatch) {
  return async (command, context, beforeSend) => {
    const refusal = beforeSend();
    return refusal ? { outcome: refusal } : dispatch(command, context);
  };
}

test("the approval registry refuses a missing file, a symlink and a replacement after reading roles", t => {
  const directory = mkdtempSync(join(process.cwd(), ".approval-role-file-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "roles ? # %.db");
  const other = join(directory, "other.db");
  const registry = approvalRoleRegistry(path);
  let claims = 0;
  const claim = () => ++claims;
  const createRegistry = filename => {
    const db = new DatabaseSync(filename);
    try {
      db.exec(`
        CREATE TABLE bindings(environment_id TEXT, project TEXT, role TEXT, thread TEXT, approval_authority INTEGER, until TEXT);
        INSERT INTO bindings VALUES ('fixture', 'home', 'Approvals', 'approver', 1, NULL);
      `);
    } finally {
      db.close();
    }
  };

  assert.throws(() => registry.withClaimRoles("fixture", claim), { code: "ENOENT" });
  assert.equal(existsSync(path), false);
  createRegistry(other);
  symlinkSync(other, path);
  assert.throws(() => registry.withClaimRoles("fixture", claim), /registry file changed/);
  rmSync(path);
  createRegistry(path);
  assert.equal(registry.readRoles("fixture")[0].thread, "approver");
  assert.equal(registry.withClaimRoles("fixture", claim), 1);
  renameSync(path, join(directory, "original.db"));
  assert.throws(() => registry.withClaimRoles("fixture", claim), { code: "ENOENT" });
  assert.equal(existsSync(path), false);

  renameSync(other, path);
  assert.throws(() => registry.withClaimRoles("fixture", claim), /registry file changed/);
  assert.throws(() => registry.readRoles("fixture"), /registry file changed/);
  assert.equal(claims, 1);
});

test("conditional transport receives the exact observed decision context", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const options = [{ decision: "decline", label: "No" }];
  let observed;
  const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter: {
    async readPending() { return { ...pending, nodeId: "node-1", itemId: "card-1", options }; },
    dispatchVerified: authorized((command, context) => { observed = { command, context }; return { sequence: 1 }; }),
  }});
  assert.equal((await broker.respond({ ...target, decision: "decline" })).outcome, "dispatch-recorded");
  assert.deepEqual(observed.context, { environmentId: target.environmentId, projectId: target.projectId,
    threadId: target.threadId, requestId: target.requestId, nodeId: "node-1", itemId: "card-1",
    kind: "command", createdAt, cardUpdatedAt, providerSessionId: capability.providerSessionId, options, cardContent: undefined, decision: "decline" });
  assert.notEqual(observed.context.options, options);
});

test("conditional transport receives the validated snapshot even if role lookup mutates the source card", async t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const card = { ...pending, nodeId: "node-1", options: [{ decision: "decline" }] };
  let reads = 0, received;
  const broker = createApprovalPrototype({ db, readRoles() {
    if (++reads === 2) card.options[0].decision = "accept";
    return bindings;
  }, adapter: {
    async readPending() { return card; },
    dispatchVerified: authorized((_command, context) => { received = context; return { sequence: 1 }; }),
  }});
  assert.equal((await broker.respond({ ...target, decision: "decline" })).outcome, "dispatch-recorded");
  assert.deepEqual(received.options, [{ decision: "decline" }]);
  assert.equal(card.options[0].decision, "accept");
});

test("the broker records either choice withdrawn at commit without recording a dispatch", async t => {
  for (const decision of ["accept", "decline"]) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const options = [{ decision: "accept" }, { decision: "decline" }];
    let currentOptions = options;
    let committed = null;
    let roleReads = 0;
    const broker = createApprovalPrototype({ db, readRoles() {
      if (++roleReads === 2) currentOptions = options.filter(option => option.decision !== decision);
      return bindings;
    }, adapter: {
      async readPending() { return { ...pending, nodeId: "node-1", itemId: "card-1", options }; },
      async dispatchVerified(command, context, beforeSend) {
        assert.equal(context.itemId, "card-1");
        assert.ok(context.options.some(option => option.decision === decision));
        if (!currentOptions.some(option => option.decision === command.decision))
          return { outcome: "choice-withdrawn" };
        assert.equal(beforeSend(), null);
        committed = command.decision;
        return { sequence: 1 };
      },
    }});
    const result = await broker.respond({ ...target, decision });
    assert.equal(result.outcome, "choice-withdrawn");
    assert.equal(result.sequence, null);
    assert.equal(committed, null);
    assert.equal(await broker.observeDelivery(result.attempt), "unverified");
    assert.deepEqual(db.prepare("SELECT outcome FROM prototype_approval_audit ORDER BY id").all()
      .map(row => row.outcome), ["choice-withdrawn"]);
  }
});

function fixture(t, overrides = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const calls = [];
  const adapter = {
    readPending: async () => pending,
    dispatchVerified: authorized(command => { calls.push(command); return { sequence: 0 }; }),
    readDelivery: async () => null,
    ...overrides,
  };
  return {
    broker: createApprovalPrototype({ db, adapter, readRoles: () => bindings }), calls,
    rows: () => db.prepare("SELECT * FROM prototype_approval_audit ORDER BY id").all(),
  };
}

for (const decision of ["accept", "decline"]) {
  test(`handoff ${decision} requires the original card and unique Approvals registration through claim`, async t => {
    const actor = "approver";
    const worker = { project: target.projectId, thread: target.threadId, role: "Writer" };
    const approver = { project: "home", thread: actor, role: "Approvals", approvalAuthority: 1 };
    const coordinator = { project: worker.project, thread: actor, role: "Coordinator" };
    const card = { ...pending, claimedActor: actor, cardContent: "original operation" };
    const reviewedCard = approvalDigest(card);
    const reference = approvalActivityId({ ...card, expectedEnvironmentId: card.environmentId,
      approverThreadId: actor, reviewedCard }).slice("approval-activity-".length);
    const input = { ...target, claimedActor: actor, reviewedCard, decision };

    for (const scenario of [
      { name: "rebound while reading a changed card", preflightRoles: [coordinator], changed: true, expected: "handoff-unavailable" },
      { name: "rebound before claim", claimRoles: [coordinator], expected: "handoff-unavailable" },
      { name: "another Approvals registration before claim", claimRoles: [approver, { ...approver, thread: "other" }], expected: "handoff-unavailable" },
      { name: "second binding for claimant before claim", claimRoles: [approver, coordinator], expected: "handoff-unavailable" },
      { name: "changed card with Approvals still registered", changed: true, expected: "handoff-changed" },
      { name: "digest from a different handoff", invalidDigest: true, expected: "handoff-changed" },
      { name: "matching card and Approvals registration", expected: "dispatch-recorded" },
      { name: "direct Coordinator command", direct: true, expected: "dispatch-recorded" },
    ]) await t.test(scenario.name, async () => {
      const db = new DatabaseSync(":memory:");
      try {
        let roles = scenario.direct ? [coordinator] : [approver];
        const sends = [];
        const readRoles = () => [worker, ...roles];
        const broker = createApprovalPrototype({
          db, readRoles, withClaimRoles: (environmentId, claim) => claim(readRoles(environmentId)),
          adapter: {
            async readPending() {
              await Promise.resolve();
              roles = scenario.preflightRoles ?? roles;
              return scenario.changed ? { ...card, cardContent: "changed operation" } : card;
            },
            async dispatchVerified(command, _context, beforeSend) {
              await Promise.resolve();
              roles = scenario.claimRoles ?? roles;
              const refusal = beforeSend();
              if (refusal) return { outcome: refusal };
              sends.push(command.decision);
              return { sequence: 12 };
            },
          },
        });
        const result = scenario.direct
          ? await broker.respond({ ...input, reviewedCard: undefined })
          : await broker.respond({ ...input, reviewedCard: scenario.invalidDigest ? "0".repeat(64) : reviewedCard }, reference);
        const allowed = scenario.expected === "dispatch-recorded";
        assert.deepEqual(sends, allowed ? [decision] : []);
        assert.equal(db.prepare("SELECT count(*) AS count FROM prototype_approval_audit WHERE outcome='claimed'").get().count,
          allowed ? 1 : 0);
        assert.equal(result.outcome, scenario.expected);
      } finally {
        db.close();
      }
    });
  });

  test(`handoff ${decision} excludes a registry writer until the durable claim commits`, async t => {
    const directory = mkdtempSync(join(process.cwd(), ".approval-role-lock-"));
    const rolesPath = join(directory, "roles.db");
    const writer = new DatabaseSync(rolesPath, { timeout: 0 });
    const auditPath = join(directory, "audit.db");
    const db = new DatabaseSync(auditPath);
    const auditReader = new DatabaseSync(auditPath, { readOnly: true });
    t.after(() => {
      auditReader.close();
      db.close();
      writer.close();
      rmSync(directory, { recursive: true, force: true });
    });
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE bindings(environment_id TEXT, project TEXT, role TEXT, thread TEXT, approval_authority INTEGER, until TEXT);
      INSERT INTO bindings VALUES ('fixture', 'home', 'Approvals', 'approver', 1, NULL),
                                  ('fixture', 'project', 'Writer', 'thread', 0, NULL);
    `);
    const registry = approvalRoleRegistry(rolesPath);
    const card = { ...pending, claimedActor: "approver" };
    const respond = requestId => {
      const reviewedCard = approvalDigest({ ...card, requestId });
      const reference = approvalActivityId({ ...card, requestId, reviewedCard,
        expectedEnvironmentId: card.environmentId, approverThreadId: card.claimedActor }).slice("approval-activity-".length);
      return broker.respond({ ...target, requestId, claimedActor: card.claimedActor, decision, reviewedCard }, reference);
    };
    const revoke = writer.prepare("UPDATE bindings SET until='revoked' WHERE role='Approvals'");
    const countClaims = () => auditReader.prepare("SELECT count(*) AS n FROM prototype_approval_audit WHERE outcome='claimed'").get().n;
    let attemptedRevocation = 0;
    let writerError;
    let sends = 0;
    const broker = createApprovalPrototype({ db, ...registry, adapter: {
      readPending: async request => ({ ...card, requestId: request.requestId }),
      dispatchVerified: authorized(() => {
        sends++;
        assert.equal(countClaims(), 1);
        return { sequence: 12 };
      }),
    } });
    db.function("attempt_revocation", () => {
      attemptedRevocation++;
      try { revoke.run(); } catch (error) { writerError = error; }
      return 0;
    });
    db.exec("CREATE TRIGGER probe_claim BEFORE INSERT ON prototype_approval_audit WHEN NEW.outcome='claimed' BEGIN SELECT attempt_revocation(); END");

    const result = await respond(target.requestId);
    assert.equal(attemptedRevocation, 1);
    assert.equal(writerError?.errcode, 5, "revocation must hit SQLITE_BUSY during claim insertion");
    assert.equal(result.outcome, "dispatch-recorded");
    assert.equal(sends, 1);
    writer.exec("BEGIN IMMEDIATE");
    try {
      const blocked = await respond("blocked-request");
      assert.equal(sends, 1, "a pre-existing registry writer must block the claim");
      assert.equal(attemptedRevocation, 1);
      assert.equal(blocked.attempt, null);
    } finally {
      writer.exec("ROLLBACK");
    }
    assert.equal(revoke.run().changes, 1, "revocation succeeds after the durable claim");
    assert.equal((await respond("blocked-request")).outcome, "handoff-unavailable");
    assert.equal(countClaims(), 1);
  });

  test(`prototype sends exact installed T3 command shape for ${decision}`, async (t) => {
    const { broker, calls, rows } = fixture(t);
    const result = await broker.respond({ ...target, decision });
    assert.equal(result.outcome, "dispatch-recorded");
    assert.equal(result.identityVerified, false);
    assert.deepEqual(calls, [{
      type: "runtime-request.respond", commandId: result.attempt,
      threadId: target.threadId, requestId: target.requestId, decision,
    }]);
    assert.deepEqual(rows().map(({ outcome, sequence }) => [outcome, sequence]),
      [["claimed", null], ["dispatching", null], ["dispatch-recorded", 0]]);
    assert.ok(rows().every(({ claimed_actor }) => claimed_actor === "registered-vp"));
    assert.equal(await broker.observeDelivery(result.attempt), "unverified");
  });
}

test("prototype refuses mismatched, stale and unsupported requests without dispatch", async (t) => {
  for (const state of [
    { ...pending, environmentId: "other" }, { ...pending, projectId: "other" }, { ...pending, threadId: "other" },
    { ...pending, requestId: "other" }, { ...pending, status: "resolved", decision: "decline" },
    { ...pending, responseCapability: { type: "not_resumable" } },
    { ...pending, responseCapability: { type: "live" } }, { ...pending, kind: "user_input" }, null,
  ]) {
    const { broker, calls } = fixture(t, { readPending: async () => state });
    assert.equal((await broker.respond({ ...target, decision: "accept" })).outcome, "not-actionable");
    assert.deepEqual(calls, []);
  }
  const { broker, calls } = fixture(t);
  for (const decision of ["acceptForSession", "acceptAlways", "cancel"])
    assert.equal((await broker.respond({ ...target, decision })).outcome, "invalid-request");
  assert.deepEqual(calls, []);
});

test("prototype claims a denial before a concurrent accept and preserves it across database reopen", async (t) => {
  const directory = mkdtempSync("prototype-approval-");
  const path = join(directory, "audit.db");
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const commands = [];
  const adapter = {
    async readPending() { return pending; },
    async dispatchVerified(command, _context, beforeSend) {
      const refusal = beforeSend();
      if (refusal) return { outcome: refusal };
      commands.push(command);
      if (command.decision === "decline") {
        entered.resolve();
        await waiting.promise;
      }
      return { sequence: 7 };
    },
  };
  const first = createApprovalPrototype({ db, adapter, readRoles: () => bindings });
  const deny = first.respond({ ...target, decision: "decline" });
  await entered.promise;
  try {
    const accept = await createApprovalPrototype({ db, adapter, readRoles: () => bindings }).respond({ ...target, decision: "accept" });
    assert.equal(accept.outcome, "duplicate");
  } finally {
    waiting.resolve(pending);
    await deny;
  }
  assert.equal((await deny).outcome, "dispatch-recorded");
  db.close();
  db = new DatabaseSync(path);
  assert.equal((await createApprovalPrototype({ db, adapter, readRoles: () => bindings }).respond({ ...target, decision: "accept" })).outcome, "duplicate");
  assert.deepEqual(commands.map(({ decision }) => decision), ["decline"]);
});

test("prototype audits missing confirmation as unknown and never issues a fresh replay", async (t) => {
  for (const invalid of [{}, { sequence: -1 }, { sequence: "7" }]) {
    const { broker, rows } = fixture(t, { dispatchVerified: authorized(() => invalid) });
    const result = await broker.respond({ ...target, decision: "accept" });
    assert.equal(result.outcome, "dispatch-unknown");
    assert.equal((await broker.respond({ ...target, decision: "accept" })).outcome, "duplicate");
    assert.ok(!rows().some(({ outcome }) => outcome === "dispatch-recorded"));
  }
});

test("prototype audits correlated provider delivery separately from recorded dispatch", async (t) => {
  let evidence;
  const { broker, rows } = fixture(t, { readDelivery: async () => evidence });
  const result = await broker.respond({ ...target, decision: "accept" });
  evidence = { attempt: result.attempt, sequence: 1, outcome: "provider-delivered" };
  assert.equal(await broker.observeDelivery(result.attempt), "unverified");
  evidence = { ...evidence, sequence: 0, outcome: "provider-delivery-failed" };
  assert.equal(await broker.observeDelivery(result.attempt), "provider-delivery-failed");
  assert.equal(await broker.observeDelivery(result.attempt), "provider-delivery-failed");
  assert.deepEqual(rows().map(({ outcome }) => outcome),
    ["claimed", "dispatching", "dispatch-recorded", "provider-delivery-failed"]);
});

test("an unregistered claim or revoked registration cannot dispatch", async (t) => {
  const { broker, calls, rows } = fixture(t);
  assert.equal((await broker.respond({ ...target, claimedActor: "worker", decision: "accept" })).outcome,
    "role-unresolved");
  assert.equal(rows()[0].claimed_actor, "worker");
  assert.deepEqual(calls, []);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let granted = true;
  const revocable = createApprovalPrototype({
    db, readRoles: () => granted ? bindings : [],
    adapter: {
      async readPending() { granted = false; return pending; },
      dispatchVerified: authorized(command => { calls.push(command); return { sequence: 1 }; }),
    },
  });
  assert.equal((await revocable.respond({ ...target, decision: "decline" })).outcome, "role-unresolved");
  assert.deepEqual(calls, []);
});

test("the procedural hierarchy restricts coordinators to their own workers and reserves VPs for the owner", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const roles = [...bindings, { project: "project", role: "Reviewer 2", thread: "worker" }];
  const calls = [];
  const broker = createApprovalPrototype({
    db, readRoles: () => roles,
    adapter: {
      async readPending(exact) { return { ...pending, ...exact }; },
      dispatchVerified: authorized(command => { calls.push(command); return { sequence: 5 }; }),
    },
  });
  const subordinate = { ...target, threadId: "worker", claimedActor: target.threadId, decision: "decline" };
  for (const [input, reason] of [
    [{ ...subordinate, projectId: "other" }, "role-unresolved"],
    [{ ...subordinate, claimedActor: "worker" }, "self-approval"],
    [{ ...subordinate, threadId: target.claimedActor, projectId: "vp-project" }, "owner-required"],
  ]) assert.equal((await broker.respond(input)).outcome, reason);
  roles.push({ project: "project", role: "Writer", thread: "worker" });
  assert.equal((await broker.respond(subordinate)).outcome, "role-unresolved");
  roles.pop();
  assert.deepEqual(calls, []);
  assert.equal((await broker.respond(subordinate)).outcome, "dispatch-recorded");
  const remoteWorker = { ...target, projectId: "remote", threadId: "remote-worker", decision: "accept" };
  roles.push({ project: "remote", role: "Worker", thread: remoteWorker.threadId });
  assert.equal((await broker.respond({ ...remoteWorker, claimedActor: target.threadId })).outcome, "outside-role-scope");
  assert.equal((await broker.respond(remoteWorker)).outcome, "dispatch-recorded");
  assert.deepEqual(calls.map(({ threadId, decision }) => [threadId, decision]),
    [["worker", "decline"], ["remote-worker", "accept"]]);
});

test("the local command relays only approval data to a disposable broker", async (t) => {
  const directory = socketFixtureDirectory();
  const path = join(directory, "broker.sock");
  const { broker, calls } = fixture(t);
  const server = approvalSocket(broker.respond);
  server.listen(path);
  await once(server, "listening");
  try {
    const reply = await sendApproval(path, { ...target, decision: "decline" });
    assert.equal(reply.outcome, "dispatch-recorded");
    assert.equal(reply.identityVerified, false);
    assert.equal(calls[0].decision, "decline");
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});

function nativeApprovalFixture(t, bearer = false) {
  const cookie = "disposable-cookie";
  const card = {
    id: "card", type: "approval_request", status: "waiting", threadId: target.threadId,
    requestId: target.requestId, requestKind: "command", nodeId: "node", updatedAt: cardUpdatedAt, title: pending.title,
  };
  const fixture = {
    environmentId: target.environmentId,
    projection: {
      thread: { id: target.threadId, projectId: target.projectId },
      runtimeRequests: [{ ...pending, id: target.requestId, nodeId: "node" }],
      turnItems: [card],
    },
    nativeThreads: new Map([...bindings, { thread: "approver", project: "home" }].map(({ thread, project }) => [thread, {
      id: thread, projectId: project, lineage: { parentThreadId: null, relationshipToParent: null },
    }])),
    dropProjection: false,
    dropReceipt: false,
    onTicket: () => {},
    onDispatch: () => {},
  };
  const requests = [];
  const frames = [];
  const sockets = [];
  const originalSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalSocket; });
  globalThis.WebSocket = class {
    constructor(url) {
      assert.equal(url.origin, "ws://127.0.0.1:3773");
      assert.equal(url.searchParams.get("wsTicket"), "disposable-ticket");
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(message) {
      const frame = JSON.parse(message);
      frames.push({ socket: this, frame });
      if (fixture.dropProjection && frame.tag === "orchestration.getThreadProjection") {
        queueMicrotask(() => this.onclose?.());
        return;
      }
      let value;
      if (frame.tag === "server.getConfig") value = { environment: { environmentId: fixture.environmentId } };
      else if (frame.tag === "orchestration.getThreadProjection")
        value = ["actor", "parent"].includes(frame.id) ? { thread: fixture.nativeThreads.get(frame.payload.threadId) } : fixture.projection;
      else {
        assert.equal(frame.tag, "orchestration.dispatchCommand");
        fixture.onDispatch(frame.payload);
        if (fixture.dropReceipt) {
          queueMicrotask(() => this.onclose?.());
          return;
        }
        value = { sequence: 17 };
      }
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
        _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value },
      }) }));
    }
    close() { this.closed = true; }
  };
  const adapter = localT3ApprovalAdapter({ ...(bearer ? { bearerToken: cookie } : { cookie }), request: async (url, options) => {
    requests.push(url.pathname);
    fixture.onTicket(requests.length);
    assert.equal(url.origin, "http://127.0.0.1:3773");
    if (bearer) {
      assert.equal(options.headers.authorization, `Bearer ${cookie}`);
      assert.equal(options.headers.cookie, undefined);
    } else assert.equal(options.headers.cookie, cookie);
    assert.equal(options.method, "POST");
    assert.equal(url.pathname, "/api/auth/websocket-ticket/rpc");
    return Response.json({ ticket: "disposable-ticket" });
  }});
  return { adapter, fixture, requests, frames, sockets, card, cookie };
}

for (const decision of ["accept", "decline"]) {
  test(`bearer ${decision} uses the verified socket`, async t => {
    const { adapter, frames, card } = nativeApprovalFixture(t, true);
    card.options = [{ decision, label: "Current choice" }];
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
    const result = await broker.respond({ ...target, decision });
    assert.equal(result.outcome, "dispatch-recorded");
    const sends = frames.filter(item => item.frame.tag === "orchestration.dispatchCommand");
    assert.equal(sends.length, 1);
    assert.ok(frames.some(item => item.socket === sends[0].socket && item.frame.tag === "orchestration.getThreadProjection"));
  });
}

for (const decision of ["accept", "decline"]) {
  test(`native ${decision} verifies the final card and dispatches on the same socket`, async (t) => {
    const { adapter, fixture, requests, frames, sockets, cookie, card } = nativeApprovalFixture(t);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    card.options = [{ decision, label: "Current choice" }];
    const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
    fixture.onDispatch = command => {
      const claim = db.prepare("SELECT attempt,decision FROM prototype_approval_audit WHERE outcome='claimed'").get();
      assert.equal(claim.attempt, command.commandId);
      assert.equal(claim.decision, decision);
    };
    const result = await broker.respond({ ...target, decision });
    assert.equal(result.outcome, "dispatch-recorded");
    assert.equal(result.sequence, 17);
    assert.equal(requests.length, 2);
    const reads = [["server.getConfig", {}], ["orchestration.getThreadProjection", { threadId: target.claimedActor }],
      ["orchestration.getThreadProjection", { threadId: target.threadId }]];
    assert.deepEqual(frames.map(({ frame }) => [frame.tag, frame.payload]), [...reads, ...reads,
      ["orchestration.dispatchCommand", {
        type: "runtime-request.respond", commandId: result.attempt, threadId: target.threadId,
        requestId: target.requestId, decision,
      }]]);
    assert.equal(sockets.length, 2);
    assert.deepEqual(frames.map(({ socket }) => sockets.indexOf(socket)), [0, 0, 0, 1, 1, 1, 1]);
    assert.ok(sockets.every(socket => socket.closed));
    assert.equal(await broker.observeDelivery(result.attempt), "unverified");
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM prototype_approval_audit").all()).includes(cookie));
  });
}

test("changes on the final native socket never claim or send", async (t) => {
  const { adapter, fixture, frames, card } = nativeApprovalFixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
  for (const [change, expected] of [
    [() => { fixture.environmentId = "foreign"; }, "approval-changed"],
    [() => { card.options = [{ decision: "decline" }]; }, "choice-withdrawn"],
    [() => { card.prompt = "Changed request details"; }, "approval-changed"],
    [() => { card.updatedAt = "2026-11-21T12:00:03.000Z"; }, "approval-changed"],
    [() => { fixture.projection.runtimeRequests[0].createdAt = "2026-11-21T12:00:02.000Z"; }, "approval-changed"],
  ]) {
    fixture.environmentId = target.environmentId;
    card.options = [{ decision: "accept" }];
    card.prompt = "Initial request details";
    card.updatedAt = cardUpdatedAt;
    fixture.projection.runtimeRequests[0].createdAt = createdAt;
    let tickets = 0;
    fixture.onTicket = () => { if (++tickets === 2) change(); };
    const result = await broker.respond({ ...target, decision: "accept" });
    assert.equal(result.outcome, expected);
    assert.equal(result.attempt, null);
  }
  assert.equal(db.prepare("SELECT count(*) AS count FROM prototype_approval_observations").get().count, 0);
  assert.ok(!frames.some(({ frame }) => frame.tag === "orchestration.dispatchCommand"));
});

for (const decision of ["accept", "decline"]) {
  test(`the final socket refuses ${decision} when the approval explanation changes at the same timestamp`, async (t) => {
    const { adapter, fixture, frames, card } = nativeApprovalFixture(t);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    card.fullAccessOverride = "ask_rule";
    card.options = [{ decision, label: "Current choice" }];
    fixture.onTicket = count => {
      if (count === 2) card.fullAccessOverride = "provider_check";
    };
    const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
    const result = await broker.respond({ ...target, decision });
    assert.equal(result.outcome, "approval-changed");
    assert.equal(result.attempt, null);
    assert.ok(!frames.some(({ frame }) => frame.tag === "orchestration.dispatchCommand"));
    assert.deepEqual(db.prepare("SELECT outcome FROM prototype_approval_audit ORDER BY id").all().map(row => row.outcome),
      ["approval-changed"]);
  });
}

test("a failed durable preparation rolls back before send and permits an explicit retry", async (t) => {
  const { adapter, frames } = nativeApprovalFixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
  const respond = () => broker.respond({ ...target, decision: "decline" });
  for (const [table, when] of [
    ["prototype_approval_observations", ""],
    ["prototype_approval_audit", "WHEN NEW.outcome = 'dispatching'"],
  ]) {
    db.exec(`CREATE TEMP TRIGGER fail_preparation BEFORE INSERT ON ${table} ${when} BEGIN
      SELECT RAISE(ABORT, 'disposable SQLite failure');
    END`);
    const result = await respond();
    assert.equal(result.outcome, "preflight-unavailable");
    assert.equal(result.attempt, null);
    assert.ok(!frames.some(({ frame }) => frame.tag === "orchestration.dispatchCommand"));
    assert.equal(db.prepare("SELECT count(*) AS count FROM prototype_approval_observations").get().count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM prototype_approval_audit WHERE outcome='claimed'").get().count, 0);
    db.exec("DROP TRIGGER fail_preparation");
  }
  assert.equal((await respond()).outcome, "dispatch-recorded");
  assert.equal(frames.filter(({ frame }) => frame.tag === "orchestration.dispatchCommand").length, 1);
});

test("native recovery retries a lost preflight and reconciles a lost receipt without replay", async (t) => {
  const { adapter, fixture, frames, card } = nativeApprovalFixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
  const respond = () => broker.respond({ ...target, decision: "decline" });
  const sends = () => frames.filter(({ frame }) => frame.tag === "orchestration.dispatchCommand").length;
  fixture.onTicket = count => { if (count === 2) fixture.dropProjection = true; };
  assert.equal((await respond()).outcome, "preflight-unavailable");
  assert.equal(sends(), 0);
  fixture.dropProjection = false;
  fixture.dropReceipt = true;
  const result = await respond();
  assert.equal(result.outcome, "dispatch-unknown");
  assert.equal(sends(), 1);
  const retry = await createApprovalPrototype({ db, readRoles: () => bindings, adapter })
    .respond({ ...target, decision: "accept" });
  assert.equal(retry.outcome, "duplicate");
  assert.equal(retry.attempt, result.attempt);
  const inspect = () => broker.inspect({ claimedActor: target.claimedActor, attempt: result.attempt });
  assert.equal((await inspect()).requestState, "pending");
  const request = fixture.projection.runtimeRequests[0];
  request.status = "resolved";
  card.status = "resolved";
  request.decision = "decline";
  assert.deepEqual(await inspect(), {
    attempt: result.attempt, outcome: "dispatch-unknown", sequence: null, requestState: "same-decision-observed",
  });
  request.decision = "accept";
  assert.equal((await inspect()).requestState, "different-decision-observed");
  request.createdAt = "2026-11-21T12:00:04.000Z";
  assert.equal((await inspect()).requestState, "unverified");
  assert.deepEqual(await broker.inspect({ claimedActor: "someone-else", attempt: result.attempt }),
    { outcome: "attempt-unavailable" });
  assert.equal(sends(), 1);
});

test("role failures before and after preflight audit the exact attempted decision without dispatch", async (t) => {
  for (const failsAt of [1, 2, 3]) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    let reads = 0;
    let preflights = 0;
    const broker = createApprovalPrototype({
      db,
      readRoles() {
        if (++reads === failsAt) throw new Error("private SQLite diagnostic");
        return bindings;
      },
      adapter: {
        async readPending() { preflights++; return pending; },
        dispatchVerified: authorized(() => assert.fail("role errors must never dispatch")),
      },
    });
    const refusal = await broker.respond({ ...target, decision: "decline" });
    assert.equal(refusal.outcome, "roles-unavailable");
    assert.equal(preflights, failsAt === 1 ? 0 : 1);
    const rows = db.prepare("SELECT claimed_actor, target, decision, outcome FROM prototype_approval_audit").all();
    assert.deepEqual(rows.map(Object.values), [[
      target.claimedActor, JSON.stringify([target.environmentId, target.projectId, target.threadId, target.requestId]),
      "decline", "roles-unavailable",
    ]]);
    assert.doesNotMatch(JSON.stringify({ refusal, rows }), /private SQLite diagnostic/);
  }
});

test("disposable broker shuts down, preserves active sockets and recovers stale sockets without losing audits", async (t) => {
  const desk = socketFixtureDirectory();
  const children = [];
  t.after(async () => {
    for (const { child, done } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
    }
    rmSync(desk, { recursive: true, force: true });
  });
  const credential = join(desk, "disposable-session");
  writeFileSync(credential, "disposable-cookie", { mode: 0o600 });
  const path = join(desk, "approval-broker", "broker.sock");

  function start() {
    const fd = openSync(credential, "r");
    let child;
    try {
      child = spawn(process.execPath, ["scripts/approval-broker.mjs", "serve"], {
        env: { ...process.env, DESK_DATA: desk },
        stdio: ["ignore", "ignore", "pipe", fd],
      });
    } finally {
      closeSync(fd);
    }
    const done = once(child, "close");
    const ready = new Promise((resolve) => {
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (part) => {
        stderr += part;
        if (stderr.includes("Approval broker ready.")) resolve(true);
      });
      child.once("close", () => resolve(false));
    });
    const handle = { child, done, ready };
    children.push(handle);
    return handle;
  }

  async function requireReady(handle) {
    assert.equal(await handle.ready, true, "disposable broker must listen");
  }
  const request = { ...target, decision: "decline" };
  const first = start();
  await requireReady(first);
  assert.equal((await sendApproval(path, request)).outcome, "roles-unavailable");

  const competing = start();
  assert.equal(await competing.ready, false);
  assert.deepEqual(await competing.done, [1, null]);
  assert.equal((await sendApproval(path, request)).outcome, "roles-unavailable", "original listener still serves");

  first.child.kill("SIGTERM");
  assert.deepEqual(await first.done, [0, null]);
  assert.equal(existsSync(path), false, "orderly close removes the socket");

  const second = start();
  await requireReady(second);
  second.child.kill("SIGKILL");
  assert.deepEqual(await second.done, [null, "SIGKILL"]);
  assert.equal(existsSync(path), true, "forced exit leaves a stale socket");

  const third = start();
  await requireReady(third);
  assert.equal((await sendApproval(path, request)).outcome, "roles-unavailable");
  third.child.kill("SIGTERM");
  assert.deepEqual(await third.done, [0, null]);

  const audit = new DatabaseSync(join(desk, "approval-broker", "audit.db"), { readOnly: true });
  try {
    const rows = audit.prepare("SELECT outcome FROM prototype_approval_audit ORDER BY id").all();
    assert.deepEqual(rows.map(({ outcome }) => outcome), Array(3).fill("roles-unavailable"));
  } finally {
    audit.close();
  }

  writeFileSync(path, "non-socket file");
  const refused = start();
  assert.equal(await refused.ready, false);
  assert.deepEqual(await refused.done, [1, null]);
  assert.equal(readFileSync(path, "utf8"), "non-socket file");
});

test("only the exact native approval item's options can authorize a decision before a durable claim", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { adapter, fixture, frames, card: exact } = nativeApprovalFixture(t);
  const allow = { decision: "accept", label: "Approve" };
  const decline = { decision: "decline", label: "Decline" };
  const unrelated = [
    { ...exact, nodeId: "different-node", options: [allow] },
    { ...exact, requestId: "different-request", options: [allow] },
    { ...exact, threadId: "different-thread", options: [allow] },
  ];
  fixture.projection.turnItems = unrelated;
  const broker = createApprovalPrototype({ db, readRoles: () => bindings, adapter });
  const respond = (decision) => broker.respond({ ...target, decision });
  const outcomes = () => db.prepare("SELECT outcome FROM prototype_approval_audit ORDER BY id").all()
    .map(({ outcome }) => outcome);

  assert.equal((await respond("accept")).outcome, "not-actionable");
  fixture.projection.turnItems = [...unrelated, exact, exact];
  assert.equal((await respond("accept")).outcome, "not-actionable");
  fixture.projection.turnItems = [...unrelated, { ...exact, options: [] }];
  assert.equal((await respond("accept")).outcome, "decision-unavailable");
  assert.equal((await respond("decline")).outcome, "decision-unavailable");
  fixture.projection.turnItems = [...unrelated, { ...exact, options: [decline] }];
  assert.equal((await respond("accept")).outcome, "decision-unavailable");
  assert.deepEqual(outcomes(), [
    "not-actionable", "not-actionable", "decision-unavailable", "decision-unavailable", "decision-unavailable",
  ]);
  assert.equal((await respond("decline")).outcome, "dispatch-recorded");
  const sends = frames.filter(({ frame }) => frame.tag === "orchestration.dispatchCommand");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].frame.payload.decision, "decline");
  assert.equal(outcomes().filter(outcome => outcome === "claimed").length, 1);
});

test("loopback preflight refuses shared IDs on a foreign socket and never reconnects after a loss", async (t) => {
  const { adapter, fixture, frames, sockets } = nativeApprovalFixture(t);
  fixture.environmentId = "foreign";
  assert.equal(await adapter.readPending(target), null);
  assert.deepEqual(frames.map(({ frame }) => frame.tag), ["server.getConfig"]);
  fixture.environmentId = target.environmentId;
  fixture.dropProjection = true;
  await assert.rejects(adapter.readPending(target), /RPC did not complete/);
  assert.equal(sockets.length, 2);
  assert.ok(sockets.every(socket => socket.closed));
});

test("serve and respond reject an overlong DESK_DATA socket path without creating a truncated socket", (t) => {
  const directory = socketFixtureDirectory();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const desk = join(directory, "x".repeat(131 - Buffer.byteLength(join(directory, "approval-broker/broker.sock")) - 1));
  const path = join(desk, "approval-broker", "broker.sock");
  assert.equal(Buffer.byteLength(path), 131);
  const credential = join(directory, "disposable-session");
  writeFileSync(credential, "disposable-cookie", { mode: 0o600 });
  const fd = openSync(credential, "r");
  try {
    for (const args of [
      ["serve"],
      ["respond", target.claimedActor, target.environmentId, target.projectId, target.threadId, target.requestId, "accept"],
    ]) {
      const result = spawnSync(process.execPath, ["scripts/approval-broker.mjs", ...args], {
        env: { ...process.env, DESK_DATA: desk },
        stdio: ["ignore", "pipe", "pipe", fd],
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(existsSync(Buffer.from(path).subarray(0, 107).toString()), false,
        "no truncated socket may be created");
      assert.equal(existsSync(path), false);
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /socket path exceeds 107 bytes/);
      assert.doesNotMatch(result.stderr, /broker ready/);
    }
  } finally {
    closeSync(fd);
  }
});

test("broker accepts a 107-byte pathname and rejects a 108-byte multibyte pathname", async (t) => {
  const directory = socketFixtureDirectory();
  const basename = "x".repeat(106 - Buffer.byteLength(directory) - 1);
  const valid = join(directory, basename + "x");
  const long = join(directory, basename + "é");
  const server = approvalSocket(async () => ({ outcome: "fixture" }));
  t.after(async () => {
    if (server.listening) await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(Buffer.byteLength(valid), 107);
  assert.equal(Buffer.byteLength(long), 108);
  await assert.rejects(listenApprovalSocket(server, long), { code: "BROKER_SOCKET_PATH_TOO_LONG" });
  await assert.rejects(sendApproval(long, {}), { code: "BROKER_SOCKET_PATH_TOO_LONG" });
  assert.equal(server.listening, false);
  await listenApprovalSocket(server, valid);
  assert.deepEqual(await sendApproval(valid, {}), { outcome: "fixture" });
});

test("prototype scopes all role reads to the request environment", async t => {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  const seen = [];
  const broker = createApprovalPrototype({ db, readRoles(environmentId) { seen.push(environmentId); return environmentId === target.environmentId ? bindings : []; },
    adapter: { async readPending() { return pending; }, dispatchVerified: authorized(() => ({ sequence: 1 })) } });
  assert.equal((await broker.respond({ ...target, decision: "accept" })).outcome, "dispatch-recorded");
  assert.deepEqual(seen, [target.environmentId, target.environmentId, target.environmentId]);
});

test("a transport declaration and an unconditional operation cannot authorize a claim", async (t) => {
  const { broker, calls, rows } = fixture(t, {
    dispatchVerified: undefined,
    environmentBoundDispatch: true,
    dispatch() { assert.fail("unconditional dispatch must not be called"); },
  });
  assert.equal((await broker.respond({ ...target, decision: "decline" })).outcome, "environment-binding-unavailable");
  assert.deepEqual(calls, []);
  assert.deepEqual(rows().map(({ outcome }) => outcome), ["environment-binding-unavailable"]);
});

test("registered Approvals can accept workers and decline Coordinators across projects with exact audit scope", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const approver = { project: "home", role: "Approvals", approvalAuthority: 1, thread: "approver" };
  const roles = [...bindings, approver, { project: "workers", thread: "worker", role: "Writer" }];
  const calls = [];
  const broker = createApprovalPrototype({
    db, readRoles: () => roles,
    adapter: {
      readPending: async (request) => ({ ...pending, ...request, cardStatus: "waiting", title: "Review exact operation",
        ...(request.threadId === target.threadId ? {
          options: [{ decision: "decline", label: "Do not continue", warning: "Stops operation" }],
          cardContent: "review fixture decline only",
        } : {}),
      }),
      dispatchVerified: authorized(command => { calls.push(command); return { sequence: 23 }; }),
    },
  });
  const response = async (input) => {
    const request = { ...target, claimedActor: approver.thread, decision: "decline", ...input };
    const review = await broker.review(request);
    return broker.respond({ ...request, reviewedCard: review.reviewedCard });
  };
  assert.equal((await broker.respond({ ...target, claimedActor: approver.thread, decision: "decline" })).outcome, "review-required");
  assert.equal((await broker.respond({ ...target, claimedActor: approver.thread, decision: "decline", reviewedCard: "0".repeat(64) })).outcome, "review-required");
  const contextual = await broker.review({ ...target, claimedActor: approver.thread });
  assert.deepEqual(contextual.choices, ["decline"]);
  assert.deepEqual(contextual.options, [{ decision: "decline", label: "Do not continue", warning: "Stops operation" }]);
  assert.equal((await broker.respond({ ...target, claimedActor: approver.thread, decision: "accept",
    reviewedCard: contextual.reviewedCard })).outcome, "decision-unavailable");
  assert.equal((await response({})).outcome, "dispatch-recorded");
  assert.equal((await response({ decision: "accept" })).outcome, "duplicate");
  assert.equal((await response({ threadId: "worker", projectId: "workers", decision: "accept" })).outcome, "dispatch-recorded");
  assert.equal((await response({ threadId: target.claimedActor, projectId: "vp-project" })).outcome, "owner-required");
  assert.equal((await response({ threadId: approver.thread, projectId: "home" })).outcome, "self-approval");
  assert.equal((await response({ claimedActor: target.claimedActor, threadId: approver.thread, projectId: "home" })).outcome, "owner-required");
  assert.equal((await response({ requestId: "always", decision: "acceptAlways" })).outcome, "invalid-request");
  approver.approvalAuthority = 0;
  assert.equal((await response({ requestId: "legacy-label" })).outcome, "outside-role-scope");
  assert.deepEqual(calls.map(({ threadId, requestId, decision }) => [threadId, requestId, decision]),
    [[target.threadId, target.requestId, "decline"], ["worker", target.requestId, "accept"]]);
  const audit = db.prepare("SELECT claimed_actor,decision,sequence FROM prototype_approval_audit WHERE outcome='dispatch-recorded' ORDER BY id").all();
  assert.deepEqual(audit.map(row => Object.values(row)), [["approver", "decline", 23], ["approver", "accept", 23]]);
});

for (const decision of ["accept", "decline"]) {
  test(`Approvals cannot ${decision} a blank or placeholder card even with its matching digest`, async t => {
    const { adapter, frames, card } = nativeApprovalFixture(t);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const roles = [...bindings, { project: "home", thread: "approver", role: "Approvals", approvalAuthority: 1 }];
    const broker = createApprovalPrototype({ db, adapter, readRoles: () => roles });
    const input = { ...target, claimedActor: "approver", decision };
    card.options = [{ decision }];
    for (const prompt of ["   ", "Muse requests permission"]) {
      card.title = "";
      card.prompt = prompt;
      const observed = await adapter.readPending(input);
      assert.deepEqual(await broker.review(input), { outcome: "not-actionable" });
      assert.equal((await broker.respond({ ...input, reviewedCard: approvalDigest(observed) })).outcome, "not-actionable");
    }
    assert.ok(!frames.some(({ frame }) => frame.tag === "orchestration.dispatchCommand"));
    assert.deepEqual(db.prepare("SELECT outcome FROM prototype_approval_audit ORDER BY id").all().map(row => row.outcome),
      ["not-actionable", "not-actionable"]);

    card.prompt = "Inspect fixture file before proceeding.";
    const review = await broker.review(input);
    assert.equal(review.outcome, "review-ready");
    assert.deepEqual(review.choices, [decision]);
    assert.equal((await broker.respond({ ...input, reviewedCard: review.reviewedCard })).outcome, "dispatch-recorded");
    assert.equal(frames.filter(({ frame }) => frame.tag === "orchestration.dispatchCommand").length, 1);
  });

  test(`final native socket refuses ${decision} for a matching but unactionable card`, async t => {
    const { adapter, frames, card } = nativeApprovalFixture(t);
    card.options = [{ decision }];
    const command = { type: "runtime-request.respond", commandId: "fixture", threadId: target.threadId,
      requestId: target.requestId, decision };
    for (const prompt of ["", "Muse requests permission"]) {
      card.title = "";
      card.prompt = prompt;
      const observed = await adapter.readPending(target);
      const expected = { ...observed, decision, providerSessionId: capability.providerSessionId };
      assert.deepEqual(await adapter.dispatchVerified(command, expected, () => assert.fail("must not claim")),
        { outcome: "approval-changed" });
    }
    assert.ok(!frames.some(({ frame }) => frame.tag === "orchestration.dispatchCommand"));
  });

  test(`final socket refuses ${decision} when a reviewed card becomes a placeholder`, async t => {
    const { adapter, fixture, frames, card } = nativeApprovalFixture(t);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const roles = [...bindings, { project: "home", thread: "approver", role: "Approvals", approvalAuthority: 1 }];
    const broker = createApprovalPrototype({ db, adapter, readRoles: () => roles });
    const input = { ...target, claimedActor: "approver", decision };
    card.options = [{ decision }];
    const review = await broker.review(input);
    assert.equal(review.outcome, "review-ready");
    fixture.onTicket = count => {
      if (count === 3) Object.assign(card, { title: "", prompt: "Muse requests permission" });
    };
    assert.equal((await broker.respond({ ...input, reviewedCard: review.reviewedCard })).outcome, "approval-changed");
    assert.ok(!frames.some(({ frame }) => frame.tag === "orchestration.dispatchCommand"));
    assert.deepEqual(db.prepare("SELECT outcome FROM prototype_approval_audit").all().map(row => row.outcome),
      ["approval-changed"]);
  });
}

test("long Claude-shaped IDs survive socket review, both choices, database reopen and inspect without prefix collisions", async t => {
  const directory = socketFixtureDirectory();
  const socketPath = join(directory, "broker.sock");
  const database = join(directory, "audit.db");
  const { adapter, fixture, card, frames } = nativeApprovalFixture(t);
  const approver = { project: "home", thread: "approver", role: "Approvals", approvalAuthority: 1 };
  let broker, db;
  const start = () => {
    db = new DatabaseSync(database);
    broker = createApprovalPrototype({ db, adapter, readRoles: () => [...bindings, approver] });
  };
  start();
  const server = approvalSocket(input => input.action === "review" ? broker.review(input)
    : input.action === "inspect" ? broker.inspect(input) : broker.respond(input));
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const ids = [longApprovalId("1"), longApprovalId("2")];
  assert.ok(ids[0].length > 256);
  assert.equal(ids[0].slice(0, -1), ids[1].slice(0, -1));
  const attempts = [];
  for (const [index, decision] of ["accept", "decline"].entries()) {
    const request = fixture.projection.runtimeRequests[0];
    const requestId = ids[index];
    request.id = card.requestId = requestId;
    request.nodeId = card.nodeId = "node:runtime-request:" + encodeURIComponent(requestId);
    card.id = "turn-item:runtime-request:" + encodeURIComponent(requestId);
    card.options = [{ decision }];
    const input = { ...target, requestId, claimedActor: approver.thread };
    const review = await sendApproval(socketPath, { action: "review", ...input });
    assert.equal(review.outcome, "review-ready");
    assert.deepEqual(review.choices, [decision]);
    const result = await sendApproval(socketPath, { ...input, decision, reviewedCard: review.reviewedCard });
    assert.equal(result.outcome, "dispatch-recorded");
    attempts.push(result.attempt);
    if (index === 0) { db.close(); start(); }
    assert.deepEqual(await sendApproval(socketPath, { action: "inspect", claimedActor: approver.thread, attempt: result.attempt }),
      { outcome: "dispatch-recorded", attempt: result.attempt, sequence: 17, requestState: "pending" });
    assert.equal((await sendApproval(socketPath, { ...input, decision, reviewedCard: review.reviewedCard })).outcome, "duplicate");
  }
  assert.deepEqual(frames.filter(({ frame }) => frame.tag === "orchestration.dispatchCommand")
    .map(({ frame }) => [frame.payload.requestId, frame.payload.decision]), [[ids[0], "accept"], [ids[1], "decline"]]);
  assert.deepEqual(db.prepare("SELECT target FROM prototype_approval_audit WHERE outcome='claimed' ORDER BY id")
    .all().map(row => JSON.parse(row.target).at(-1)), ids);
  assert.deepEqual(attempts.map(attempt => JSON.parse(db.prepare("SELECT approval FROM prototype_approval_observations WHERE attempt=?")
    .get(attempt).approval).requestId), ids);
});

test("request ID byte limits reject invalid input before reading or dispatching", async t => {
  const exact = "🧪".repeat(approvalRequestIdLimit / 4);
  assert.equal(Buffer.byteLength(exact), approvalRequestIdLimit);
  assert.equal(validApprovalRequestId(exact), true);
  for (const requestId of [exact + "x", " " + exact, "embedded\0NUL", "\ud800"]) {
    assert.equal(validApprovalRequestId(requestId), false);
  }
  const { broker, calls, rows } = fixture(t);
  assert.equal((await broker.respond({ ...target, requestId: exact + "x", decision: "accept" })).outcome, "invalid-request");
  assert.equal((await broker.review({ ...target, requestId: exact + "x" })).outcome, "invalid-request");
  assert.deepEqual(calls, []);
  assert.equal(JSON.parse(rows()[0].target).at(-1), null);
});

test("broker socket bounds encoded bytes independently in each direction and preserves split UTF-8", async t => {
  const directory = socketFixtureDirectory(), socketPath = join(directory, "broker.sock");
  const calls = [];
  const server = approvalSocket(input => {
    calls.push(input);
    return input.largeReply ? { payload: "a".repeat(approvalSocketLimit) } : { outcome: "fixture" };
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const requestId = String.fromCharCode(92).repeat(approvalRequestIdLimit);
  assert.equal(validApprovalRequestId(requestId), true);
  const padding = "a".repeat(approvalSocketRequestLimit - Buffer.byteLength(JSON.stringify({ requestId, padding: "" }) + "\n"));
  assert.deepEqual(await sendApproval(socketPath, { requestId, padding }), { outcome: "fixture" });
  assert.equal(calls[0].requestId, requestId);
  await assert.rejects(sendApproval(socketPath, { requestId, padding: padding + "a" }), /too large/);
  assert.equal(calls.length, 1);
  const raw = async wire => {
    const client = createConnection(socketPath);
    await once(client, "connect");
    client.write(wire);
    const output = [];
    for await (const chunk of client) output.push(chunk);
    return Buffer.concat(output).toString("utf8");
  };
  assert.equal(await raw(JSON.stringify({ requestId, padding: padding + "a" }) + "\n"), "");
  const invalid = Buffer.concat([Buffer.from('{"requestId":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
  assert.deepEqual(JSON.parse(await raw(invalid)), { outcome: "broker-unavailable" });
  assert.equal(calls.length, 1);

  const socket = createConnection(socketPath);
  await once(socket, "connect");
  const chunks = [Buffer.from('{"requestId":"'), Buffer.from("🧪"), Buffer.from('"}\n')];
  socket.write(Buffer.concat([chunks[0], chunks[1].subarray(0, 1)]));
  socket.write(Buffer.concat([chunks[1].subarray(1), chunks[2]]));
  for await (const _chunk of socket) { /* Drain the reply. */ }
  assert.equal(calls[1].requestId, "🧪");
  assert.deepEqual(await sendApproval(socketPath, { largeReply: true }), { outcome: "broker-response-too-large" });
});

test("versioned CLI sends only the canonical request ID to the socket", async t => {
  const directory = socketFixtureDirectory();
  const socketDirectory = join(directory, "approval-broker");
  mkdirSync(socketDirectory);
  const seen = [];
  const server = approvalSocket(async input => {
    seen.push(input);
    return { outcome: input.action === "review" ? "review-ready" : "dispatch-recorded" };
  });
  t.after(async () => {
    if (server.listening) await new Promise(done => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  });
  await listenApprovalSocket(server, join(socketDirectory, "broker.sock"));
  const invoke = (mode, request, ...extra) => promisify(execFile)(process.execPath,
    ["scripts/approval-broker.mjs", mode, "approver", "env", "project", "thread", request, ...extra],
    { env: { ...process.env, DESK_DATA: directory } });
  const requestId = longApprovalId() + "%253A%25253A";
  const token = encodeApprovalRequestId(requestId);
  await invoke("review-v1", token);
  await invoke("respond-v1", token, "decline", "a".repeat(64));
  await invoke("review", token);
  await assert.rejects(invoke("review-v1", token + "="));
  assert.deepEqual(seen.map(input => input.requestId), [requestId, requestId, token]);
  assert.equal(seen[1].decision, "decline");
  assert.equal(seen[1].reviewedCard, "a".repeat(64));
});
