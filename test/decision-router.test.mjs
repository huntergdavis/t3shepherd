import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { queryDecisions, recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";
import { createDecisionRouter } from "../lib/decision-router.mjs";
import { createGoModelBoundary } from "../lib/gomodel-boundary.mjs";

const question = { name: "urgent", type: "predicate", instructions: "Is the synthetic ticket urgent?" };
const spec = {
  question, minConfidence: 0.75, trueAction: "prioritize", falseAction: "normal", fallbackAction: "triage",
};
const input = "Synthetic ticket";
const reply = (probability, usage) => ({
  status: 200, body: { answers: [{ name: question.name, type: "predicate", probability }], usage },
});
const summary = ({ source, action, confidence, reason }) => ({ source, action, confidence, reason });
const fallback = (reason, confidence = 0) => ({ source: "fallback", action: "triage", confidence, reason });

test("synchronous rules receive bounded input in priority order and short-circuit the client", async () => {
  const seen = [];
  const route = createDecisionRouter({ ...spec, maxInputChars: 4, rules: [
    { id: "miss", action: "normal", matches: text => { seen.push(text); return false; } },
    { id: "first", action: "prioritize", matches: text => { seen.push(text); return true; } },
    { id: "later", action: "triage", matches: () => { seen.push("later"); return true; } },
  ] }, () => seen.push("client"));

  assert.deepEqual(await route("abc🎫tail"), { source: "rule", action: "prioritize", confidence: 1, costUsd: 0, ruleId: "first" });
  assert.deepEqual(seen, ["abc", "abc"]);
});

test("sends the narrow POST contract and returns only local actions and projected evidence", async () => {
  const requests = [];
  const accepted = [];
  const token = "synthetic-decisions-fixture-token";
  const handle = createGoModelBoundary({
    deskToken: "synthetic-other-fixture-token", attribution: { project: "fixture" }, deskProject: "fixture",
    readUsage: () => assert.fail("the Decisions request must stay on the Decisions path"),
    decision: { token, invoke: ({ body }) => {
      accepted.push(body);
      const result = reply(0.75, { input_tokens: 9, output_tokens: 3, extra: "provider fixture text" });
      result.body.model = "provider fixture model";
      result.body.answers[0].action = "provider-supplied-action";
      return result;
    } },
  });
  const route = createDecisionRouter({ ...spec, maxInputChars: 6, question: { ...question, ignored: "fixture" } }, async (request, signal) => {
    requests.push(request);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(request.body))]), {
      method: request.method, url: request.path, headers: { "content-type": "application/json" },
      headersDistinct: { authorization: [`Bearer ${token}`] },
    });
    const response = {};
    await handle(req, { writeHead: status => { response.status = status; }, end: text => { response.body = JSON.parse(text); } });
    return response;
  });
  assert.deepEqual(await route("blue🎫tail"), {
    source: "gomodel", action: "prioritize", confidence: 0.75, costUsd: null, model: "shepherd/decision", question,
    answer: { name: "urgent", type: "predicate", probability: 0.75 }, inputTokens: 9, outputTokens: 3,
  });
  assert.deepEqual(requests, [{
    method: "POST", path: "/v1/decisions", body: { model: "shepherd/decision", input: "blue🎫", questions: [question] },
  }]);
  assert.deepEqual(accepted, [requests[0].body]);
});

test("gates on confidence for either predicate result and falls back on ties", async () => {
  const routeFor = (probability, minConfidence = spec.minConfidence) => createDecisionRouter(
    { ...spec, minConfidence }, () => reply(probability, { input_tokens: -1, output_tokens: 1.5 }),
  )(input);
  for (const [probability, action, confidence] of [[0, "normal", 1], [0.25, "normal", 0.75], [1, "prioritize", 1]]) {
    const result = await routeFor(probability);
    assert.deepEqual(summary(result), { source: "gomodel", action, confidence, reason: undefined });
    assert.equal(result.inputTokens, null);
    assert.equal(result.outputTokens, null);
  }
  assert.deepEqual(summary(await routeFor(0.375)), fallback("low-confidence", 0.625));
  assert.deepEqual(summary(await routeFor(0.625)), fallback("low-confidence", 0.625));
  assert.deepEqual(summary(await routeFor(0.5, 0.5)), fallback("low-confidence", 0.5));
});

