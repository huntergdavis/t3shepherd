#!/usr/bin/env node
// Deterministic merge broker CLI (#120). One JSON line per command on stdout.
//   verdict --repo R --pr N --head SHA --verdict PASS|HOLD --reviewer THREAD --author THREAD
//           [--finding 'BLOCKER: <summary>' | --finding 'FOLLOW-UP: <summary>' ...] [--evidence TEXT]
//   dispose --repo R --pr N --head SHA --verdict-id ID --finding EXACT --disposition FOLLOW-UP|BLOCKER
//           --environment ENV --actor VP_THREAD --ruling MESSAGE_REF --reason TEXT
//   accept  --repo R --pr N --head SHA --author THREAD
//   status  --repo R --pr N
// Exit 0 on success outcomes, 2 on a refusal, 1 on an internal failure.
// After a verified merge, `accept` runs the status-label hook (#130); see statusHook.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { approvalRoleRegistry } from "../lib/approval-role-registry.mjs";
import { BrokerRefusal, createMergeBroker } from "../lib/merge-broker.mjs";

const FLAGS = {
  verdict: { required: ["repo", "pr", "head", "verdict", "reviewer", "author"], optional: ["evidence", "finding"], repeatable: ["finding"] },
  dispose: { required: ["repo", "pr", "head", "verdict-id", "finding", "disposition", "environment", "actor", "ruling", "reason"], optional: [] },
  accept: { required: ["repo", "pr", "head", "author"], optional: [] },
  status: { required: ["repo", "pr"], optional: [] },
};

function parse(argv) {
  const [command, ...rest] = argv;
  const spec = FLAGS[command];
  if (!spec) return { error: "Usage: merge-broker.mjs verdict|dispose|accept|status --repo R --pr N ..." };
  const values = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const name = typeof flag === "string" && flag.startsWith("--") ? flag.slice(2) : "";
    if (![...spec.required, ...spec.optional].includes(name)) return { error: `Unknown argument for ${command}.` };
    if (i + 1 >= rest.length) return { error: `--${name} needs a value.` };
    if (spec.repeatable?.includes(name)) {
      (values[name] ??= []).push(rest[i + 1]);
      continue;
    }
    if (Object.hasOwn(values, name)) return { error: `Duplicate --${name}.` };
    values[name] = rest[i + 1];
  }
  const missing = spec.required.filter(name => !Object.hasOwn(values, name));
  if (missing.length) return { error: `Missing ${missing.map(m => `--${m}`).join(", ")}.` };
  return { command, values };
}

function emit(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : result.outcome === "internal-error" ? 1 : 2;
}

// Variables the label hook may see: enough for the operator's own `gh` login and the desk
// paths. Nothing else is inherited, and the Reviewer App JWT and installation token are
// never in the environment: they exist only in the broker's memory.
const HOOK_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "DESK_DATA", "GH_BIN", "GH_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"];
const HOOK_LIMIT_MS = 60_000;

/**
 * Status labels (#130): after a verified merge, hand a minimal receipt to
 * scripts/status-label.mjs, which labels with the operator's `gh` identity.
 * Best effort and bounded. A missing, failing or hanging hook only produces a
 * stderr warning: the broker's stdout line, outcome, merge SHA and exit code
 * never change. Hook stdout goes to stderr so the broker keeps one JSON line.
 *
 * The hook runs as the leader of its own process group. When it exits or hits
 * the bound, that group (the hook and its ordinary descendants, such as `gh`)
 * is killed with SIGKILL and the broker waits, bounded, until the group is
 * gone, so a suggested rerun never overlaps a leftover mutation. Cleanup is
 * scoped to that group; a descendant that deliberately leaves it (setsid) is
 * outside the broker's reach.
 */
async function statusHook(result) {
  if (!result?.ok || !["merged", "already-merged"].includes(result.outcome) || !/^[0-9a-f]{40}$/.test(result.mergeSha ?? "")) return;
  const receipt = { repo: result.repo, pr: result.pr, head: result.head, outcome: result.outcome, mergeSha: result.mergeSha };
  const warn = why => process.stderr.write(`merge-broker: status labels not updated (${why}); rerun: echo '${JSON.stringify(receipt)}' | node scripts/status-label.mjs merged-from-broker\n`);
  let child;
  try {
    const env = Object.fromEntries(HOOK_ENV.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    const lowered = /^[0-9]{1,5}$/.test(process.env.MERGE_BROKER_HOOK_TIMEOUT_MS ?? "") ? Number(process.env.MERGE_BROKER_HOOK_TIMEOUT_MS) : HOOK_LIMIT_MS;
    const limit = Math.min(Math.max(lowered, 1), HOOK_LIMIT_MS);
    const hook = fileURLToPath(new URL("./status-label.mjs", import.meta.url));
    child = spawn(process.execPath, ["--no-warnings", hook, "merged-from-broker"], { env, detached: true, stdio: ["pipe", 2, 2] });
    const outcome = await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ timedOut: true }), limit);
      child.once("error", error => { clearTimeout(timer); resolve({ error }); });
      child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      child.stdin.on("error", () => {});
      child.stdin.end(`${JSON.stringify(receipt)}\n`);
    });
    const stopped = await stopGroup(child.pid);
    if (outcome.timedOut) warn("timed out");
    else if (outcome.error) warn("could not start");
    else if (outcome.code !== 0) warn(outcome.signal ? `signal ${outcome.signal}` : `exit ${outcome.code}`);
    if (!stopped) process.stderr.write(`merge-broker: status label hook process group ${child.pid} did not stop; check it before any rerun.\n`);
  } catch {
    if (child?.pid) await stopGroup(child.pid);
    process.stderr.write("merge-broker: status label hook could not run.\n");
  }
}

/** SIGKILL the hook's process group, then wait (bounded) until no member remains. */
async function stopGroup(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return true;
  const alive = () => {
    try { process.kill(-pgid, 0); return true; } catch (error) { return error.code === "EPERM"; }
  };
  try { process.kill(-pgid, "SIGKILL"); } catch { /* group already empty */ }
  for (let waited = 0; waited < 5000; waited += 20) {
    if (!alive()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return !alive();
}

let result;
const parsed = parse(process.argv.slice(2));
if (parsed.error) {
  emit({ ok: false, outcome: "invalid-arguments", message: parsed.error });
} else {
  let broker;
  try {
    process.umask(0o077);
    const desk = process.env.DESK_DATA || join(homedir(), ".local/share/t3shepard/desk");
    broker = createMergeBroker({
      ...approvalRoleRegistry(join(desk, "roles.db")),
      dbPath: resolve(desk, "merge-broker", "merge.db"),
      appConfigPath: process.env.MERGE_BROKER_APP_CONFIG || join(homedir(), ".config/dunkingsheep/github-app-reviewer.json"),
      // Loopback-only override for the fake GitHub in tests; anything else is refused.
      apiBase: process.env.MERGE_BROKER_GITHUB_API || undefined,
      pollDelayMs: /^[0-9]{1,5}$/.test(process.env.MERGE_BROKER_POLL_MS ?? "") ? Number(process.env.MERGE_BROKER_POLL_MS) : undefined,
    });
    const { finding, ...rest } = parsed.values;
    result = await broker[parsed.command](parsed.command === "verdict" ? { ...rest, findings: finding } : parsed.values);
    emit(result);
  } catch (error) {
    const known = error instanceof BrokerRefusal;
    emit({ ok: false, outcome: known ? error.code : "internal-error", message: known ? error.message : "Merge broker could not start." });
  } finally {
    broker?.close();
  }
  if (parsed.command === "accept") await statusHook(result);
}
