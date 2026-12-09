import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  codexAcknowledgementFilename, codexQualificationSettings, createCodexOperatorUpdate, providerCredentialPath,
} from "../lib/gomodel-codex-operator.mjs";
import { createQualificationPeer } from "../scripts/gomodel-qualification-ipc.mjs";
import { qualifyThenRemoveScratch, startQualification, stopQualification } from "../scripts/gomodel-qualification-runtime.mjs";
import { attachRotationFixture } from "./fixtures/gomodel-codex-operator-worker.mjs";
import { GOMODEL_BINARY_SHA256 } from "../lib/gomodel-release.mjs";

const config = { name: "fixture-codex", model: "fixture-model" };
const settings = codexQualificationSettings(config);
const token = (exp, suffix = "") => [
  Buffer.from('{"alg":"RS256"}').toString("base64url"),
  Buffer.from(JSON.stringify({ exp })).toString("base64url"),
  Buffer.concat([randomBytes(18), Buffer.from(suffix)]).toString("base64url"),
].join(".");
const hint = value => value.slice(0, 5) + "*".repeat(11) + value.slice(-3) + "#1";
const row = value => ({ ...settings, api_keys: [hint(value)], managed: false });

async function binding(t) {
  const acknowledgementDir = await mkdtemp(join(tmpdir(), "codex-ack-"));
  t.after(() => rm(acknowledgementDir, { recursive: true }));
  return { acknowledgementDir, gateway: randomUUID(), state: randomUUID(), epoch: randomUUID() };
}

const credentialDigest = value => createHash("sha256").update(value).digest("hex");
const operation = "rotate-codex";

test("operator declines invalid inputs and destination drift before mutation", async t => {
  let reads = 0;
  let writes = 0;
  let rows;
  let now = 5_000;
  let clockAfterRead = now;
  const dispatch = createCodexOperatorUpdate({
    ...await binding(t), config, now: () => now,
    async request(method) {
      if (method === "PUT") writes++;
      if (method === "GET") reads++;
      now = clockAfterRead;
      return { status: 200, body: rows };
    },
  });
  const valid = token(10);
  assert.equal((await dispatch("put", { token: valid })).status, 403);
  assert.equal((await dispatch("rotate-codex", { name: "other-fixture", token: valid })).status, 403);
  assert.equal((await dispatch("rotate-codex", { enabled: true, token: valid })).status, 403);
  assert.equal((await dispatch("rotate-codex", { token: "bad" })).result, "invalid_token");
  assert.equal((await dispatch("rotate-codex", { token: token(5) })).result, "expired_token");
  assert.equal(reads, 0);
  for (const list of [
    [], [{ ...row(valid), name: "other-fixture" }], [{ ...row(valid), managed: true }],
    [{ ...row(valid), enabled: true }], [{ ...row(valid), proxy_url: "http://127.0.0.1:2" }],
    [{ ...row(valid), models: ["drifted"] }], [row(valid), row(valid)],
    [{ ...row(valid), api_keys: [hint(valid), hint(valid)] }],
  ]) {
    rows = list;
    assert.equal((await dispatch("rotate-codex", { token: valid })).status, 403);
  }
  rows = [row(valid)];
  clockAfterRead = 10_000;
  assert.equal((await dispatch("rotate-codex", { token: valid })).result, "expired_token");
  assert.equal(writes, 0);
});

