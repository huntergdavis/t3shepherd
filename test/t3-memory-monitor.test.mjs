import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createT3MemoryMonitor, t3MemoryPolicy } from "../lib/t3-memory-monitor.mjs";

function fixture(t, name) {
  const directory = mkdtempSync(join(tmpdir(), "t3-memory-" + name + "-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    env: {
      PROVIDER_PACING_ALARM_STATE: join(directory, "provider-state.json"),
      PROVIDER_PACING_ALARM_THREAD: "vp-thread",
      PROVIDER_PACING_T3_CLI: "/synthetic/t3",
      PROVIDER_PACING_T3_HOME: "/synthetic/home",
      T3_MEMORY_MONITOR_CLK_TCK: "100",
    },
  };
}

function procStat(startTicks) {
  return `123 (fixture process) S ${Array(18).fill("0").join(" ")} ${startTicks} 0 0\n`;
}

function processFixture({ rssBytes, uptime = 1000, startTicks = 100, children = "11 12", pid = 123 }) {
  return {
    pid,
    readMainPid: async () => pid,
    readText: async path => {
      if (path.endsWith("/status")) return `Name:\tfixture\nVmRSS:\t${rssBytes / 1024} kB\n`;
      if (path.endsWith("/stat")) return procStat(startTicks);
      if (path === "/proc/uptime") return `${uptime} 0\n`;
      if (path.endsWith("/children")) return children + "\n";
      throw new Error("unexpected path");
    },
  };
}

const high = t3MemoryPolicy.thresholdBytes + 1024;
const low = t3MemoryPolicy.thresholdBytes;

async function make(t, name, process, options = {}) {
  const f = fixture(t, name), messages = [];
  let now = 1_800_000_000_000;
  const monitor = await createT3MemoryMonitor({
    env: f.env, now: () => now, ...process, ...options,
    send: async input => { messages.push(input.message); return true; }, log() {},
  });
  return { ...f, monitor, messages, advance(ms = 60_000) { now += ms; }, now: () => now };
}

async function take(run, count, step = 60_000) {
  for (let i = 0; i < count; i++) {
    assert.equal(await run.monitor.sample(), true);
    if (i + 1 < count) run.advance(step);
  }
}

test("#576 alerts only after three consecutive one-minute samples strictly above 7 GiB", async t => {
  const run = await make(t, "threshold", processFixture({ rssBytes: high }));
  await take(run, 2);
  assert.equal(run.messages.length, 0);
  run.advance();
  await take(run, 1);
  assert.equal(run.messages.length, 1);
  assert.match(run.messages[0], /strictly above 7 GiB for 3 consecutive one-minute samples/);
  assert.match(run.messages[0], /uptime 999 s, direct children 2/);

  run.advance();
  await take(run, 1);
  assert.equal(run.messages.length, 1, "one rise sends once");

  const exact = processFixture({ rssBytes: low });
  run.monitor = await createT3MemoryMonitor({ env: run.env, now: run.now, ...exact,
    send: async input => { run.messages.push(input.message); return true; }, log() {} });
  run.advance();
  await take(run, 1);
  assert.equal(run.messages.length, 1, "exactly 7 GiB clears rather than alerts");
});

test("#576 gaps and MainPID turnover reset the consecutive run and re-arm", async t => {
  const run = await make(t, "gaps", processFixture({ rssBytes: high }));
  await take(run, 2);
  run.advance(120_000);
  await take(run, 2);
  assert.equal(run.messages.length, 0, "a missed minute breaks the run");
  run.advance();
  await take(run, 1);
  assert.equal(run.messages.length, 1);

  run.advance();
  run.monitor = await createT3MemoryMonitor({ env: run.env, now: run.now,
    ...processFixture({ rssBytes: high, pid: 456 }),
    send: async input => { run.messages.push(input.message); return true; }, log() {} });
  await take(run, 2);
  assert.equal(run.messages.length, 1, "a new PID starts a new run");
  run.advance();
  await take(run, 1);
  assert.equal(run.messages.length, 2);
});

test("#576 successful alert survives restart and failed delivery retries", async t => {
  const f = fixture(t, "restart"), process = processFixture({ rssBytes: high });
  let now = 1_800_000_000_000, sends = 0;
  const options = { env: f.env, now: () => now, ...process, log() {},
    send: async () => ++sends > 1 };
  let monitor = await createT3MemoryMonitor(options);
  for (let i = 0; i < 3; i++) { await monitor.sample(); now += 60_000; }
  assert.equal(sends, 1);
  monitor = await createT3MemoryMonitor(options);
  await monitor.sample();
  assert.equal(sends, 2, "failed delivery remains pending after restart");
  now += 60_000;
  monitor = await createT3MemoryMonitor(options);
  await monitor.sample();
  assert.equal(sends, 2, "successful delivery is persisted across restart");
});

test("#576 history is private, time-bounded, size-bounded, and one row per sampled minute", async t => {
  const policy = { ...t3MemoryPolicy, retentionMs: 120_000, maximumBytes: 420 };
  const run = await make(t, "retention", processFixture({ rssBytes: low }), { policy });
  for (let i = 0; i < 8; i++) { await run.monitor.sample(); if (i < 7) run.advance(); }
  const text = readFileSync(run.monitor.historyPath, "utf8");
  const rows = text.trim().split("\n").map(line => JSON.parse(line));
  assert.ok(Buffer.byteLength(text) <= policy.maximumBytes);
  assert.ok(rows.length <= 3);
  assert.ok(rows.every(row => run.now() - Date.parse(row.sampledAt) <= policy.retentionMs));
  assert.equal(new Set(rows.map(row => row.sampledAt)).size, rows.length);
});

test("#576 unavailable or overlapping work is isolated and records no sample", async t => {
  const f = fixture(t, "failure"), release = Promise.withResolvers();
  let now = 1_800_000_000_000, logs = 0;
  const monitor = await createT3MemoryMonitor({ env: f.env, now: () => now,
    readMainPid: async () => { await release.promise; return null; },
    readText: async () => { throw new Error("must not read"); }, send: async () => true, log: () => logs++ });
  const first = monitor.sample();
  assert.equal(await monitor.sample(), false, "overlapping work is refused");
  release.resolve();
  assert.equal(await first, false);
  assert.equal(logs, 1);
});
