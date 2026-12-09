// Staged key issuance for fixtures, under one private home and with exclusive admin
// provisioning. The pinned GoModel permits duplicate names and returns the token
// once. A durable intent prevents replay across uncertain POSTs or crashes.
// After interruption, reconcile any orphan with the owner before touching a
// pending marker. Never infer that no key was issued from a missing list row.
// https://github.com/ENTERPILOT/GoModel/blob/v0.2.11/internal/admin/handler_authkeys.go
import { constants, readSync, realpathSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLabels, normalizeSlug, resolveGoModelUrls, VIRTUAL_MODELS } from "../lib/gomodel-contract.mjs";

// The API access each managed key is issued with and must hold: the canonical
// api_access list of the pinned release (apiaccess.Normalize). This table is
// the only definition of the expected groups. The issuing POST requests it
// through the legacy passthrough flag, and checkRow requires every row to hold
// exactly it. Granting or removing passthrough on a key is an owner decision
// and one edit here. An entry is "standard", optionally with "passthrough":
// the POST cannot request any other group, so issuance refuses its own key.
const managedApiAccess = Object.freeze({
  "claude-agent": Object.freeze(["standard", "passthrough"]),
  codex: Object.freeze(["standard"]),
  "pilot-pi": Object.freeze(["standard"]),
  "decision-router": Object.freeze(["standard"]),
  "project-usage": Object.freeze(["standard"]),
});

const specs = [
  { name: "claude-agent", provider: "claudeAgent", models: ["anthropic/"] },
  { name: "codex", provider: "codex", models: ["chatgpt/"] },
  { name: "pilot-pi", provider: "pilot-pi", models: ["gemini/"] },
  { name: "decision-router", models: [VIRTUAL_MODELS.decision] },
];
const intent = "GoModel key issuance pending\n";
const maxKeyBytes = 4096;
const maxResponseBytes = 1024 * 1024;
const uid = process.getuid();

class Refusal extends Error {}
function requireCondition(condition, message) {
  if (!condition) throw new Refusal(message);
}

function isBearer(value) {
  return typeof value === "string" && value.length > 0 && value.length <= maxKeyBytes &&
    /^[A-Za-z0-9._~+\/-]+=*$/.test(value);
}

function readMasterKey(args, env) {
  if (args.length === 0) {
    requireCondition(isBearer(env.GOMODEL_MASTER_KEY), "Set GOMODEL_MASTER_KEY or provide it on FD 3.");
    return env.GOMODEL_MASTER_KEY;
  }
  requireCondition(args.length === 1 && args[0] === "--master-key-fd=3" && env.GOMODEL_MASTER_KEY === undefined,
    "Use either GOMODEL_MASTER_KEY or --master-key-fd=3.");
  const buffer = Buffer.alloc(maxKeyBytes + 2);
  let offset = 0;
  while (offset < buffer.length) {
    const n = readSync(3, buffer, offset, buffer.length - offset, null);
    if (n === 0) break;
    offset += n;
  }
  const key = buffer.subarray(0, offset).toString("utf8").replace(/\n$/, "");
  requireCondition(isBearer(key), "Invalid master key on FD 3.");
  return key;
}

async function directory(path, privateMode, create = true) {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const stat = await lstat(path);
  requireCondition(stat.isDirectory() && stat.uid === uid &&
    (privateMode ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o7022) === 0),
  "Unsafe GoModel key directory.");
  if (create) await syncDirectory(dirname(path));
  return path;
}

async function keyDirectory() {
  const home = homedir();
  requireCondition(await realpath(home) === home, "Home must be canonical.");
  await directory(home, false, false);
  const config = await directory(join(home, ".config"), false);
  const project = await directory(join(config, "t3shepard"), false);
  const gomodel = await directory(join(project, "gomodel"), true);
  return directory(join(gomodel, "keys"), true);
}

async function readPrivate(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Refusal("Unsafe GoModel key or intent file.");
  }
  try {
    const stat = await file.stat();
    requireCondition(stat.isFile() && stat.uid === uid && stat.nlink === 1 &&
      (stat.mode & 0o7777) === 0o600 && stat.size <= maxKeyBytes + 1, "Unsafe GoModel key or intent file.");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function syncDirectory(path) {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dir.sync(); }
  finally { await dir.close(); }
}

