import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { createTypedDecisionLedger, queryDecisions, recordDecision, recordOutcome } from "../lib/decision-ledger.mjs";
import { createDecisionRouter, createTypedDecisionRouter } from "../lib/decision-router.mjs";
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
    await handle(req, Object.assign(new EventEmitter(), {
      writeHead: status => { response.status = status; }, end: text => { response.body = JSON.parse(text); },
    }));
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
    { maxInputChars: -1 }, { rules: new Array(33) },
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

const typedChoiceSpec = {
  specId: "routing_v1", minConfidence: 0.75, fallbackAction: "defer",
  question: {
    name: "routing", type: "choice", instructions: "synthetic-instructions-marker",
    choices: [{ value: "zeta" }, { value: "alpha", description: "synthetic-description-marker" }, { value: "middle" }],
  },
};
const typedScoreSpec = {
  ...typedChoiceSpec, specId: "quality_v1", scoreAction: "review_score",
  question: {
    name: "quality", type: "score", instructions: "Rate the synthetic result.",
    levels: [{ label: "low" }, { label: "medium" }, { label: "high" }],
  },
};
const rawChoice = { type: "choice", choice: "alpha", confidence: 0.9, probabilities: { middle: 0, alpha: 0.25, zeta: 0.75 } };
const rawScore = { type: "score", score: 1.75, confidence: 0.8, probabilities: { 2: 0.75, 0: 0, 1: 0.25 } };
const sourceReply = (answer, name = "routing") => ({ status: 200, body: { answers: { [name]: answer } } });

test("typed admission opts in with local IDs, a bounded rubric, and positive confidence", async () => {
  assert.throws(() => createDecisionRouter(typedChoiceSpec, () => {}), /named predicate/);
  for (const patch of [
    { specId: "Unversioned ID" }, { minConfidence: 0 }, { maxInputChars: 4097 },
    { question: { ...typedChoiceSpec.question, choices: [{ value: "alpha" }, { value: "alpha" }] } },
    { ...typedScoreSpec, scoreAction: undefined },
  ]) {
    assert.throws(() => createTypedDecisionRouter({ ...typedChoiceSpec, ...patch }, () => {}), TypeError);
  }
  const route = createTypedDecisionRouter({ ...typedChoiceSpec, maxInputChars: 3 }, (request, signal) => {
    assert.equal(request.path, "/v1/decisions");
    assert.deepEqual(request.body, { model: "shepherd/decision", input: "ab", questions: [typedChoiceSpec.question] });
    assert.equal(signal.aborted, false);
    return sourceReply(rawChoice);
  });
  assert.deepEqual(await route("ab😀"), {
    source: "gomodel", costUsd: null, action: "alpha", confidence: 0.9,
    typed: { schema_version: 1, spec_id: "routing_v1", type: "choice", choice_id: "alpha" },
  });
});

test("typed source validation rejects probability and confidence collisions before translation", async () => {
  const normalized = {
    status: 200,
    body: { answers: [{
      name: "routing", ...rawChoice, probabilities: ["zeta", "alpha", "middle"]
        .map(value => ({ value, probability: rawChoice.probabilities[value] })),
    }] },
  };
  const missingConfidence = { ...rawChoice };
  delete missingConfidence.confidence;
  const cases = [
    ["stock-normalized response", normalized],
    ["omitted zero", sourceReply({ ...rawChoice, probabilities: { alpha: 0.25, zeta: 0.75 } })],
    ["extra key", sourceReply({ ...rawChoice, probabilities: { ...rawChoice.probabilities, extra: 0 } })],
    ["wrong mass", sourceReply({ ...rawChoice, probabilities: { ...rawChoice.probabilities, zeta: 0 } })],
    ["missing confidence", sourceReply(missingConfidence)],
    ["null confidence", sourceReply({ ...rawChoice, confidence: null })],
    ["unlisted choice", sourceReply({ ...rawChoice, choice: "synthetic-unlisted-marker" })],
    ["wrong question", sourceReply(rawChoice, "other")],
    ["extra answer", { status: 200, body: { answers: { routing: rawChoice, other: rawChoice } } }],
    ["malformed body", { status: 200, body: null }],
  ];
  for (const [description, response] of cases) {
    const route = createTypedDecisionRouter(typedChoiceSpec, () => response);
    const decision = await route(input);
    assert.deepEqual(summary(decision), { ...fallback("invalid-response"), action: "defer" }, description);
    assert.equal(decision.typed.choice_id, undefined, description);
  }
  for (const [response, reason, confidence] of [
    [sourceReply({ ...rawChoice, confidence: 0 }), "low-confidence", 0],
    [sourceReply({ ...rawChoice, confidence: 0.74 }), "low-confidence", 0.74],
    [sourceReply({ type: "refusal", reason: "synthetic-refusal-marker" }), "refusal", 0],
    [{ status: 503 }, "client-unavailable", 0],
  ]) {
    const result = await createTypedDecisionRouter(typedChoiceSpec, () => response)(input);
    assert.deepEqual(summary(result), { ...fallback(reason, confidence), action: "defer" });
    assert.equal(result.typed.choice_id, undefined);
  }
});

