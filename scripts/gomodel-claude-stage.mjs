#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClaudeStageEgress } from "../lib/gomodel-egress-relay.mjs";
import { createClaudeRuntime, readClaudeCredential } from "./gomodel-claude-runtime.mjs";
import { claudeStageLayout, runClaudeStage } from "../lib/gomodel-claude-stage.mjs";

const exec = promisify(execFile);
const checkout = dirname(dirname(fileURLToPath(import.meta.url)));

async function main(args, signal) {
  const [mode, approvalId, epoch, pushCi] = args;
  const operator = userInfo();
  if (args.length !== 4 || mode !== "--approved-stage" || !/^[1-9][0-9]*$/.test(pushCi) ||
      operator.username !== "hunter" || operator.uid === 0 || hostname() !== "cell" ||
      process.platform !== "linux" || process.env.T3SHEPHERD_BYPASS_GOMODEL === "1") {
    throw new Error("invalid_launch");
  }
  const git = async (...args) => (await exec("/usr/bin/git", ["--no-optional-locks", "-C", checkout,
    "-c", "core.fsmonitor=false", ...args], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 })).stdout.trimEnd();
  const [rootPath, revision, tree] = (await git("rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}")).split("\n");
  if (rootPath !== await realpath(checkout) || await git("status", "--porcelain=v1", "--untracked-files=all")) {
    throw new Error("dirty_launch");
  }
  const root = join(operator.homedir, "workspace", "t3shepherd-scratch", "vp200-launches");
  const layout = claudeStageLayout(root, epoch);
  return runClaudeStage({
    root, runPath: layout.run, approvalId, epoch,
    operator: operator.username, uid: operator.uid, host: hostname(), release: { revision, tree, pushCi },
    adapterPath: join(root, "site-binding.mjs"), signal,
    loadAdapter: (bytes, plan) => {
      if (plan.configuration !== layout.configuration ||
          plan.baseline !== layout.baseline) throw new Error("invalid_site");
      return createClaudeRuntime(bytes, async () =>
        createClaudeStageEgress(await readClaudeCredential(layout.run, plan.custody.provider), plan.lane.model, plan.upstream.authMode));
    },
  });
}

const shutdown = new AbortController();
const abort = () => shutdown.abort();
process.on("SIGINT", abort);
process.on("SIGTERM", abort);
try {
  const receipt = await main(process.argv.slice(2), shutdown.signal);
  process.stdout.write(JSON.stringify(receipt) + "\n");
  if (receipt.result !== "qualified") process.exitCode = 1;
} catch {
  process.stdout.write(JSON.stringify({ event: "claude-stage", result: "refused" }) + "\n");
  process.exitCode = 1;
} finally {
  process.off("SIGINT", abort);
  process.off("SIGTERM", abort);
}
