import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createPoolradProgress } from "../lib/poolrad-progress.mjs";
import { poolradTooltip } from "../public/compact-provider-usage.js";

const scratch = "/home/hunter/workspace/t3shepherd-scratch/554-sol/test-runtime";
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const progress = merged => JSON.stringify({ merged_c_callables: merged, locked_denominator: 813 });

async function fixture(name) {
  const root = path.join(scratch, name);
  await rm(root, { recursive: true, force: true });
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

async function waitFor(predicate, message) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

test("background refresh observes remote main without changing the checkout", async t => {
  const f = await fixture("moves");
  t.after(() => rm(path.dirname(f.remote), { recursive: true, force: true }));
  const before = git(f.checkout, "rev-parse", "HEAD");
  git(f.source, "tag", "not-for-desk");
  git(f.source, "branch", "not-main");
  git(f.source, "push", "-q", "origin", "refs/tags/not-for-desk", "refs/heads/not-main");
  const reader = createPoolradProgress({ repo: f.checkout, refreshMs: 40, timeoutMs: 1000 });
  reader.start(); t.after(() => reader.stop());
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
  t.after(() => rm(path.dirname(f.remote), { recursive: true, force: true }));
  let now = 1_000;
  const reader = createPoolradProgress({ repo: f.checkout, refreshMs: 60_000, timeoutMs: 150, now: () => now });
  assert.equal(await reader.refresh(), true);
  const good = reader.snapshot();
  git(f.checkout, "remote", "set-url", "origin", path.join(path.dirname(f.remote), "missing.git"));
  now = 2_000;
  assert.equal(await reader.refresh(), false);
  assert.deepEqual(reader.snapshot(), good);

  const bin = path.join(path.dirname(f.remote), "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), "#!/bin/sh\ntrap '' TERM\nsleep 10\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ":" + oldPath;
  try {
    const hanging = createPoolradProgress({ repo: f.checkout, refreshMs: 60_000, timeoutMs: 100 });
    const started = Date.now();
    const first = hanging.refresh(), second = hanging.refresh();
    assert.strictEqual(first, second);
    assert.equal(await first, false);
    assert.ok(Date.now() - started < 1000, "timed-out refresh remained blocking");
  } finally { process.env.PATH = oldPath; }
});

test("staleness appears only after one hour", () => {
  const refreshedAt = Date.parse("2026-12-23T03:00:00Z");
  assert.equal(poolradTooltip(refreshedAt, refreshedAt + 60 * 60_000), "");
  assert.match(poolradTooltip(refreshedAt, refreshedAt + 60 * 60_000 + 1), /stale.*2026-12-23T03:00:00.000Z/i);
});
