import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPoolradProgress, parseProgress } from "../lib/poolrad-progress.mjs";
import { poolradTooltip } from "../public/compact-provider-usage.js";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const progress = (merged, total = 813) => JSON.stringify({ merged_c_callables: merged, locked_denominator: total });

async function fixture(name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `poolrad-progress-${name}-`));
  const remote = path.join(root, "remote.git"), source = path.join(root, "source"), checkout = path.join(root, "checkout");
  await mkdir(root, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  await mkdir(path.join(source, "docs/re"), { recursive: true });
  await writeFile(path.join(source, "docs/re/progress.json"), progress(381));
  git(source, "add", "docs/re/progress.json");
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
  await waitFor(() => reader.snapshot().percent === 381 * 100 / 813, "initial refresh did not settle");

  await writeFile(path.join(f.source, "docs/re/progress.json"), progress(415));
  git(f.source, "add", "docs/re/progress.json");
  git(f.source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "second");
  git(f.source, "push", "-q", "origin", "main");
  await waitFor(() => reader.snapshot().percent === 415 * 100 / 813, "remote movement was not displayed");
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
    assert.deepEqual(hanging.snapshot(), { percent: null, refreshedAt: null }, "cancelled work must not publish later");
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
