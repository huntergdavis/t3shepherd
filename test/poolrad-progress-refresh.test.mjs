import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPoolradProgress, parseProgress, parseReadableProgress, READABLE_DENOMINATOR } from "../lib/poolrad-progress.mjs";
import { compactDeskStatus, compactDeskView, compactProviderUsage, poolradStatusTooltip, poolradTooltip } from "../public/compact-provider-usage.js";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const progress = (merged, total = 813) => JSON.stringify({ merged_c_callables: merged, locked_denominator: total });
const readable = (count, total = 771) => JSON.stringify({ readable_c_callables: count, locked_denominator: total });
const commitAll = (source, message) => {
  git(source, "add", "--all", "docs/re");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
  git(source, "push", "-q", "origin", "main");
};

async function fixture(name, { withReadable = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), `poolrad-progress-${name}-`));
  const remote = path.join(root, "remote.git"), source = path.join(root, "source"), checkout = path.join(root, "checkout");
  await mkdir(root, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  await mkdir(path.join(source, "docs/re"), { recursive: true });
  await writeFile(path.join(source, "docs/re/progress.json"), progress(381));
  if (withReadable) await writeFile(path.join(source, "docs/re/readable_progress.json"), readable(381));
  git(source, "add", "--all", "docs/re");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "first");
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "-q", "-u", "origin", "main");
  execFileSync("git", ["clone", "-q", "--branch", "main", remote, checkout]);
  return { remote, source, checkout };
}

// Remove an owned fixture. Retries ENOTEMPTY/EBUSY races with a killed git child still
// releasing files; persistent failures are thrown, not swallowed.
const removeFixture = root => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });

async function waitFor(predicate, message) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

test("background refresh observes remote main without changing the checkout", async t => {
  const f = await fixture("moves");
  let reader;
  // node:test runs after-hooks in registration order: stop the reader before removing its checkout.
  t.after(async () => { reader?.stop(); await removeFixture(path.dirname(f.remote)); });
  const before = git(f.checkout, "rev-parse", "HEAD");
  git(f.source, "tag", "not-for-desk");
  git(f.source, "branch", "not-main");
  git(f.source, "push", "-q", "origin", "refs/tags/not-for-desk", "refs/heads/not-main");
  reader = createPoolradProgress({ repo: f.checkout, refreshMs: 40, timeoutMs: 1000 });
  reader.start();
  await waitFor(() => reader.snapshot().readablePercent === 381 * 100 / 771, "initial refresh did not settle");

  await writeFile(path.join(f.source, "docs/re/readable_progress.json"), readable(415));
  commitAll(f.source, "second");
  await waitFor(() => reader.snapshot().readablePercent === 415 * 100 / 771, "remote movement was not displayed");
  assert.equal(reader.snapshot().readable, 415);
  assert.equal(reader.snapshot().total, 771);
  assert.equal(git(f.checkout, "rev-parse", "HEAD"), before);
  assert.equal(git(f.checkout, "status", "--porcelain"), "");
  assert.throws(() => git(f.checkout, "rev-parse", "refs/tags/not-for-desk"));
  assert.throws(() => git(f.checkout, "rev-parse", "refs/remotes/origin/not-main"));
  assert.ok(Number.isFinite(reader.snapshot().refreshedAt));
});

test("timeout and fetch failure are bounded, single-flight, and retain the last good value", async t => {
  const f = await fixture("failure");
  t.after(() => removeFixture(path.dirname(f.remote)));
  let now = 1_000;
  const reader = createPoolradProgress({ repo: f.checkout, refreshMs: 60_000, timeoutMs: 2000, now: () => now });
  assert.equal(await reader.refresh(), true);
  const good = reader.snapshot();
  git(f.checkout, "remote", "set-url", "origin", path.join(path.dirname(f.remote), "missing.git"));
  now = 2_000;
  assert.equal(await reader.refresh(), false);
  assert.deepEqual(reader.snapshot(), good);

  const bin = path.join(path.dirname(f.remote), "bin");
  const pidFile = path.join(path.dirname(f.remote), "git.pid");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\ntrap '' TERM\nsleep 10\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ":" + oldPath;
  try {
    const hanging = createPoolradProgress({ repo: f.checkout, refreshMs: 60_000, timeoutMs: 10_000 });
    const first = hanging.refresh(), second = hanging.refresh();
    assert.strictEqual(first, second);
    await waitFor(() => { try { return execFileSync("test", ["-s", pidFile]).length === 0; } catch { return false; } }, "hanging git did not start");
    const pid = Number(await readFile(pidFile, "utf8"));
    hanging.stop();
    assert.equal(await first, false);
    assert.deepEqual(hanging.snapshot(), { readablePercent: null, readable: null, total: null, reason: null, refreshedAt: null },
      "cancelled work must not publish later");
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch (error) { return error?.code === "ESRCH"; } },
      "stop must leave no git process");
  } finally { process.env.PATH = oldPath; }
});

