#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeThreads, exitCodes, plannedRestartPolicy, runPlannedRestart } from "../lib/planned-t3-restart.mjs";
import { healthCheck, sameVersion } from "../lib/planned-t3-upgrade.mjs";
import {
  backupEntries, freeBytes, inside, latestManifest, liveThreadCount, makeBackup, piSmoke, readManifest, restoreBackup, runtimeVersion,
  stopUnit, switchLink, unitCommand, walk, command, readSchemaState, migrationSummary, updateManifest, quickCheckBackup,
  isFreeModel, teamDirectoryCall,
} from "../lib/planned-t3-upgrade-host.mjs";
import { readlink } from "node:fs/promises";
import {
  checkHelperStateFiles, readDescriptorVersion, readT3Memory, readHelperStates, switchProbeKeys, readRunningTurns, restartT3, resolveVpThread, runSwitchCheck,
  saveRunRecord, sendToThread, t3UnitFailed,
} from "../lib/planned-t3-restart-host.mjs";

// Planned T3 restart (#594, part of #576). Runs OUTSIDE T3, from the systemd user timer.
//   node scripts/planned-t3-restart.mjs          restart (timer path)
//   node scripts/planned-t3-restart.mjs --check  read-only preflight: running turns, the Switch state,
//                                                 VP resolution and the three helper state files (and,
//                                                 in upgrade mode, the upgrade preflight)
//   node scripts/planned-t3-restart.mjs --rollback [manifest]  restore an upgrade backup by hand
//                                                 (scripts/t3-rollback.sh)
// Silent on success. On failure it prints one line to stderr and exits non-zero:
//   1 restart failed, 2 not configured, 3 health failed, 4 helper did not reconnect,
//   5 VP message failed, 6 VP thread not resolved, 7 not restarted: Switch attached for 60 min and
//   T3 memory not above 6.5 GiB; upgrade mode: 8 upgrade not done (old runtime healthy), 9 rollback
//   failed or T3 not healthy.
// It sends exactly one message to the VP thread per run. Settings come from the unit's
// environment file; only the keys below are read, and the environment is never printed.

const here = dirname(fileURLToPath(import.meta.url));

export function plannedRestartConfig(env) {
  const home = env.HOME || homedir();
  const config = {
    // Default: the bundled read-only probe, which reads the Switch address (and optionally a
    // run-driver pattern) from the environment file. Neither is stored in this public repo. A missing
    // address makes the probe answer "unknown", which does not block the restart.
    switchCheck: env.T3_RESTART_SWITCH_CHECK || join(here, "switch-attached-probe.sh"),
    bundledProbe: !env.T3_RESTART_SWITCH_CHECK,
    switchSettings: Object.fromEntries(switchProbeKeys.map(key => [key, env[key] ?? ""])),
    t3Home: env.T3_RESTART_T3_HOME || join(home, ".local/share/t3shepard/t3"),
    deskData: env.T3_RESTART_DESK_DATA || join(home, ".local/share/t3shepard/desk"),
    descriptorUrl: env.T3_RESTART_DESCRIPTOR_URL || "http://127.0.0.1:3773/.well-known/t3/environment",
    cli: env.T3_RESTART_CLI || join(home, ".local/bin/t3"),
    cliHome: env.T3_RESTART_CLI_HOME || undefined,
    stateDir: env.T3_RESTART_STATE_DIR || join(home, ".local/state/t3shepherd/planned-restart"),
    teamScript: join(here, "team-mcp.mjs"),
  };
  const missing = [];
  // Upgrade mode: only with both keys. Live defaults; a rehearsal on a copy must differ from all of them.
  const live = { unit: "t3shepard-t3.service", link: join(home, ".local/bin/t3"), t3Home: join(home, ".local/share/t3shepard/t3"),
    descriptorUrl: "http://127.0.0.1:3773/.well-known/t3/environment" };
  if (env.T3_RESTART_UPGRADE_RUNTIME || env.T3_RESTART_UPGRADE_VERSION) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const backupRoot = env.T3_RESTART_BACKUP_ROOT || join(home, ".local/share/t3shepard/upgrade-backups");
    config.upgrade = {
      runtime: env.T3_RESTART_UPGRADE_RUNTIME || "", version: env.T3_RESTART_UPGRADE_VERSION || "",
      unit: env.T3_RESTART_UNIT || live.unit, link: env.T3_RESTART_LIVE_LINK || live.link, backupRoot,
      backupDir: env.T3_RESTART_BACKUP_DIR || join(backupRoot, stamp),
      live: env.T3_RESTART_UPGRADE_LIVE === "1",
      modelsStore: env.T3_RESTART_PI_MODELS_STORE || join(home, ".pi/agent/models-store.json"),
      pi: env.T3_RESTART_UPGRADE_PI_CHECK === "off" ? null : { project: env.T3_RESTART_UPGRADE_PI_PROJECT || "",
        provider: env.T3_RESTART_UPGRADE_PI_PROVIDER || "", model: env.T3_RESTART_UPGRADE_PI_MODEL || "" },
    };
    const up = config.upgrade;
    if (!up.runtime || !up.version) missing.push("set both T3_RESTART_UPGRADE_RUNTIME and T3_RESTART_UPGRADE_VERSION");
    for (const key of ["runtime", "link", "backupDir", "backupRoot"]) if (up[key] && !isAbsolute(up[key])) missing.push("upgrade " + key + " must be absolute");
    if (up.pi && (!up.pi.project || !up.pi.provider || !up.pi.model))
      missing.push("set T3_RESTART_UPGRADE_PI_PROJECT, _PROVIDER and _MODEL, or T3_RESTART_UPGRADE_PI_CHECK=off");
    if (!up.live && (up.unit === live.unit || resolve(up.link) === resolve(live.link) || resolve(config.t3Home) === resolve(live.t3Home) ||
        config.descriptorUrl === live.descriptorUrl))
      missing.push("rehearsal refused: unit, live link, T3 home and descriptor must all differ from the live ones (set T3_RESTART_UPGRADE_LIVE=1 only for the live run)");
  }
  if (!isAbsolute(config.switchCheck)) missing.push("T3_RESTART_SWITCH_CHECK must be an absolute path");
  for (const key of ["t3Home", "deskData", "cli", "stateDir"]) if (!isAbsolute(config[key])) missing.push(key + " must be absolute");
  if (config.cliHome && !isAbsolute(config.cliHome)) missing.push("T3_RESTART_CLI_HOME must be absolute");
  return { config, missing };
}