async function writePrivate(path, value) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(value);
    await file.sync();
  } finally { await file.close(); }
}

async function storeKey(dir, path, value) {
  const stage = await mkdtemp(join(dir, ".key-"));
  try {
    const file = join(stage, "value");
    await writePrivate(file, value + "\n");
    await link(file, path);
    await unlink(file);
    await syncDirectory(dir);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

function gateway(origin) {
  return (path, token, body) => new Promise((resolve, reject) => {
    const failure = () => reject(new Refusal("GoModel request failed. Check configuration and any pending intent before retrying."));
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(new URL(path, origin), {
      // Direct loopback socket. Never follow redirects or reuse a proxy agent.
      agent: false,
      method: payload === undefined ? "GET" : "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: "Bearer " + token,
        ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
      },
    }, async (res) => {
      if (res.statusCode !== (payload === undefined ? 200 : 201)) {
        res.destroy();
        failure();
        return;
      }
      try {
        const body = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > maxResponseBytes) throw new Error();
          body.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(body).toString("utf8")));
      } catch {
        res.destroy();
        failure();
      }
    });
    req.on("error", failure);
    req.end(payload);
  });
}

function descriptor(spec) {
  return {
    name: spec.name,
    ...(spec.provider ? { labels: buildLabels({ provider: spec.provider }) } : {}),
    allowed_models: spec.models,
    ...(spec.userPath && { user_path: spec.userPath }),
    dashboard_access: false,
    passthrough_access: managedApiAccess[spec.name].includes("passthrough"),
    // An explicit "/" would overwrite the shim's X-GoModel-User-Path.
  };
}

function sameList(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every(value => actual.includes(value));
}

