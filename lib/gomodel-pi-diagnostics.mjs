// Only these values may enter a public Pi stage receipt.
const substages = new Set([
  "worker-bind", "prepare", "gateway", "T3 startup", "routed dispatch", "waiting receipt",
  "denial probes", "routed completion", "wrong-lane control", "bypass", "restore", "usage join",
]);
const failures = new Set(["timeout", "transport", "cancelled", "status", "media", "unknown", "none"]);
const fieldCounts = new Set(["missing", "single", "multiple"]);
const bases = new Set(["sse", "other"]);
const syntax = new Set(["valid", "malformed"]);

export const piNativeSubstage = value => substages.has(value) ? value : undefined;

export function piUpstreamDiagnostic(observed) {
  const reached = observed?.attempted === true;
  const absent = observed?.attempted === false ? "not-reached" : "unknown";
  return {
    status: reached && Number.isInteger(observed.status) && observed.status >= 100 && observed.status <= 599 ?
      observed.status : absent,
    media: {
      fields: reached && fieldCounts.has(observed.fields) ? observed.fields : absent,
      base: reached && bases.has(observed.base) ? observed.base : absent,
      syntax: reached && syntax.has(observed.syntax) ? observed.syntax : absent,
    },
    failure: reached && failures.has(observed.failure) ? observed.failure : absent,
  };
}