test("only a continuous confirmed save and the full digest permit skipping", async t => {
  const ids = await binding(t);
  const first = token(10);
  const lastDot = first.lastIndexOf(".");
  const middle = first[lastDot + 1] === "a" ? "b" : "a";
  const collision = first.slice(0, lastDot + 1) + middle + first.slice(lastDot + 2);
  assert.equal(hint(first) === hint(collision), true);
  const file = join(ids.acknowledgementDir, codexAcknowledgementFilename);
  const savedInto = async options => {
    const dispatch = createCodexOperatorUpdate({ ...ids, config, now: () => 5000, request, ...options });
    return dispatch(operation, { token: collision });
  };
  let writes = 0;
  let listed = row(first);
  async function request(method, path, body) {
    if (method === "GET") return { status: 200, body: [listed] };
    writes++;
    const journal = JSON.parse(await readFile(file, "utf8"));
    assert.equal(journal.status, "pending");
    assert.equal(journal.digest === credentialDigest(body.api_keys[0]), true);
    listed = row(body.api_keys[0]);
    return { status: 200, body: listed };
  }

  const dispatch = createCodexOperatorUpdate({ ...ids, config, now: () => 5000, request });
  assert.equal((await dispatch(operation, { token: first })).result, "saved");
  assert.equal((await dispatch(operation, { token: first })).result, "unchanged");
  assert.equal(writes, 1);
  assert.equal((await dispatch(operation, { token: collision })).result, "saved");
  assert.equal(writes, 2);
  const receipt = await readFile(file, "utf8");
  const saved = JSON.parse(receipt);
  assert.equal(saved.status, "saved");
  assert.equal(saved.digest === credentialDigest(collision), true);
  assert.equal(receipt.includes(collision), false);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await savedInto({ gateway: randomUUID() })).result, "reconciliation_required");
  assert.equal((await savedInto({ state: randomUUID() })).result, "reconciliation_required");
  assert.equal((await savedInto({ config: { ...config, name: "different-row" } })).result, "reconciliation_required");
  assert.equal((await savedInto({ config: { ...config, model: "different-model" } })).result, "reconciliation_required");
  assert.equal(writes, 2);

  // An operator-only restart loses the continuous ownership proof. A fenced
  // backend restart must also re-save even with a prior matching receipt.
  assert.equal((await savedInto({})).result, "saved");
  assert.equal(writes, 3);
  listed = row(first); // Model a restored credential with an identical native mask.
  assert.equal((await savedInto({ epoch: randomUUID() })).result, "saved");
  assert.equal(writes, 4);
  await writeFile(file, "{invalid", { mode: 0o600 });
  assert.equal((await savedInto({ epoch: randomUUID() })).result, "save_unconfirmed");
  assert.equal(writes, 4);
});

test("expiry while syncing pending leaves the prior acknowledgement and permits another save", async t => {
  for (const hasPrior of [false, true]) {
    await t.test(hasPrior ? "after an acknowledged save" : "before the first save", async t => {
      const ids = await binding(t);
      const file = join(ids.acknowledgementDir, codexAcknowledgementFilename);
      const previous = token(20, "previous");
      const expiring = token(10, "expiring");
      const fresh = token(20, "fresh");
      const expiringDigest = credentialDigest(expiring);
      let listed = row(previous);
      let writes = 0;
      let sawPending = false;
      const dispatch = createCodexOperatorUpdate({
        ...ids, config,
        now() {
          // Advance only when the candidate's pending journal has been installed.
          if (existsSync(file)) {
            const record = JSON.parse(readFileSync(file, "utf8"));
            if (record.status === "pending" && record.digest === expiringDigest) {
              sawPending = true;
              return 10_000;
            }
          }
          return 5000;
        },
        async request(method, path, body) {
          if (method === "GET") return { status: 200, body: [listed] };
          writes++;
          listed = row(body.api_keys[0]);
          return { status: 200, body: listed };
        },
      });
      let prior;
      if (hasPrior) {
        assert.equal((await dispatch(operation, { token: previous })).result, "saved");
        prior = await readFile(file, "utf8");
      }

      assert.deepEqual(await dispatch(operation, { token: expiring }), { status: 400, result: "expired_token" });
      assert.equal(sawPending, true);
      assert.equal(writes, hasPrior ? 1 : 0);
      assert.equal(listed.api_keys[0] === hint(previous), true);
      if (hasPrior) {
        assert.equal(await readFile(file, "utf8") === prior, true);
        assert.equal((await dispatch(operation, { token: previous })).result, "unchanged");
        assert.equal(writes, 1);
      } else {
        await assert.rejects(stat(file), { code: "ENOENT" });
      }
      assert.equal((await dispatch(operation, { token: fresh })).result, "saved");
      assert.equal(writes, hasPrior ? 2 : 1);
    });
  }
});

test("rejected, interrupted and inconsistent saves leave a fence across operator restarts", async t => {
  const valid = token(10, "rotation-a");
  const previous = token(20, "rotation-b");
  const accepted = { status: 200, body: row(valid) };
  const failures = [
    ["rejected", () => ({ status: 400 })],
    ["interrupted after commit as the token expires", () => { throw new Error(valid); }],
    ["missing readback", () => ({ status: 204 })],
    ["bad acknowledgement", () => ({ status: 200, body: row(previous) })],
    ["inconsistent list after save", () => accepted],
  ];
  for (const [label, reply] of failures) await t.test(label, async t => {
    const ids = await binding(t);
    const file = join(ids.acknowledgementDir, codexAcknowledgementFilename);
    let now = 5000;
    let writes = 0;
    let listed = row(previous);
    const request = async (method, path, body) => {
      if (method === "GET") return { status: 200, body: [listed] };
      writes++;
      if (path !== providerCredentialPath || body.api_keys[0] !== valid) throw new Error("unexpected_write");
      if (writes === 1) {
        if (label === "interrupted after commit as the token expires") {
          listed = row(valid);
          now = 10_000;
        }
        return reply();
      }
      listed = row(valid);
      return accepted;
    };
    const open = epoch => createCodexOperatorUpdate({ ...ids, epoch, config, now: () => now, request });
    const dispatch = open(ids.epoch);
    assert.deepEqual(await dispatch(operation, { token: valid }), { status: 502, result: "save_unconfirmed" });
    const pending = JSON.parse(await readFile(file, "utf8"));
    assert.equal(pending.status, "pending");
    assert.equal(pending.digest === credentialDigest(valid), true);
    assert.equal((await dispatch(operation, { token: previous })).result, "reconciliation_required");
    assert.equal((await open(ids.epoch)(operation, { token: previous })).result, "reconciliation_required");
    assert.equal(writes, 1);
    now = 5000;
    assert.equal((await open(randomUUID())(operation, { token: valid })).result, "saved");
    assert.equal(writes, 2);
  });
});

