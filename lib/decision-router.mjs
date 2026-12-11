import { ledgerLabel } from "./decision-redaction.mjs";
import { compileTypedDecision } from "./decision-typed.mjs";
import { decisionsRoute } from "./gomodel-boundary.mjs";
import { normalizeSlug, VIRTUAL_MODELS } from "./gomodel-contract.mjs";

const maxRules = 32;
const instructionCeiling = 1_024;
const timeoutCeilingMs = 8_000;
const expired = Symbol("decision deadline");

const isProbability = value => Number.isFinite(value) && value >= 0 && value <= 1;
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * Return an advisory route(input) function. The trusted rules are synchronous
 * and listed highest priority first. Actions are local slugs. The injected
 * client receives one request and an AbortSignal, and returns { status, body }
 * with a decoded Decisions body. Its I/O and cancellation are caller-owned.
 */
export function createDecisionRouter(spec, requestDecision) {
  return createRouter(spec, requestDecision);
}

/**
 * Offline typed admission. The injected client must return the original decoded
 * System One answer map, { status, body: { answers: { [questionName]: answer } } }.
 * Its source I/O, authentication and decoding are caller-owned.
 */
export function createTypedDecisionRouter(spec, requestSourceDecision) {
  const typed = compileTypedDecision(spec);
  return createRouter(spec, requestSourceDecision, typed);
}

