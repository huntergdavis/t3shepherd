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
  admissionTimeoutMs = 3500,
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
  const nativeLogin = typeof relay.bindAdmission === "function";
  if (Object.keys(candidate.providerInstances ?? {}).length !== 1 ||
      direct?.driver !== instanceId || direct.enabled !== true || config?.setupMode !== "existing" ||
      !isAbsolute(config.binaryPath ?? "") || config.homePath !== join(base, "codex-direct") ||
      (config.shadowHomePath ?? "") !== "" ||
      direct.environment?.some(row => /^(?:OPENAI_API_KEY|CODEX_API_KEY|CHATGPT_API_KEY|CODEX_HOME|T3SHEPHERD_CODEX_)/u.test(row.name)) ||
      (nativeLogin && direct.environment?.length)) throw refuse();
  const previousArgs = config.launchArgs ?? "";
  if (typeof previousArgs !== "string" || /model_provider|(?:^|\s)--(?:\s|$)|[\r\n]/u.test(previousArgs)) throw refuse();
  const approvedMcp = [...mcpArgs];
  const approvedArgs = approvedMcp.map(arg => "-c " + quote(arg)).join(" ");
  const hasMcp = previousArgs.includes("mcp_servers");
  if (hasMcp && !approvedMcp.every(arg => previousArgs.includes(arg) || previousArgs.includes(quote(arg)))) throw refuse();
  if (nativeLogin && previousArgs && previousArgs !== approvedArgs) throw refuse();

  const home = join(base, nativeLogin ? "codex-home" : "codex-routed");
  // The saved argv remains intact. Add the two exact definitions for this
  // app-server only and require readback before authorizing any request.
  config.homePath = home;
  config.launchArgs = hasMcp ? previousArgs : [previousArgs, approvedArgs].filter(Boolean).join(" ");
  const staged = Buffer.from(JSON.stringify(candidate));
  const token = randomBytes(32).toString("hex");
  const appEnv = nativeLogin ? { HTTPS_PROXY: relay.proxyUrl, NO_PROXY: "127.0.0.1,localhost" } : { [ingress]: token };
  const expected = { project, role: roleSlug, ambiguous: false };
  const window = { epoch: relay.epoch, from: Date.parse(relay.notBefore), to: Date.parse(relay.deadline) };
  const maxRequests = relay.maxRequests;
  const origin = resolveGoModelUrls({ GOMODEL_URL: relay.origin }).gomodelUrl;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 16 || !window.epoch || !Number.isFinite(window.from) || !Number.isFinite(window.to) ||
      window.from >= window.to || window.to - window.from > 3600_000 ||
      !Number.isSafeInteger(admissionTimeoutMs) || admissionTimeoutMs <= 0) throw refuse();

  async function relayReady(active) {
    active?.throwIfAborted();
    const confirmed = await confirmApply(active);
    const now = Date.now(), applied = Date.parse(confirmed?.appliedAt);
    return !active?.aborted && confirmed?.epoch === window.epoch && confirmed.origin === origin &&
      confirmed.scope === `/projects/${project}/roles/${roleSlug}` && confirmed.model === selection.model &&
      confirmed.ready === true && applied >= window.from && applied < window.to && applied <= now &&
      (nativeLogin || now < window.to);
  }

  if (!await relayReady(signal)) throw refuse();
  const attribution = { stateDbPath: join(base, "userdata/statev2.sqlite"), registryDbPath: join(base, "roles.sqlite"), environmentId };
  const resolve = createT3AttributionResolver({ ...attribution, ttlMs: 0 });
  const hints = { projectId: project, threadId, provider: instanceId, providerInstanceId: instanceId, environmentId };
  const closed = new AbortController();
  const lifetime = AbortSignal.any([closed.signal, ...(signal ? [signal] : []),
    ...(nativeLogin ? [] : [AbortSignal.timeout(Math.max(0, window.to - Date.now()))]),
  ]);
  let inFlight = false;
  let admitted = 0, lastRun;
  async function authorize(requestSignal, socket, check = () => {}) {
    const active = AbortSignal.any([lifetime, requestSignal, ...(nativeLogin ? [] : [AbortSignal.timeout(admissionTimeoutMs)])]);
    async function admittedRun() {
      const run = await observeRun(active, check);
      if (!run) return;
      check("run-state");
      if (run.threadId !== threadId || run.status !== "running" || run.completedAt ||
          typeof run.id !== "string" || (nativeLogin && run.id === lastRun)) return;
      check("run-model");
      if (!isDeepStrictEqual(run.modelSelection, selection)) return;
      const native = () => isDeepStrictEqual(resolve({ ...hints, runId: run.id }), expected);
      check("run-attribution");
      if (!native() || await verifyAppServer({ run, home, mcpArgs: [...approvedMcp], ...(socket && { socket }) }, active, check) !== true) return;
      check("relay-apply");
      if (!await relayReady(active)) return;
      check("run-attribution");
      if (!native()) return;
      check("turn-reservation");
      if (!active.aborted && (!nativeLogin || run.id !== lastRun)) return run;
    }
    while (!active.aborted) {
      const run = await admittedRun();
      if (run) {
        lastRun = run.id;
        return expected;
      }
      await delay(35, undefined, { signal: active });
    }
  }
  let shim, routedProfile;
  if (nativeLogin) {
    relay.bindAdmission(authorize);
    routedProfile = [
      'model = "' + selection.model + '"', 'model_provider = "shepherd_native"',
      'cli_auth_credentials_store = "file"', 'forced_login_method = "chatgpt"', 'web_search = "disabled"',
      '[analytics]', 'enabled = false', '[features]', 'apps = false', 'plugins = false',
      '[model_providers.shepherd_native]', 'name = "Shepherd isolated Codex"',
      'base_url = "' + origin + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = true',
      'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0', '',
    ].join("\n");
  } else {
    shim = await startGoModelAttributionShim({ gomodelUrl: origin, attribution, nativeCodex: {
      shimToken: token, gatewayToken: relay.token, signal: lifetime,
      async resolveProjection(requestSignal, settled) {
        if (inFlight || admitted >= maxRequests) return;
        inFlight = true;
        void settled.then(() => { inFlight = false; });
        const result = await authorize(requestSignal);
        if (result) admitted++;
        return result;
      },
    } });
    routedProfile = codexCanaryProfile(Number(new URL(shim.url).port))
      .replace(`${shim.url}/v1`, `${shim.url}/shared/prov/codex/v1`)
      .replace("T3SHEPHERD_CODEX_CANARY_KEY", ingress);
  }

  return {
    stagedSettings: Buffer.from(staged), routedProfile, home, appEnv, selection,
    async revert(readStopped, stopOwned) {
      closed.abort();
      await shim?.close();
      await stopOwned();
      const observed = await readStopped();
      if (!Buffer.from(observed.settings).equals(staged) || !Buffer.from(observed.profile).equals(Buffer.from(routedProfile))) throw refuse();
      return { settings: Buffer.from(baseline), profile: Buffer.from(savedProfile), modelSelection: structuredClone(savedSelection) };
    },
    close() { closed.abort(); return shim?.close(); },
  };
}
