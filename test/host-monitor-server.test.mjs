import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";

// A root is either bounded (a finite positive total; available a finite number within 0..total; free null or a finite
// number within 0..total and not below available) or the supported unbounded form for a ramfs / size=0 tmpfs (zero
// blocks): unbounded true, ramBacked true, fsType "ramfs" or "tmpfs", and no figures at all. Never a bounded 0 B.
const RAM_TYPES = new Set(["ramfs", "tmpfs"]);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
function validRoot(root) {
  if (!root || typeof root !== "object" || typeof root.path !== "string" || typeof root.ramBacked !== "boolean") return false;
  if (root.unbounded === true) {
    return root.ramBacked === true && RAM_TYPES.has(root.fsType) && root.total === null && root.free === null && root.available === null;
  }
  if (root.unbounded !== undefined && root.unbounded !== false) return false;
  if (root.ramBacked !== (root.fsType !== null) || (root.fsType !== null && !RAM_TYPES.has(root.fsType))) return false;
  if (!finite(root.total) || root.total <= 0 || !finite(root.available) || root.available < 0 || root.available > root.total) return false;
  if (root.free === null) return true;
  return finite(root.free) && root.free >= 0 && root.free <= root.total && root.available <= root.free;
}
test("the root validator accepts supported bounded and unbounded readings", () => {
  assert.ok(validRoot({ path: "/", total: 100, free: 20, available: 15, ramBacked: false, fsType: null }));
  assert.ok(validRoot({ path: "/", total: 100, free: 15, available: 15, ramBacked: false, fsType: null }), "no reserved blocks");
  assert.ok(validRoot({ path: "/", total: 100, free: null, available: 15, ramBacked: false, fsType: null }), "unknown free");
  assert.ok(validRoot({ path: "/tmp", total: 100, free: 40, available: 40, ramBacked: true, fsType: "tmpfs" }), "a bounded tmpfs");
  for (const fsType of ["ramfs", "tmpfs"]) {
    assert.ok(validRoot(JSON.parse(JSON.stringify({ path: "/tmp", unbounded: true, total: null, free: null, available: null, ramBacked: true, fsType }))), fsType + " unbounded, as sent in JSON");
  }
});
test("the root validator rejects malformed readings", () => {
  const ok = { path: "/", total: 100, free: 20, available: 15, ramBacked: false, fsType: null };
  const unbounded = { path: "/tmp", unbounded: true, total: null, free: null, available: null, ramBacked: true, fsType: "ramfs" };
  const bad = [
    { ...ok, free: 12, available: null }, { ...ok, free: false, available: "0" }, { ...ok, free: 1, available: 80 },
    { ...ok, total: 0 }, { ...ok, total: -1 }, { ...ok, total: NaN }, { ...ok, total: Infinity }, { ...ok, total: "100" },
    { ...ok, free: NaN }, { ...ok, free: -1 }, { ...ok, free: 101 }, { ...ok, free: "20" }, { ...ok, free: 10, available: 15 },
    { ...ok, available: -1 }, { ...ok, available: 101 }, { ...ok, available: Infinity }, { ...ok, available: undefined },
    { ...ok, ramBacked: true }, { ...ok, ramBacked: false, fsType: "tmpfs" }, { ...ok, fsType: "ext4", ramBacked: true }, { ...ok, ramBacked: "no" },
    { ...ok, unbounded: 1 }, { ...ok, path: 5 }, { total: 100, available: 1, free: 1 }, null, "x",
    { ...unbounded, fsType: "ext4" }, { ...unbounded, fsType: null }, { ...unbounded, ramBacked: false }, { ...unbounded, total: 0 },
    { ...unbounded, total: 100 }, { ...unbounded, free: 0 }, { ...unbounded, available: 0 }, { ...unbounded, fsType: "TMPFS" },
    { path: "/tmp", total: 0, free: 0, available: 0, ramBacked: true, fsType: "tmpfs" },
  ];
  bad.forEach((root, n) => assert.equal(validRoot(root), false, "case " + n + ": " + JSON.stringify(root)));
});

