import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createReviewTriage } from "../lib/decisions/review-triage.mjs";
import { evaluateVerdicts, parseFindings } from "../lib/merge-broker.mjs";

const { confirmedBug } = JSON.parse(
  readFileSync(new URL("./fixtures/review-triage.json", import.meta.url), "utf8"),
);
const unverifiedBug = { ...confirmedBug, evidence: { ...confirmedBug.evidence, verified: false } };
const privateDetail = "synthetic-private-review-detail";
const question = "has_reproduced_evidence";
const reply = answer => ({ status: 200, body: { answers: [{ name: question, ...answer }] } });

// The fictional reviewer explicitly requests a proposal through this test-only
// entry point. It has only the finding and a local predicate, with no verdict sink.
function proposeAdvice({ enabled, finding, requestDecision }) {
  if (enabled !== true) return null;
  return createReviewTriage({ requestDecision })(finding);
}

test("opt-in review advice leaves the recorded-verdict rule independent", async t => {
  const authorKey = "00000000-0000-0000-0000-000000000001";
  const reviewerA = "00000000-0000-0000-0000-000000000002";
  const reviewerB = "00000000-0000-0000-0000-000000000003";
  const row = (id, reviewer, verdict, blocking = 0) => Object.freeze({
    id, reviewer, reviewer_key: reviewer, author_key: authorKey, verdict, blocking,
  });
  // Each set represents existing fictional verdicts already selected at one head.
  const passA = row(1, reviewerA, "PASS");
  const passB = row(2, reviewerB, "PASS");
  const holdA = row(3, reviewerA, "HOLD", 1);
  const verdictSets = [[], [passA], [passA, passB], [passA, passB, holdA]].map(rows => Object.freeze(rows));
  const eligibility = () => verdictSets.map(rows => evaluateVerdicts(rows, authorKey));
  const baseline = eligibility();
  assert.deepEqual(baseline.map(result => result.code), ["insufficient-pass", "insufficient-pass", "eligible", "hold"]);

  let unrequestedCalls = 0;
  assert.equal(proposeAdvice({
    finding: unverifiedBug,
    requestDecision() { unrequestedCalls++; },
  }), null);
  assert.equal(unrequestedCalls, 0);

  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
  const cases = [
    {
      name: "caller-verified blocker", source: "rule", reason: "confirmed-defect",
      disposition: "blocker", confidence: 1, needsHumanReview: false,
    },
    {
      name: "confident predicate still refers unverified evidence", finding: unverifiedBug,
      respond: () => reply({ type: "predicate", probability: 0.99, verdict: "PASS", detail: privateDetail }),
      source: "synthetic", reason: "synthetic-evidence-assessment", confidence: 0.99, probability: 0.99,
    },
    {
      name: "refusal refers with a fixed reason", finding: unverifiedBug,
      respond: () => reply({ type: "refusal", reason: privateDetail }), reason: "refusal",
    },
    {
      name: "timeout aborts and refers", finding: unverifiedBug,
      respond: () => new Promise(() => {}), reason: "timeout",
    },
    {
      name: "disputed evidence cues a ruling", finding: { ...confirmedBug, disputed: true },
      reason: "disputed-finding", needsVpRuling: true,
    },
    {
      name: "two HOLD rounds cue a ruling with the blocker visible",
      finding: { ...confirmedBug, holdRounds: 2 }, source: "rule", reason: "confirmed-defect",
      disposition: "blocker", confidence: 1, needsVpRuling: true,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const {
        finding = confirmedBug, respond, source = "fallback", reason, disposition = "valid_followup",
        confidence = 0, probability = null, needsHumanReview = true, needsVpRuling = false,
      } = scenario;
      const calls = [];
      const pending = proposeAdvice({
        enabled: true,
        finding: { ...finding, detail: privateDetail, reviewer: reviewerA, verdict: "PASS" },
        requestDecision(request, signal) {
          calls.push({ request, signal });
          return respond?.();
        },
      });
      // The reviewer can evaluate the existing verdicts while advice is pending.
      assert.deepEqual(eligibility(), baseline);

      const output = JSON.stringify(await pending);
      assert.deepEqual(JSON.parse(output), {
        workflow: "review_triage", advisory: true, disposition, source, confidence, reason,
        has_reproduced_evidence_probability: probability, non_blocking_reason: null,
        needs_human_review: needsHumanReview, needs_vp_ruling: needsVpRuling,
      });
      assert.throws(() => parseFindings("HOLD", [output]), { code: "invalid-finding" });
      assert.deepEqual(eligibility(), baseline);

      assert.equal(calls.length, respond ? 1 : 0);
      if (respond) {
        const [{ request, signal }] = calls;
        assert.equal(request.body.input, "changed_behavior_bug:unverified");
        assert.equal(signal.aborted, reason === "timeout");
      }
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});
