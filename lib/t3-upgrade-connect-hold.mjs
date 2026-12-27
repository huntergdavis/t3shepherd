import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { durableBytes, entry, syncPath } from "./t3-upgrade-data.mjs";

// Pinned 0.1.17/0.1.18 Connect secret inventory. Do not use managed connect=false:
// that path unlinks, rather than holding a private copy (CloudLink.ts:1879–1885).
const connectNames = new Set([
  "cli-oauth-token", "cli-desired-link", "link-ed25519-key-pair", "link-ed25519-private-key",
  "link-ed25519-public-key", "linked-user-id", "link-revoked", "host-request", "endpoint-runtime-config",
  "endpoint-confirmed-origin", "mint-ed25519-public-key", "mint-key-manifest", "relay-environment-credential",
  "relay-issuer", "relay-url", "publish-agent-activity", "agent-activity-pending-removals", "hold-webhooks-while-offline",
].map(n => `cloud-${n}.bin`));
const replay = /^cloud-(?:health|mint)-(?:jti|nonce)-[^/]+\.bin$/;
const signerNames = new Set(["cloud-link-ed25519-key-pair.bin", "cloud-link-ed25519-private-key.bin", "cloud-link-ed25519-public-key.bin"]);
const known = n => connectNames.has(n) || replay.test(n);
const digest = b => createHash("sha256").update(b).digest("hex");
const fingerprint = b => ({ bytes: b.length, sha256: digest(b) });
const recordEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function regularBytes(path, optional = false) {
  const st = entry(path);
  if (!st && optional) return null;
  if (!st?.isFile()) throw new Error("hold input is not a regular file: " + basename(path));
  return readFileSync(path);
}

function connectInventory(userdata) {
  const dir = join(userdata, "secrets");
  if (!entry(dir)?.isDirectory()) throw new Error("the Connect hold needs a real secrets directory");
  const inventory = {};
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith("cloud-") || !name.endsWith(".bin")) continue;
    if (!known(name)) throw new Error("unrecognized Connect secret name: " + name);
    inventory[name] = fingerprint(regularBytes(join(dir, name)));
  }
  return inventory;
}

export const hideConnect = name => dirname(name) === "secrets" && known(basename(name));

export function holdSnapshot(original) {
  const settings = regularBytes(join(original, "settings.json"), true);
  return { settings: settings === null ? null : fingerprint(settings), connect: connectInventory(original) };
}

function object(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("cannot verify " + name + " for Antigravity hold");
  return value;
}
// 0.1.17/0.1.18 CodexDriver selects T3-managed ChatGPT OAuth for
// config.setupMode=managed; a project can re-enable a disabled instance.
// Refuse any stored provider binding by name, without opening the secret.
export function verifyPrivateProviderAuth(userdata) {
  const secrets = join(userdata, "secrets");
  if (!entry(secrets)?.isDirectory()) throw new Error("cannot verify managed provider OAuth inventory");
  if (readdirSync(secrets).some(name => /^provider-auth-.*\.bin$/.test(name)))
    throw new Error("T3-managed provider OAuth credentials are present; private trial refused");
  const raw = regularBytes(join(userdata, "settings.json"), true);
  if (!raw) return;
  let settings;
  try { settings = object(JSON.parse(raw.toString("utf8")), "settings"); }
  catch { throw new Error("cannot verify managed provider OAuth settings"); }
  const providers = object(settings.providerInstances ?? {}, "providerInstances");
  const projects = Object.values(object(settings.projectSettingsOverrides ?? {}, "projectSettingsOverrides"));
  for (const [id, provider] of Object.entries(providers)) {
    const cfg = object(provider, "provider instance");
    if (cfg.config?.setupMode !== "managed") continue;
    if (cfg.enabled !== false || projects.some(p => p?.providerInstances?.[id]?.enabled === true))
      throw new Error("an enabled T3-managed OAuth provider would run on the copied slot; private trial refused");
  }
}

