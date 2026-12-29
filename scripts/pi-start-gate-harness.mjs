#!/usr/bin/env node
// pi-start-gate harness (#599): N simultaneous fake Pi starts, with and
// without the gate, counting how many report ready within T3's 60 s
// new_session limit. Each fake burns CPU_S seconds of CPU before it is ready
// (a CPU-bound start like Pi's extension loading); all fakes are pinned to
// one core at nice 19 (`taskset`), so they contend like starts on a loaded
// host while the harness stays cheap. Offline; touches no Pi, T3 or settings.
//   node scripts/pi-start-gate-harness.mjs [--starts 5] [--cpu 10] [--core 7] [--slots 2]
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { starts: { type: "string", default: "5" }, cpu: { type: "string", default: "10" },
  core: { type: "string", default: "7" }, limit: { type: "string", default: "60" }, slots: { type: "string", default: "2" } } });
const starts = Number(values.starts), cpuMs = Number(values.cpu) * 1000, limitMs = Number(values.limit) * 1000;
const gate = resolve(new URL("./pi-start-gate.sh", import.meta.url).pathname);

const FAKE = `
const until = ${cpuMs};
const used = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
let x = 0;
while (used() < until) for (let i = 0; i < 1e6; i++) x += i;
if (process.env.PI_START_GATE_READY_CLAIM) try { require("node:fs").mkdirSync(process.env.PI_START_GATE_READY_CLAIM); } catch {}
process.stdout.write(JSON.stringify({ type: "ready" }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

async function round(home, gated) {
  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: starts }, (_, index) => new Promise((done) => {
    const args = ["--mode", "rpc", "--extension", "/harness/pi-t3-mcp-extension.ts"];
    const env = { PATH: process.env.PATH, HOME: home, PI_START_GATE_REAL: join(home, "pi"), PI_START_GATE_STATE: join(home, "state"),
      PI_START_GATE_DIR: join(home, "run"), PI_START_GATE_PI_ROOT: join(home, "install"), PI_START_GATE_SLOTS: values.slots,
      T3_PI_MCP_EXTENSION_PATH: "/harness/pi-t3-mcp-extension.ts" };
    const child = gated ? spawn("sh", [gate, ...args], { env, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(join(home, "pi"), args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "", settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(() => child.kill("SIGKILL"), 500);
      done({ index, ...outcome });
    };
    child.stdout.on("data", (chunk) => { if (String(chunk).includes('"ready"')) finish({ ready: true, ms: Date.now() - t0 }); });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => finish({ ready: false, ms: Date.now() - t0, exit: code, stderr: stderr.trim() }));
    const timer = setTimeout(() => finish({ ready: false, ms: Date.now() - t0, timeout: true }), limitMs);
  })));
  return results;
}

const home = await mkdtemp(join(tmpdir(), "pi-start-gate-harness-"));
try {
  await writeFile(join(home, "fake.cjs"), FAKE);
  await writeFile(join(home, "pi"), `#!/bin/sh\nexec taskset -c ${values.core} nice -n 19 "${process.execPath}" "${join(home, "fake.cjs")}" "$@"\n`);
  await chmod(join(home, "pi"), 0o700);
  await mkdir(join(home, "state"), { mode: 0o700 });
  await chmod(join(home, "state"), 0o700);
  await mkdir(join(home, "install"));
  await writeFile(join(home, "install", "current-version"), "harness\n");
  await writeFile(join(home, "state", "hook-verified"), "harness\n");
  await writeFile(join(home, "state", "t3-start-ready.js"), "// placeholder: the fake claims readiness itself\n");
  console.log(`${new Date().toISOString()} starts=${starts} cpu=${values.cpu}s each, core ${values.core}, limit ${values.limit}s, gate slots ${values.slots}`);
  for (const gated of [false, true]) {
    const results = await round(home, gated);
    const ok = results.filter((r) => r.ready && r.ms <= limitMs).length;
    console.log(`${gated ? "with gate   " : "without gate"}: ${ok}/${starts} ready within ${values.limit}s  [` +
      results.map((r) => r.ready ? `ready ${(r.ms / 1000).toFixed(1)}s` : r.timeout ? "timeout" : `exit ${r.exit} ${(r.ms / 1000).toFixed(1)}s ${r.stderr ?? ""}`).join("; ") + "]");
    await new Promise((done) => setTimeout(done, 2_000));
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
