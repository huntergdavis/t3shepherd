#!/usr/bin/env node
// Deterministic merge broker CLI (#120). One JSON line per command on stdout.
//   verdict --repo R --pr N --head SHA --verdict PASS|HOLD --reviewer THREAD --author THREAD [--evidence TEXT]
//   accept  --repo R --pr N --head SHA --author THREAD
//   status  --repo R --pr N
// Exit 0 on success outcomes, 2 on a refusal, 1 on an internal failure.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BrokerRefusal, createMergeBroker } from "../lib/merge-broker.mjs";

const FLAGS = {
  verdict: { required: ["repo", "pr", "head", "verdict", "reviewer", "author"], optional: ["evidence"] },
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
    if (Object.hasOwn(values, name)) return { error: `Duplicate --${name}.` };
    if (i + 1 >= rest.length) return { error: `--${name} needs a value.` };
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
    emit(await broker[parsed.command](parsed.values));
  } catch (error) {
    const known = error instanceof BrokerRefusal;
    emit({ ok: false, outcome: known ? error.code : "internal-error", message: known ? error.message : "Merge broker could not start." });
  } finally {
    broker?.close();
  }
}