// Server-supplied text in a refusal: JSON-quoted, with the C1 controls and
// line separators JSON leaves raw escaped too, so a row cannot drive the
// terminal. Only a key id and access lists are shown, never a key value.
function shown(value) {
  return JSON.stringify(value ?? null).replace(/[\u007f-\u009f\u2028\u2029]/g,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

// The POST sends no list, so the pinned release normalizes none to
// ["standard"] and grants the group of each legacy flag in canonical order
// (createAuthKeyRequest.apiAccess, apiaccess.Normalize, apiaccess.Grant).
// Every row it returns carries api_access (AuthKey.effective). The legacy
// flags are derived from the list and true only for a whole group: an
// endpoint pattern such as "/p/openai/*" or "POST /v1/embeddings" widens the
// key without setting either flag, so the flags alone cannot show the scope.
// A row without the field comes from a release that predates the list; that
// release reads the key from its flags, which checkRow has already checked.
// This is a credential-correctness check, approved by the VP for #417.
function checkAccess(row, desired) {
  if (row.api_access === undefined) return;
  const expected = managedApiAccess[desired.name];
  requireCondition(Array.isArray(row.api_access) && row.api_access.every(entry => typeof entry === "string") &&
    sameList(row.api_access, expected),
  "A GoModel managed key conflicts with the configured scope: key " + desired.name + " id " + shown(row.id) +
    " has api_access " + shown(row.api_access) + ", expected " + shown(expected) + ".");
}

function checkRow(row, desired) {
  requireCondition(row && typeof row.id === "string" && row.id.length > 0 &&
    row.name === desired.name && row.enabled === true && row.active === true &&
    (row.user_path || undefined) === desired.user_path &&
    (row.dashboard_access === undefined || row.dashboard_access === false) &&
    row.passthrough_access === desired.passthrough_access &&
    row.expires_at === undefined && row.deactivated_at === undefined &&
    sameList(row.labels === undefined ? [] : row.labels, desired.labels ?? []) &&
    sameList(row.allowed_models, desired.allowed_models), "A GoModel managed key conflicts with the configured scope.");
  checkAccess(row, desired);
}

async function verifyManaged(call, value, id, scope) {
  const verified = await call("/v1/auth/verify", value);
  requireCondition(verified?.valid === true && verified.method === "api_key" && verified.key_id === id &&
    (verified.user_path || undefined) === scope, "Local key failed GoModel identity verification.");
}

async function preflight(dir, call, rows, selected) {
  requireCondition(Array.isArray(rows) && rows.every(row => row && typeof row.name === "string"),
    "Malformed GoModel key list.");
  requireCondition(!rows.some(row => row.name.toLowerCase() === "desk-reader") &&
    await readPrivate(join(dir, "desk-reader.key")) === undefined,
  "Unexpected Desk reader key. The pinned gateway cannot grant global read-only dashboard access.");
  const entries = [];
  for (const spec of selected) {
    const desired = descriptor(spec);
    const path = join(dir, spec.name + ".key");
    const pending = join(dir, "." + spec.name + ".pending");
    const matches = rows.filter(row => row.name.toLowerCase() === spec.name);
    const local = await readPrivate(path);
    const marker = await readPrivate(pending);
    requireCondition(matches.length <= 1, "Duplicate GoModel managed key name.");
    requireCondition(marker === undefined || marker === intent, "Unexpected GoModel key intent file.");
    if (local !== undefined) {
      const token = local.replace(/\n$/, "");
      requireCondition(local === token + "\n" && isBearer(token), "Invalid local GoModel key file.");
      checkRow(matches[0], desired);
      await verifyManaged(call, token, matches[0].id, desired.user_path);
    } else {
      requireCondition(matches.length === 0 && marker === undefined,
        "GoModel key has no verified local token or has a pending issuance. Reconcile it before retrying.");
    }
    entries.push({ desired, path, pending, existing: local !== undefined, marker });
  }
  return entries;
}

async function bootstrap(call, master, dir, selected = specs) {
  const lock = join(dir, ".bootstrap-lock");
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw new Refusal("Cannot acquire GoModel bootstrap lock. Check for an active or interrupted bootstrap."); }
  try {
    const identity = await call("/v1/auth/verify", master);
    requireCondition(identity?.valid === true && identity.method === "master_key" && !identity.user_path,
      "A verified gateway master key is required.");
    const rows = await call("/admin/auth-keys", master);
    if (selected !== specs) {
      requireCondition(Array.isArray(rows) && rows.every(row => selected.some(spec => spec.name === row?.name)),
        "Unexpected managed key in the dedicated GoModel database.");
    }
    const entries = await preflight(dir, call, rows, selected);
    for (const entry of entries) {
      if (!entry.existing) {
        await writePrivate(entry.pending, intent);
        await syncDirectory(dir);
        const issued = await call("/admin/auth-keys", master, entry.desired);
        checkRow(issued, entry.desired);
        requireCondition(isBearer(issued.value), "GoModel did not return a usable token.");
        await verifyManaged(call, issued.value, issued.id, entry.desired.user_path);
        await storeKey(dir, entry.path, issued.value);
      }
      if (!entry.existing || entry.marker !== undefined) {
        await unlink(entry.pending);
        await syncDirectory(dir);
      }
    }
  } finally {
    await rmdir(lock);
  }
}

// Runs only inside the private gateway worker. No managed credential leaves it.
export async function bootstrapDecisionKeys(origin, master, state, project) {
  const dir = await directory(join(state, "keys"), true);
  const decision = { name: "decision-router", models: [VIRTUAL_MODELS.decision] };
  const desk = { name: "project-usage", models: ["desk-usage-only"],
    userPath: "/projects/" + normalizeSlug(project) };
  await bootstrap(gateway(origin), master, dir, [decision, desk]);
  return {
    decision: (await readPrivate(join(dir, decision.name + ".key"))).trimEnd(),
    desk: (await readPrivate(join(dir, desk.name + ".key"))).trimEnd(),
  };
}

// Exercised by disposable fixtures. The production CLI never calls this.
export async function runStagedBootstrap(args, env) {
  try {
    process.umask(0o077);
    const master = readMasterKey(args, env);
    const { gomodelUrl } = resolveGoModelUrls(env);
    await bootstrap(gateway(gomodelUrl), master, await keyDirectory());
    console.log("GoModel inference keys verified. Desk reader issuance is held.");
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : "GoModel bootstrap refused due to invalid configuration or local storage.");
    process.exitCode = 1;
  }
}

function invokedDirectly() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedDirectly()) {
  // The pinned GoModel accepts unbound inference keys on /v1/usage. Dashboard denial
  // leaves that route open to a caller-selected user_path, including root.
  console.error("GoModel key issuance is disabled until gateway access boundaries are qualified.");
  process.exitCode = 1;
}
