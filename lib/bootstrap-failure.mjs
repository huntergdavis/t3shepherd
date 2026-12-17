// Fixed, non-sensitive diagnostics for Desk bootstrap identity failures.
// Never include thrown errors, identifiers, URLs, tickets, or payloads.
export const BOOTSTRAP_FAILURE_STAGES = Object.freeze([
  "descriptor-before",
  "ticket",
  "ws-open",
  "config",
  "shell-timeout",
  "ws-close",
  "ws-error",
  "descriptor-after",
  "validate",
]);

const stages = new Set(BOOTSTRAP_FAILURE_STAGES);

export function bootstrapStageError(stage, message, { environmentChanged = false } = {}) {
  const error = new Error(message);
  error.bootstrapStage = stages.has(stage) ? stage : "validate";
  if (environmentChanged) error.environmentChanged = true;
  return error;
}

export function bootstrapFailureDiagnostic(error, elapsedMs) {
  const stage = stages.has(error?.bootstrapStage) ? error.bootstrapStage : "validate";
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : 0;
  return `[bootstrap-failure] stage=${stage} elapsedMs=${elapsed}`;
}
