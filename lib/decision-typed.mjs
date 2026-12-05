import { ledgerLabel } from "./decision-redaction.mjs";

// One versioned, local choice or zero-based score rubric. The source client
// supplies the decoded System One response before GoModel translation.
export const isTypedId = value => typeof value === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(value);
const fallbackReasons = new Set([
  "invalid-input", "rule-error", "timeout", "client-unavailable", "invalid-response", "refusal", "low-confidence",
]);
export const isTypedFallbackReason = reason => fallbackReasons.has(reason);

const isProbability = value => Number.isFinite(value) && value >= 0 && value <= 1;
const isText = (value, max) => typeof value === "string" && value.length <= max &&
  value.isWellFormed() && Boolean(value.trim());

function shape(value, required, optional = []) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export function compileTypedDecision({ specId, question, minConfidence, fallbackAction, scoreAction, includeProbabilities = false }) {
  const { type, name, instructions } = question ?? {};
  const isChoice = type === "choice";
  const entriesKey = isChoice ? "choices" : "levels";
  const idKey = isChoice ? "value" : "label";
  const answerKey = isChoice ? "choice" : "score";
  const configured = question?.[entriesKey];
  const invalid = () => new TypeError("Invalid typed advisory specification");
  if ((!isChoice && type !== "score") || !isTypedId(specId) || !isTypedId(fallbackAction) ||
      (!isChoice && !isTypedId(scoreAction)) || !isProbability(minConfidence) || minConfidence === 0 ||
      !shape(question, ["type", "name", "instructions", entriesKey]) ||
      !isTypedId(name) || !isText(instructions, 1_024) ||
      !Array.isArray(configured) || configured.length < 2 || configured.length > 8) throw invalid();

  ledgerLabel(specId);
  ledgerLabel(fallbackAction);
  if (!isChoice) ledgerLabel(scoreAction);

  const ids = new Set();
  const criteria = Object.freeze(Array.from(configured, entry => {
    if (!shape(entry, [idKey], ["description"]) || !isTypedId(entry[idKey]) || ids.has(entry[idKey]) ||
        (Object.hasOwn(entry, "description") && !isText(entry.description, 256))) throw invalid();
    if (isChoice) ledgerLabel(entry.value);
    ids.add(entry[idKey]);
    return Object.freeze({ ...entry });
  }));
  const keys = criteria.map((entry, index) => isChoice ? entry.value : String(index));
  const evidence = Object.freeze({ schema_version: 1, spec_id: specId, type });

  function evaluate(response) {
    if (!Number.isInteger(response?.status)) return { reason: "invalid-response" };
    if (response.status !== 200) return { reason: "client-unavailable" };
    const answers = response.body?.answers;
    // The stock GoModel API returns an array. Its normalized response cannot
    // establish exact coverage of the original probability map.
    if (!shape(answers, [name])) return { reason: "invalid-response" };
    const answer = answers[name];
    if (answer?.type === "refusal") return { reason: "refusal" };
    if (!shape(answer, ["type", answerKey, "confidence", "probabilities"]) || answer.type !== type ||
        !isProbability(answer.confidence) || !shape(answer.probabilities, keys)) return { reason: "invalid-response" };
    const probabilities = keys.map(key => answer.probabilities[key]);
    if (!probabilities.every(isProbability) ||
        Math.abs(probabilities.reduce((a, b) => a + b, 0) - 1) > 1e-6) return { reason: "invalid-response" };

    const value = answer[answerKey];
    if (isChoice ? !ids.has(value) : !Number.isFinite(value) || value < 0 || value > criteria.length - 1) {
      return { reason: "invalid-response" };
    }
    const { confidence } = answer;
    if (confidence < minConfidence) return { reason: "low-confidence", confidence };
    return {
      confidence,
      action: isChoice ? value : scoreAction,
      typed: { ...evidence, [isChoice ? "choice_id" : "score"]: value },
      ...(includeProbabilities && { probabilities: Object.fromEntries(keys.map((key, index) => [key, probabilities[index]])) }),
    };
  }

  return { question: Object.freeze({ type, name, instructions, [entriesKey]: criteria }), evidence, evaluate };
}