test("manifest parser accepts bounded integer totals and preserves strict validation", () => {
  for (const valid of [
    progress(415, 813),
    progress(415, 769),
    progress(0, 1),
    progress(10_000, 10_000),
  ]) assert.deepEqual(parseProgress(valid), JSON.parse(valid), valid);

  for (const invalid of [
    progress(0, 0),
    progress(0, -1),
    progress(0, 10_001),
    progress(382.5, 813),
    progress(814, 813),
    progress(-1, 769),
    '{"merged_c_callables":382,"locked_denominator":813,"unrelated":true}',
    '{"merged_c_callables":0,"merged_c_callables":382,"locked_denominator":813}',
    String.raw`{"merged_c_callables":0,"merged_c_callabl\u0065s":382,"locked_denominator":813}`,
    '{"merged_c_callables":382,"locked_denominator":815,"locked_denominator":813}',
    "not-json",
  ]) assert.equal(parseProgress(invalid), null, invalid);
  assert.equal(parseProgress(String.raw`{"locked_denominator":769,"merged_c_callabl\u0065s":415}`).merged_c_callables, 415);
});

test("freshness is unknown without a timestamp and stale only after one hour", () => {
  const refreshedAt = Date.parse("2026-12-23T03:00:00Z");
  assert.match(poolradTooltip(null, refreshedAt), /unknown/i);
  assert.match(poolradTooltip(undefined, refreshedAt), /unknown/i);
  assert.equal(poolradTooltip(refreshedAt, refreshedAt + 60 * 60_000), "");
  assert.match(poolradTooltip(refreshedAt, refreshedAt + 60 * 60_000 + 1), /stale.*2026-12-23T03:00:00.000Z/i);
});

test("readable manifest parser: exactly two integer members, denominator pinned to 771", () => {
  assert.equal(READABLE_DENOMINATOR, 771);
  for (const valid of [readable(469), readable(0), readable(771), '{ "locked_denominator" : 771 , "readable_c_callables" : 1 }'])
    assert.deepEqual(parseReadableProgress(valid), JSON.parse(valid), valid);
  for (const invalid of [
    readable(772), readable(-1), readable(469.5), readable(469, 770), readable(469, 813), readable("469"),
    '{"readable_c_callables":469}', '{"locked_denominator":771}', '{"readable_c_callables":469,"locked_denominator":771,"extra":1}',
    '{"merged_c_callables":469,"locked_denominator":771}',
    '{"readable_c_callables":1,"readable_c_callables":469,"locked_denominator":771}',
    String.raw`{"readable_c_callables":1,"readable_c_callabl\u0065s":469,"locked_denominator":771}`,
    "[469,771]", "null", "not-json", progress(469, 771),
    // Review B3: the raw tokens must be plain integers; JS rounding must not make them valid.
    '{"readable_c_callables":771.0000000000000001,"locked_denominator":771}',
    '{"readable_c_callables":-1e-999,"locked_denominator":771}',
    '{"readable_c_callables":469,"locked_denominator":771.0000000000000001}',
    '{"readable_c_callables":4.69e2,"locked_denominator":771}',
    '{"readable_c_callables":469.0,"locked_denominator":771}',
    '{"readable_c_callables":-0,"locked_denominator":771}',
    '{"readable_c_callables":0469,"locked_denominator":771}',
  ]) assert.equal(parseReadableProgress(invalid), null, invalid);
  // Digits inside a string member name do not count as number tokens.
  assert.equal(parseReadableProgress(String.raw`{"readable_c_callabl\u0065s":469,"locked_denominator":771}`).readable_c_callables, 469);
});

