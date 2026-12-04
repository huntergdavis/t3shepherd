import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const harness = "scripts/verify-play-codeword-browser.mjs";
const stamp = "scripts/play-browser-source-commit.txt";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "play-browser-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  for (const path of [".gitattributes", harness, stamp, "lib/play-runtime.mjs", "lib/play-worker.mjs",
    "test/fixtures/bound-websocket.mjs"]) {
    const destination = join(checkout, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(new URL("../" + path, import.meta.url), destination);
  }
  if (!existsSync(new URL("../.git", import.meta.url))) {
    // A fixture built from an export needs a fresh token for its own archive.
    writeFileSync(join(checkout, stamp), "$Format:%H$\n");
  }
  const git = (...args) => execFileSync("git", args, { cwd: checkout });
  git("init", "-q");
  git("add", "--all");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-qm", "Play browser source fixture");
  const commit = git("rev-parse", "HEAD").toString().trim();
  const report = (source, env = {}) => {
    const output = execFileSync(process.execPath, [join(source, harness), "--source-commit"], {
      cwd: root, env: { PATH: process.env.PATH, ...env }, encoding: "utf8",
    });
    return JSON.parse(output);
  };
  const extract = (source, object) => {
    mkdirSync(source);
    const tar = git("archive", "--format=tar", object);
    execFileSync("tar", ["-xf", "-", "-C", source], { input: tar });
    return tar;
  };
  return { root, checkout, commit, report, extract };
}

test("Play browser reports the clean harness checkout's full commit", t => {
  const { root, checkout, commit, report } = fixture(t);
  assert.deepEqual(report(checkout, { GIT_DIR: join(root, "missing") }), { sourceCommit: commit });
  writeFileSync(join(checkout, ".gitattributes"), "");
  assert.deepEqual(report(checkout), { sourceCommit: null });
});

test("Play browser reports the commit stamped by git archive without Git metadata", t => {
  const { root, commit, report, extract } = fixture(t);
  const source = join(root, "archive");
  const tar = extract(source, "HEAD");
  const tarCommit = execFileSync("git", ["get-tar-commit-id"], { input: tar, encoding: "utf8" }).trim();
  assert.equal(tarCommit, commit);
  assert.deepEqual(report(source, { PATH: "" }), { sourceCommit: commit });
});

test("Play browser reports null for an unstamped tree inside another checkout", t => {
  const { checkout, report, extract } = fixture(t);
  const source = join(checkout, "unstamped");
  extract(source, "HEAD^{tree}");
  assert.deepEqual(report(source), { sourceCommit: null });
});
