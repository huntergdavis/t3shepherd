import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { appendFile, link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createT3MemoryMonitor, systemMainPid, t3MemoryPolicy } from "../lib/t3-memory-monitor.mjs";

const GiB = 1024 ** 3;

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

function processFixture({ memory, uptime = 1000, startTicks = 100,
  taskChildren = { 123: "11 12" }, pid = () => 123 }) {
  return {
    readMainPid: async () => pid(),
    readDirectory: async path => {
      assert.equal(path, `/proc/${pid()}/task`);
      return Object.keys(taskChildren);
    },
    readText: async path => {
      if (path.endsWith("/status")) {
        const value = memory();
        return `Name:\tfixture\nVmRSS:\t${Math.round(value.rssBytes / 1024)} kB\nVmSwap:\t${Math.round(value.swapBytes / 1024)} kB\n`;
      }
      if (path.endsWith("/stat")) return procStat(startTicks);
      if (path === "/proc/uptime") return `${uptime} 0\n`;
      const task = /\/task\/(\d+)\/children$/.exec(path)?.[1];
      if (task && Object.hasOwn(taskChildren, task)) return taskChildren[task] + "\n";
      throw new Error("unexpected path");
    },
  };
}

function journal(path) {
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function setup(t, name, { rssBytes = 0, swapBytes = 0, pid = 123, send, policy, storage } = {}) {
  const f = fixture(t, name), messages = [];
  let now = 1_800_000_000_000, currentPid = pid, memory = { rssBytes, swapBytes };
  const options = {
    env: f.env, now: () => now, policy, storage,
    ...processFixture({ memory: () => memory, pid: () => currentPid }),
    send: send ?? (async input => { messages.push(input.message); return true; }), log() {},
  };
  const monitor = await createT3MemoryMonitor(options);
  return {
    ...f, options, monitor, messages,
    now: () => now, advance(ms = 60_000) { now += ms; },
    setMemory(rss, swap = 0) { memory = { rssBytes: rss, swapBytes: swap }; },
    setPid(value) { currentPid = value; },
  };
}

async function sample(run, { idle = true, advance = true } = {}) {
  assert.equal(await run.monitor.sample(), true);
  if (idle) await run.monitor.idle();
  if (advance) run.advance();
}

async function samples(run, count, options) {
  for (let i = 0; i < count; i++) await sample(run, options);
}

test("#576 uses strict combined 7 GiB alert and strict 6 GiB re-arm boundaries", async t => {
  const run = await setup(t, "boundaries", { rssBytes: 7 * GiB, swapBytes: 0 });
  await samples(run, 3);
  assert.equal(run.messages.length, 0, "exactly 7 GiB does not alert");

  run.setMemory(7 * GiB + 1024);
  await samples(run, 3);
  assert.equal(run.messages.length, 1);
  assert.match(run.messages[0], /RSS \+ swap/);

  run.setMemory(6 * GiB);
  await sample(run);
  run.setMemory(7 * GiB + 1024);
  await samples(run, 3);
  assert.equal(run.messages.length, 1, "exactly 6 GiB does not re-arm");

  run.setMemory(6 * GiB - 1024);
  await sample(run);
  run.setMemory(7 * GiB + 1024);
  await samples(run, 3);
  assert.equal(run.messages.length, 2, "strictly below 6 GiB re-arms");
});

test("#576 swap alone can carry combined memory over the emergency threshold", async t => {
  const run = await setup(t, "swap", { rssBytes: 2 * GiB, swapBytes: 5 * GiB + 1024 });
  await samples(run, 3);
  assert.equal(run.messages.length, 1);
  assert.match(run.messages[0], /RSS 2\.00 GiB, swap 5\.00 GiB/);
  const first = journal(run.monitor.historyPath).find(line => line.type === "sample");
  assert.equal(first.rssBytes, 2 * GiB);
  assert.equal(first.swapBytes, 5 * GiB + 1024);
});

test("#576 gaps break the streak but do not re-arm a delivered cycle at 6.99 GiB", async t => {
  const run = await setup(t, "gaps", { rssBytes: 7.1 * GiB, swapBytes: 0 });
  await samples(run, 2);
  run.advance(60_000);
  await samples(run, 2);
  assert.equal(run.messages.length, 0, "no high streak spans a missed minute");
  await sample(run);
  assert.equal(run.messages.length, 1);

  for (let cycle = 0; cycle < 5; cycle++) {
    run.setMemory(6.99 * GiB);
    await sample(run);
    run.setMemory(7.1 * GiB);
    await samples(run, 3);
  }
  assert.equal(run.messages.length, 1, "6.99 GiB never re-arms the delivered cycle");
});

test("#576 new PID re-arms and restart replays successful delivery", async t => {
  const run = await setup(t, "restart", { rssBytes: 7.1 * GiB });
  await samples(run, 3);
  assert.equal(run.messages.length, 1);
  run.monitor = await createT3MemoryMonitor(run.options);
  await sample(run);
  assert.equal(run.messages.length, 1, "restart preserves successful delivery");

  run.setPid(456);
  await samples(run, 3);
  assert.equal(run.messages.length, 2, "new MainPID re-arms");
});

test("#576 failed delivery appends a result and retries without blocking samples", async t => {
  let sends = 0;
  const run = await setup(t, "failed", { rssBytes: 7.1 * GiB, send: async () => ++sends > 1 });
  await samples(run, 3);
  assert.equal(sends, 1);
  await sample(run);
  assert.equal(sends, 2);
  const results = journal(run.monitor.historyPath).filter(line => line.type === "delivery");
  assert.deepEqual(results.map(line => line.delivered), [false, true]);
});

test("#576 successful send stays memory-latched when its result append fails once", async t => {
  const f = fixture(t, "result-persist-failure");
  let now = 1_800_000_000_000, sends = 0, rejectResult = true;
  const logs = [];
  const storage = {
    link, mkdir, readFile, rename, unlink, writeFile,
    appendFile: async (path, data, options) => {
      if (JSON.parse(data).type === "delivery" && rejectResult) {
        rejectResult = false;
        throw Object.assign(new Error("synthetic result append failure"), { code: "EIO" });
      }
      return appendFile(path, data, options);
    },
  };
  const monitor = await createT3MemoryMonitor({ env: f.env, now: () => now, storage,
    ...processFixture({ memory: () => ({ rssBytes: 7.1 * GiB, swapBytes: 0 }) }),
    send: async () => { sends++; return true; }, log: line => logs.push(line) });
  for (let i = 0; i < 3; i++) { assert.equal(await monitor.sample(), true); await monitor.idle(); now += 60_000; }
  assert.equal(sends, 1);
  assert.deepEqual(logs, ["T3 memory monitor: delivery succeeded but result persistence failed."]);
  assert.equal(await monitor.sample(), true);
  await monitor.idle();
  assert.equal(sends, 1, "a recovered sample append does not resend the same in-memory rise");
});

test("#576 slow delivery is single-flight and a result crossing re-arm cannot latch the new cycle", async t => {
  const first = Promise.withResolvers();
  let sends = 0;
  const run = await setup(t, "slow", { rssBytes: 7.1 * GiB,
    send: async () => { sends++; if (sends === 1) await first.promise; return true; } });
  await samples(run, 3, { idle: false });
  assert.equal(sends, 1);
  await samples(run, 2, { idle: false });
  assert.equal(sends, 1, "one delivery remains in flight while samples append");

  run.setMemory(5.9 * GiB);
  await sample(run, { idle: false });
  first.resolve();
  await run.monitor.idle();
  run.setMemory(7.1 * GiB);
  await samples(run, 3);
  assert.equal(sends, 2, "success from the old cycle does not latch after confirmed re-arm");
});

test("#576 journal appends per event and compacts only at startup and daily", async t => {
  const calls = { append: 0, write: 0, rename: 0 };
  const storage = {
    mkdir, readFile,
    appendFile: async (...args) => { calls.append++; return appendFile(...args); },
    writeFile: async (...args) => { calls.write++; return writeFile(...args); },
    rename: async (...args) => { calls.rename++; return rename(...args); },
  };
  const policy = { ...t3MemoryPolicy, compactionEveryMs: 120_000 };
  const run = await setup(t, "append", { rssBytes: 1 * GiB, storage, policy });
  assert.deepEqual(calls, { append: 0, write: 1, rename: 1 }, "startup performs one compaction");
  await sample(run);
  await sample(run);
  assert.deepEqual(calls, { append: 2, write: 1, rename: 1 }, "ordinary samples append only");
  await sample(run);
  assert.deepEqual(calls, { append: 3, write: 2, rename: 2 }, "scheduled compaction rewrites once");
});

test("#576 startup compaction enforces retention/size and ignores incomplete tail", async t => {
  const f = fixture(t, "compact"), path = join(f.directory, "t3-memory-history.ndjson");
  const now = 1_800_000_000_000;
  const rows = [
    { type: "sample", at: new Date(now - 1000).toISOString(), pid: 1,
      rssBytes: 1, swapBytes: 0, uptimeSeconds: 1, directChildren: 0 },
    ...Array.from({ length: 5 }, (_, index) => ({ type: "sample", at: new Date(now - 50 + index).toISOString(),
      pid: 1, rssBytes: index + 1, swapBytes: 0, uptimeSeconds: 1, directChildren: 0 })),
  ];
  appendFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join("") + '{"type":"sample"');
  const policy = { ...t3MemoryPolicy, retentionMs: 100, maximumBytes: 300 };
  const monitor = await createT3MemoryMonitor({ env: f.env, now: () => now, policy,
    ...processFixture({ memory: () => ({ rssBytes: 1, swapBytes: 0 }), pid: () => 1 }),
    send: async () => true, log() {} });
  const compacted = readFileSync(path, "utf8");
  assert.doesNotMatch(compacted, /\{"type":"sample"$/);
  assert.ok(statSync(path).size <= policy.maximumBytes);
  assert.ok(journal(path).every(line => now - Date.parse(line.at) <= policy.retentionMs));
  await monitor.idle();
});

test("#576 compacted orphan delivery result still replays the successful latch", async t => {
  const f = fixture(t, "orphan-result"), path = join(f.directory, "t3-memory-history.ndjson");
  let now = 1_800_000_000_000, sends = 0;
  const lines = [
    { type: "delivery", at: new Date(now - 90).toISOString(), alertId: "a1", pid: 123,
      delivered: true, latched: true },
    { type: "sample", at: new Date(now - 60).toISOString(), pid: 123,
      rssBytes: 7.1 * GiB, swapBytes: 0, uptimeSeconds: 1, directChildren: 0 },
  ];
  appendFileSync(path, lines.map(line => JSON.stringify(line) + "\n").join(""));
  const monitor = await createT3MemoryMonitor({ env: f.env, now: () => now,
    ...processFixture({ memory: () => ({ rssBytes: 7.1 * GiB, swapBytes: 0 }), pid: () => 123 }),
    send: async () => { sends++; return true; }, log() {} });
  now += 60_000;
  assert.equal(await monitor.sample(), true);
  await monitor.idle();
  assert.equal(sends, 0);
});

test("#576 corrupt completed rows quarantine once, preserve bytes, and restart cleanly", async t => {
  const f = fixture(t, "corrupt-recovery"), path = join(f.directory, "t3-memory-history.ndjson");
  const original = '{"type":"sample","at":"2027-01-15T08:00:00.000Z"}\nnot-json\n';
  writeFileSync(path, original);
  const logs = [];
  const options = { env: f.env, now: () => 1_800_000_000_000,
    ...processFixture({ memory: () => ({ rssBytes: 1, swapBytes: 0 }) }),
    send: async () => true, log: line => logs.push(line) };
  let monitor = await createT3MemoryMonitor(options);
  assert.equal(monitor.configured, true);
  assert.equal(readFileSync(monitor.quarantinePath, "utf8"), original);
  assert.equal(readFileSync(path, "utf8"), "");
  assert.deepEqual(logs, ["T3 memory monitor: private state quarantined; monitoring restarted."]);
  await monitor.sample();
  await monitor.idle();
  const backup = readFileSync(monitor.quarantinePath, "utf8");

  monitor = await createT3MemoryMonitor(options);
  assert.equal(monitor.configured, true);
  assert.equal(readFileSync(monitor.quarantinePath, "utf8"), backup, "restart never replaces the backup");
  assert.equal(logs.length, 1, "recovery is logged only once");
});

test("#576 torn final append keeps good rows without quarantine", async t => {
  const f = fixture(t, "torn-tail"), path = join(f.directory, "t3-memory-history.ndjson");
  const good = { type: "sample", at: "2027-01-15T08:00:00.000Z", pid: 123,
    rssBytes: 1, swapBytes: 0, uptimeSeconds: 1, directChildren: 0 };
  writeFileSync(path, JSON.stringify(good) + "\n" + '{"type":"delivery"');
  const logs = [];
  const monitor = await createT3MemoryMonitor({ env: f.env, now: () => Date.parse(good.at),
    ...processFixture({ memory: () => ({ rssBytes: 1, swapBytes: 0 }) }),
    send: async () => true, log: line => logs.push(line) });
  assert.equal(monitor.configured, true);
  assert.deepEqual(journal(path), [good]);
  assert.deepEqual(logs, []);
  assert.throws(() => readFileSync(monitor.quarantinePath, "utf8"), error => error.code === "ENOENT");
});

test("#576 unreadable journal recovers, while unsafe quarantine or initialization disables", async t => {
  const denied = Object.assign(new Error("synthetic private-state failure"), { code: "EACCES" });
  for (const failure of ["none", "existing-backup", "link", "unlink", "write", "rename"]) {
    const f = fixture(t, "recovery-" + failure), original = "private-original-bytes\n";
    const path = join(f.directory, "t3-memory-history.ndjson"), backup = path + ".quarantine";
    writeFileSync(path, original);
    if (failure === "existing-backup") writeFileSync(backup, "older-backup\n");
    const logs = [];
    const storage = {
      mkdir,
      readFile: async () => { throw denied; },
      appendFile,
      link: failure === "link" ? async () => { throw denied; } : link,
      unlink: failure === "unlink" ? async () => { throw denied; } : unlink,
      writeFile: failure === "write" ? async () => { throw denied; } : writeFile,
      rename: failure === "rename" ? async () => { throw denied; } : rename,
    };
    const monitor = await createT3MemoryMonitor({ env: f.env, storage,
      ...processFixture({ memory: () => ({ rssBytes: 1, swapBytes: 0 }) }),
      send: async () => true, log: line => logs.push(line) });
    if (failure === "none") {
      assert.equal(monitor.configured, true);
      assert.equal(readFileSync(backup, "utf8"), original);
      assert.equal(readFileSync(path, "utf8"), "");
      assert.deepEqual(logs, ["T3 memory monitor: private state quarantined; monitoring restarted."]);
    } else {
      assert.equal(monitor.configured, false);
      assert.equal(await monitor.sample(), false);
      assert.deepEqual(logs, ["T3 memory monitor: private state unavailable; monitoring disabled."]);
      const preserved = failure === "existing-backup" || failure === "link" ? path : backup;
      assert.equal(readFileSync(preserved, "utf8"), failure === "existing-backup" ? original : original);
      if (failure === "existing-backup") assert.equal(readFileSync(backup, "utf8"), "older-backup\n");
    }
  }
});

test("#576 delayed delivery append rechecks re-arm and replay matches runtime", async t => {
  const f = fixture(t, "delayed-result"), release = Promise.withResolvers();
  let now = 1_800_000_000_000, memory = { rssBytes: 7.1 * GiB, swapBytes: 0 }, sends = 0;
  const storage = {
    mkdir, readFile, rename, writeFile,
    appendFile: async (path, data, options) => {
      if (JSON.parse(data).type === "delivery") await release.promise;
      return appendFile(path, data, options);
    },
  };
  const options = { env: f.env, now: () => now, storage,
    ...processFixture({ memory: () => memory }), send: async () => { sends++; return true; }, log() {} };
  let monitor = await createT3MemoryMonitor(options);
  for (let i = 0; i < 3; i++) { assert.equal(await monitor.sample(), true); now += 60_000; }
  memory = { rssBytes: 5.9 * GiB, swapBytes: 0 };
  const lowSample = monitor.sample();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  assert.equal(await lowSample, true);
  await monitor.idle();

  monitor = await createT3MemoryMonitor(options);
  memory = { rssBytes: 7.1 * GiB, swapBytes: 0 };
  now += 60_000;
  for (let i = 0; i < 3; i++) { assert.equal(await monitor.sample(), true); await monitor.idle(); now += 60_000; }
  assert.equal(sends, 2, "runtime and replay both leave the new cycle unlatched");
  const results = journal(monitor.historyPath).filter(line => line.type === "delivery");
  assert.deepEqual(results.map(line => line.latched), [true, true],
    "journal ordering lets the intervening low sample clear the earlier provisional latch");
});

test("#576 MainPID wrapper preserves only narrow user-bus locators", async () => {
  let call;
  const pid = await systemMainPid("t3shepard-t3.service", {
    parentEnv: { HOME: "/synthetic/home", XDG_RUNTIME_DIR: "/run/user/123",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/123/bus", SECRET_TOKEN: "must-not-pass" },
    run(file, args, options, callback) { call = { file, args, options }; callback(null, "4321\n"); },
  });
  assert.equal(pid, 4321);
  assert.equal(call.file, "/usr/bin/systemctl");
  assert.deepEqual(call.options.env, { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/synthetic/home",
    XDG_RUNTIME_DIR: "/run/user/123", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/123/bus" });
});

test("#576 direct child count covers all tasks and unavailable samples stay isolated", async t => {
  const run = await setup(t, "children", { rssBytes: 1 * GiB });
  run.options = { ...run.options,
    ...processFixture({ memory: () => ({ rssBytes: 1 * GiB, swapBytes: 0 }),
      taskChildren: { 123: "11 12", 124: "12 13", 125: "" } }) };
  run.monitor = await createT3MemoryMonitor(run.options);
  await sample(run);
  assert.equal(journal(run.monitor.historyPath).at(-1).directChildren, 3);

  run.advance();
  const release = Promise.withResolvers();
  const unavailable = await createT3MemoryMonitor({ ...run.options,
    readMainPid: async () => { await release.promise; return null; } });
  const pending = unavailable.sample();
  assert.equal(await unavailable.sample(), false);
  release.resolve();
  assert.equal(await pending, false);
});
