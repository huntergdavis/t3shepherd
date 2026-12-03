import assert from "node:assert/strict";
import test from "node:test";
import { buildApprovalExceptionAdvisory } from "../lib/approval-exception-advisory.mjs";
import { createWakeTriage } from "../lib/decisions/wake-triage.mjs";

const env = { T3SHEPHERD_DECISION_WAKE_TRIAGE: "1" };
const belowCapacity = { state: "ok", stale: false, cpus: 8, load1: 2, load5: 3, load15: 4 };
const atCapacity = { ...belowCapacity, load1: 8 };
const excerpt = kind => ({ kind, verified: true });
const unconfirmed = { status: "quiet", excerpt: excerpt("unconfirmed_delivery"), load: belowCapacity };
const retryable = { status: "failed", excerpt: excerpt("retryable_read_failure"), load: belowCapacity, retriesRemaining: 1 };
const incomplete = "incomplete_coverage_or_load_stall";
const question = "actionable_for_coordinator";
const predicate = probability => ({ status: 200, body: { answers: [{ name: question, type: "predicate", probability }] } });

test("wake triage is disabled by default and requires the exact opt-in flag", async () => {
  let calls = 0;
  const requestDecision = () => { calls++; return predicate(1); };
  for (const flag of [undefined, "0", "true", 1]) {
    const triage = createWakeTriage({ env: { T3SHEPHERD_DECISION_WAKE_TRIAGE: flag }, requestDecision });
    assert.equal(await triage(unconfirmed), null);
    assert.equal(await triage({ status: "completed", excerpt: excerpt("deliverable") }), null);
  }
  assert.equal(await createWakeTriage({ requestDecision })(unconfirmed), null);
  assert.equal(calls, 0);
});

test("verified deliverables, coverage gaps, safe reads and authority blockers use deterministic evidence", async () => {
  let calls = 0;
  const triage = createWakeTriage({ env, requestDecision: () => { calls++; return predicate(1); } });
  for (const [fixture, classification, actionable, reason] of [
    [{ status: "completed", excerpt: excerpt("deliverable"), load: atCapacity },
      "complete_deliverable", true, "verified-deliverable"],
    [{ status: "failed", excerpt: excerpt("deliverable") },
      incomplete, false, "unconfirmed-completion"],
    [{ status: "completed", excerpt: excerpt("coverage_gap") },
      incomplete, false, "coverage-gap"],
    [{ ...retryable, load: atCapacity }, incomplete, false, "read-stall-under-load"],
    [retryable, "needs_retry_bounded", true, "bounded-read-retry"],
    [{ status: "quiet", excerpt: excerpt("authority_blocker"), load: atCapacity },
      "needs_vp_or_owner", true, "authority-blocker"],
  ]) {
    assert.deepEqual(await triage(fixture), {
      workflow: "wake_triage", advisory: true, classification, actionable_for_coordinator: actionable,
      source: "rule", confidence: 1, reason,
    });
  }
  for (const fixture of [
    { ...retryable, retriesRemaining: 0 },
    { ...retryable, retriesRemaining: "1" },
    { ...retryable, load: undefined },
    { ...retryable, load: { ...belowCapacity, stale: true } },
    { ...retryable, load: { ...belowCapacity, cpus: 0 } },
    { ...retryable, load: { ...belowCapacity, load15: Infinity } },
    { ...retryable, load: { ...belowCapacity, load5: -1 } },
  ]) {
    const result = await triage(fixture);
    assert.equal(result.classification, incomplete);
    assert.equal(result.actionable_for_coordinator, false);
    assert.equal(result.reason, "retry-prerequisites-unmet");
  }
  assert.equal(calls, 0);
});

test("a synthetic predicate sees only typed evidence and can only cue inspection", async () => {
  const privateText = "synthetic private command or result text";
  for (const probability of [0.95, 0.05]) {
    const requests = [];
    const triage = createWakeTriage({ env, requestDecision(request, signal) {
      requests.push({ request, signal });
      return predicate(probability);
    } });
    const result = await triage({
      ...unconfirmed, excerpt: { ...unconfirmed.excerpt, text: privateText },
      load: { ...unconfirmed.load, source: privateText }, requestId: privateText,
    });
    assert.equal(requests.length, 1);
    const [{ request: { method, path, body }, signal }] = requests;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual([method, path, body.model], ["POST", "/v1/decisions", "shepherd/decision"]);
    assert.deepEqual(body.questions.map(({ name, type }) => [name, type]), [[question, "predicate"]]);
    assert.deepEqual(JSON.parse(body.input), {
      status: "quiet", evidence: "unconfirmed_delivery", load: "below-capacity", retryAvailable: false,
    });
    assert.equal(JSON.stringify(requests).includes(privateText), false);
    assert.equal(result.source, "synthetic");
    assert.equal(result.classification, incomplete);
    assert.equal(result.actionable_for_coordinator, probability > 0.5);
  }
});

