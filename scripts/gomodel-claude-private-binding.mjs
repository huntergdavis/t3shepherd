import { randomBytes } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";
import { normalizeSlug } from "../lib/gomodel-contract.mjs";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";

const instanceId = "claudeAgent";
const selection = Object.freeze({ instanceId, model: "claude-sonnet-4-6" });
const privateAuth = new Set(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]);
const refuse = () => new Error("Private Claude lane refused");

export async function bindPrivateClaude({
  lane, directSettings, directSelection, gateway, observeRun, verifyChild, awaitingRun = () => true, signal,
}) {
  const { base, cwd, project, role, threadId, environmentId } = { ...lane };
  const roleSlug = normalizeSlug(role);
  if (!isAbsolute(base) || cwd !== join(base, "project") || project !== "t3shepherd" ||
      !threadId || !environmentId || ["shared", "unassigned"].includes(roleSlug) ||
      typeof observeRun !== "function" || typeof verifyChild !== "function" ||
      gateway.model !== selection.model || gateway.authMode !== "oauth" ||
      directSelection?.instanceId !== instanceId || typeof directSelection.model !== "string") throw refuse();

  const baseline = Buffer.from(directSettings);
  const savedSelection = structuredClone(directSelection);
  const candidate = JSON.parse(baseline);
  const direct = candidate.providerInstances?.[instanceId];
  if (Object.keys(candidate.providerInstances ?? {}).length !== 1 ||
      direct?.driver !== instanceId || direct.enabled !== true ||
      !isAbsolute(direct.config?.binaryPath ?? "") ||
      !Array.isArray(direct.environment) || new Set(direct.environment.map(row => row.name)).size !== direct.environment.length) throw refuse();

  const resolve = createT3AttributionResolver({ stateDbPath: join(base, "userdata/statev2.sqlite"),
    registryDbPath: join(base, "roles.sqlite"), environmentId, ttlMs: 0 });
  const hints = { projectId: project, threadId, provider: instanceId, providerInstanceId: instanceId, environmentId };
  const expected = { project, role: roleSlug, ambiguous: false };
  const token = "sk-ant-oat01-" + randomBytes(32).toString("hex");
  const closed = new AbortController();
  const lifetime = signal ? AbortSignal.any([closed.signal, signal]) : closed.signal;
  let admitted;
  const shim = await startGoModelAttributionShim({ gomodelUrl: gateway.origin, claude: {
    shimToken: token, gatewayToken: gateway.token, nativeLane: { project, role: roleSlug,
      async authorize(requestSignal) {
        const active = AbortSignal.any([lifetime, requestSignal]);
        while (!active.aborted && awaitingRun()) {
          const run = await observeRun(active);
          if (run && run.threadId === threadId && run.status === "running" && !run.completedAt &&
              typeof run.id === "string" && isDeepStrictEqual(run.modelSelection, selection)) {
            if (run.id === admitted) return false;
            const native = () => isDeepStrictEqual(resolve({ ...hints, runId: run.id }), expected);
            if (native() && await verifyChild(run, active) === true && !active.aborted && native() && run.id !== admitted) {
              admitted = run.id;
              return true;
            }
          }
          await delay(35, undefined, { signal: active });
        }
        return false;
      },
    },
  } });
  const profile = join(base, "claude-routed");
  candidate.providerInstances[instanceId] = { ...direct, environment: [
    ...direct.environment.filter(row => !privateAuth.has(row.name)),
    { name: "CLAUDE_CONFIG_DIR", value: profile, sensitive: false },
    { name: "ANTHROPIC_BASE_URL", value: `${shim.url}/attr/p/${project}/r/${roleSlug}/prov/claudeagent`, sensitive: false },
    { name: "CLAUDE_CODE_OAUTH_TOKEN", value: token, sensitive: true },
  ] };
  const staged = Buffer.from(JSON.stringify(candidate));
  return {
    stagedSettings: Buffer.from(staged), profile, selection,
    async revert(observed, stopOwned) {
      closed.abort();
      await shim.close();
      // Read settings after the owner stops the private T3 process.
      await stopOwned();
      if (!Buffer.from(await observed()).equals(staged)) throw refuse();
      return { settings: Buffer.from(baseline), modelSelection: structuredClone(savedSelection) };
    },
    close() { closed.abort(); return shim.close(); },
  };
}