test("without readable_progress.json on main the Desk shows a dash, never the progress.json percentage", async t => {
  const f = await fixture("no-readable", { withReadable: false });
  t.after(() => removeFixture(path.dirname(f.remote)));
  let now = 5_000;
  const reader = createPoolradProgress({ repo: f.checkout, refreshMs: 60_000, timeoutMs: 2000, now: () => now });
  assert.equal(await reader.refresh(), false);
  const missing = reader.snapshot();
  assert.deepEqual(missing, { readablePercent: null, readable: null, total: null, reason: "missing", refreshedAt: 5_000 });
  const providers = compactProviderUsage(null, null, null);
  assert.equal(compactDeskStatus(null, null, null, missing.readablePercent), providers + " | Poolrad —", "progress.json (46.9%) is not shown");
  assert.match(poolradStatusTooltip(missing, now), /readable_progress\.json is not on main yet/);
  // The file arrives: the readable figure replaces the dash.
  await writeFile(path.join(f.source, "docs/re/readable_progress.json"), readable(469));
  commitAll(f.source, "readable");
  now = 6_000;
  assert.equal(await reader.refresh(), true);
  assert.deepEqual(reader.snapshot(), { readablePercent: 469 * 100 / 771, readable: 469, total: 771, reason: null, refreshedAt: 6_000 });
  assert.equal(compactDeskStatus(null, null, null, reader.snapshot().readablePercent), providers + " | Poolrad 60.8% readable");
  // An invalid file (here, N greater than the total) is a dash again, not the last figure.
  await writeFile(path.join(f.source, "docs/re/readable_progress.json"), readable(800));
  commitAll(f.source, "invalid");
  now = 7_000;
  assert.equal(await reader.refresh(), false);
  assert.deepEqual(reader.snapshot(), { readablePercent: null, readable: null, total: null, reason: "invalid", refreshedAt: 7_000 });
  assert.match(poolradStatusTooltip(reader.snapshot(), now), /not the expected \{readable_c_callables, locked_denominator: 771\}/);
  // The function report keeps reading progress.json, untouched.
  assert.deepEqual(parseProgress(git(f.checkout, "show", "refs/remotes/origin/main:docs/re/progress.json")), { merged_c_callables: 381, locked_denominator: 813 });
});

test("tooltip: N of 771 functions in readable C, plus the unchanged freshness note", () => {
  const refreshedAt = Date.parse("2026-12-26T20:00:00Z");
  const value = { readable: 469, total: 771, reason: null, refreshedAt };
  assert.equal(poolradStatusTooltip(value, refreshedAt + 60_000), "469 of 771 functions in readable C");
  assert.equal(poolradStatusTooltip(value, refreshedAt + 60 * 60_000 + 1),
    "469 of 771 functions in readable C\nPoolrad progress is stale; last successful refresh 2026-12-26T20:00:00.000Z");
  assert.equal(poolradStatusTooltip({ readable: 469, total: 771 }, refreshedAt), "469 of 771 functions in readable C\nPoolrad progress freshness unknown.");
  assert.match(poolradStatusTooltip({}, refreshedAt), /has not been read yet/);
});

test("review B1: an oversized manifest on main is a dash with an 'invalid' reason, not the last figure", async t => {
  const f = await fixture("oversize");
  t.after(() => removeFixture(path.dirname(f.remote)));
  let now = 1_000;
  const reader = createPoolradProgress({ repo: f.checkout, refreshMs: 60_000, timeoutMs: 5000, now: () => now });
  await writeFile(path.join(f.source, "docs/re/readable_progress.json"), readable(469));
  commitAll(f.source, "good");
  assert.equal(await reader.refresh(), true);
  assert.equal(reader.snapshot().readablePercent, 469 * 100 / 771);
  await writeFile(path.join(f.source, "docs/re/readable_progress.json"), "x".repeat(4097));
  commitAll(f.source, "oversized");
  now = 2_000;
  assert.equal(await reader.refresh(), false);
  assert.deepEqual(reader.snapshot(), { readablePercent: null, readable: null, total: null, reason: "invalid", refreshedAt: 2_000 });
});

test("Desk wiring: top-bar text and title for old-only, good and invalid payloads", () => {
  const providers = compactProviderUsage(null, null, null);
  const now = Date.parse("2026-12-26T20:30:00Z"), refreshedAt = Date.parse("2026-12-26T20:00:00Z");
  // A payload with only the old merged-function field (an old server) shows a dash, never 100.0%.
  assert.deepEqual(compactDeskView(null, null, null, { poolradPercent: 100, poolradRefreshedAt: refreshedAt }, now),
    { text: providers + " | Poolrad —", title: "Poolrad readable-C progress has not been read yet." });
  assert.deepEqual(compactDeskView(null, null, null, { poolradReadablePercent: 469 * 100 / 771, poolradReadable: 469, poolradTotal: 771,
    poolradReason: null, poolradRefreshedAt: refreshedAt }, now), { text: providers + " | Poolrad 60.8% readable", title: "469 of 771 functions in readable C" });
  const invalid = compactDeskView(null, null, null, { poolradReadablePercent: null, poolradReadable: null, poolradTotal: null,
    poolradReason: "invalid", poolradRefreshedAt: refreshedAt }, now);
  assert.equal(invalid.text, providers + " | Poolrad —");
  assert.match(invalid.title, /not the expected/);
  assert.match(compactDeskView(null, null, null, { poolradReason: "missing", poolradRefreshedAt: refreshedAt }, now).title, /not on main yet/);
  assert.deepEqual(compactDeskView(null, null, null, undefined, now).text, providers + " | Poolrad —");
});