test("run status or an unverified report cannot establish completion, retry or escalation", async () => {
  const triage = createWakeTriage({ env, requestDecision: () => predicate(1) });
  for (const fixture of [
    { status: "completed", excerpt: { text: "The assignment is complete." } },
    { ...retryable, excerpt: { kind: "retryable_read_failure", verified: false } },
    { ...unconfirmed, excerpt: { kind: "authority_blocker", verified: "true" } },
  ]) {
    assert.equal((await triage(fixture)).classification, incomplete);
  }
  for (const fixture of [undefined, { ...retryable, status: "running" }, { status: "unknown" }]) {
    assert.deepEqual(await triage(fixture), {
      workflow: "wake_triage", advisory: true, classification: incomplete, actionable_for_coordinator: false,
      source: "fallback", confidence: 0, reason: "invalid-input",
    });
  }
});

test("offline, refusal, malformed and low-confidence wake responses defer to inspection of the source", async () => {
  for (const [requestDecision, reason] of [
    [undefined, "client-unavailable"],
    [() => { throw new Error("synthetic private client error"); }, "client-unavailable"],
    [() => ({ status: 200, body: { answers: [{ name: question, type: "refusal", reason: "private fixture" }] } }), "refusal"],
    [() => predicate("1"), "invalid-response"],
    [() => predicate(0.6), "low-confidence"],
    [() => predicate(0.5), "low-confidence"],
  ]) {
    const result = await createWakeTriage({ env, requestDecision })(unconfirmed);
    assert.equal(result.source, "fallback");
    assert.equal(result.reason, reason);
    assert.equal(result.classification, incomplete);
    assert.equal(result.actionable_for_coordinator, false);
  }
});

test("a slow synthetic decision is aborted and late success leaves the fallback intact", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal, finish;
  const triage = createWakeTriage({ env, requestDecision(_, clientSignal) {
    signal = clientSignal;
    return new Promise(resolve => { finish = resolve; });
  } });
  const pending = triage(unconfirmed);
  t.mock.timers.tick(500);
  const result = await pending;
  finish(predicate(1));
  assert.ok(signal.aborted);
  assert.deepEqual(result, {
    workflow: "wake_triage", advisory: true, classification: incomplete, actionable_for_coordinator: false,
    source: "fallback", confidence: 0, reason: "timeout",
  });
});

const exception = Object.freeze({
  id: 17, outcome: "auto-owner-reserved", attempt: null, decision: null, sequence: null,
  target: "synthetic private target", claimed_actor: "synthetic private actor",
});

test("pending approval exceptions produce read-only, sanitized inspection advice", () => {
  for (const [outcome, recommendedAction, riskScore] of [
    ["auto-self-approval", "inspect_independent_authority", 1],
    ["auto-owner-reserved", "inspect_owner_reservation", 1],
    ["auto-accept-not-offered", "inspect_offered_choices", 0.5],
    ["auto-request-id-out-of-budget", "inspect_request_id_budget", 0.5],
  ]) {
    const row = Object.freeze({ ...exception, outcome });
    assert.deepEqual(buildApprovalExceptionAdvisory(row, { pending: true }), {
      workflow: "approval_exception", advisory: true, recommendedAction, riskScore, confidence: 1,
      decisionId: "approval-exception:17",
    });
  }
});

test("routine, resolved, uncertain, and malformed approval records yield no advice", () => {
  for (const row of [
    undefined,
    { ...exception, outcome: "dispatch-recorded", decision: "accept", sequence: 23, attempt: "fixture" },
    { ...exception, outcome: "claimed" },
    { ...exception, outcome: "dispatch-unconfirmed" },
    { ...exception, outcome: "auto-other" },
    { ...exception, decision: "decline" },
    { ...exception, sequence: 23 },
    { ...exception, attempt: "fixture" },
    { ...exception, id: "17" },
  ]) {
    assert.equal(buildApprovalExceptionAdvisory(row, { pending: true }), null);
  }
  for (const pending of [undefined, false, "true"]) {
    assert.equal(buildApprovalExceptionAdvisory(exception, { pending }), null);
  }
});
