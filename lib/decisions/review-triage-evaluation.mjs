import { createReviewTriage } from "./review-triage.mjs";

const caseCeiling = 32;
const dispositions = new Set(["blocker", "valid_followup", "drop_noise"]);

function countLabels(cases) {
  if (!Array.isArray(cases) || cases.length === 0 || cases.length > caseCeiling) {
    throw new TypeError("Expected 1 to 32 synthetic review-triage cases");
  }

  const counts = Object.fromEntries([...dispositions].map(label => [label, 0]));
  const seen = new Set();
  for (const entry of cases) {
    const { id, label } = entry ?? {};
    // Pass malformed findings to the advisory so their human fallback is measured.
    if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || seen.has(id) ||
        !dispositions.has(label) || !Object.hasOwn(entry, "finding")) {
      throw new TypeError("Invalid synthetic review-triage case");
    }
    seen.add(id);
    counts[label]++;
  }
  return counts;
}

async function countAdvice(cases, triage) {
  const counts = {
    false_blockers: 0,
    missed_blockers: 0,
    deferred_blockers: 0,
    human_review: 0,
    abstentions: 0,
    sources: { rule: 0, synthetic: 0, fallback: 0 },
  };

  for (const { label, finding } of cases) {
    const { advisory, disposition, source, needs_human_review: humanReview } = await triage(finding);
    if (advisory !== true || !dispositions.has(disposition) ||
        typeof source !== "string" || !Object.hasOwn(counts.sources, source) || typeof humanReview !== "boolean") {
      throw new Error("Unexpected review-triage advice");
    }

    if (disposition === "blocker" && label !== "blocker") counts.false_blockers++;
    if (disposition !== "blocker" && label === "blocker") {
      if (humanReview) counts.deferred_blockers++;
      else counts.missed_blockers++;
    }
    if (humanReview) counts.human_review++;
    if (humanReview && source !== "rule") counts.abstentions++;
    counts.sources[source]++;
  }
  return counts;
}

export async function evaluateReviewTriage(cases) {
  const labelCounts = countLabels(cases);
  const offline = createReviewTriage();
  const scripted = createReviewTriage({
    requestDecision: () => ({
      status: 200,
      body: { answers: [{ name: "has_reproduced_evidence", type: "predicate", probability: 0.99 }] },
    }),
  });

  return {
    schema_version: 1,
    synthetic_only: true,
    case_count: cases.length,
    labels: labelCounts,
    offline: await countAdvice(cases, offline),
    scripted_predicate: await countAdvice(cases, scripted),
  };
}