test("calls the client zero times for invalid inputs, broken rules and unsupported configuration", async () => {
  let calls = 0;
  const client = () => { calls++; return reply(0.9); };
  const route = createDecisionRouter(spec, client);
  for (const state of [null, Buffer.from(input), "", "   "]) {
    assert.deepEqual(summary(await route(state)), fallback("invalid-input"));
  }
  for (const matches of [() => { throw new Error("synthetic rule error"); }, async () => { throw new Error("late rule error"); }]) {
    const routeWithRule = createDecisionRouter({ ...spec, rules: [{ id: "rule", action: "normal", matches }] }, client);
    assert.deepEqual(summary(await routeWithRule(input)), fallback("rule-error"));
  }
  for (const overrides of [
    { question: [{ ...question }, { ...question }] }, { question: { ...question, type: "choice" } },
    { question: { ...question, name: "invalid name" } }, { question: { ...question, instructions: "x".repeat(1_025) } },
    { minConfidence: NaN }, { minConfidence: 1.1 }, { timeoutMs: Infinity }, { timeoutMs: 0 },
    { maxInputChars: 8_193 }, { rules: new Array(33) },
  ]) assert.throws(() => createDecisionRouter({ ...spec, ...overrides }, client), TypeError);
  assert.equal(calls, 0);
});

test("uses sanitized explicit fallbacks for refusal, unavailability and unsupported answers", async () => {
  const refuse = { name: "urgent", type: "refusal", reason: "synthetic private refusal detail" };
  const malformed = [undefined, NaN, Infinity, -0.01, 1.01, "0.9", null].map(value => reply(value));
  malformed.push(null, { status: 200 }, { status: 200, body: { answers: [refuse, refuse] } },
    ...["choice", "score"].map(type => ({ status: 200, body: { answers: [{ ...refuse, type, probability: 1 }] } })),
    { status: 200, body: { answers: [{ ...refuse, name: "other" }] } });
  const bodies = [
    ...malformed.map(response => [() => response, "invalid-response"]),
    [() => ({ status: 200, body: { answers: [refuse] } }), "refusal"],
    [() => ({ status: 502, body: { error: refuse.reason } }), "client-unavailable"],
    [async () => { throw new Error(refuse.reason); }, "client-unavailable"],
  ];
  for (const [client, reason] of bodies) {
    const result = await createDecisionRouter(spec, client)(input);
    assert.deepEqual(result, { ...fallback(reason), costUsd: null, model: "shepherd/decision", question });
  }
});

test("times out an uncooperative client, signals abort and absorbs a late rejection", { timeout: 2_000 }, async () => {
  let calls = 0;
  let signal;
  let rejectClient;
  const route = createDecisionRouter({ ...spec, timeoutMs: 100 }, (_request, abortSignal) => {
    calls++;
    signal = abortSignal;
    return new Promise((_resolve, reject) => { rejectClient = reject; });
  });
  assert.deepEqual(summary(await route(input)), fallback("timeout"));
  assert.equal(calls, 1);
  assert.equal(signal.aborted, true);
  rejectClient(new Error("late synthetic rejection"));
  await new Promise(resolve => setImmediate(resolve));
});

test("rejects a response that settles after the monotonic deadline before timers can run", async () => {
  let called = false;
  const route = createDecisionRouter({ ...spec, timeoutMs: 50 }, () => {
    called = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65);
    return reply(0.9);
  });
  assert.deepEqual(summary(await route(input)), fallback("timeout"));
  assert.equal(called, true);
});

function ledgerFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "decision-ledger-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return { directory, path: join(directory, "decisions-ledger.sqlite") };
}

const entry = {
  workflow: "queue", project: "fixture", stateText: input,
  decision: { source: "rule", action: "normal", confidence: 1, costUsd: 0, ruleId: "fixture-rule" },
};