// The desk process, a fixture T3, and this host's real /proc and statfs: the response must carry the monitor
// with sources and sample times, available or not, and only for an owner session.
test("the owner Host panel read carries the monitor with source and sample time, and no per-request sampling", async () => {
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/session") {
      const paired = req.headers.cookie === "paired";
      return res.end(JSON.stringify({ authenticated: paired || req.headers.cookie === "reader", permissions: paired ? ["access:write"] : [] }));
    }
    if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: "env-A" }));
    res.end("{}");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reserve = http.createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = "http://127.0.0.1:" + port, dir = await mkdtemp(path.join(os.tmpdir(), "host-monitor-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q");
  const manifest = "docs/re/progress.json";
  const namesCsv = "docs/readable/names.csv";
  const ledger = "docs/re/strict_full_c_addresses.csv";
  await mkdir(path.join(dir, "docs", "re"), { recursive: true });
  await mkdir(path.join(dir, "docs", "readable"), { recursive: true });
  const setProgress = (merged, total = 813) => writeFile(path.join(dir, manifest),
    JSON.stringify({ merged_c_callables: merged, locked_denominator: total }));
  const setNamed = (named) => writeFile(path.join(dir, namesCsv),
    "name,kind,id,confidence\n" + Array.from({ length: named }, (_, i) => `name_${i},routine,${i},proven\n`).join(""));
  const setLedger = (rows) => writeFile(path.join(dir, ledger), "id,evidence_doc\n" + rows.join("\n") + "\n");
  const publish = () => {
    git("add", "--all", "docs");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Progress fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  await setProgress(381);
  await setNamed(469);
  await setLedger(["OVL_0086_1100,docs/re/fixture.md", "OVL_001C_00F4,docs/re/fixture.md"]);
  publish();
  await setProgress(900); // Uncommitted workspace contents must never be read.
  await setNamed(700);
  const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(port), DESK_DATA: dir, DESK_POOLRAD_REPO: dir, T3_URL: "http://127.0.0.1:" + upstream.address().port }, stdio: "ignore" });
  try {
    for (let n = 0, ready = false; n < 100 && !ready; n++) {
      try { ready = (await fetch(origin + "/desk/")).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
    }
    const read = (cookie) => fetch(origin + "/desk/api/status?panel=host", { headers: cookie ? { cookie } : {} });
    assert.equal((await read()).status, 401);
    assert.equal((await read("reader")).status, 403);
    const report = (cookie) => fetch(origin + "/desk/api/reports/poolrad-decomp", {
      headers: cookie ? { cookie } : {},
    });
    assert.equal((await fetch(origin + "/desk/reports.js")).status, 200);
    assert.equal((await report()).status, 401);
    assert.equal((await report("reader")).status, 403);
    const snapshot = await (await report("paired")).json();
    assert.equal(snapshot.environmentId, "env-A");
    assert.equal(snapshot.report.total, 813);
    assert.deepEqual(snapshot.report.panels.map(panel => panel.count), [2]);
    assert.deepEqual(snapshot.report.panels[0].groups.map(group => group.ids), [["OVL_001C_00F4"], ["OVL_0086_1100"]]);
    assert.deepEqual(await (await report("paired")).json(), snapshot);
    let first;
    for (let n = 0; n < 100; n++) {
      first = await (await read("paired")).json();
      if (first.poolradNamedPercent === 469 * 100 / 771) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    // The Desk shows naming progress (names.csv), not the merged-function figure (progress.json).
    assert.equal(first.poolradNamedPercent, 469 * 100 / 771);
    assert.equal(first.poolradNamed, 469);
    assert.equal(first.poolradTotal, 771);
    assert.equal(first.poolradReason, null);
    assert.equal(first.poolradPercent, undefined, "the old function percentage is not sent");
    assert.equal(first.poolradReadablePercent, undefined, "the old readable percentage is not sent");
    assert.equal(first.poolradRefreshedAt, null, "a failed background fetch does not invent a successful refresh time");
    await setProgress(382);
    await setNamed(470);
    publish();
    const cached = await (await read("paired")).json();
    assert.equal(cached.poolradNamedPercent, 469 * 100 / 771, "page reads retain the last good value and do not read or fetch inline");
    assert.equal(cached.poolradRefreshedAt, null);
    await setLedger(["OVL_0086_1100,docs/re/fixture.md", "OVL_0086_1100,docs/re/fixture.md"]);
    publish();
    assert.equal((await (await report("paired")).json()).report, null);
    git("update-ref", "-d", "refs/remotes/origin/main");
    const unavailable = await read("paired");
    assert.equal(unavailable.status, 200);
    assert.equal((await unavailable.json()).poolradNamedPercent, 469 * 100 / 771);
    const monitor = first.host.monitor;
    assert.ok(Number.isFinite(monitor.now));
    for (const name of ["pressure", "load", "space"]) {
      const section = monitor[name];
      assert.ok(["ok", "unavailable"].includes(section.state), name);
      if (section.state === "ok") {
        assert.equal(typeof section.source, "string", name);
        assert.ok(Number.isFinite(section.sampledAt) && section.sampledAt <= monitor.now, name);
        assert.equal(section.stale, false, name);
      } else assert.equal(typeof section.reason, "string", name);
    }
    assert.ok(["ok", "unavailable"].includes(monitor.tmpConsumers.state), "paired host status includes the cached /tmp sample");
    assert.equal(monitor.space.state, "ok");
    assert.deepEqual(monitor.space.roots.map((root) => root.path), ["/", "/tmp"]);
    assert.ok(monitor.space.roots.every(validRoot), "every root is a bounded reading or a supported unbounded RAM-backed one");
    const sampled = monitor.space.sampledAt;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = (await (await read("paired")).json()).host.monitor;
    assert.equal(second.space.sampledAt, sampled, "a request reuses the timer's reading instead of sampling again");
    assert.ok(second.now > monitor.now);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
