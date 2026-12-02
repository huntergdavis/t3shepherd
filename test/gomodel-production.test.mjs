import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Readable } from "node:stream";
import { requestLoopbackJson } from "../scripts/gomodel-qualification-runtime.mjs";
import { loadProductionCredentials, startProduction } from "../scripts/gomodel-production.mjs";

const binary = process.env.GOMODEL_QUALIFICATION_BINARY;
const decision = "synthetic-decision-ingress-token";
const desk = "synthetic-desk-ingress-token";
const master = "synthetic-master-key-for-tests";
const provider = "synthetic-provider-key-for-tests";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "production-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("production credentials are explicit, distinct and private", async t => {
  const dir = await scratch(t);
  const values = { permit: "enable-jev-decisions-v1", project: "fixture-alpha", "jev-provider": provider,
    "gateway-master": master, "decision-ingress": decision, "desk-ingress": desk };
  await assert.rejects(loadProductionCredentials(dir));
  for (const [name, value] of Object.entries(values)) await writeFile(join(dir, name), value + "\n", { mode: 0o600 });
  if (process.getuid() === 0) return assert.rejects(loadProductionCredentials(dir));
  assert.deepEqual(await loadProductionCredentials(dir), { provider, master, decision, desk, project: "fixture-alpha" });
  await writeFile(join(dir, "desk-ingress"), decision);
  await assert.rejects(loadProductionCredentials(dir));
});

test("pinned private gateway boots, reuses scoped keys, and exposes only approved loopback operations",
  { skip: !binary, timeout: 45_000 }, async t => {
    const state = await scratch(t);
    let requests = 0;
    const bootstrap = (project = "fixture-alpha") => startProduction({
      binary, state, port: 0, credentials: { master, decision, desk, project },
      async upstream(method, path, body) {
        requests++;
        assert.equal(method, "POST");
        assert.equal(path, "/v1/systemone");
        assert.deepEqual(body, { model: "gpt-6-luna-decision", state: "Fixture input.",
          questions: { urgent: { type: "noul", instructions: "Is this urgent?" } } });
        return { body: Readable.from([Buffer.from(JSON.stringify({
          model: "gpt-6-luna-decision", usage: { input_tokens: 2, output_tokens: 1 },
          answers: { urgent: { type: "noul", noul: 0.75 } },
        }))]) };
      },
    });
    const first = await bootstrap();
    try {
      const origin = "http://127.0.0.1:" + first.port;
      const body = { model: "shepherd/decision", input: "Fixture input.",
        questions: [{ name: "urgent", type: "predicate", instructions: "Is this urgent?" }] };
      const call = (path, token, payload) => requestLoopbackJson(origin + path, {
        method: payload ? "POST" : "GET", headers: { Authorization: "Bearer " + token,
          "Content-Type": "application/json", "X-GoModel-User-Path": "/projects/other" }, body: payload,
      });
      assert.equal((await call("/admin/auth-keys", master)).status, 403);
      assert.equal((await call("/v1/usage", decision)).status, 403);
      assert.equal((await call("/v1/chat/completions", decision, body)).status, 403);
      assert.equal((await call("/v1/decisions", desk, body)).status, 403);
      assert.equal(requests, 0);
      const result = await call("/v1/decisions", decision, body);
      assert.equal(result.status, 200);
      assert.deepEqual(result.body.answers, [{ name: "urgent", type: "predicate", probability: 0.75 }]);
      assert.equal(requests, 1);
      const usage = await call("/usage", desk);
      assert.equal(usage.status, 200);
      assert.equal(usage.body.scope, "/projects/fixture-alpha");
    } finally {
      await first.stop();
    }
    const keyFile = join(state, "keys", "decision-router.key");
    const before = await readFile(keyFile, "utf8");
    const second = await bootstrap();
    await second.stop();
    assert.ok((await readFile(keyFile, "utf8")) === before);
    await assert.rejects(bootstrap("fixture-beta"));
    assert.equal(requests, 1);
  });