test("an unsafe receipt destination cannot authorize a write or a skip", async t => {
  const ids = await binding(t);
  const valid = token(10);
  const file = join(ids.acknowledgementDir, codexAcknowledgementFilename);
  let writes = 0;
  const dispatch = createCodexOperatorUpdate({
    ...ids, config, now: () => 5000,
    async request(method) {
      if (method === "PUT") writes++;
      return { status: 200, body: method === "PUT" ? row(valid) : [row(valid)] };
    },
  });
  await chmod(ids.acknowledgementDir, 0o755);
  assert.equal((await dispatch(operation, { token: valid })).result, "save_unconfirmed");
  assert.equal(writes, 0);
  await chmod(ids.acknowledgementDir, 0o700);
  assert.equal((await dispatch(operation, { token: valid })).result, "saved");
  await chmod(file, 0o644);
  assert.equal((await dispatch(operation, { token: valid })).result, "save_unconfirmed");
  assert.equal(writes, 1);
});

test("operator serializes the native list and save for the configured row", async t => {
  const valid = token(10, "rotation-a");
  const next = token(10, "rotation-b");
  const listing = Promise.withResolvers();
  let writes = 0;
  const dispatch = createCodexOperatorUpdate({
    ...await binding(t), config, now: () => 5_000,
    async request(method) {
      if (method === "GET") return writes ? { status: 200, body: [row(valid)] } : listing.promise;
      writes++;
      return { status: 200, body: row(valid) };
    },
  });
  const pending = dispatch("rotate-codex", { token: valid });
  try {
    assert.equal((await dispatch("rotate-codex", { token: next })).result, "update_in_progress");
    assert.equal(writes, 0);
  } finally {
    listing.resolve({ status: 200, body: [row(next)] });
  }
  assert.equal((await pending).result, "saved");
  assert.equal(writes, 1);
});

function rotationFixturePeers() {
  const parent = new EventEmitter();
  const worker = new EventEmitter();
  parent.connected = worker.connected = true;
  parent.send = message => queueMicrotask(() => worker.emit("message", message));
  worker.send = message => queueMicrotask(() => parent.emit("message", message));
  return { worker, peer: createQualificationPeer(parent, () => { throw new Error("unexpected_peer_call"); }, false) };
}

test("fixture denies out-of-scope IPC when backend readback is unavailable", async t => {
  const { worker, peer } = rotationFixturePeers();
  const candidate = token(10);
  let backendCalls = 0;
  async function unavailable() {
    backendCalls++;
    throw new Error("backend_unavailable");
  }
  attachRotationFixture(worker, {
    target: settings,
    rememberToken() {},
    readRows: unavailable,
    dispatch: createCodexOperatorUpdate({ ...await binding(t), config, request: unavailable }),
  });

  const denied = { status: 403, result: "denied" };
  await t.test("unsupported operations", async () => {
    assert.deepEqual(await peer.call("admin-request", { token: candidate }), denied);
    assert.deepEqual(await peer.call("stream-open", { id: 1 }), denied);
  });
  await t.test("rotation with a caller-selected destination", async () => {
    assert.deepEqual(await peer.call(operation, { token: candidate, name: "other-fixture" }), denied);
  });
  assert.equal(backendCalls, 0);
});

