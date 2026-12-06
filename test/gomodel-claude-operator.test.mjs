import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runClaudeOperator } from "../scripts/gomodel-claude-operator.mjs";
import { closeListener, listener, loopback } from "../scripts/gomodel-claude-site-binding.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const selection = { instanceId: "claudeAgent", model: "claude-sonnet-4-6" };
const direct = { ...selection, model: "direct-model" };

async function exerciseOperator(t, drift) {
  const base = mkdtempSync(join(tmpdir(), "claude-operator-"));
  mkdirSync(join(base, "project"));
  mkdirSync(join(base, "userdata"));
  const state = new DatabaseSync(join(base, "userdata/statev2.sqlite"));
  const registry = new DatabaseSync(join(base, "roles.sqlite"));
  t.after(() => { state.close(); registry.close(); rmSync(base, { recursive: true, force: true }); });
  const lane = { base, cwd: join(base, "project"), project: "t3shepherd",
    role: "vp-claude", threadId: "claude-thread", environmentId: "private-claude" };
  state.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT, project_id TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, provider_instance_id TEXT,
      provider_thread_id TEXT, completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT, thread_id TEXT, provider_instance_id TEXT, driver TEXT
    );
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('claude-thread', 't3shepherd', 'claudeAgent', 'provider-thread', NULL, NULL, '{}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('provider-thread', 'claude-thread', 'claudeAgent', 'claudeAgent');
  `);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)").run(lane.project, lane.cwd);
  registry.exec(`
    CREATE TABLE bindings (environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT);
    INSERT INTO bindings VALUES ('private-claude', 't3shepherd', 'vp-claude', 'claude-thread', NULL);
    INSERT INTO bindings VALUES ('another-env', 't3shepherd', 'another-role', 'claude-thread', NULL);
  `);


  state.exec(`
    CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, provider_turn_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns (thread_id TEXT, provider_turn_id TEXT, run_attempt_id TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('claude-thread', 'owned-run', 'turn', '{"nativeItemRef":{"nativeId":"message:text:0"}}');
    INSERT INTO orchestration_v2_projection_provider_turns VALUES ('claude-thread', 'turn', 'attempt', '{"nativeTurnRef":{"nativeId":"uuid"}}');
  `);
  const saveSelection = modelSelection => state.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ?")
    .run(JSON.stringify({ modelSelection }));
  saveSelection(direct);
  const settings = join(base, "userdata/settings.json");
  const baseline = Buffer.from(JSON.stringify({ providerInstances: {
    claudeAgent: { driver: "claudeAgent", enabled: true, config: { binaryPath: "/synthetic/claude" }, environment: [] },
  } }, null, 2));
  await writeFile(settings, baseline, { mode: 0o600 });
  const work = join(base, "claude-operator");
  const controller = new AbortController();
  t.after(() => controller.abort());
  const plan = { lane, artifacts: { claude: "/synthetic/claude" }, direct, baselineSha256: sha(baseline),
    expires: new Date(Date.now() + 12000).toISOString(), maxOutput: 20, maxTokens: 4020, inputReserve: 4000,
    prompt: "Synthetic request" };
  const planPath = join(base, "plan.json");
  const planBytes = JSON.stringify(plan);
  const planSha = sha(planBytes);
  await writeFile(planPath, planBytes, { mode: 0o600 });
  let sent, nativeStopped = false, gatewayStopped = false, upstreamCalls = 0;
  const view = { runs: [], attempts: [], providerTurns: [] };
  let send;
  const operation = runClaudeOperator(plan, {
    planSha, signal: controller.signal,
    checkArtifacts: async () => {}, verifyExited: async () => {},
    findChild: async () => ({ pid: 1 }), verifyChild: async () => true,
    async startNative() {
      const profile = join(base, "claude-routed");
      const env = Object.fromEntries(JSON.parse(await readFile(settings)).providerInstances.claudeAgent.environment
        .map(({ name, value }) => [name, value]));
      assert.match(env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-/);
      send = () => fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
        method: "POST", headers: { authorization: "Bearer " + env.CLAUDE_CODE_OAUTH_TOKEN,
          "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
        body: JSON.stringify({ model: selection.model, stream: true, max_tokens: 20, messages: [] }),
      });
      return { environmentId: lane.environmentId, async stop() { nativeStopped = true; },
        processState: () => nativeStopped ? "exited" : "exit-not-observed",
        async rpc(method, command) {
          if (method.endsWith("getThreadProjection")) return view;
          if (command.type === "thread.model-selection.set") return saveSelection(command.modelSelection);
          assert.equal(command.type, "message.dispatch");
          state.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('owned-run', 'claude-thread', 1, 'running', 'claudeAgent', 'provider-thread', NULL)");
          view.runs.push({ id: "owned-run", status: "running", modelSelection: selection });
          view.attempts.push({ id: "attempt", runId: "owned-run" });
          sent = (async () => {
            const response = await send();
            assert.equal(response.status, 200);
            await response.text();
            mkdirSync(join(profile, "projects"));
            await writeFile(join(profile, "projects/session.jsonl"), JSON.stringify({
              type: "assistant", requestId: response.headers.get("request-id"), message: { id: "message" },
              sessionId: "session", uuid: "uuid",
            }));
            Object.assign(view.runs[0], { status: "completed", completedAt: "done" });
            view.attempts[0].completedAt = "done";
            view.providerTurns.push({ id: "turn", runAttemptId: "attempt" });
          })();
          void sent.catch(() => controller.abort());
        },
      };
    },
    async launchGateway(_plan, { tmp }, origin, key) {
      const path = join(tmp, "usage.sqlite");
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE usage (request_id, provider_id, endpoint, provider_name, model, user_path, labels,
        cache_type, input_tokens, output_tokens, total_tokens, raw_data)`);
      const gateway = await listener(async (req, res) => {
        assert.equal(req.headers.authorization, "Bearer fixture-gateway");
        const reply = await fetch(origin + req.url.replace("/p/anthropic", ""), {
          method: "POST", duplex: "half", body: req,
          headers: { "x-api-key": key, "content-type": req.headers["content-type"],
            "anthropic-version": req.headers["anthropic-version"], "anthropic-beta": req.headers["anthropic-beta"] },
        });
        const body = await reply.text();
        assert.equal(reply.status, 200);
        db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
          "row", "message", "/p/anthropic/v1/messages", "anthropic", selection.model,
          req.headers["x-gomodel-user-path"], JSON.stringify(req.headers["x-gomodel-labels"].split(",")),
          null, 3, 5, 8, "{}");
        res.writeHead(200, { "content-type": "text/event-stream", "request-id": reply.headers.get("request-id") }).end(body);
      });
      return { origin: loopback(gateway), key: "fixture-gateway", db: path,
        async stop() { await closeListener(gateway); db.close(); gatewayStopped = true; } };
    },
    async openUpstream(method, path, { beta }) {
      assert.deepEqual([method, path, beta], ["POST", "/v1/messages?beta=true", "oauth-2025-04-20"]);
      upstreamCalls++;
      return { type: "text/event-stream", requestId: "upstream", body: [
        { type: "message_start", message: { id: "message", model: selection.model, usage: { input_tokens: 3 } } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } },
        { type: "message_delta", usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ].map(frame => Buffer.from("data: " + JSON.stringify(frame) + "\n\n")) };
    },
  });
  void operation.catch(() => {});
  let accounting;
  for (let attempt = 0; attempt < 100 && !accounting; attempt++) {
    accounting = await readFile(join(work, "accounting.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!accounting) await delay(40);
  }
  assert.ok(accounting);
  await sent;
  assert.equal((await send()).status, 403);
  assert.equal(upstreamCalls, 1);
  if (drift) await writeFile(settings, "changed after staging");
  await promisify(execFile)(process.execPath, ["scripts/gomodel-claude-operator.mjs", "rollback", planPath, planSha]);
  if (drift) {
    await assert.rejects(operation, /restore refused/);
    assert.equal(await readFile(settings, "utf8"), "changed after staging");
    assert.ok(await readFile(join(work, "restore-refused.json")));
    await assert.rejects(readFile(join(work, "restored.json")), { code: "ENOENT" });
  } else {
    const result = await operation;
    assert.equal(result.input, 3);
    assert.equal(result.output, 5);
    assert.deepEqual(await readFile(settings), baseline);
    assert.deepEqual(JSON.parse(await readFile(join(work, "restored.json"))).direct, direct);
  }
  assert.ok(nativeStopped && gatewayStopped);
}

test("Claude operator joins one scoped Messages turn and rollback restores exact bytes",
  { timeout: 15000 }, t => exerciseOperator(t, false));

test("Claude rollback delivers cancellation and refuses restoration over settings drift",
  { timeout: 15000 }, t => exerciseOperator(t, true));
