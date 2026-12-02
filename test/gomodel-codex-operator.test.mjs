import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  codexQualificationSettings, createCodexOperatorUpdate, providerCredentialPath,
} from "../lib/gomodel-codex-operator.mjs";
import { createQualificationPeer } from "../scripts/gomodel-qualification-ipc.mjs";
import { startQualification, stopQualification } from "../scripts/gomodel-qualification-runtime.mjs";

const config = { name: "fixture-codex", model: "fixture-model" };
const settings = codexQualificationSettings(config);
const token = (exp, suffix = "") => [
  Buffer.from('{"alg":"RS256"}').toString("base64url"),
  Buffer.from(JSON.stringify({ exp })).toString("base64url"),
  Buffer.concat([randomBytes(18), Buffer.from(suffix)]).toString("base64url"),
].join(".");
const hint = value => value.slice(0, 5) + "*".repeat(11) + value.slice(-3) + "#1";
const row = value => ({ ...settings, api_keys: [hint(value)], managed: false });

test("operator declines invalid inputs and destination drift before mutation", async () => {
  let reads = 0;
  let writes = 0;
  let rows;
  let now = 5_000;
  let clockAfterRead = now;
  const dispatch = createCodexOperatorUpdate({
    config, now: () => now,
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

test("native save results are bounded and ambiguous or failed writes are unconfirmed", async () => {
  const valid = token(10, "rotation-a");
  const previous = token(10, "rotation-b");
  let writes = 0;
  const dispatch = createCodexOperatorUpdate({
    config, now: () => 5_000,
    async request(method, path, body) {
      if (path !== providerCredentialPath) throw new Error("unexpected_path");
      if (method === "GET") return { status: 200, body: [row(previous)] };
      writes++;
      const correct = JSON.stringify(body) === JSON.stringify({ ...settings, api_keys: [valid] });
      if (!correct || writes === 1) throw new Error(valid);
      if (writes === 2) return { status: 204 };
      if (writes === 3) return { status: 200, body: row(previous) };
      return { status: 200, body: row(valid) };
    },
  });
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await dispatch("rotate-codex", { token: valid }), { status: 502, result: "save_unconfirmed" });
  }
  assert.deepEqual(await dispatch("rotate-codex", { token: valid }), { status: 200, result: "saved" });
  assert.equal(writes, 4);
});

test("operator serializes the native list and save for the configured row", async () => {
  const valid = token(10, "rotation-a");
  const next = token(10, "rotation-b");
  const listing = Promise.withResolvers();
  let writes = 0;
  const dispatch = createCodexOperatorUpdate({
    config, now: () => 5_000,
    async request(method) {
      if (method === "GET") return listing.promise;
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

const binary = process.env.GOMODEL_QUALIFICATION_BINARY;
test("pinned GoModel saves a synthetic rotation over private IPC and preserves other rows",
  { skip: !binary, timeout: 45_000 }, async () => {
    assert.equal(isAbsolute(binary), true);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    assert.equal(hash.digest("hex"), "2abd2d20417c9b15a66e4dac759a0d86032a55ebf9eef768c9b56ecdec861d5c");
    const state = await mkdtemp(join(tmpdir(), "codex-operator-"));
    let child;
    let exercised = false;
    try {
      await writeFile(join(state, "destination.json"), JSON.stringify(config), { flag: "wx", mode: 0o600 });
      const worker = fileURLToPath(new URL("./fixtures/gomodel-codex-operator-worker.mjs", import.meta.url));
      child = startQualification(["--fork", process.execPath, worker, state, binary], {
        env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const exited = once(child, "exit");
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
      await call("rotate-codex", { token: first, name: "other-fixture" }, "denied");
      await call("rotate-codex", { token: first, models: ["other-model"] }, "denied");
      await call("rotate-codex", { token: "invalid" }, "invalid_token");
      await call("rotate-codex", { token: token(now - 1) }, "expired_token");
      await call("rotate-codex", { token: first }, "saved");
      await call("rotate-codex", { token: second }, "saved");
      exercised = true;
    } finally {
      if (child?.pid) {
        const forced = await stopQualification(child, { graceMs: 6000 });
        await rm(state, { recursive: true });
        if (exercised) {
          assert.equal(forced, false, "private fixture required forced teardown");
          assert.equal(child.exitCode, 0, "private fixture shutdown or redaction check failed");
        }
      } else {
        await rm(state, { recursive: true });
      }
    }
  });

function isDeepReply(reply, result) {
  const statuses = { denied: 403, invalid_token: 400, expired_token: 400, saved: 200 };
  return reply?.status === statuses[result] && reply.result === result && Object.keys(reply).length === 2;
}
