import { piUpstreamErrorCategories, piUpstreamJsonShape } from "./gomodel-egress-relay.mjs";
import { piUsageCounts } from "./gomodel-pi-stream-observation.mjs";

// Only these values may enter a public Pi stage receipt.
const substages = new Set([
  "worker-bind", "prepare", "gateway", "T3 startup", "routed dispatch", "waiting receipt",
  "denial probes", "routed completion", "wrong-lane control", "bypass", "restore", "usage join",
]);
const failures = new Set(["timeout", "transport", "cancelled", "payload-limit", "status", "media", "unknown", "none"]);
const fieldCounts = new Set(["missing", "single", "multiple"]);
const bases = new Set(["sse", "other"]);
const subtypes = new Set(["json", "problem-json", "other-json", "html", "plain-text", "sse", "other", "unavailable"]);
const syntax = new Set(["valid", "malformed"]);

const directCheckpoints = new Map();
for (const phase of ["bypass", "restore"]) {
  for (const checkpoint of [
    "profile-settings", "native-discovery-session", "project-thread-dispatch", "marker-wait",
    "marker-validation", "process-stop", "stopped-settings", "traffic-fence",
  ]) directCheckpoints.set(phase + ":" + checkpoint, { phase, checkpoint });
}

export const piDirectCheckpoint = value => directCheckpoints.get(value)?.checkpoint;
export const piNativeSubstage = value => substages.has(value) ? value : directCheckpoints.get(value)?.phase;

const markerFields = {
  dispatch: new Set(["acknowledged"]),
  publication: new Set(["published", "failed"]),
  marker: new Set(["absent", "timeout", "read-failed", "aborted", "observed"]),
  proof: new Set(["verified", "refused"]),
  observer: new Set(["scope-unavailable", "probe-mismatch", "run-unavailable", "model-unavailable",
    "publish-failed", "published"]),
  observerRegistration: new Set(["registered"]),
  projection: new Set(["no-run", "running", "terminal", "other"]),
  laterRunCount: new Set(["none", "one", "multiple"]),
  laterRunStatus: new Set(["preparing", "queued", "starting", "running", "waiting", "completed",
    "interrupted", "failed", "cancelled", "rolled_back"]),
  serverProcess: new Set(["exit-not-observed", "exited"]),
};

export function piDirectMarker(observed) {
  return Object.fromEntries(Object.entries(markerFields).map(([name, allowed]) => {
    const value = name === "laterRunStatus" && observed?.laterRunCount !== "one" ? undefined : observed?.[name];
    return [name, allowed.has(value) ? value : "unavailable"];
  }));
}

export function piUpstreamDiagnostic(observed) {
  const reached = observed?.attempted === true;
  const absent = observed?.attempted === false ? "not-reached" : "unknown";
  const is4xx = reached && observed.failure === "status" && Number.isInteger(observed.status) &&
    observed.status >= 400 && observed.status < 500;
  return {
    status: reached && Number.isInteger(observed.status) && observed.status >= 100 && observed.status <= 599 ?
      observed.status : absent,
    media: {
      fields: reached && fieldCounts.has(observed.fields) ? observed.fields : absent,
      base: reached && bases.has(observed.base) ? observed.base : absent,
      syntax: reached && syntax.has(observed.syntax) ? observed.syntax : absent,
      ...(is4xx && observed.subtype !== undefined &&
        { subtype: subtypes.has(observed.subtype) ? observed.subtype : "unavailable" }),
    },
    failure: reached && failures.has(observed.failure) ? observed.failure : absent,
    ...(is4xx && observed.json !== undefined && { json: piUpstreamJsonShape(observed.json) }),
    ...(is4xx && observed.error !== undefined &&
      { error: piUpstreamErrorCategories(observed.error) }),
  };
}

const gatewayObservations = new Set(["reading", "clean", "closed-before-end", "incomplete-http", "unexpected-media",
  "invalid-frame", "data-after-done", "completion-id", "invalid-usage", "stream-limit", "frame-limit",
  "partial-frame", "missing-done", "missing-text", "missing-usage", "duplicate-response"]);
const receiptReads = new Set(["read", "missing", "invalid-json", "read-failed"]);

const observerDecisions = new Set(["non-stop", "no-text-delta", "delta-refused", "completion-refused", "published"]);
export const piObserverDecision = value => observerDecisions.has(value) ? value : null;
const finishCategories = ["absent", "stop", "length", "tool", "filtered", "error", "other", "mixed"];
const flag = value => typeof value === "boolean" ? value : null;
function streamSummary(value, includeUsageCounts = false) {
  if (!value || typeof value !== "object") return null;
  const usageCounts = includeUsageCounts ? piUsageCounts(value.usageCounts) : undefined;
  return {
    visible: flag(value.visible), reasoning: flag(value.reasoning), tool: flag(value.tool),
    emptyDelta: flag(value.emptyDelta), usage: flag(value.usage),
    finish: finishCategories.includes(value.finish) ? value.finish : null,
    ...(usageCounts && { usageCounts }),
  };
}

function requestSummary(value) {
  if (!value || typeof value !== "object") return null;
  return {
    thinking: ["absent", "enabled", "disabled", "adaptive", "other"].includes(value.thinking) ? value.thinking : null,
    effort: ["absent", "none", "minimal", "low", "medium", "high", "xhigh", "max", "other"].includes(value.effort) ? value.effort : null,
    maxOutput: Number.isSafeInteger(value.maxOutput) && value.maxOutput > 0 && value.maxOutput <= 1024 * 1024
      ? value.maxOutput : null,
  };
}

// These are observations of the routed turn, excluding the denial probes.
export function piRoutedProgress(site, relay) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 255) : null;
  const terminal = site?.nativeTerminal;
  const status = site?.gatewayStatus;
  return {
    site: {
      readyPublished: flag(site?.readyPublished),
      shimRequests: count(site?.shimRequests),
      gatewayIngressEvents: count(site?.gatewayIngressEvents),
      gatewayStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      gatewayCleanEof: flag(site?.gatewayCleanEof),
      gatewayObservation: gatewayObservations.has(site?.gatewayObservation) ? site.gatewayObservation : null,
      gatewayStream: streamSummary(site?.gatewayStream),
      observerDecision: piObserverDecision(site?.observerDecision),
      bridgeRequests: count(site?.bridgeRequests),
      nativeTerminal: ["not-observed", "completed", "other-terminal"].includes(terminal) ? terminal : null,
      completionRead: flag(site?.completionRead),
      firstDeltaRead: flag(site?.firstDeltaRead),
      completionReceipt: receiptReads.has(site?.completionReceipt) ? site.completionReceipt : null,
      firstDeltaReceipt: receiptReads.has(site?.firstDeltaReceipt) ? site.firstDeltaReceipt : null,
      receiptJoin: ["matched", "refused"].includes(site?.receiptJoin) ? site.receiptJoin : null,
      usageRowObserved: flag(site?.usageRowObserved),
    },
    relay: {
      granted: flag(relay?.granted),
      forwardReceived: flag(relay?.forwardReceived),
      attempted: flag(relay?.attempted),
      egressEntered: flag(relay?.egressEntered),
      transportStarted: flag(relay?.transportStarted),
      tlsConnected: flag(relay?.tlsConnected),
      streamOpened: flag(relay?.streamOpened),
      bodyObserved: flag(relay?.bodyObserved),
      completed: flag(relay?.completed),
      stream: streamSummary(relay?.stream, true),
      request: requestSummary(relay?.request),
    },
  };
}