const gb = bytes => (bytes / 1e9).toFixed(1) + " GB";
const minFreeAfterBackup = 20e9;
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

// Upgrade-mode host effects, all on the configured unit, link and T3 home.
export function upgradeHost(config, effects = {}) {
  const up = config.upgrade, userdata = join(config.t3Home, "userdata");
  const fx = { runtimeVersion, freeBytes, readVersion: () => readDescriptorVersion(config.descriptorUrl), ...effects };
  return {
    preflight: async () => {
      const version = await fx.runtimeVersion(up.runtime).catch(() => "");
      if (!sameVersion(version, up.version)) return { ok: false, reason: up.runtime + "/t3 reports " + (version || "nothing") + ", expected " + up.version };
      const oldTarget = await readlink(up.link).catch(() => "");
      if (!oldTarget) return { ok: false, reason: "live link " + up.link + " is not a readable symlink" };
      if (inside(up.backupDir, config.t3Home)) return { ok: false, reason: "backup directory is inside the T3 home" };
      let stateBytes = 0;
      for (const name of await backupEntries(userdata)) for (const file of await walk(join(userdata, name))) stateBytes += file.size;
      const free = await fx.freeBytes(up.backupDir);
      if (free < 1.3 * stateBytes) return { ok: false, reason: "backup needs " + gb(1.3 * stateBytes) + " free, " + gb(free) + " available" };
      // VP disk rule: at least 20 GB must stay free after the one backup.
      if (free - stateBytes < minFreeAfterBackup)
        return { ok: false, reason: "only " + gb(free - stateBytes) + " would stay free after the " + gb(stateBytes) + " backup (minimum " + gb(minFreeAfterBackup) + ")" };
      const threadCount = liveThreadCount(config.t3Home);
      const oldVersion = await fx.readVersion().catch(() => "");
      if (!oldVersion) return { ok: false, reason: "the running server's version is unreadable" };
      // Read only, like the pre-check: the schema before, to tell later whether the new version migrated it.
      const schema = (() => { try { return readSchemaState(join(userdata, "statev2.sqlite")); } catch { return null; } })();
      return { ok: true, oldTarget, oldVersion, threadCount, stateBytes, backupDir: up.backupDir, schema };
    },
    stop: () => stopUnit({ unit: up.unit, userdata, sleep }),
    backup: pre => makeBackup({ t3Home: config.t3Home, backupDir: up.backupDir, oldTarget: pre.oldTarget, oldVersion: pre.oldVersion,
      newRuntime: up.runtime, newVersion: up.version, threadCount: pre.threadCount, unit: up.unit, link: up.link }),
    switchLink: () => switchLink(up.link, join(up.runtime, "t3")),
    start: () => unitCommand("start", up.unit),
    threadCount: () => liveThreadCount(config.t3Home),
    mcpCheck: () => teamDirectoryCall({ script: config.teamScript, deskData: config.deskData, t3Url: new URL(config.descriptorUrl).origin }),
    piCheck: async () => {
      if (!up.pi) return { notRun: "T3_RESTART_UPGRADE_PI_CHECK=off" };
      // A FREE model only (cost 0 in Pi's models-store.json); never a paid one.
      const free = await (fx.isFreeModel ?? isFreeModel)(up.pi.model, up.modelsStore).catch(() => false);
      if (!free) return { notRun: up.pi.model + " is not a free model in " + up.modelsStore + "; no Pi session was started" };
      return piSmoke({ cli: config.cli, cliHome: config.cliHome, ...up.pi });
    },
    rollback: manifestPath => restoreBackup(manifestPath, { sleep }),
    schemaAfter: () => readSchemaState(join(userdata, "statev2.sqlite")),
    summarize: migrationSummary,
    recordMigration: (manifestPath, migration) => updateManifest(manifestPath, { migration }),
    quickCheck: manifestPath => quickCheckBackup(manifestPath, { script: join(here, "t3-backup-quickcheck.mjs"),
      timeoutMs: plannedRestartPolicy.quickCheckTimeoutMs }),
  };
}

