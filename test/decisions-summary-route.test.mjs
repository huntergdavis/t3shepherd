import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";

// The real desk server and route, a fixture T3 for sessions and environments, and a synthetic
// local decision ledger file. No live provider calls.
test("decision summary requires owner auth and returns only aggregate counts", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "decision-summary-"));
  const deskData = join(scratch, "desk");
  let environment = "A", auths = [];
  const upstream = createServer((req, res) => {
    let result = {};
    if (req.url === "/api/auth/session") {
      auths.push(environment);
      const cookie = req.headers.cookie;
      const owner = cookie === "fixture=owner-" + environment;
      const reader = cookie === "fixture=reader-" + environment;
      result = { authenticated: owner || reader, permissions: owner ? ["access:write"] : [] };
    } else if (req.url === "/.well-known/t3/environment") result = { environmentId: environment };
    else res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const portFinder = createServer().listen(0, "127.0.0.1");
  await once(portFinder, "listening");
  const port = portFinder.address().port;
  await new Promise(resolve => portFinder.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const desk = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: { PATH: process.env.PATH, HOME: scratch, PORT: String(port),
      T3_URL: "http://127.0.0.1:" + upstream.address().port,
      DESK_DATA: deskData },
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(origin + "/"); break; } catch { await delay(50); }
    }
    const get = (cookie, method = "GET") => fetch(origin + "/desk/api/decisions/summary", { method, headers: cookie ? { cookie } : {} });
    const owner = scope => get("fixture=owner-" + scope);

    // Unauthenticated and signed-in-but-read-only callers are refused.
    for (const [cookie, status] of [[undefined, 401], ["fixture=owner-B", 401], ["fixture=reader-A", 403]]) {
      const denied = await get(cookie);
      assert.equal(denied.status, status);
      assert.doesNotMatch(await denied.text(), /state_text|questions_json|answers_json|subject_ref|reason/);
    }
    assert.notEqual((await get("fixture=owner-A", "POST")).status, 200);

    // Absent ledger is handled (empty aggregate summary).
    const absent = await owner("A");
    assert.equal(absent.status, 200);
    assert.equal(absent.headers.get("cache-control"), "no-store");
    const absentBody = await absent.json();
    assert.equal(absentBody.environmentId, "A");
    assert.deepEqual(absentBody.window, { latestRows: 100, truncated: false });
    assert.equal(typeof absentBody.summary, "object");
    assert.equal(absentBody.summary.schema_version, 1);
    assert.equal(absentBody.summary.calibration.sample_count, 0);
    assert.deepEqual(absentBody.summary.calibration.source_counts, { rule: 0, gomodel: 0, fallback: 0 });
    assert.deepEqual(absentBody.summary.rule_candidates, { eligible_for_human_review: 0, below_support_threshold: 0, insufficient_data: 0, total: 0 });

    // Populate a synthetic ledger with bounded redacted-safe records, then confirm only aggregates.
    const ledgerPath = join(deskData, "decisions-ledger.sqlite");
    const makeRow = (id, source, confidence, action, outcomeAction, ok) => {
      const rowId = recordDecision(ledgerPath, {
        workflow: "triage", project: "demo", stateText: "secret-state-" + id,
        subjectRef: "secret-subject-" + id,
        decision: { source, action, confidence, reason: "secret-reason" },
      });
      assert.equal(rowId, id);
      assert.equal(recordOutcome(ledgerPath, rowId, { action: outcomeAction, ok, notes: "secret-note" }), true);
    };
    makeRow(1, "gomodel", 0.8, "route-a", "route-a", true);
    makeRow(2, "gomodel", 0.7, "route-a", "route-a", true);
    makeRow(3, "rule", 1, "route-a", "route-a", true);
    makeRow(4, "fallback", 0.3, "route-b", "route-b", false);

    const present = await owner("A");
    assert.equal(present.status, 200);
    const body = await present.json();
    assert.equal(body.environmentId, "A");
    assert.deepEqual(body.window, { latestRows: 100, truncated: false });
    const summary = body.summary;
    assert.equal(summary.schema_version, 1);
    assert.equal(summary.calibration.sample_count, 4);
    assert.deepEqual(summary.calibration.source_counts, { rule: 1, gomodel: 2, fallback: 1 });
    assert.equal(summary.calibration.gomodel.sample_count, 2);
    assert.equal(summary.calibration.gomodel.status, "insufficient-data"); // < 5 samples
    assert.equal(typeof summary.rule_candidates.total, "number");
    assert.equal(summary.rule_candidates.eligible_for_human_review
      + summary.rule_candidates.below_support_threshold
      + summary.rule_candidates.insufficient_data, summary.rule_candidates.total);

    // A full window is labeled truncated when more rows exist beyond it.
    for (let i = 5; i <= 105; i++) {
      const rowId = recordDecision(ledgerPath, {
        workflow: "triage", project: "demo", stateText: "secret-state-" + i,
        subjectRef: "secret-subject-" + i,
        decision: { source: "rule", action: "route-a", confidence: 1, reason: "secret-reason" },
      });
      assert.equal(rowId, i);
      assert.equal(recordOutcome(ledgerPath, rowId, { action: "route-a", ok: true, notes: "secret-note" }), true);
    }
    const full = await owner("A");
    assert.equal(full.status, 200);
    const fullBody = await full.json();
    assert.deepEqual(fullBody.window, { latestRows: 100, truncated: true });
    assert.equal(fullBody.summary.calibration.sample_count, 100);

    // The response must contain only aggregate fields: no raw rows, previews, ids, or secrets.
    for (const candidate of [body, fullBody]) {
      const text = JSON.stringify(candidate);
      for (const forbidden of [
        "secret-state", "secret-subject", "secret-reason", "secret-note",
        "\"state_text\"", "\"questions_json\"", "\"answers_json\"", "\"subject_ref\"",
        "\"outcome_notes\"", "\"state_sha256\"", "\"rule_id\"", "\"input_tokens\"", "\"output_tokens\"",
        "\"cost_usd\"", "\"model\"", "\"created_at\"", "\"outcome_at\"", "\"chosen_action\"", "\"outcome_action\"",
        "\"id\"", "\"project\"", "\"workflow\"", "triage", "demo", "route-a", "route-b",
      ]) {
        assert.doesNotMatch(text, new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      }
    }
    // Only the expected top-level keys.
    assert.deepEqual(Object.keys(body).sort(), ["environmentId", "summary", "window"].sort());
    assert.deepEqual(Object.keys(summary).sort(), ["calibration", "rule_candidates", "schema_version"].sort());
  } finally {
    const exited = once(desk, "exit");
    desk.kill();
    await exited;
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
});
