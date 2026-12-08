import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFixtureCodexNativeEgress } from "../../lib/gomodel-egress-relay.mjs";
import { checkStoppedBase as checkBase } from "../../scripts/gomodel-codex-private-operator.mjs";
import { createQualificationPeer as createPeer } from "../../scripts/gomodel-qualification-ipc.mjs";

const target = new URL("../../scripts/gomodel-codex-native-enrollment.mjs", import.meta.url);
const port = Number(process.env.CODEX_FIXTURE_TLS_PORT);
const ca = process.env.CODEX_FIXTURE_TLS_CA;
const pidFile = process.env.CODEX_FIXTURE_NATIVE_PID_FILE;
const pacedStream = process.env.CODEX_FIXTURE_PACED_STREAM === "1";
const pullDelay = Number(process.env.CODEX_FIXTURE_UPLOAD_PULL_DELAY ?? 0);
const base = process.argv[3];
assert.ok(process.argv[1] === fileURLToPath(target) && process.argv[2] === "start" && port > 0 && ca);
const note = event => appendFileSync(join(base, "native-events.jsonl"), JSON.stringify({ event }) + "\n", { mode: 0o600 });

export { chatgptCodexOrigin, codexResponsesPath } from "../../lib/gomodel-egress-relay.mjs";
export { isCodexTurnText, runPrivateCodexOperator } from "../../scripts/gomodel-codex-private-operator.mjs";
export function createQualificationPeer(channel, ...options) {
  let delayed = 0;
  const send = channel.send.bind(channel);
  channel.send = (message, done) => {
    if (message.type !== "call" || message.op !== "responses-upload" || delayed >= 3) return send(message, done);
    delayed++;
    note("upload-pull-delayed");
    const clear = () => clearTimeout(timer);
    const timer = setTimeout(() => {
      channel.removeListener("disconnect", clear);
      if (channel.connected) { note("upload-pull-forwarded"); send(message, done); }
    }, pullDelay);
    channel.once("disconnect", clear);
    timer.unref();
  };
  return createPeer(channel, ...options);
}
export function createCodexNativeEgress(model) {
  const open = createFixtureCodexNativeEgress({ port, ca: readFileSync(ca), ...(pacedStream && { idleMs: 15_000 }) }, model);
  return async (...args) => {
    const upstream = await open(...args);
    if (pidFile && upstream.closed) void upstream.closed.then(() => note("outer-transport-closed")).catch(() => {});
    return upstream;
  };
}

export async function checkStoppedBase(path) {
  await checkBase(path);
  if (!pidFile || !existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  const { baselineSha256 } = JSON.parse(readFileSync(join(path, "plan.json")));
  const actual = createHash("sha256").update(readFileSync(join(path, "userdata/settings.json"))).digest("hex");
  assert.notEqual(actual, baselineSha256);
  assert.equal(existsSync(join(path, "codex-operator/restored.json")), false);
  note("native-exited-before-restore");
}

const loader = `
  export function resolve(specifier, context, next) {
    if (context.parentURL === ${JSON.stringify(target.href)} && (specifier === "../lib/gomodel-egress-relay.mjs" ||
        (${Boolean(pidFile)} && specifier === "./gomodel-codex-private-operator.mjs") ||
        (${Boolean(pullDelay)} && specifier === "./gomodel-qualification-ipc.mjs"))) {
      return { url: ${JSON.stringify(import.meta.url)}, shortCircuit: true };
    }
    return next(specifier, context);
  }
`;
register("data:text/javascript," + encodeURIComponent(loader), import.meta.url);