const configuredUnitFailed = unit => command("systemctl", ["--user", "show", unit, "-p", "ActiveState", "--value"]).then(state => state === "failed", () => false);

// Manual rollback (scripts/t3-rollback.sh): restore a backup, then require the old version healthy.
export async function rollbackMain(manifestArg, config, env, dependencies = {}) {
  const live = { unit: "t3shepard-t3.service", link: join(env.HOME || homedir(), ".local/bin/t3"), t3Home: join(env.HOME || homedir(), ".local/share/t3shepard/t3") };
  const root = env.T3_RESTART_BACKUP_ROOT || join(env.HOME || homedir(), ".local/share/t3shepard/upgrade-backups");
  const host = { latestManifest, readManifest, restoreBackup: path => restoreBackup(path, { sleep }), readVersion: () => readDescriptorVersion(config.descriptorUrl),
    unitFailed: unit => configuredUnitFailed(unit), now: Date.now, sleep, ...dependencies };
  let manifestPath, manifest;
  try {
    manifestPath = manifestArg || await host.latestManifest(root);
    manifest = await host.readManifest(manifestPath);
  } catch (error) {
    console.error("t3-rollback: " + String(error?.message || "no manifest").slice(0, 200));
    return exitCodes.notConfigured;
  }
  if (env.T3_RESTART_UPGRADE_LIVE !== "1" && (manifest.unit === live.unit || resolve(manifest.link) === resolve(live.link) || resolve(manifest.t3Home) === resolve(live.t3Home))) {
    console.error("t3-rollback: refused: this backup is of the live T3; set T3_RESTART_UPGRADE_LIVE=1 to restore it");
    return exitCodes.notConfigured;
  }
  try { await host.restoreBackup(manifestPath); } catch (error) {
    console.error("t3-rollback: restore FAILED: " + String(error?.message || "").slice(0, 200) + "; backup left untouched at " + manifestPath);
    return exitCodes.rollbackFailed;
  }
  const health = await healthCheck({ now: host.now, sleep: host.sleep, readVersion: host.readVersion, unitFailed: () => host.unitFailed(manifest.unit) },
    plannedRestartPolicy, { waitMs: plannedRestartPolicy.rollbackStartupWaitMs, expected: manifest.oldVersion });
  if (!health.ok) {
    console.error("t3-rollback: restored, but " + manifest.oldVersion + " is not healthy (" + health.answered + " of " + health.tries + ")");
    return exitCodes.rollbackFailed;
  }
  console.log("t3-rollback: restored " + manifestPath + "; " + health.version + " healthy (" + health.answered + " of " + health.tries + ").");
  return exitCodes.ok;
}

