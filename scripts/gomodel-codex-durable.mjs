import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";
import { codexCustodyTarget, codexDurablePurpose } from "./gomodel-codex-custody.mjs";
import { applyIsolatedCodex, readIsolatedCodexPlan } from "./gomodel-codex-isolated-operator.mjs";
import { isCodexTurnText } from "./gomodel-codex-private-operator.mjs";
import { submitDurableIntake } from "./gomodel-pi-durable-intake.mjs";
import { createQualificationPeer } from "./gomodel-qualification-ipc.mjs";

const refuse = () => new Error("Durable Codex enrollment refused");

function launchAccount(base, pin) {
  return fork(fileURLToPath(new URL("./gomodel-codex-durable-account.mjs", import.meta.url)), [base, pin], {
    execArgv: [], env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
}

function openDurableCustody(channel) {
  const peer = createQualificationPeer(channel, () => { throw refuse(); }, false);
  async function acknowledge(operation, target, signal) {
    if ((await peer.call(operation, { target }, 5000, signal))?.acknowledged !== true) throw refuse();
  }
  return {
    apply: (target, signal) => acknowledge("apply", target, signal),
    revoke: (target, signal) => acknowledge("revoke", target, signal),
    readStatus: (target, signal) => peer.call("status", { target }, 5000, signal),
    async openResponses(target, requestId, body, signal, turn) {
      return (await peer.stream("responses", { target, turn, requestId, body }, signal)).body;
    },
    async readUsage(target, requestId, turn, signal) {
      const response = await peer.call("usage", { target, turn, requestId }, 5000, signal);
      if (response?.pending !== true) return response;
    },
  };
}

export async function startDurableCodex(base, pin, { signal, spawnAccount = launchAccount,
  startNative, verifyChild, verifyGroupExited,
} = {}) {
  await readIsolatedCodexPlan(base, pin, codexDurablePurpose);
  signal?.throwIfAborted();
  const account = spawnAccount(base, pin);
  const disconnected = new AbortController();
  const failed = () => disconnected.abort(refuse());
  account.once("disconnect", failed);
  const exited = new Promise(resolve => {
    account.once("exit", (code, reason) => resolve({ code, reason }));
    account.once("error", () => {
      failed();
      if (account.pid === undefined) resolve({ code: null, reason: "spawn failed" });
    });
  });
  const lifetime = AbortSignal.any([disconnected.signal, ...(signal ? [signal] : [])]);
  try {
    const readySignal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
    const [ready] = await once(account, "message", { signal: readySignal });
    if (ready?.type !== "codex-account-ready" || !account.connected) throw refuse();
    return await applyIsolatedCodex(base, pin, { durable: true, custody: openDurableCustody(account),
      signal: lifetime, startNative, verifyChild, verifyGroupExited,
    });
  } finally {
    if (account.connected) account.disconnect();
    const kill = setTimeout(() => account.kill("SIGKILL"), 7000);
    try {
      const { code, reason } = await exited;
      if (code !== 0 || reason !== null) throw refuse();
    } finally { clearTimeout(kill); }
  }
}

export async function submitDurableCodexTurn(base, pin, ordinal, input) {
  await readIsolatedCodexPlan(base, pin, codexDurablePurpose);
  const turn = Number(ordinal);
  const work = join(base, "codex-operator");
  const ready = await readAcknowledgement(join(work, "ordinary-ready.json"));
  const text = (await readAcknowledgement(input))?.text;
  if (!Number.isSafeInteger(turn) || turn < 1 || String(turn) !== ordinal ||
      ready?.planSha256 !== pin || ready.turn !== turn || !isCodexTurnText(text)) throw refuse();
  await submitDurableIntake(work, { planSha256: pin, turn, text });
  return { result: "queued", turn, receipt: join(work, turn === 1 ? "accounting.json" : "accounting-" + turn + ".json") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, base, pin, ...extra] = process.argv.slice(2);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    let result;
    if (mode === "target" && !extra.length) {
      result = codexCustodyTarget(await readIsolatedCodexPlan(base, pin, codexDurablePurpose), pin);
    } else if (mode === "start" && !extra.length) {
      await startDurableCodex(base, pin, { signal: stop.signal });
      result = { result: "restored", planSha256: pin };
    } else if (mode === "turn" && extra.length === 2) {
      result = await submitDurableCodexTurn(base, pin, ...extra);
    } else throw refuse();
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stderr.write("Durable Codex command refused or failed. Retain the private receipts.\n" +
      "Usage: node gomodel-codex-durable.mjs target|start BASE PLAN_SHA256\n" +
      "       node gomodel-codex-durable.mjs turn BASE PLAN_SHA256 TURN REQUEST_JSON\n");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