test("persists redacted bounded evidence and a first outcome in private WAL storage", async t => {
  const { path } = ledgerFixture(t);
  assert.deepEqual(queryDecisions(path), []);
  assert.equal(recordOutcome(path, 1, { action: "normal", ok: true }), false);
  assert.equal(existsSync(path), false);

  const credential = "ghp_fixture_redaction_0123456789";
  const fakeBearer = "standalone-fixture-bearer";
  const route = createDecisionRouter({ ...spec, question: { ...question, instructions: `Check ${credential}` } },
    () => reply(0.25, { input_tokens: 2, output_tokens: 1 }));
  const dbRecord = {
    ...entry, project: "Fixture", subjectRef: `ticket-1 Bearer ${fakeBearer}`,
    stateText: `Synthetic\0sample ${credential} remains readable`, decision: await route(input),
  };
  const mask = process.umask(0);
  let id;
  try { id = recordDecision(path, dbRecord); }
  finally { process.umask(mask); }

  const inspector = new DatabaseSync(path);
  try {
    assert.equal(inspector.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    const password = "fixture password with spaces";
    assert.equal(recordOutcome(path, id, { action: "normal", ok: false, notes: `client_secret: |\n  ${password}` }), true);
    assert.equal(recordOutcome(path, id, { action: "prioritize", ok: true }), false);
    for (const filename of [path, path + "-wal", path + "-shm"]) {
      assert.equal(statSync(filename).mode & 0o777, 0o600);
      const bytes = readFileSync(filename);
      assert.ok([credential, fakeBearer, password].every(secret => !bytes.includes(secret)));
    }
  } finally {
    inspector.close();
  }

  const [row] = queryDecisions(path, { project: "FIXTURE", workflow: "queue", limit: 1 });
  assert.equal(row.id, id);
  assert.equal(row.state_text, "Synthetic sample [redacted] remains readable");
  assert.equal(row.state_sha256, createHash("sha256").update(row.state_text).digest("hex"));
  assert.equal(row.subject_ref, "ticket-1 [redacted]");
  assert.deepEqual(JSON.parse(row.questions_json), [{ ...question, instructions: "Check [redacted]" }]);
  assert.deepEqual(JSON.parse(row.answers_json), [{ name: "urgent", type: "predicate", probability: 0.25 }]);
  assert.equal(row.chosen_action, "normal");
  assert.equal(row.source, "gomodel");
  assert.equal(row.confidence, 0.75);
  assert.equal(row.model, "shepherd/decision");
  assert.equal(row.input_tokens, 2);
  assert.equal(row.output_tokens, 1);
  assert.equal(row.cost_usd, null);
  assert.equal(row.outcome_action, "normal");
  assert.equal(row.outcome_ok, 0);
  assert.equal(row.outcome_notes, "[redacted]");
  assert.ok(Number.isFinite(Date.parse(row.outcome_at)));
  assert.deepEqual(queryDecisions(path, { project: "other" }), []);
  assert.deepEqual(queryDecisions(path, { workflow: "other" }), []);
  assert.throws(() => queryDecisions(path, { limit: 101 }), TypeError);
});

test("refuses loose permissions, symlinks, hard links and foreign SQLite files", t => {
  const { directory, path } = ledgerFixture(t);
  const loose = join(directory, "loose");
  mkdirSync(loose, { mode: 0o755 });
  chmodSync(loose, 0o755);
  assert.throws(() => recordDecision(join(loose, "decisions.sqlite"), entry), /directory must be private/);
  const alias = join(directory, "directory-link");
  symlinkSync(directory, alias);
  assert.throws(() => recordDecision(join(alias, "decisions.sqlite"), entry), /directory must be private/);
  const target = join(directory, "target");
  writeFileSync(target, "synthetic sentinel", { mode: 0o600 });
  for (const filename of [path, path + "-wal", path + "-shm", path + "-journal"]) {
    symlinkSync(target, filename);
    assert.throws(() => recordDecision(path, entry), /private regular files/);
    rmSync(filename);
  }
  linkSync(target, path);
  assert.throws(() => recordDecision(path, entry), /private regular files/);
  rmSync(path);
  assert.equal(readFileSync(target, "utf8"), "synthetic sentinel");

  writeFileSync(path, "", { mode: 0o600 });
  const foreign = new DatabaseSync(path);
  try {
    foreign.exec("CREATE TABLE other (value TEXT); INSERT INTO other VALUES ('synthetic sentinel')");
    assert.throws(() => recordDecision(path, entry), /Unrecognized decision ledger database/);
    assert.equal(foreign.prepare("SELECT value FROM other").get().value, "synthetic sentinel");
    assert.equal(foreign.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
  } finally {
    foreign.close();
  }
  chmodSync(path, 0o644);
  assert.throws(() => queryDecisions(path), /private regular files/);
});

test("bounds previews, persists fallback reasons and rejects credential-shaped identifiers", t => {
  const { path } = ledgerFixture(t);
  const pem = "-----BEGIN PRIVATE KEY-----\nfixture-multiline-material\n-----END PRIVATE KEY-----";
  recordDecision(path, { ...entry, stateText: pem });
  recordDecision(path, {
    ...entry, stateText: "x".repeat(16_385), subjectRef: "s".repeat(300),
    decision: { source: "fallback", action: "triage", confidence: 0, reason: "timeout" },
  });
  const [latest, oldest] = queryDecisions(path);
  assert.equal(latest.state_text, "[omitted oversized text]");
  assert.equal(latest.subject_ref.length, 256);
  assert.equal(latest.reason, "timeout");
  assert.equal(oldest.state_text, "[redacted]");
  assert.equal(oldest.rule_id, "fixture-rule");
  assert.equal(oldest.cost_usd, 0);
  assert.throws(() => recordDecision(path, { ...entry, project: "sk-fixture-token" }), /Credential-like/);
  assert.throws(() => recordDecision(path, { ...entry, decision: { ...entry.decision, confidence: Infinity } }), TypeError);
});

test("evicts oldest rows atomically and keeps outcome IDs distinct from pruned IDs", t => {
  const { path } = ledgerFixture(t);
  const first = recordDecision(path, entry);
  const inspector = new DatabaseSync(path);
  try {
    inspector.prepare(`
      WITH RECURSIVE copies(n) AS (VALUES (2) UNION ALL SELECT n + 1 FROM copies WHERE n < 256)
      INSERT INTO decisions (created_at, workflow, project, state_sha256, state_text, questions_json,
        answers_json, chosen_action, confidence, source)
      SELECT created_at, workflow, project, state_sha256, state_text, questions_json, answers_json,
        chosen_action, confidence, source FROM decisions CROSS JOIN copies WHERE id = ?
    `).run(first);
    const newest = queryDecisions(path, { limit: 1 })[0].id;
    inspector.exec("CREATE TRIGGER stop_prune BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'fixture prune failure'); END");
    assert.throws(() => recordDecision(path, entry), /fixture prune failure/);
    assert.equal(queryDecisions(path, { limit: 1 })[0].id, newest);
    assert.equal(queryDecisions(path, { beforeId: first + 1 })[0].id, first);
    inspector.exec("DROP TRIGGER stop_prune");
    const next = recordDecision(path, entry);
    const { count } = inspector.prepare("SELECT COUNT(*) AS count FROM decisions").get();
    assert.equal(count, 256);
    assert.ok(next > newest);
    assert.deepEqual(queryDecisions(path, { beforeId: first + 1 }), []);
    assert.equal(recordOutcome(path, first, { action: "normal", ok: true }), false);
    assert.equal(recordOutcome(path, next, { action: "normal", ok: true }), true);
  } finally {
    inspector.close();
  }
});

test("stops WAL growth while a snapshot pins the log and resumes after release", t => {
  const { path } = ledgerFixture(t);
  const first = recordDecision(path, entry);
  const reader = new DatabaseSync(path, { readOnly: true });
  const largeEntry = { ...entry, stateText: "🚀".repeat(2_048) };
  let inserted = 0;
  try {
    reader.exec("BEGIN");
    assert.equal(reader.prepare("SELECT id FROM decisions").get().id, first);
    assert.throws(() => {
      for (; inserted < 250; inserted++) recordDecision(path, largeEntry);
    }, /WAL limit reached/);
    const bytes = statSync(path + "-wal").size;
    assert.ok(bytes >= 1024 * 1024 && bytes < 2 * 1024 * 1024);
    assert.throws(() => recordOutcome(path, first, { action: "normal", ok: true }), /WAL limit reached/);
    assert.equal(statSync(path + "-wal").size, bytes);
    assert.equal(reader.prepare("SELECT COUNT(*) AS count FROM decisions").get().count, 1);
    reader.exec("COMMIT");
    assert.equal(recordDecision(path, largeEntry), first + inserted + 1);
    assert.equal(recordOutcome(path, first, { action: "normal", ok: true }), true);
  } finally {
    reader.close();
  }
});