export async function main(args, env = process.env, dependencies = {}) {
  const rollback = args[0] === "--rollback";
  if (args.includes("--help") || (rollback ? args.length > 2 : args.some(arg => arg !== "--check"))) {
    console.log("Usage: node scripts/planned-t3-restart.mjs [--check | --rollback [manifest.json]]");
    return args.includes("--help") ? 0 : 2;
  }
  const { config, missing } = plannedRestartConfig(env);
  if (rollback) return rollbackMain(args[1], config, env, dependencies.rollback);
  if (missing.length) {
    console.error("planned-t3-restart: not configured: " + missing.join("; "));
    return exitCodes.notConfigured;
  }
  const host = {
    readRunning: () => readRunningTurns(config.t3Home),
    readSwitch: () => runSwitchCheck(config.switchCheck, undefined, config.switchSettings),
    readMemory: () => readT3Memory(config.deskData),
    resolveVp: () => resolveVpThread({ script: config.teamScript, deskData: config.deskData }),
    checkHelperFiles: () => checkHelperStateFiles(config.deskData),
    ...(config.upgrade ? {
      upgrade: upgradeHost(config),
      upgradeSettings: { expectedVersion: config.upgrade.version, rehearsal: !config.upgrade.live },
      restart: () => unitCommand("restart", config.upgrade.unit),
      unitFailed: () => configuredUnitFailed(config.upgrade.unit),
    } : {}),
    ...dependencies,
  };
  if (config.upgrade && dependencies.upgrade) host.upgrade = { ...upgradeHost(config), ...dependencies.upgrade };
  if (args.includes("--check")) {
    const turns = await Promise.resolve().then(host.readRunning).then(value => ({ value }), () => ({ value: null }));
    const switchState = await Promise.resolve().then(host.readSwitch).catch(() => "unknown");
    console.log("Running turns: " + (turns.value ? (turns.value.length ? turns.value.length + ": " + describeThreads(turns.value) : "none") : "unknown"));
    console.log("Switch: " + (switchState && typeof switchState === "object"
      ? switchState.state + (switchState.reason ? " (" + switchState.reason + ")" : "") : switchState));
    const memory = await Promise.resolve().then(host.readMemory).catch(() => null);
    console.log("T3 memory: " + (memory ? (memory.bytes / 2 ** 30).toFixed(1) + " GiB (" + memory.source + ")" : "unknown"));
    const vp = await Promise.resolve().then(host.resolveVp).then(thread => Boolean(thread), () => false);
    console.log("VP thread: " + (vp ? "resolved" : "NOT resolved"));
    const files = await Promise.resolve().then(host.checkHelperFiles).catch(() => [{ name: "helper state files", ok: false, reason: "unreadable" }]);
    console.log("Helper state files: " + files.map(({ name, ok, reason }) => name + " " + (ok ? "ok" : "NOT ok (" + reason + ")")).join("; "));
    let upgradeOk = true;
    if (host.upgrade) {
      const pre = await Promise.resolve().then(host.upgrade.preflight).catch(error => ({ ok: false, reason: String(error?.message || "error") }));
      upgradeOk = pre.ok;
      console.log("Upgrade preflight (" + (host.upgradeSettings?.rehearsal ? "rehearsal" : "LIVE") + "): " + (pre.ok
        ? "ok: " + pre.oldVersion + " -> " + config.upgrade.version + ", " + pre.threadCount + " live threads, " + gb(pre.stateBytes) + " to back up to " + pre.backupDir
        : "FAILED: " + pre.reason));
    }
    return upgradeOk && turns.value && !turns.value.length && (switchState?.state ?? switchState) === "detached" && vp && files.every(file => file.ok) ? 0 : 1;
  }
  const outcome = await runPlannedRestart({
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    readVersion: () => readDescriptorVersion(config.descriptorUrl),
    restart: () => restartT3(),
    unitFailed: () => t3UnitFailed(),
    ...(config.upgrade ? { restart: host.restart, unitFailed: host.unitFailed } : {}),
    helperStates: since => readHelperStates(config.deskData, since),
    resolveVp: () => resolveVpThread({ script: config.teamScript, deskData: config.deskData }),
    send: (thread, message) => sendToThread({ cli: config.cli, home: config.cliHome }, thread, message),
    saveRecord: record => saveRunRecord(config.stateDir, record),
    ...host,
  });
  if (outcome.rehearsal) { console.log(outcome.message); if (outcome.quickMessage) console.log(outcome.quickMessage); }
  if (outcome.code !== exitCodes.ok) console.error("planned-t3-restart: " + outcome.result.outcome);
  return outcome.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2));