test("typed score retains a fractional result and rejects scores outside its configured rubric", async () => {
  for (const score of [0, 1.75, 2]) {
    const route = createTypedDecisionRouter(typedScoreSpec, () =>
      sourceReply({ ...rawScore, score, confidence: 0.75 }, "quality"));
    const result = await route(input);
    assert.equal(result.action, "review_score");
    assert.equal(result.confidence, 0.75);
    assert.equal(result.typed.score, score);
  }
  for (const score of [-0.01, 2.01, NaN, null]) {
    const route = createTypedDecisionRouter(typedScoreSpec, () => sourceReply({ ...rawScore, score }, "quality"));
    assert.equal((await route(input)).reason, "invalid-response");
  }
  const wrongIndex = { ...rawScore, probabilities: { 0: 0, 1: 0.25, 3: 0.75 } };
  const route = createTypedDecisionRouter(typedScoreSpec, () => sourceReply(wrongIndex, "quality"));
  assert.equal((await route(input)).reason, "invalid-response");
});

test("typed routing reuses rule short circuit and aborts the source at the deadline", async () => {
  const ruleRoute = createTypedDecisionRouter({
    ...typedChoiceSpec, rules: [{ id: "local", action: "defer", matches: () => true }],
  }, () => assert.fail("rule should short-circuit the source"));
  assert.equal((await ruleRoute(input)).source, "rule");
  let signal;
  const route = createTypedDecisionRouter({ ...typedChoiceSpec, timeoutMs: 10 }, (_, provided) => {
    signal = provided;
    return new Promise(() => {});
  });
  assert.equal((await route(input)).reason, "timeout");
  assert.equal(signal.aborted, true);
});

test("a maximal valid typed request (43,623 bytes) reaches the client", async () => {
  let calls = 0;
  let seen;
  const control = "\u0001";
  const choices = Array.from({ length: 8 }, (_, i) => ({
    value: "v" + String(i).padStart(31, "0"),
    description: control.repeat(256),
  }));
  const route = createTypedDecisionRouter({
    specId: "big_v1", minConfidence: 0.75, fallbackAction: "defer", maxInputChars: 4096,
    question: { name: "routing", type: "choice", instructions: control.repeat(1024), choices },
  }, (request) => {
    calls++;
    seen = request.body;
    return sourceReply({
      type: "choice", choice: choices[0].value, confidence: 0.9,
      probabilities: Object.fromEntries(choices.map((c, i) => [c.value, i === 0 ? 1 : 0])),
    });
  });
  // 4096 control chars (6 bytes each in JSON) + maxed question = 43,623-byte body.
  const result = await route(control.repeat(4096));
  assert.equal(calls, 1, "client must be called for a maximal valid typed request");
  assert.ok(Buffer.byteLength(JSON.stringify(seen)) > 40_000, "request body must be large");
  assert.equal(result.source, "gomodel");
  assert.equal(result.action, choices[0].value);
});

