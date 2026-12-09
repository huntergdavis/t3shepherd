export const GOMODEL_URL = "http://127.0.0.1:8080";
export const SHIM_URL = "http://127.0.0.1:3775";

export const USER_PATH_HEADER = "X-GoModel-User-Path";
export const TAGGING_HEADER = "X-GoModel-Labels";

export const VIRTUAL_MODELS = Object.freeze({
  decision: "shepherd/decision",
  coord: "shepherd/coord",
  worker: "shepherd/worker",
  reviewer: "shepherd/reviewer",
  mid: "shepherd/mid",
});

export const BILLING_BUCKETS = Object.freeze({
  cashApi: "cash_api",
  subscriptionEquiv: "subscription_equiv",
  directQuota: "direct_quota",
});

const slugPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const originPattern = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/;
const labelKeys = ["project", "role", "provider", "vmodel", "feature"];

export function loopbackOrigin(value, key) {
  const match = typeof value === "string" && originPattern.exec(value);
  if (!match || Number(match[2]) > 65535) {
    throw new TypeError(key + " must be a literal loopback HTTP origin with an explicit port");
  }
  return `http://${match[1]}:${match[2]}`;
}

// Callers pass the environment explicitly. Importing this module reads nothing.
export function resolveGoModelUrls({ GOMODEL_URL: gateway = GOMODEL_URL, SHIM_URL: shim = SHIM_URL } = {}) {
  const gomodelUrl = loopbackOrigin(gateway, "GOMODEL_URL");
  const shimUrl = loopbackOrigin(shim, "SHIM_URL");
  if (gomodelUrl === shimUrl) throw new TypeError("GoModel and the shim require distinct origins");
  return { gomodelUrl, shimUrl };
}

export function normalizeSlug(value) {
  if (typeof value !== "string" || !slugPattern.test(value) || value.includes("..")) {
    throw new TypeError("Expected a 1–64 character attribution slug");
  }
  return value.toLowerCase();
}

export function buildUserPath({ project, role, service } = {}) {
  if (service !== undefined) {
    if (project !== undefined || role !== undefined) {
      throw new TypeError("System service paths cannot include a project or role");
    }
    return "/system/" + normalizeSlug(service);
  }
  if (project !== undefined && role === undefined) {
    throw new TypeError("Project attribution requires an explicit role");
  }
  const base = project === undefined ? "/unattributed" : "/projects/" + normalizeSlug(project);
  return role === undefined ? base : base + "/roles/" + normalizeSlug(role);
}

function normalizeLabelValue(key, value) {
  if (key !== "vmodel") return normalizeSlug(value);
  // Only known virtual aliases may use a slash. Provider model IDs are separate.
  if (typeof value === "string" && /^[A-Za-z]{1,16}\/[A-Za-z]{1,16}$/.test(value)) {
    const alias = value.toLowerCase();
    if (Object.values(VIRTUAL_MODELS).includes(alias)) return alias;
  }
  throw new TypeError("Expected a canonical virtual model alias");
}

export function buildLabels(fields = {}) {
  return labelKeys
    .filter(key => fields[key] !== undefined)
    .map(key => key + ":" + normalizeLabelValue(key, fields[key]));
}

export function serializeLabels(labels) {
  if (!Array.isArray(labels)) throw new TypeError("Expected attribution labels as an array");
  const values = new Map();
  for (const label of labels) {
    if (typeof label !== "string") throw new TypeError("Expected a key:value attribution label");
    const separator = label.indexOf(":");
    const key = label.slice(0, separator).toLowerCase();
    if (separator < 1 || !labelKeys.includes(key)) {
      throw new TypeError("Unknown attribution label key");
    }
    const value = normalizeLabelValue(key, label.slice(separator + 1));
    if (values.has(key) && values.get(key) !== value) {
      throw new TypeError("Conflicting attribution labels");
    }
    values.set(key, value);
  }
  return Array.from(values, ([key, value]) => key + ":" + value).join(",");
}

export function buildAttributionHeaders(fields = {}) {
  const headers = { [USER_PATH_HEADER]: buildUserPath(fields) };
  const labels = buildLabels(fields);
  if (labels.length) headers[TAGGING_HEADER] = serializeLabels(labels);
  return headers;
}
