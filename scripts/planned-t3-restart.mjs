#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeThreads, exitCodes, runPlannedRestart } from "../lib/planned-t3-restart.mjs";
import { acquireRestartLock, armedUpgradeIssue, restartLockPath, unresolvedUpgrade } from "../lib/t3-restart-interlock.mjs";
import {
  checkHelperStateFiles, readDescriptorVersion, readT3Memory, readHelperStates, switchProbeKeys, readRunningTurns, restartT3, resolveVpThread, runSwitchCheck,
  saveRunRecord, sendToThread, t3UnitFailed,
} from "../lib/planned-t3-restart-host.mjs";

// Planned T3 restart (#594, part of #576). Runs OUTSIDE T3, from the systemd user timer.
//   node scripts/planned-t3-restart.mjs          restart (timer path)
//   node scripts/planned-t3-restart.mjs --check  read-only preflight: running turns, the Switch state,
//                                                 VP resolution and the three helper state files
// Silent on success. On failure it prints one line to stderr and exits non-zero:
//   1 restart failed, 2 not configured, 3 health failed, 4 helper did not reconnect,
//   5 VP message failed, 6 VP thread not resolved, 7 not restarted: Switch attached for 60 min and
//   T3 memory not above 6.5 GiB, 8 refused by the upgrade interlock.
// It sends exactly one message for a run that passes the interlock to the VP thread per run. Settings come from the unit's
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
  if (!isAbsolute(config.switchCheck)) missing.push("T3_RESTART_SWITCH_CHECK must be an absolute path");
  for (const key of ["t3Home", "deskData", "cli", "stateDir"]) if (!isAbsolute(config[key])) missing.push(key + " must be absolute");
  if (config.cliHome && !isAbsolute(config.cliHome)) missing.push("T3_RESTART_CLI_HOME must be absolute");
  return { config, missing };
}

export async function main(args, env = process.env, dependencies = {}) {
  if (args.includes("--help") || args.some(arg => arg !== "--check")) {
    console.log("Usage: node scripts/planned-t3-restart.mjs [--check]");
    return args.includes("--help") ? 0 : 2;
  }
  const { config, missing } = plannedRestartConfig(env);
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
    ...dependencies,
  };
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
    return turns.value && !turns.value.length && (switchState?.state ?? switchState) === "detached" && vp && files.every(file => file.ok) ? 0 : 1;
  }
  let release;
  try {
    release = (dependencies.acquireLock ?? acquireRestartLock)(restartLockPath(env.XDG_RUNTIME_DIR));
    if (!release) throw new Error("restart/upgrade lock held");
    const blocker = (dependencies.upgradeBlocker ?? unresolvedUpgrade)(
      join(dirname(config.t3Home), "upgrade-backups"), config.t3Home, config.cli);
    if (blocker) throw new Error(blocker);
    const systemctl = dependencies.systemctl ?? ((...argv) =>
      spawnSync("/usr/bin/systemctl", ["--user", ...argv], { encoding: "utf8", timeout: 10_000, env }));
    const armed = armedUpgradeIssue(systemctl);
    if (armed) throw new Error(armed);
  } catch (error) {
    release?.();
    console.error("planned-t3-restart: refused by upgrade interlock: " + error.message);
    return 8;
  }
  try {
    const outcome = await runPlannedRestart({
      now: Date.now,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      readVersion: () => readDescriptorVersion(config.descriptorUrl),
      restart: () => restartT3(),
      unitFailed: () => t3UnitFailed(),
      helperStates: since => readHelperStates(config.deskData, since),
      resolveVp: () => resolveVpThread({ script: config.teamScript, deskData: config.deskData }),
      send: (thread, message) => sendToThread({ cli: config.cli, home: config.cliHome }, thread, message),
      saveRecord: record => saveRunRecord(config.stateDir, record),
      ...host,
    });
    if (outcome.code !== exitCodes.ok) console.error("planned-t3-restart: " + outcome.result.outcome);
    return outcome.code;
  } finally { release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2));
