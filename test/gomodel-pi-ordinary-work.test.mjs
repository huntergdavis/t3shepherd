import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { createPiTurnAccounting } from "../scripts/gomodel-pi-operator.mjs";
import { openPiGatewayBridge } from "../scripts/gomodel-pi-site-binding.mjs";
import { until } from "../scripts/gomodel-pi-native-t3.mjs";

const plan = {
  lane: { project: "t3shepherd", role: "review", model: "shepherd/worker", mappedModel: "deepseek-v4.1-flash" },
  budget: { uploadBytes: 256, outputTokens: 16, totalTokens: 256 },
  ordinaryWork: { maxAttempts: 2, totalTokens: 275 },
};

function evidence(id, tokens = [7, 3, 10]) {
  const row = { gatewayRequestId: "request-" + id, completionId: "completion-" + id,
    scope: "/projects/t3shepherd/roles/review", provider: "opencode-go", model: "deepseek-v4.1-flash",
    endpoint: "/v1/chat/completions", tokens };
  return { row, wire: { completionId: row.completionId, tokens, status: 200, cleanEof: true,
    doneFrames: 1, upstreamAttempts: 1 } };
}

test("ordinary Pi re-arms the serial bridge only after smoke and charges both joined turns", async t => {
  const accounting = createPiTurnAccounting(plan);
  const lifetime = new AbortController();
  const holdSmoke = Promise.withResolvers();
  let forwards = 0;
  const bridge = await openPiGatewayBridge({ plan, signal: lifetime.signal, async forward(body) {
    accounting.reserve(Buffer.byteLength(body), JSON.parse(body).max_tokens);
    const current = ++forwards;
    return { type: "text/event-stream", body: (async function* () {
      yield "data: segment\n\n";
      if (current === 1) await holdSmoke.promise;
      yield "data: [DONE]\n\n";
    })() };
  } });
  t.after(() => { holdSmoke.resolve(); return bridge.close(); });
  const send = () => fetch(bridge.origin + "/v1/chat/completions", { method: "POST", headers: {
    authorization: "Bearer " + bridge.key, "content-type": "application/json",
  }, body: JSON.stringify({ model: plan.lane.mappedModel, stream: true, max_tokens: 8 }) });

  const smoke = await send();
  assert.equal(smoke.status, 200);
  assert.equal(accounting.attempts, 1);
  assert.equal(accounting.available(), false);
  assert.equal(bridge.rearm(), false);
  assert.equal((await send()).status, 403);
  holdSmoke.resolve();
  assert.match(await smoke.text(), /\[DONE\]/);
  const first = evidence(1);
  accounting.join([first.row], first.wire);
  assert.equal(accounting.available(), true);
  await until(() => bridge.rearm(), "settled bridge");
  const ordinary = await send();
  assert.equal(ordinary.status, 200);
  await ordinary.text();
  const second = evidence(2);
  accounting.join([first.row, second.row], second.wire);
  assert.equal(forwards, 2);
  assert.equal(accounting.tokens, 20);
  assert.equal(accounting.available(), false);
  assert.throws(() => accounting.reserve(20, 8), /approved turn scope/);
});

test("ordinary Pi joins usage above old ceilings and refuses stale or duplicate rows", () => {
  const accounting = createPiTurnAccounting({ ...plan, ordinaryWork: { maxAttempts: 3, totalTokens: 60 } });
  accounting.reserve(20, 6);
  const first = evidence(1, [80_000, 70_000, 150_000]);
  accounting.join([first.row], first.wire);
  assert.equal(accounting.tokens, 150_000);
  assert.equal(accounting.attempts, 1);
  accounting.reserve(20, 8);
  assert.throws(() => accounting.join([first.row], first.wire), /row count/);
  const duplicate = evidence(1);
  duplicate.row.gatewayRequestId = "new-request";
  assert.throws(() => accounting.join([first.row, duplicate.row], duplicate.wire), /reservation mismatch/);
  const second = evidence(2);
  assert.throws(() => accounting.join([{ ...first.row, scope: "/foreign" }, second.row], second.wire), /rows changed/);
  assert.equal(accounting.available(), false);
  assert.throws(() => accounting.reserve(10, 5), /approved turn scope/);
});


test("the ordinary turn command queues one request for the claimed numbered slot", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-ordinary-intake-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, "run");
  await mkdir(work, { mode: 0o700 });
  const dirId = async path => {
    const { dev, ino } = await lstat(path);
    return `${dev}:${ino}`;
  };
  const save = (path, record) => writeFile(path, JSON.stringify(record), { mode: 0o600 });
  const planSha256 = "a".repeat(64);
  await save(join(work, "claimed.json"), { version: 1, uid: process.getuid(), host: hostname(),
    custody: await dirId(root), run: await dirId(work), planSha256, baselineSha256: "b".repeat(64) });
  const ready = join(work, "ordinary-ready.json");
  await save(ready, { planSha256, turn: 2, deadline: Date.now() + 15000 });
  const file = join(root, "request.json");
  await save(file, { text: "Synthetic ordinary work" });
  const submit = () => promisify(execFile)(process.execPath, [
    new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url).pathname, "turn", root, file,
  ], { timeout: 8000 });
  const response = await submit();
  assert.deepEqual(JSON.parse(response.stdout), { result: "queued", turn: 2, receipt: join(work, "accounting-2.json") });
  assert.deepEqual(JSON.parse(await readFile(join(work, "turn-2/request.json"))),
    { planSha256, turn: 2, text: "Synthetic ordinary work" });
  await assert.rejects(submit(), { code: 1 });
  await save(ready, { planSha256, turn: 3, deadline: Date.now() + 15000 });
  await save(join(work, "rollback.json"), { planSha256 });
  await assert.rejects(submit(), error => /ordinary work unavailable/.test(error.stderr));
});