test("typed ledger records projected outcomes separately from predicate consumers", async t => {
  const dir = mkdtempSync(join(tmpdir(), "typed-decision-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "typed.sqlite");
  const ledger = createTypedDecisionLedger(path);
  const stateText = "synthetic-input-marker";
  const subjectRef = "synthetic-subject-marker";
  const record = decision => ledger.recordDecision({ project: "fixture", workflow: "typed", stateText, subjectRef, decision });
  const accepted = await createTypedDecisionRouter(typedChoiceSpec, () => sourceReply(rawChoice))(stateText);
  const scored = await createTypedDecisionRouter(typedScoreSpec, () => sourceReply(rawScore, "quality"))(stateText);
  const refused = await createTypedDecisionRouter(typedChoiceSpec, () =>
    sourceReply({ type: "refusal", reason: "synthetic-refusal-marker" }))(stateText);
  const choiceId = record(accepted);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(reader.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(reader.prepare("SELECT count(*) AS count FROM decisions").get().count, 1);
    record(scored);
    record(refused);
    const outcome = { action: "alpha", ok: true, notes: "synthetic-notes-marker" };
    assert.equal(ledger.recordOutcome(choiceId, outcome), true);
    assert.equal(ledger.recordOutcome(choiceId, { action: "defer", ok: false }), false);
    const [fallbackRow, scoreRow, choiceRow] = ledger.queryDecisions({ workflow: "typed" });
    assert.deepEqual(JSON.parse(choiceRow.questions_json), [{ schema_version: 1, spec_id: "routing_v1", type: "choice" }]);
    assert.deepEqual(JSON.parse(choiceRow.answers_json), [{ choice_id: "alpha" }]);
    assert.deepEqual(JSON.parse(scoreRow.answers_json), [{ score: 1.75 }]);
    assert.deepEqual(JSON.parse(fallbackRow.answers_json), []);
    assert.equal(fallbackRow.reason, "refusal");
    assert.equal(choiceRow.outcome_ok, 1);
    assert.equal(choiceRow.outcome_action, "alpha");
    assert.equal(choiceRow.outcome_notes, "");
    assert.equal(choiceRow.state_text, "");
    assert.equal(choiceRow.subject_ref, null);
    assert.throws(() => queryDecisions(path), /Unrecognized decision ledger database/);
    assert.throws(() => recordDecision(path, { project: "fixture", workflow: "typed", stateText, decision: accepted }),
      /Typed decisions require a typed ledger/);
    const predicatePath = join(dir, "predicate.sqlite");
    recordDecision(predicatePath, {
      project: "fixture", workflow: "predicate", stateText,
      decision: await createDecisionRouter(spec, () => reply(0.9))(input),
    });
    assert.throws(() => createTypedDecisionLedger(predicatePath).queryDecisions(), /Unrecognized decision ledger database/);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    for (const suffix of ["", "-wal", "-shm"]) {
      assert.equal(statSync(path + suffix).mode & 0o777, 0o600);
      assert.doesNotMatch(readFileSync(path + suffix, "utf8"), /synthetic-[a-z]+-marker/);
    }
  } finally {
    reader.close();
  }
});

test("typed admission and the ledger share the credential-like identifier guard", async t => {
  const unsafeChoice = [
    ...typedChoiceSpec.question.choices, { value: "ghp_example" },
  ];
  for (const patch of [
    { specId: "github_pat_status" },
    { fallbackAction: "ghp_example" },
    { question: { ...typedChoiceSpec.question, choices: unsafeChoice } },
    { ...typedScoreSpec, scoreAction: "ghp_example" },
    { rules: [{ id: "ghp_example", action: "defer", matches: () => false }] },
    { rules: [{ id: "safe_rule", action: "ghp_example", matches: () => false }] },
  ]) {
    assert.throws(() => createTypedDecisionRouter({ ...typedChoiceSpec, ...patch }, () => {}),
      /Credential-like decision ledger identifier/);
  }

  const dir = mkdtempSync(join(tmpdir(), "typed-labels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = createTypedDecisionLedger(join(dir, "typed.sqlite"));
  const record = decision => ledger.recordDecision({ project: "fixture", workflow: "typed", decision });
  const route = createTypedDecisionRouter({
    ...typedChoiceSpec, rules: [{ id: "Local-Rule", action: "Manual-Review", matches: text => text === "rule" }],
  }, () => sourceReply(rawChoice));
  const accepted = await route(input);
  record(accepted);
  record(await route("rule"));
  record(await route(""));
  assert.throws(() => record({ ...accepted, typed: { ...accepted.typed, spec_id: "github_pat_status" } }),
    /Credential-like decision ledger identifier/);
  assert.throws(() => record({ ...accepted, action: "ghp_example", typed: { ...accepted.typed, choice_id: "ghp_example" } }),
    /Credential-like decision ledger identifier/);
  assert.deepEqual(ledger.queryDecisions().map(row => [row.chosen_action, row.rule_id]), [
    ["defer", null], ["manual-review", "local-rule"], ["alpha", null],
  ]);
});

test("typed writer accepts only fixed fallback reasons and rejects reasons on other sources", async t => {
  const dir = mkdtempSync(join(tmpdir(), "typed-reasons-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = createTypedDecisionLedger(join(dir, "typed.sqlite"));
  const record = decision => ledger.recordDecision({ project: "fixture", workflow: "typed", decision });
  const route = createTypedDecisionRouter(typedChoiceSpec, () =>
    sourceReply({ type: "refusal", reason: "synthetic-provider-refusal-marker" }));
  const refused = await route(input);
  assert.equal(refused.reason, "refusal");
  for (const reason of [undefined, null, "REFUSAL", "synthetic-provider-refusal-marker"]) {
    assert.throws(() => record({ ...refused, reason }), /Invalid typed ledger evidence/);
  }
  const accepted = await createTypedDecisionRouter(typedChoiceSpec, () => sourceReply(rawChoice))(input);
  const rule = await createTypedDecisionRouter({
    ...typedChoiceSpec, rules: [{ id: "local", action: "defer", matches: () => true }],
  }, () => {})(input);
  for (const decision of [accepted, rule]) {
    for (const reason of ["refusal", null]) {
      assert.throws(() => record({ ...decision, reason }), /Invalid typed ledger evidence/);
    }
    record(decision);
  }
  for (const reason of ["invalid-input", "rule-error", "timeout", "client-unavailable", "invalid-response", "refusal", "low-confidence"]) {
    record({ ...refused, reason });
  }
  assert.deepEqual(ledger.queryDecisions().map(row => row.reason), [
    "low-confidence", "refusal", "invalid-response", "client-unavailable", "timeout", "rule-error", "invalid-input", null, null,
  ]);
});

test("non-typed predicate path applies no timeout and no truncation by default", async () => {
  const longInput = "x".repeat(10000);
  let seenInput;
  let clientCalled = false;
  const route = createDecisionRouter(spec, async (request, signal) => {
    clientCalled = true;
    seenInput = request.body.input;
    await new Promise(resolve => setTimeout(resolve, 50));
    return reply(0.9);
  });
  const result = await route(longInput);
  assert.equal(clientCalled, true);
  assert.equal(seenInput, longInput);
  assert.equal(result.source, "gomodel");
  assert.equal(result.action, "prioritize");
});
