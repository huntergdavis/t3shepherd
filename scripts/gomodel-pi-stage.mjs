#!/usr/bin/env node
import { execFile } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { hostname, networkInterfaces, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { createPiStageEgress, validatePiStageTarget } from "../lib/gomodel-egress-relay.mjs";
import { createPiRuntime } from "./gomodel-pi-runtime.mjs";
import { readClaudeCredential } from "./gomodel-claude-runtime.mjs";
import { piStageMounts, validatePiCustody } from "./gomodel-pi-stage-mounts.mjs";
import { readPiDirectAuth, validPiDirectAuth } from "./gomodel-pi-direct-auth.mjs";
import { runPiStage } from "../lib/gomodel-pi-stage.mjs";

const exec = promisify(execFile);
const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const refuse = () => new Error("pi_stage_refused");

async function main(args, signal) {
  const [mode, root, approvalId, epoch, pushCi] = args;
  if (args.length !== 5 || mode !== "--approved-stage" || !isAbsolute(root) ||
      ![approvalId, epoch].every(value => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) ||
      !/^[1-9][0-9]*$/.test(pushCi) || root !== await realpath(root) ||
      process.platform !== "linux" || process.env.T3SHEPHERD_BYPASS_GOMODEL === "1" ||
      root === "/") throw refuse();
  const git = async (...args) => (await exec("/usr/bin/git", ["--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", ...args], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 })).stdout.trimEnd();
  const [rootPath, revision, tree] = (await git("rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}")).split("\n");
  if (rootPath !== await realpath(checkout) || await git("status", "--porcelain=v1", "--untracked-files=all")) throw refuse();
  await validatePiCustody(root, checkout);
  const runPath = join(root, "run-" + epoch);
  const plan = await readAcknowledgement(join(runPath, "launch.json"));
  return runPiStage({
    root, runPath, approvalId, epoch, pins: plan?.pins, operator: userInfo().username,
    uid: process.getuid(), host: hostname(), release: { revision, tree, pushCi },
    adapterPath: join(root, "site-binding.mjs"), signal,
    validateSite(approved) {
      if (approved.transport === undefined) {
        if (approved.directAuth !== undefined || Object.keys(networkInterfaces()).join() !== "lo") throw refuse();
        return;
      }
      const transport = approved.transport;
      if (!transport || approved.lane.mappedProvider !== "opencode-go" ||
          typeof transport.credential !== "string" ||
          !validPiDirectAuth(approved.directAuth, transport.credential) ||
          Object.keys(transport).length !== 3) throw refuse();
      validatePiStageTarget({ ...transport, model: approved.lane.mappedModel });
    },
    async loadAdapter(bytes, approved, planSha256) {
      if (approved.transport === undefined) {
        return (await import("data:text/javascript;base64," + bytes.toString("base64"))).default;
      }
      const directCredential = await readPiDirectAuth(runPath, approved, planSha256);
      return createPiRuntime(bytes, {
        directCredential,
        mounts: plan => piStageMounts({ plan, runPath }),
        async openUpstream(plan) {
          const credential = await readClaudeCredential(runPath, approved.transport.credential);
          return createPiStageEgress(credential, { ...approved.transport, model: plan.lane.mappedModel },
            approved.budget.uploadBytes);
        },
      });
    },
  });
}

const shutdown = new AbortController();
const abort = () => shutdown.abort();
process.on("SIGINT", abort);
process.on("SIGTERM", abort);
try {
  const receipt = await main(process.argv.slice(2), shutdown.signal);
  if (!process.stdout.write(JSON.stringify(receipt) + "\n")) await once(process.stdout, "drain");
  if (receipt.result !== "qualified") process.exit(1);
} catch {
  process.stdout.write(JSON.stringify({ event: "pi-stage", result: "refused" }) + "\n");
  process.exitCode = 1;
} finally {
  process.off("SIGINT", abort);
  process.off("SIGTERM", abort);
}
