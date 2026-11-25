#!/usr/bin/env node
// Deterministic merge broker CLI (#120). One JSON line per command on stdout.
//   verdict --repo R --pr N --head SHA --verdict PASS|HOLD --reviewer THREAD --author THREAD
//           [--finding 'BLOCKER: <summary>' | --finding 'FOLLOW-UP: <summary>' ...] [--evidence TEXT]
//   accept  --repo R --pr N --head SHA --author THREAD
//   status  --repo R --pr N
// Exit 0 on success outcomes, 2 on a refusal, 1 on an internal failure.
// After a verified merge, `accept` runs the status-label hook (#130); see statusHook.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { BrokerRefusal, createMergeBroker } from "../lib/merge-broker.mjs";

const FLAGS = {
  verdict: { required: ["repo", "pr", "head", "verdict", "reviewer", "author"], optional: ["evidence", "finding"], repeatable: ["finding"] },
  accept: { required: ["repo", "pr", "head", "author"], optional: [] },
  status: { required: ["repo", "pr"], optional: [] },
};

function parse(argv) {
  const [command, ...rest] = argv;
  const spec = FLAGS[command];
  if (!spec) return { error: "Usage: merge-broker.mjs verdict|accept|status --repo R --pr N ..." };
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
 */
function statusHook(result) {
  if (!result?.ok || !["merged", "already-merged"].includes(result.outcome) || !/^[0-9a-f]{40}$/.test(result.mergeSha ?? "")) return;
  try {
    const receipt = { repo: result.repo, pr: result.pr, head: result.head, outcome: result.outcome, mergeSha: result.mergeSha };
    const env = Object.fromEntries(HOOK_ENV.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    const lowered = /^[0-9]{1,5}$/.test(process.env.MERGE_BROKER_HOOK_TIMEOUT_MS ?? "") ? Number(process.env.MERGE_BROKER_HOOK_TIMEOUT_MS) : HOOK_LIMIT_MS;
    const hook = fileURLToPath(new URL("./status-label.mjs", import.meta.url));
    const run = spawnSync(process.execPath, ["--no-warnings", hook, "merged-from-broker"], {
      input: `${JSON.stringify(receipt)}\n`,
      env,
      timeout: Math.min(Math.max(lowered, 1), HOOK_LIMIT_MS),
      killSignal: "SIGKILL",
      stdio: ["pipe", 2, 2],
      maxBuffer: 1024 * 1024,
    });
    if (run.status !== 0) {
      const why = run.error?.code === "ETIMEDOUT" ? "timed out" : run.signal ? `signal ${run.signal}` : `exit ${run.status}`;
      process.stderr.write(`merge-broker: status labels not updated (${why}); rerun: echo '${JSON.stringify(receipt)}' | node scripts/status-label.mjs merged-from-broker\n`);
    }
  } catch {
    process.stderr.write("merge-broker: status label hook could not run.\n");
  }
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
      dbPath: resolve(desk, "merge-broker", "merge.db"),
      appConfigPath: process.env.MERGE_BROKER_APP_CONFIG || join(homedir(), ".config/dunkingsheep/github-app-reviewer.json"),
      // Loopback-only override for the fake GitHub in tests; anything else is refused.
      apiBase: process.env.MERGE_BROKER_GITHUB_API || undefined,
      pollDelayMs: /^[0-9]{1,5}$/.test(process.env.MERGE_BROKER_POLL_MS ?? "") ? Number(process.env.MERGE_BROKER_POLL_MS) : undefined,
    });
    const { finding, ...rest } = parsed.values;
    result = await broker[parsed.command](finding ? { ...rest, findings: finding } : rest);
    emit(result);
  } catch (error) {
    const known = error instanceof BrokerRefusal;
    emit({ ok: false, outcome: known ? error.code : "internal-error", message: known ? error.message : "Merge broker could not start." });
  } finally {
    broker?.close();
  }
  if (parsed.command === "accept") statusHook(result);
}
