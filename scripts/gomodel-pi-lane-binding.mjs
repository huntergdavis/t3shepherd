import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";
import { normalizeSlug, VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";
import { pilotPiRequestBearer, publishPilotPiJson } from "../lib/gomodel-pi-lane-protocol.mjs";
import { planPilotPiLaunch } from "./gomodel-provider-config.mjs";

const model = VIRTUAL_MODELS.worker;
const tokenName = "T3SHEPHERD_PI_SHIM_TOKEN";
const stagedSelection = Object.freeze({ instanceId: "pilot-pi", model: "gomodel/" + model });
const readyWindowMs = 12_000;

async function readWaiting(profile) {
  const file = await open(join(profile, "waiting.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
        (stat.mode & 0o777) !== 0o600 || stat.size > 4096) throw refuse();
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw refuse();
    return JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await file.close();
  }
}

function refuse() {
  return new Error("Pilot Pi lane binding refused");
}

// The persistent owner is the scoped launch supervisor. It passes readbacks
// from its own child, not request headers, to prepareReadiness.
export function createPilotPiLaneBinding({
  lane, projection, gateway, snapshot, stagedAgentDir, directModelSelection, directEnv, verifyChild,
}) {
  const { projectId, role, threadId, cwd, environmentId } = lane;
  projection = { ...projection };
  gateway = structuredClone(gateway);
  const expected = { project: normalizeSlug(projectId), role: normalizeSlug(role), ambiguous: false };
  if (projection.environmentId !== environmentId || !threadId || ["shared", "unassigned"].includes(expected.role) ||
      expected.project === "unattributed" || typeof verifyChild !== "function" ||
      !isDeepStrictEqual(gateway.allowedModels, [model]) || tokenName in directEnv) throw refuse();

  const shimToken = randomBytes(32).toString("hex");
  const plan = planPilotPiLaunch(snapshot, {
    stagedAgentDir, shimToken, directModelSelection, directEnv,
  });
  const resolve = createT3AttributionResolver({ ...projection, ttlMs: 0 });
  const hints = { projectId, provider: "pi", providerInstanceId: "pilot-pi", environmentId };
  let closed = false;
  let pending;
  let lastRun;
  let preparing = false;
  let closing;
  const routePath = `/attr/p/${expected.project}/r/${expected.role}/prov/pi/v1`;

  function assertCurrent(request) {
    if (closed || request.threadId !== threadId || request.environmentId !== environmentId ||
        typeof request.runId !== "string" || !request.runId ||
        typeof request.requestId !== "string" || !request.requestId ||
        !Number.isSafeInteger(request.pid) || request.pid < 1 || typeof request.cli !== "string" ||
        !request.cli.startsWith("/") ||
        !isDeepStrictEqual(resolve({ ...hints, cwd }), expected) ||
        !isDeepStrictEqual(resolve({ ...hints, threadId, runId: request.runId }), expected)) throw refuse();
  }

  return {
    async publishReadiness() {
      const ready = await prepareReadiness(await readWaiting(stagedAgentDir));
      try {
        await publishPilotPiJson(join(stagedAgentDir, "ready.json"), ready);
        return ready;
      } catch (error) {
        await finishTurn();
        throw error;
      }
    },
    // Hand this environment to the approved Pi child only. The persisted T3
    // settings remain outside the launch payload.
    prepareLaunch(current) {
      if (closed) throw refuse();
      const entry = plan.apply(current).providerInstances["pilot-pi"];
      return {
        childEnv: { PI_CODING_AGENT_DIR: stagedAgentDir, [tokenName]: shimToken },
        config: entry.config,
        modelSelection: stagedSelection,
      };
    },

    finishTurn,
    async bypass(current, env) {
      closed = true;
      await finishTurn();
      return plan.prepareBypass(current, env);
    },
    async close() {
      closed = true;
      await finishTurn();
    },
  };

  async function prepareReadiness(readback) {
    if (preparing || pending || closing || closed) throw refuse();
    preparing = true;
    try {
      const { threadId, environmentId, requestId, runId, pid, cli } = readback;
      const request = { threadId, environmentId, requestId, runId, pid, cli };
      assertCurrent(request);
      if (request.runId === lastRun || await verifyChild(request, stagedSelection) !== true) throw refuse();
      assertCurrent(request);
      const idleUntil = performance.now() + readyWindowMs;
      const shim = await startGoModelAttributionShim({ gomodelUrl: gateway.origin, pi: {
        ...projection, cwd, enabledModels: [model], gatewayToken: gateway.token,
        shimToken: pilotPiRequestBearer(shimToken, request),
        async admit(body, signal) {
          if (JSON.parse(body).stream !== true || signal.aborted || closed || performance.now() >= idleUntil ||
              pending?.request !== request || lastRun === request.runId) return false;
          assertCurrent(request);
          if (await verifyChild(request, stagedSelection) !== true || signal.aborted || closed ||
              pending?.request !== request || performance.now() >= idleUntil || lastRun === request.runId) return false;
          assertCurrent(request);
          lastRun = request.runId;
          return true;
        },
      } });
      try {
        assertCurrent(request);
        if (new URL(shim.piBaseUrl).pathname !== routePath) throw refuse();
      } catch (error) {
        await shim.close();
        throw error;
      }
      const timer = setTimeout(() => {
        if (pending?.request === request && lastRun !== request.runId) void finishTurn().catch(() => { closed = true; });
      }, readyWindowMs);
      timer.unref();
      pending = { request, shim, timer };
      return { ...request, baseUrl: shim.piBaseUrl };
    } finally {
      preparing = false;
    }
  }

  async function finishTurn() {
    if (closing) return closing;
    const finished = pending;
    pending = undefined;
    if (!finished) return;
    clearTimeout(finished.timer);
    closing = finished.shim.close();
    try { await closing; } finally { closing = undefined; }
  }
}
