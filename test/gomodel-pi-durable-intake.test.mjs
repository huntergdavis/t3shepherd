import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { processIdentity } from "../lib/gomodel-stage-supervision.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/gomodel-pi-operator.mjs", import.meta.url));
const intake = new URL("../scripts/gomodel-pi-durable-intake.mjs", import.meta.url);
const put = (path, record) => writeFile(path, JSON.stringify(record), { mode: 0o600 });

test("durable turn needs a live owning supervisor acknowledgment and leaves no request text after crash", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-durable-intake-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, "run");
  await mkdir(work, { mode: 0o700 });
  const identity = async path => {
    const info = await stat(path);
    return info.dev + ":" + info.ino;
  };
  const planSha256 = "a".repeat(64);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { serveDurableIntake } from ${JSON.stringify(intake.href)};
    let admitted = false;
    await serveDurableIntake(process.argv[1], ({planSha256, turn, text}, connected) => {
      if (admitted || planSha256 !== "a".repeat(64) || turn !== 1 || text !== "inert" || !connected()) return false;
      admitted = true;
      return true;
    });
    process.stdout.write("ready\\n");
  `, work], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  await Promise.race([
    once(child.stdout, "data"),
    exited.then(() => assert.fail("inert supervisor exited before listening")),
  ]);
  const claim = { version: 1, host: hostname(), uid: process.getuid(), custody: await identity(root),
    run: await identity(work), planSha256, baselineSha256: "b".repeat(64), durableEnrollment: true,
    supervisor: await processIdentity(child.pid) };
  const ready = join(work, "ordinary-ready.json");
  await put(join(work, "claimed.json"), claim);
  await put(ready, { planSha256, turn: 1 });
  const input = join(root, "input.json");
  await put(input, { text: "inert" });
  const submit = () => exec(process.execPath, [script, "turn", root, input], { timeout: 30_000 });
  assert.equal(JSON.parse((await submit()).stdout).result, "queued");
  await assert.rejects(submit(), /durable intake unavailable/);
  assert.ok(!(await readdir(work)).some(name => name.startsWith("turn-")));

  await put(ready, { planSha256, turn: 2 });
  child.kill("SIGKILL");
  await exited;
  await assert.rejects(submit(), error => error.code === 1 && error.stdout === "" &&
    error.stderr.includes("durable supervisor unavailable"));
  assert.ok(!(await readdir(work)).some(name => name.startsWith("turn-")));
});