test("fixture keeps post-save readback with its IPC request", async () => {
  const { worker, peer } = rotationFixturePeers();
  const first = token(10, "first");
  const second = token(10, "second");
  const uncertain = token(10, "uncertain");
  const originalOther = { ...row(token(10)), name: "other-fixture" };
  let current = row(token(10));
  let reads = 0;
  let writes = 0;
  const postSaveRead = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  attachRotationFixture(worker, {
    target: settings, originalOther, rememberToken() {},
    async readRows() {
      if (++reads === 2) {
        postSaveRead.resolve();
        await releaseRead.promise;
      }
      return [current, originalOther];
    },
    async dispatch(op, input) {
      if (op !== operation) return { status: 403, result: "denied" };
      writes++;
      current = row(input.token);
      if (input.token === uncertain) return { status: 502, result: "save_unconfirmed" };
      return { status: 200, result: "saved" };
    },
  });

  const firstReply = peer.call(operation, { token: first });
  try {
    await Promise.race([
      postSaveRead.promise, firstReply.then(() => assert.fail("reply arrived before post-save readback")),
    ]);
    assert.deepEqual(await peer.call(operation, { token: second }), { status: 409, result: "update_in_progress" });
    assert.deepEqual(await peer.call("admin-request", { token: second }), { status: 403, result: "denied" });
    assert.deepEqual(await peer.call(operation, { token: second, name: "other-fixture" }),
      { status: 403, result: "denied" });
    assert.equal(writes, 1);
    assert.equal(reads, 2);
  } finally {
    releaseRead.resolve();
    await firstReply.catch(() => {});
  }
  assert.deepEqual(await firstReply, { status: 200, result: "saved" });
  assert.deepEqual(await peer.call(operation, { token: second }), { status: 200, result: "saved" });
  assert.deepEqual(await peer.call(operation, { token: uncertain }), { status: 502, result: "save_unconfirmed" });
  assert.equal(writes, 3);
});

const binary = process.env.GOMODEL_QUALIFICATION_BINARY;
test("pinned GoModel reconciles restart and restored SQLite, and rotates only over private IPC",
  { skip: !binary, timeout: 45_000 }, async () => {
    assert.equal(isAbsolute(binary), true);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    assert.equal(hash.digest("hex"), GOMODEL_BINARY_SHA256);
    const state = await mkdtemp(join(tmpdir(), "codex-operator-"));
    let child;
    try {
      await writeFile(join(state, "destination.json"), JSON.stringify(config), { flag: "wx", mode: 0o600 });
      const worker = fileURLToPath(new URL("./fixtures/gomodel-codex-operator-worker.mjs", import.meta.url));
      child = startQualification(["--fork", process.execPath, worker, state, binary], {
        env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const exited = once(child, "exit");
      void exited.catch(() => {});
      const ready = await Promise.race([
        once(child, "message", { signal: AbortSignal.timeout(20_000) }), exited,
      ]);
      assert.equal(ready[0]?.type, "ready", "private fixture startup: " + (ready[0]?.phase ?? "launcher"));
      const peer = createQualificationPeer(child, () => { throw new Error("unexpected_peer_call"); });
      const now = Math.floor(Date.now() / 1000);
      const first = token(now + 3600, "rotation-a");
      const second = token(now + 3600, "rotation-b");
      const call = async (operation, input, expected) => {
        const reply = await peer.call(operation, input);
        assert.equal(isDeepReply(reply, expected), true, "unexpected private reply");
      };
      await call("admin-request", { token: first }, "denied");
      for (const operation of ["stream-open", "stream-next", "stream-close"]) {
        await call(operation, { id: 1 }, "denied");
      }
      await call("rotate-codex", { token: first, name: "other-fixture" }, "denied");
      await call("rotate-codex", { token: first, models: ["other-model"] }, "denied");
      await call("rotate-codex", { token: "invalid" }, "invalid_token");
      await call("rotate-codex", { token: token(now - 1) }, "expired_token");
      await call("rotate-codex", { token: first }, "saved");
      await call("rotate-codex", { token: first }, "unchanged");
      await call("rotate-codex", { token: second }, "saved");
    } finally {
      await qualifyThenRemoveScratch(state, async () => {
        if (!child?.pid) return;
        const forced = await stopQualification(child, { graceMs: 6000 }).catch(() => {
          throw new Error("private fixture process-tree exit unconfirmed; retained " + state);
        });
        assert.equal(forced, false, "private fixture required forced teardown; retained " + state);
        assert.equal(child.exitCode, 0, "private fixture shutdown or redaction failed; retained " + state);
      });
    }
  });

function isDeepReply(reply, result) {
  const statuses = { denied: 403, invalid_token: 400, expired_token: 400, saved: 200, unchanged: 200 };
  return reply?.status === statuses[result] && reply.result === result && Object.keys(reply).length === 2;
}

test("fixture cleanup retains private state if termination cannot be confirmed", async t => {
  const run = await mkdtemp(join(tmpdir(), "codex-retention-"));
  t.after(() => rm(run, { recursive: true, force: true }));
  const error = new Error("Qualification process-tree exit could not be confirmed");
  await assert.rejects(qualifyThenRemoveScratch(run, async () => { throw error; }), error);
  assert.equal((await stat(run)).isDirectory(), true);
  await qualifyThenRemoveScratch(run, async () => {});
  await assert.rejects(stat(run), { code: "ENOENT" });
});
