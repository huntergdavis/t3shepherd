import { randomBytes } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { startGoModelAttributionShim } from "../lib/gomodel-attribution-shim.mjs";
import { codexCanaryProfile } from "../lib/gomodel-codex-canary.mjs";
import { normalizeSlug, resolveGoModelUrls } from "../lib/gomodel-contract.mjs";
import { createT3AttributionResolver } from "../lib/t3-attribution-resolver.mjs";

const instanceId = "codex";
const selection = Object.freeze({ instanceId, model: "gpt-6.2-sol" });
const ingress = "T3SHEPHERD_CODEX_PRIVATE_INGRESS";
const mcpNames = ["sheep-recall", "t3shepard-team"];
const refuse = () => new Error("Private Codex lane refused");
const quote = arg => "'" + arg.replaceAll("'", "'\\''") + "'";

export async function bindPrivateCodex({
  lane, directSettings, directProfile, directSelection, mcpArgs, relay, confirmApply, observeRun, verifyAppServer, signal,
}) {
  const { base, cwd, project, role, threadId, environmentId } = { ...lane };
  const roleSlug = normalizeSlug(role);
  if (!isAbsolute(base) || cwd !== join(base, "project") || project !== "t3shepherd" ||
      !threadId || !environmentId || ["shared", "unassigned"].includes(roleSlug) || typeof relay?.origin !== "string" ||
      typeof confirmApply !== "function" || typeof observeRun !== "function" || typeof verifyAppServer !== "function" ||
      directSelection?.instanceId !== instanceId || typeof directSelection.model !== "string" ||
      !Array.isArray(mcpArgs) || mcpArgs.length !== 2 ||
      !mcpNames.every(name => mcpArgs.some(arg => typeof arg === "string" && arg.length <= 2048 &&
        arg.startsWith("mcp_servers." + name + "=") && !/[\u0000-\u001f]/u.test(arg)))) throw refuse();

  const baseline = Buffer.from(directSettings), savedProfile = Buffer.from(directProfile);
  const savedSelection = structuredClone(directSelection);
  const candidate = JSON.parse(baseline);
  const direct = candidate.providerInstances?.[instanceId];
  const config = direct?.config;
  if (Object.keys(candidate.providerInstances ?? {}).length !== 1 ||
      direct?.driver !== instanceId || direct.enabled !== true || config?.setupMode !== "existing" ||
      !isAbsolute(config.binaryPath ?? "") || config.homePath !== join(base, "codex-direct") ||
      (config.shadowHomePath ?? "") !== "" ||
      direct.environment?.some(row => /^(?:OPENAI_API_KEY|CODEX_API_KEY|CHATGPT_API_KEY|CODEX_HOME|T3SHEPHERD_CODEX_)/u.test(row.name))) throw refuse();
  const previousArgs = config.launchArgs ?? "";
  if (typeof previousArgs !== "string" || /model_provider|(?:^|\s)--(?:\s|$)|[\r\n]/u.test(previousArgs)) throw refuse();
  const approvedMcp = [...mcpArgs];
  const hasMcp = previousArgs.includes("mcp_servers");
  if (hasMcp && !approvedMcp.every(arg => previousArgs.includes(arg) || previousArgs.includes(quote(arg)))) throw refuse();

  const home = join(base, "codex-routed");
  // The saved argv remains intact. Add the two exact definitions for this
  // app-server only and require readback before authorizing any request.
  config.homePath = home;
  config.launchArgs = hasMcp ? previousArgs : [previousArgs, ...approvedMcp.map(arg => "-c " + quote(arg))].filter(Boolean).join(" ");
  const staged = Buffer.from(JSON.stringify(candidate));
  const token = randomBytes(32).toString("hex");
  const appEnv = { [ingress]: token };
  const expected = { project, role: roleSlug, ambiguous: false };
  const window = { epoch: relay.epoch, from: Date.parse(relay.notBefore), to: Date.parse(relay.deadline) };
  const maxRequests = relay.maxRequests;
  const durable = relay.durable === true;
  const origin = resolveGoModelUrls({ GOMODEL_URL: relay.origin }).gomodelUrl;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 16 || !window.epoch || !Number.isFinite(window.from) || !Number.isFinite(window.to) ||
      window.from >= window.to || window.to - window.from > 3600_000) throw refuse();

  async function relayReady(active) {
    active?.throwIfAborted();
    const confirmed = await confirmApply(active);
    const now = Date.now(), applied = Date.parse(confirmed?.appliedAt);
    return !active?.aborted && confirmed?.epoch === window.epoch && confirmed.origin === origin &&
      confirmed.scope === `/projects/${project}/roles/${roleSlug}` && confirmed.model === selection.model &&
      confirmed.ready === true && applied >= window.from && applied <= now &&
      (durable ? applied < window.to : now < window.to);
  }

  if (!await relayReady(signal)) throw refuse();
  const attribution = { stateDbPath: join(base, "userdata/statev2.sqlite"), registryDbPath: join(base, "roles.sqlite"), environmentId };
  const resolve = createT3AttributionResolver({ ...attribution, ttlMs: 0 });
  const hints = { projectId: project, threadId, provider: instanceId, providerInstanceId: instanceId, environmentId };
  const closed = new AbortController();
  const lifetime = AbortSignal.any([closed.signal, ...(signal ? [signal] : []),
    ...(durable ? [] : [AbortSignal.timeout(Math.max(0, window.to - Date.now()))]),
  ]);
  let inFlight = false;
  let admitted = 0, lastRun;
  const shim = await startGoModelAttributionShim({ gomodelUrl: origin, attribution, nativeCodex: {
    shimToken: token, gatewayToken: relay.token, signal: lifetime,
    async resolveProjection(requestSignal, settled) {
      if (inFlight || (!durable && admitted >= maxRequests)) return;
      inFlight = true;
      void settled.then(() => { inFlight = false; });
      const active = AbortSignal.any([lifetime, requestSignal, AbortSignal.timeout(3500)]);
      while (!active.aborted) {
        const run = await observeRun(active);
        if (run && run.threadId === threadId && run.status === "running" && !run.completedAt &&
            typeof run.id === "string" && (!durable || run.id !== lastRun) &&
            isDeepStrictEqual(run.modelSelection, selection)) {
          const native = () => isDeepStrictEqual(resolve({ ...hints, runId: run.id }), expected);
          if (native() && await verifyAppServer({ run, home, mcpArgs: [...approvedMcp] }, active) === true &&
              await relayReady(active) && native() && !active.aborted) {
            admitted++;
            lastRun = run.id;
            return expected;
          }
        }
        await delay(35, undefined, { signal: active });
      }
    },
  } });
  const port = Number(new URL(shim.url).port);
  const routedProfile = codexCanaryProfile(port)
    .replace(`${shim.url}/v1`, `${shim.url}/shared/prov/codex/v1`)
    .replace("T3SHEPHERD_CODEX_CANARY_KEY", ingress);

  return {
    stagedSettings: Buffer.from(staged), routedProfile, home, appEnv, selection,
    async revert(readStopped, stopOwned) {
      closed.abort();
      await shim.close();
      await stopOwned();
      const observed = await readStopped();
      if (!Buffer.from(observed.settings).equals(staged) || !Buffer.from(observed.profile).equals(Buffer.from(routedProfile))) throw refuse();
      return { settings: Buffer.from(baseline), profile: Buffer.from(savedProfile), modelSelection: structuredClone(savedSelection) };
    },
    close() { closed.abort(); return shim.close(); },
  };
}
