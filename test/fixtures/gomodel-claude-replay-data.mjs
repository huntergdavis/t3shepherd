import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeMessagesPath } from "../../lib/gomodel-claude-route.mjs";
import { buildAttributionHeaders, TAGGING_HEADER, USER_PATH_HEADER } from "../../lib/gomodel-contract.mjs";
import { requestLoopbackJson } from "../../scripts/gomodel-qualification-runtime.mjs";
import { until } from "./t3-pi-fixture-server.mjs";

export const model = "claude-sonnet-4-6";
export const outsideModel = "claude-opus-4-6";
export const providerKey = "synthetic-claude-upstream";
export const gatewayPath = "/p/anthropic" + claudeMessagesPath;
export const attribution = buildAttributionHeaders({ project: "fixture", role: "writer", provider: "claudeAgent" });

export async function startGateway(dir, dbPath, upstream, cleanup) {
  const origin = "http://127.0.0.1:18080";
  const master = "synthetic-claude-master";
  await writeFile(join(dir, "config.yaml"), JSON.stringify({
    server: { port: "18080", master_key: master, auth_verify_enabled: true, user_path_header: USER_PATH_HEADER,
      enable_passthrough_routes: true, enabled_passthrough_providers: ["anthropic"], realtime_enabled: false },
    offline: true,
    resilience: { retry: { max_retries: 0 }, circuit_breaker: { enabled: false } },
    admin: { endpoints_enabled: true, ui_enabled: false },
    logging: { enabled: false, log_headers: false, log_bodies: false },
    tagging: { headers: [{ header: TAGGING_HEADER, delimiter: ",", do_not_pass: true }] },
    usage: { enabled: true, flush_interval: 1 },
    storage: { type: "sqlite", sqlite: { path: dbPath } },
    providers: { anthropic: { type: "anthropic", base_url: upstream + "/v1", api_key: providerKey,
      models: [model, outsideModel], models_mode: "allowlist", billable: false } },
  }), { flag: "wx", mode: 0o600 });

  const child = spawn("/stock/gomodel", [], { cwd: dir, stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, GOMODEL_OFFLINE: "true" } });
  const exited = new Promise(resolve => child.once("close", (code, signal) => resolve([code, signal])));
  await once(child, "spawn");
  let stopping;
  const stop = () => stopping ??= (async () => {
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null], "stock GoModel flushed and shut down");
    } finally {
      clearTimeout(deadline);
    }
  })();
  cleanup.push(stop);

  const headers = { authorization: "Bearer " + master, "content-type": "application/json" };
  await until(async () => {
    assert.equal(child.exitCode, null, "disposable GoModel is running");
    const response = await requestLoopbackJson(origin + "/v1/auth/verify", { headers }).catch(() => undefined);
    return response?.status === 200 && response.body?.method === "master_key";
  }, "stock GoModel authentication", 10_000);
  const allowed = ["anthropic/" + model];
  const { status, body } = await requestLoopbackJson(origin + "/admin/auth-keys", { method: "POST", headers,
    body: { name: "claude-replay", allowed_models: allowed, dashboard_access: false, passthrough_access: true },
  });
  assert.equal(status, 201, "managed Claude fixture key issued");
  assert.deepEqual(body.allowed_models, allowed);
  assert.equal(body.passthrough_access, true);
  assert.equal(Boolean(body.dashboard_access), false);
  assert.ok(typeof body.value === "string" && body.value.length > 0);
  return { origin, token: body.value, stop };
}

function usageRows(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`
      SELECT request_id, provider_id, endpoint, provider_name, model, user_path, labels, cache_type, billable,
             input_tokens, output_tokens, total_tokens, raw_data FROM usage
    `).all();
  } finally {
    db.close();
  }
}