function createRouter(spec, requestDecision, typed) {
  // Defaults are intentionally asymmetric: the typed admission path pins a
  // strict 8000 ms ceiling and 4096-char input bound, while the non-typed
  // predicate path leaves both undefined (no timeout/truncation) unless the
  // caller passes them explicitly. See docs/decision-router.md.
  const { rules = [], question, minConfidence, maxInputChars = typed ? 4_096 : undefined, timeoutMs = typed ? timeoutCeilingMs : undefined } = spec;
  const untimed = timeoutMs === undefined || (typed && timeoutMs === null);
  if (!Array.isArray(rules) || rules.length > maxRules || typeof requestDecision !== "function" ||
      !isProbability(minConfidence) ||
      (maxInputChars !== undefined && (!Number.isInteger(maxInputChars) || maxInputChars < 1 ||
        (typed && maxInputChars > 4096))) ||
      (!untimed && (!Number.isInteger(timeoutMs) || timeoutMs < 1 ||
        timeoutMs > (typed ? timeoutCeilingMs : 0x7fffffff)))) {
    throw new TypeError("Invalid decision router configuration");
  }
  if (!typed && (question?.type !== "predicate" || typeof question.name !== "string" ||
      !/^[a-z][a-z0-9_]{0,31}$/.test(question.name) || typeof question.instructions !== "string" ||
      question.instructions.length > instructionCeiling || !question.instructions.trim())) {
    throw new TypeError("Expected one named predicate with bounded instructions");
  }
  const admittedQuestion = typed?.question ?? Object.freeze({ name: question.name, type: "predicate", instructions: question.instructions });
  const fallbackAction = normalizeSlug(spec.fallbackAction);
  const trueAction = typed ? undefined : normalizeSlug(spec.trueAction);
  const falseAction = typed ? undefined : normalizeSlug(spec.falseAction);
  const ruleLabel = typed ? ledgerLabel : normalizeSlug;
  const orderedRules = Array.from(rules, rule => {
    if (typeof rule?.matches !== "function") throw new TypeError("Expected a synchronous decision rule");
    return { id: ruleLabel(rule.id), action: ruleLabel(rule.action), matches: rule.matches };
  });

  const typedEvidence = typed ? { typed: typed.evidence } : {};

  function fallback(reason, confidence = 0, observation = {}) {
    return { source: "fallback", action: fallbackAction, confidence, costUsd: null, reason, ...typedEvidence, ...observation };
  }

  function evaluateResponse(response, observation) {
    if (typed) {
      const result = typed.evaluate(response);
      if (result.reason) return fallback(result.reason, result.confidence);
      return { source: "gomodel", costUsd: null, ...result };
    }
    if (!Number.isInteger(response?.status)) return fallback("invalid-response", 0, observation);
    if (response.status !== 200) return fallback("client-unavailable", 0, observation);

    const answers = response.body?.answers;
    if (!Array.isArray(answers) || answers.length !== 1 || answers[0]?.name !== admittedQuestion.name) {
      return fallback("invalid-response", 0, observation);
    }
    const [{ type, probability }] = answers;
    if (type === "refusal") return fallback("refusal", 0, observation);
    if (type !== "predicate" || !isProbability(probability)) return fallback("invalid-response", 0, observation);

    const { usage } = response.body;
    const evidence = {
      ...observation,
      answer: { name: admittedQuestion.name, type, probability },
      inputTokens: tokenCount(usage?.input_tokens),
      outputTokens: tokenCount(usage?.output_tokens),
    };
    const confidence = Math.max(probability, 1 - probability);
    if (probability === 0.5 || confidence < minConfidence) return fallback("low-confidence", confidence, evidence);
    return { source: "gomodel", action: probability > 0.5 ? trueAction : falseAction, confidence, costUsd: null, ...evidence };
  }

  return async (input, callerSignal) => {
    if (typeof input !== "string") return fallback("invalid-input");
    // Bound the same text for rules and the client, without splitting a UTF-16 surrogate pair.
    const boundedInput = maxInputChars === undefined ? input : input.slice(0, maxInputChars).replace(/[\uD800-\uDBFF]$/, "");
    if (!boundedInput.trim() || (typed && !boundedInput.isWellFormed())) return fallback("invalid-input");

    try {
      for (const { id, action, matches } of orderedRules) {
        const matched = matches(boundedInput);
        if (matched === true) return { source: "rule", action, confidence: 1, costUsd: 0, ruleId: id, ...typedEvidence };
        if (matched !== false) {
          // A misconfigured async rule can reject after we've already fallen back.
          void Promise.resolve(matched).catch(() => {});
          return fallback("rule-error");
        }
      }
    } catch {
      return fallback("rule-error");
    }

    const model = VIRTUAL_MODELS.decision;
    const request = { method: "POST", path: decisionsRoute, body: { model, input: boundedInput, questions: [admittedQuestion] } };
    const observation = typed ? {} : { model, question: admittedQuestion };
    if (untimed) {
      let response;
      const signal = callerSignal instanceof AbortSignal ? callerSignal : new AbortController().signal;
      try {
        signal.throwIfAborted();
        response = await requestDecision(request, signal);
        signal.throwIfAborted();
      } catch { return fallback("client-unavailable", 0, observation); }
      try { return evaluateResponse(response, observation); }
      catch { return fallback("invalid-response", 0, observation); }
    }
    const controller = new AbortController();
    const signal = callerSignal instanceof AbortSignal
      ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    const deadline = performance.now() + timeoutMs;
    let timer;
    function timeout() {
      controller.abort();
      return fallback("timeout", 0, observation);
    }

    try {
      const budget = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, expired); });
      let response;
      try {
        if (performance.now() >= deadline) return timeout();
        signal.throwIfAborted();
        response = await Promise.race([budget, requestDecision(request, signal)]);
        signal.throwIfAborted();
      } catch {
        if (performance.now() >= deadline) return timeout();
        return fallback("client-unavailable", 0, observation);
      }
      // A promise may settle after the deadline but before the timer runs.
      if (response === expired || performance.now() >= deadline) return timeout();
      const decision = evaluateResponse(response, observation);
      return performance.now() >= deadline ? timeout() : decision;
    } catch {
      if (performance.now() >= deadline) return timeout();
      return fallback("invalid-response", 0, observation);
    } finally {
      clearTimeout(timer);
    }
  };
}
