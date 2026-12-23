import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { sendThreadMessage } from "./provider-alarm.mjs";

export const subscriptionAlertPolicy = Object.freeze({
  outageAfterMs: 5 * 60_000,
  expiryWarningMs: 5 * 24 * 60 * 60_000,
  retryAfterMs: 60_000,
});
export const maximumTimerDelayMs = 2 ** 31 - 1;

const services = Object.freeze({
  "approval-activity": "Approval activity watcher",
  "completion-wake": "Completion wake",
  "desk-bootstrap": "Desk warm bootstrap",
});
const threadPattern = /^[A-Za-z0-9:_-]{1,128}$/;
const maxPendingOutages = 1_000_000;
const maxBearerLength = 64 * 1024;
const maxSessionPayloadSegmentLength = 16 * 1024;
const earliestSessionExpiryMs = Date.UTC(2020, 0, 1);
const latestSessionExpiryMs = Date.UTC(2100, 11, 31, 23, 59, 59, 999);

function emptyState(service) {
  return {
    version: 1,
    service,
    disconnectedAt: null,
    recoveredAt: null,
    outageQueued: false,
    pendingOutages: 0,
    outageDeliveryToken: 0,
    warnedExpiry: null,
    pendingExpiry: null,
    deliveryUnknown: false,
    deliveryUnknownKind: null,
    deliveryUnknownToken: null,
  };
}

function validDigest(value) {
  return value === null || (typeof value === "string" && /^[a-f0-9]{32}$/.test(value));
}

function normalizeState(value, service) {
  if (!value || value.version !== 1 || value.service !== service ||
      !(value.disconnectedAt === null || (Number.isSafeInteger(value.disconnectedAt) && value.disconnectedAt >= 0)) ||
      !(value.recoveredAt === undefined || value.recoveredAt === null || (Number.isSafeInteger(value.recoveredAt) && value.recoveredAt >= 0)) ||
      typeof value.outageQueued !== "boolean" || !Number.isSafeInteger(value.pendingOutages) || value.pendingOutages < 0 ||
      !Number.isSafeInteger(value.outageDeliveryToken || 0) ||
      !validDigest(value.warnedExpiry) || !validDigest(value.pendingExpiry))
    throw new Error("Invalid subscription alert state.");
  const deliveryUnknown = value.deliveryUnknown === true;
  return {
    version: 1,
    service,
    disconnectedAt: value.disconnectedAt,
    recoveredAt: value.recoveredAt ?? null,
    outageQueued: value.disconnectedAt !== null && value.outageQueued,
    pendingOutages: Math.min(value.pendingOutages, maxPendingOutages),
    outageDeliveryToken: Math.max(0, Math.min(maxPendingOutages, value.outageDeliveryToken ?? 0)),
    warnedExpiry: value.warnedExpiry,
    pendingExpiry: value.pendingExpiry,
    deliveryUnknown,
    deliveryUnknownKind: deliveryUnknown && typeof value.deliveryUnknownKind === "string" ? value.deliveryUnknownKind : null,
    deliveryUnknownToken: deliveryUnknown ? (value.deliveryUnknownToken ?? null) : null,
  };
}

async function readState(path, service) {
  try {
    return normalizeState(JSON.parse(await readFile(path, "utf8")), service);
  } catch (error) {
    if (error?.code === "ENOENT") return emptyState(service);
    throw new Error("Subscription alert state is unavailable.");
  }
}

async function writeState(path, state) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify(state) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

function expiryFromBearer(bearerToken) {
  if (typeof bearerToken !== "string" || bearerToken.length > maxBearerLength) return null;
  const parts = bearerToken.split(".");
  if (parts.length !== 2 || parts.some(part => part.length === 0)) return null;
  const encoded = parts[0];
  if (encoded.length > maxSessionPayloadSegmentLength || !/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1)
    return null;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) return null;
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.kind !== "session" ||
        !Number.isSafeInteger(payload.exp) || payload.exp < earliestSessionExpiryMs || payload.exp > latestSessionExpiryMs)
      return null;
    return {
      expiresAt: payload.exp,
      key: createHash("sha256").update("t3-session-exp:" + payload.exp).digest("hex").slice(0, 32),
    };
  } catch {
    return null;
  }
}

function alertMessage(service, kind, options = {}) {
  const label = services[service];
  if (kind === "expiry") return `T3 credential alert (#538): ${label}'s scoped bearer expires in less than 5 days. ` +
    "Renew it and restart the watcher before expiry. This alert used the separately configured T3 CLI profile.";
  if (options.recovered) return `T3 subscription alert (#538): ${label} recovered at ${options.recoveredAt} after being disconnected since ${options.disconnectedAt}. ` +
    "Check its scoped bearer and shell subscription. This alert used the separately configured T3 CLI profile.";
  return `T3 subscription alert (#538): ${label} was disconnected for more than 5 minutes. ` +
    "Check its scoped bearer and shell subscription. This alert used the separately configured T3 CLI profile.";
}