function checkUsage(row, { messageId, usage }) {
  const { raw_data: raw, request_id: id, labels, ...stored } = row;
  assert.ok(id);
  const { cache_creation_input_tokens: creation, cache_read_input_tokens: read } = JSON.parse(raw);
  // The pinned GoModel omits zero and absent counters in SQLite. Keep the original wire fields in the receipt.
  assert.equal(creation, usage.cache_creation_input_tokens || undefined);
  assert.equal(read, usage.cache_read_input_tokens || undefined);
  assert.deepEqual(stored, { provider_id: messageId, endpoint: gatewayPath, provider_name: "anthropic", model,
    user_path: attribution[USER_PATH_HEADER], cache_type: null, billable: 0, input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens });
  const sortedLabels = JSON.parse(labels).sort();
  assert.deepEqual(sortedLabels, attribution[TAGGING_HEADER].split(",").sort());
  return { request_id: id, ...stored, labels: sortedLabels,
    cache_creation_input_tokens: creation ?? null, cache_read_input_tokens: read ?? null };
}

export async function readNativeJoins(statePath, profile, dbPath, turns) {
  const rows = usageRows(dbPath);
  assert.equal(rows.length, 2, "only staged successes have native usage rows");
  assert.equal(new Set(rows.map(row => row.request_id)).size, 2, "distinct GoModel requests");

  const projects = join(profile, "projects");
  const transcripts = [];
  for (const file of await readdir(projects, { recursive: true })) {
    if (!file.endsWith(".jsonl")) continue;
    for (const line of (await readFile(join(projects, file), "utf8")).trim().split("\n").filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === "assistant") transcripts.push(event);
    }
  }
  const state = new DatabaseSync(statePath, { readOnly: true });
  try {
    const query = state.prepare(`
      SELECT r.thread_id AS threadId, r.run_id AS runId, a.attempt_id AS attemptId,
             json_extract(i.payload_json, '$.nativeItemRef.nativeId') AS nativeItem,
             json_extract(t.payload_json, '$.nativeTurnRef.nativeId') AS nativeTurn,
             json_extract(t.payload_json, '$.tokenUsage') AS usage
        FROM orchestration_v2_projection_turn_items i
        JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id AND r.thread_id = i.thread_id
        JOIN orchestration_v2_projection_provider_turns t
          ON t.provider_turn_id = i.provider_turn_id AND t.thread_id = i.thread_id
        JOIN orchestration_v2_projection_run_attempts a
          ON a.attempt_id = t.run_attempt_id AND a.run_id = r.run_id AND a.thread_id = r.thread_id
       WHERE i.type = 'assistant_message' AND i.turn_item_id = ?
         AND json_extract(i.payload_json, '$.nativeItemRef.strength') = 'strong'
         AND r.status = 'completed' AND a.status = 'completed'
    `);
    const joined = turns.map(({ phase, threadId, runId, attemptId, itemId, call, context }) => {
      const { messageId, requestId } = call;
      const persisted = query.all(itemId);
      assert.equal(persisted.length, 1, "one persisted assistant item, run and attempt");
      const { nativeTurn, usage, ...identity } = persisted[0];
      assert.deepEqual(identity, { threadId, runId, attemptId, nativeItem: messageId + ":text:0" });
      assert.deepEqual(JSON.parse(usage), context);

      const matches = new Set(transcripts.filter(event => event.message?.id === messageId)
        .map(event => JSON.stringify([event.uuid, event.sessionId, event.requestId])));
      assert.equal(matches.size, 1, "one Claude transcript turn per Messages ID");
      const [uuid, sessionId, transcriptRequestId] = JSON.parse([...matches][0]);
      assert.ok(uuid && sessionId);
      assert.equal(uuid, nativeTurn);
      assert.equal(transcriptRequestId, requestId);
      const gatewayMatches = rows.filter(row => row.provider_id === messageId);
      assert.equal(gatewayMatches.length, phase === "stage" ? 1 : 0);
      return { phase, ...identity, itemId, claudeSessionId: sessionId, claudeTurnUuid: uuid, ...call,
        t3Context: context, gatewayUsage: gatewayMatches.length ? checkUsage(gatewayMatches[0], call) : null };
    });
    const sessions = phase => new Set(joined.filter(turn => turn.phase === phase).map(turn => turn.claudeSessionId));
    assert.equal(sessions("stage").size, 1);
    assert.equal(sessions("direct").size, 1);
    assert.equal(new Set(joined.map(turn => turn.claudeSessionId)).size, 2);
    return joined;
  } finally {
    state.close();
  }
}
