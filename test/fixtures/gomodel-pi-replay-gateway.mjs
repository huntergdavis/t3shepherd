import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requestLoopbackJson } from "../../scripts/gomodel-qualification-runtime.mjs";
import { models } from "./gomodel-pi-cold-start-extension.mjs";
import { until } from "./t3-pi-fixture-server.mjs";

export const chatPath = "/v1/chat/completions";
export const scope = "/projects/example/roles/writer";
export const labels = ["project:example", "role:writer", "provider:pi"];
export const providerKey = "synthetic-go-model-egress-only";
export const wireUsage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
export const mappedModel = "fixture-worker";
const master = "synthetic-native-master-for-pi-replay";

function probe(model) {
  return { model, messages: [{ role: "user", content: "Synthetic denial control." }] };
}

export async function startNativeGateway(cleanup, { binary, home, port, egress, ingressKey }) {
  const dir = join(home, "native-gateway");
  await mkdir(dir, { mode: 0o700 });
  const db = join(dir, "go.sqlite");
  const provider = model => ({ type: "openai", base_url: egress + "/v1",
    api_key: "${OPENAI_API_KEY}", models: [model], models_mode: "allowlist" });
  const config = {
    server: { port: String(port), auth_verify_enabled: true, master_key: "${GOMODEL_MASTER_KEY}",
      user_path_header: "X-GoModel-User-Path", realtime_enabled: false, enable_passthrough_routes: false },
    offline: true,
    resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
    storage: { type: "sqlite", sqlite: { path: db } },
    logging: { log_headers: false, log_bodies: false },
    tagging: { headers: [{ header: "X-GoModel-Labels", delimiter: ",", do_not_pass: true }] },
    providers: { openai: provider(mappedModel), "opencode-go": provider("fixture-model"),
      gemini: provider("fixture-gemini") },
    virtual_models: [{ source: models[0], target: "openai/" + mappedModel }],
  };
  await writeFile(join(dir, "config.yaml"), JSON.stringify(config), { mode: 0o600 });
  const child = spawn(binary, [], { cwd: dir, stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, GOMODEL_OFFLINE: "true",
      GOMODEL_MASTER_KEY: master, OPENAI_API_KEY: providerKey } });
  const exit = once(child, "exit");
  await once(child, "spawn");
  let stopping;
  const stop = () => stopping ??= (async () => {
    const forced = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      child.kill("SIGTERM");
      const [code, signal] = await exit;
      assert.equal(code, 0, "stock GoModel exited normally and flushed SQLite");
      assert.equal(signal, null);
      return { code, signal };
    } finally {
      clearTimeout(forced);
    }
  })();
  cleanup.push(stop);
  const origin = "http://127.0.0.1:" + port;
  const request = (path, key, body) => requestLoopbackJson(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body,
  });
  await until(async () => {
    assert.equal(child.exitCode, null, "stock GoModel is running");
    const response = await request("/v1/auth/verify", master).catch(() => undefined);
    return response?.status === 200 && response.body.method === "master_key";
  }, "stock GoModel authentication");
  async function scopedKey(name, allowedModels) {
    const { status, body: receipt } = await request("/admin/auth-keys", master, {
      name, allowed_models: allowedModels, dashboard_access: false, passthrough_access: false,
    });
    assert.equal(status, 201, "managed fixture key issuance");
    assert.deepEqual(receipt.allowed_models, allowedModels);
    assert.equal(Boolean(receipt.dashboard_access), false);
    assert.equal(Boolean(receipt.passthrough_access), false);
    assert.ok(!receipt.user_path);
    assert.ok(typeof receipt.value === "string" && receipt.value.length > 0);
    return receipt.value;
  }
  const bootstrap = await scopedKey("synthetic-bootstrap-control", ["gemini/"]);
  const key = await scopedKey("synthetic-pilot-pi", models);
  assert.ok(new Set([master, bootstrap, key, ingressKey, providerKey]).size === 5);
  const denials = [];
  for (const [keyRole, bearer, model] of [
    ...models.map(model => ["bootstrap", bootstrap, model]),
    ["pilot", key, "gemini/fixture-gemini"],
    ["pilot", key, "openai/" + mappedModel],
  ]) {
    const { status, body: { error } } = await request(chatPath, bearer, probe(model));
    assert.equal(status, 400);
    assert.equal(error?.code, "model_access_denied");
    denials.push({ keyRole, model, status, code: error.code });
  }
  const { status } = await request(chatPath, ingressKey, probe(models[0]));
  assert.equal(status, 401);
  denials.push({ keyRole: "shim ingress", model: models[0], status });
  return { origin, key, db, stop, denials, pid: child.pid };
}

export function readUsage(dbPath, completion) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT request_id, provider_id, user_path, provider_name, model, endpoint, labels,
             input_tokens, output_tokens, total_tokens
      FROM usage
    `).all();
    assert.equal(rows.length, 1, "exactly one native usage row across all fixture phases");
    const [row] = rows;
    assert.ok(row.request_id);
    assert.notEqual(row.request_id, row.provider_id);
    assert.equal(row.provider_id, completion.completionId);
    assert.equal(row.user_path, scope);
    assert.equal(row.endpoint, chatPath);
    assert.equal(row.provider_name, "openai");
    assert.equal(row.model, mappedModel);
    const rowLabels = JSON.parse(row.labels).sort();
    assert.deepEqual(rowLabels, [...labels].sort());
    assert.deepEqual([row.input_tokens, row.output_tokens, row.total_tokens], completion.tokens);
    return { ...row, labels: rowLabels };
  } finally {
    db.close();
  }
}