export async function createSubscriptionAlerts({ env, service, bearerToken, send = sendThreadMessage,
  now = Date.now, schedule = setTimeout, cancel = clearTimeout, policy = subscriptionAlertPolicy,
  loadState = readState, saveState = writeState, log = console.error } = {}) {
  if (!services[service]) throw new Error("Unknown subscription alert service.");
  const reportFailure = message => {
    try { log(message); } catch {}
  };
  const statePath = env?.T3_SUBSCRIPTION_ALERT_STATE;
  const thread = env?.T3_SUBSCRIPTION_ALERT_THREAD;
  const cli = env?.T3_SUBSCRIPTION_ALERT_CLI;
  const home = env?.T3_SUBSCRIPTION_ALERT_HOME;
  const configured = [statePath, thread, cli, home].some(value => value !== undefined && value !== "");
  if (!configured) return null;
  if (!statePath || !isAbsolute(statePath) || !thread || !threadPattern.test(thread) ||
      !cli || !isAbsolute(cli) || (home && !isAbsolute(home))) {
    reportFailure("Subscription alerts disabled: invalid configuration.");
    return null;
  }
  if (![policy.outageAfterMs, policy.expiryWarningMs, policy.retryAfterMs]
    .every(value => Number.isSafeInteger(value) && value > 0))
    throw new Error("Invalid subscription alert policy.");

  let state;
  try {
    state = await loadState(statePath, service);
  } catch {
    reportFailure("Subscription alerts disabled: state unavailable.");
    return null;
  }
  const expiry = expiryFromBearer(bearerToken);
  if (!expiry) reportFailure("Subscription alert expiry unknown, no expiry warning.");
  let stopped = false, outageTimer, expiryTimer, deliveryTimer, deliveryController;
  let tail = Promise.resolve();

  const enqueue = operation => {
    const result = tail.then(async () => {
      if (!stopped) await operation();
    });
    tail = result.catch(() => reportFailure("Subscription alert callback unavailable."));
    return result;
  };
  const persist = async () => {
    try {
      await saveState(statePath, state);
      return true;
    } catch {
      reportFailure("Subscription alert state write unavailable.");
      return false;
    }
  };
  const timerDelay = delay => Math.min(maximumTimerDelayMs, Math.max(0, Math.ceil(delay)));
  const clearScheduled = () => {
    cancel(outageTimer); outageTimer = undefined;
    cancel(expiryTimer); expiryTimer = undefined;
    cancel(deliveryTimer); deliveryTimer = undefined;
  };
  const scheduleDelivery = delay => {
    if (stopped || deliveryTimer !== undefined || deliveryController) return;
    deliveryTimer = schedule(() => {
      deliveryTimer = undefined;
      void enqueue(deliverOne);
    }, timerDelay(delay));
  };
  const queueOutageIfDue = async observedAt => {
    if (state.disconnectedAt === null || state.outageQueued || observedAt - state.disconnectedAt <= policy.outageAfterMs)
      return false;
    state.outageQueued = true;
    state.pendingOutages = Math.min(maxPendingOutages, state.pendingOutages + 1);
    state.outageDeliveryToken = (state.outageDeliveryToken ?? 0) + 1;
    await persist();
    scheduleDelivery(0);
    return true;
  };
  const recheckOutage = async observedAt => {
    if (!await queueOutageIfDue(observedAt)) scheduleOutage();
  };
  const scheduleOutage = () => {
    cancel(outageTimer); outageTimer = undefined;
    if (stopped || state.disconnectedAt === null || state.outageQueued) return;
    const delay = state.disconnectedAt + policy.outageAfterMs - now() + 1;
    outageTimer = schedule(() => {
      outageTimer = undefined;
      const observedAt = now();
      void enqueue(() => recheckOutage(observedAt));
    }, timerDelay(delay));
  };
  const queueExpiryIfDue = async observedAt => {
    if (!expiry || expiry.expiresAt - observedAt >= policy.expiryWarningMs || state.warnedExpiry === expiry.key)
      return false;
    if (state.pendingExpiry !== expiry.key) {
      state.pendingExpiry = expiry.key;
      await persist();
    }
    scheduleDelivery(0);
    return true;
  };
  const recheckExpiry = async observedAt => {
    if (!await queueExpiryIfDue(observedAt)) scheduleExpiry();
  };
  const scheduleExpiry = () => {
    cancel(expiryTimer); expiryTimer = undefined;
    if (stopped || !expiry || state.warnedExpiry === expiry.key || state.pendingExpiry === expiry.key) return;
    const delay = expiry.expiresAt - policy.expiryWarningMs - now() + 1;
    expiryTimer = schedule(() => {
      expiryTimer = undefined;
      const observedAt = now();
      void enqueue(() => recheckExpiry(observedAt));
    }, timerDelay(delay));
  };
  async function deliverOne() {
    if (deliveryController || stopped) return;
    const kind = state.pendingExpiry ? "expiry" : state.pendingOutages > 0 ? "outage" : null;
    if (!kind) return;
    const pendingExpiry = state.pendingExpiry;
    const outageToken = state.outageDeliveryToken;
    const currentToken = kind === "expiry" ? pendingExpiry : outageToken;
    // Suppress an immediate duplicate of an unknown (timeout/ambiguous) delivery.
    if (state.deliveryUnknown && state.deliveryUnknownKind === kind && state.deliveryUnknownToken === currentToken) {
      state.deliveryUnknown = false;
      state.deliveryUnknownKind = null;
      state.deliveryUnknownToken = null;
      if (kind === "expiry" && state.pendingExpiry === pendingExpiry) {
        state.warnedExpiry = pendingExpiry;
        state.pendingExpiry = null;
      } else if (kind === "outage" && state.pendingOutages > 0) {
        state.pendingOutages -= 1;
      }
      if (kind === "outage") state.recoveredAt = null;
      await persist();
      scheduleDelivery(0);
      return;
    }
    state.deliveryUnknown = true;
    state.deliveryUnknownKind = kind;
    state.deliveryUnknownToken = currentToken;
    await persist();
    deliveryController = new AbortController();
    let result;
    try {
      const recovered = kind === "outage" && state.recoveredAt !== null;
      const message = recovered
        ? alertMessage(service, kind, { recovered: true, recoveredAt: new Date(state.recoveredAt).toISOString(), disconnectedAt: new Date(state.disconnectedAt).toISOString() })
        : alertMessage(service, kind);
      result = await send({ cli, home, thread, message, signal: deliveryController.signal });
    } catch {
      result = { delivered: false, outcome: "failed" };
    } finally {
      deliveryController = undefined;
    }
    if (stopped) return;
    const normalized = (typeof result === "object" && result !== null && "outcome" in result)
      ? result : (result === true ? { delivered: true, outcome: "delivered" } : { delivered: false, outcome: "failed" });
    if (normalized.outcome === "unknown") {
      reportFailure("Subscription alert delivery unknown.");
      scheduleDelivery(policy.retryAfterMs);
      return;
    }
    if (!normalized.delivered) {
      state.deliveryUnknown = false;
      state.deliveryUnknownKind = null;
      state.deliveryUnknownToken = null;
      await persist();
      reportFailure("Subscription alert delivery unavailable.");
      scheduleDelivery(policy.retryAfterMs);
      return;
    }
    if (kind === "expiry" && state.pendingExpiry === pendingExpiry) {
      state.warnedExpiry = pendingExpiry;
      state.pendingExpiry = null;
    } else if (kind === "outage" && state.pendingOutages > 0) {
      state.pendingOutages -= 1;
      if (state.pendingOutages === 0) {
        state.disconnectedAt = null;
        state.recoveredAt = null;
      }
    }
    if (state.deliveryUnknownKind === kind || state.deliveryUnknownKind === null) {
      state.deliveryUnknown = false;
      state.deliveryUnknownKind = null;
      state.deliveryUnknownToken = null;
    }
    if (kind === "outage") state.recoveredAt = null;
    await persist();
    scheduleDelivery(0);
  }

  return {
    startup() {
      const observedAt = now();
      return enqueue(async () => {
        if (state.disconnectedAt === null) {
          state.disconnectedAt = observedAt;
          state.recoveredAt = null;
          state.outageQueued = false;
        }
        if (state.pendingExpiry && (!expiry || state.pendingExpiry !== expiry.key)) state.pendingExpiry = null;
        await persist();
        scheduleOutage();
        scheduleExpiry();
        if (state.pendingExpiry || state.pendingOutages) scheduleDelivery(0);
      });
    },
    verifiedSnapshot() {
      const observedAt = now();
      return enqueue(async () => {
        const queued = await queueOutageIfDue(observedAt);
        if (state.disconnectedAt !== null) {
          if (queued || state.pendingOutages > 0) {
            state.recoveredAt = observedAt;
          } else {
            state.recoveredAt = null;
            state.disconnectedAt = null;
            state.outageQueued = false;
          }
        }
        state.outageQueued = false;
        await persist();
        cancel(outageTimer); outageTimer = undefined;
      });
    },
    disconnected() {
      const observedAt = now();
      return enqueue(async () => {
        const active = state.disconnectedAt !== null && state.recoveredAt === null;
        if (!active) {
          state.disconnectedAt = observedAt;
          state.recoveredAt = null;
          state.outageQueued = false;
          await persist();
        }
        scheduleOutage();
      });
    },
    stop() {
      stopped = true;
      clearScheduled();
      deliveryController?.abort();
    },
    idle() { return tail; },
  };
}