function antigravityHeldSettings(bytes) {
  let settings;
  try { settings = object(bytes === null ? {} : JSON.parse(bytes.toString("utf8")), "settings"); }
  catch { throw new Error("cannot parse settings for Antigravity hold"); }
  const providers = object(settings.providerInstances ?? {}, "providerInstances");
  providers.antigravity ??= { driver: "antigravity" };
  const ids = new Set(["antigravity"]);
  for (const [id, raw] of Object.entries(providers)) {
    const conf = object(raw, "provider instance");
    if (conf.driver === "antigravity" || id === "antigravity") {
      ids.add(id); conf.enabled = false;
      if (conf.config && typeof conf.config === "object" && Object.hasOwn(conf.config, "enabled")) conf.config.enabled = false;
    }
  }
  settings.providerInstances = providers;
  // 0.1.18 will probe a disabled machine instance if a project overrides enabled to true.
  for (const raw of Object.values(object(settings.projectSettingsOverrides ?? {}, "projectSettingsOverrides"))) {
    const overrides = object(raw ?? {}, "project override");
    for (const [id, item] of Object.entries(object(overrides.providerInstances ?? {}, "project providers"))) {
      if (ids.has(id)) object(item, "project provider").enabled = false;
    }
  }
  return Buffer.from(JSON.stringify(settings, null, 2) + "\n");
}

export function connectHold(original, working, snapshot) {
  if (!recordEqual(holdSnapshot(original), snapshot)) throw new Error("original authorization files changed while copying");
  if (!recordEqual(holdSnapshot(working), { ...snapshot, connect: {} })) throw new Error("private copy does not implement the Connect hold");
  const settings = regularBytes(join(original, "settings.json"), true);
  durableBytes(join(working, "settings.json"), antigravityHeldSettings(settings));
  verifyConnectHold(original, working, snapshot, false);
}

export function verifyConnectHold(original, working, snapshot, mayHaveSigner) {
  verifyPrivateProviderAuth(working);
  if (!recordEqual(holdSnapshot(original), snapshot)) throw new Error("quiescent original authorization files changed");
  const inventory = connectInventory(working);
  if (Object.keys(inventory).some(n => !mayHaveSigner || !signerNames.has(n)))
    throw new Error("Connect hold is not in effect on the private copy");
  const raw = regularBytes(join(working, "settings.json"));
  let current;
  try { current = object(JSON.parse(raw.toString("utf8")), "settings"); }
  catch { throw new Error("cannot verify the held settings file"); }
  const providers = object(current.providerInstances, "providerInstances");
  if (!providers.antigravity || Object.entries(providers).some(([id, cfg]) =>
    (id === "antigravity" || cfg?.driver === "antigravity") && cfg?.enabled !== false))
    throw new Error("Antigravity machine hold is not in effect");
  for (const project of Object.values(current.projectSettingsOverrides ?? {})) {
    for (const [id, config] of Object.entries(project?.providerInstances ?? {}))
      if ((id === "antigravity" || providers[id]?.driver === "antigravity") && config?.enabled === true)
        throw new Error("Antigravity project override bypasses its hold");
  }
}

// Call only with proven stop and after a durable, forward-only commit intent.
// Retain replaced trial files under the same parent filesystem. A crash after
// any rename or write can resume this byte-for-byte restore without touching old.
export function connectRelease(original, working, snapshot) {
  if (!recordEqual(holdSnapshot(original), snapshot)) throw new Error("quiescent original authorization files changed");
  const saved = working + ".held-files";
  const archive = path => {
    if (!entry(path)) return;
    if (!entry(saved)) { mkdirSync(saved, { mode: 0o700 }); syncPath(dirname(saved)); }
    if (!entry(saved)?.isDirectory()) throw new Error("unexpected held-file archive path");
    renameSync(path, join(saved, basename(path) + "." + randomUUID()));
    syncPath(dirname(path)); syncPath(saved);
  };
  const have = connectInventory(working);
  for (const name of Object.keys(have)) if (!recordEqual(have[name], snapshot.connect[name])) archive(join(working, "secrets", name));
  for (const [name, expected] of Object.entries(snapshot.connect)) {
    const to = join(working, "secrets", name);
    const existing = regularBytes(to, true);
    if (existing !== null && recordEqual(fingerprint(existing), expected)) continue;
    const bytes = regularBytes(join(original, "secrets", name));
    if (!recordEqual(fingerprint(bytes), expected)) throw new Error("original Connect input no longer matches the stopped snapshot");
    durableBytes(to, bytes);
  }
  const p = join(working, "settings.json");
  const settings = regularBytes(join(original, "settings.json"), true);
  const workingSettings = regularBytes(p, true);
  if (workingSettings !== null && (settings === null || !workingSettings.equals(settings))) archive(p);
  if (settings !== null && !entry(p)) durableBytes(p, settings, { mode: lstatSync(join(original, "settings.json")).mode & 0o777 });
  if (!recordEqual(holdSnapshot(working), snapshot)) throw new Error("restored Connect files/settings do not match the stopped snapshot");
}