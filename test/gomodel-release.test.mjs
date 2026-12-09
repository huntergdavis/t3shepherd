import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  GOMODEL_ARCHIVE, GOMODEL_ARCHIVE_SHA256, GOMODEL_BINARY_SHA256, GOMODEL_RELEASE, goModelAsset, goModelField,
} from "../lib/gomodel-release.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const pinPath = "lib/gomodel-release.mjs";
const hex = length => new RegExp(`^[0-9a-f]{${length}}$`);

function trackedFiles() {
  if (existsSync(join(root, ".git"))) {
    return execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 << 20 })
      .split("\0").filter(Boolean);
  }
  // An exported archive has no Git metadata; walk it instead.
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = dir ? join(dir, entry.name) : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk("");
  return files;
}

function textFiles() {
  return trackedFiles().filter(path => path !== pinPath).flatMap(path => {
    const full = join(root, path);
    if (!existsSync(full) || statSync(full).size > 4 << 20) return [];
    const bytes = readFileSync(full);
    return bytes.includes(0) ? [] : [{ path: relative(root, full), text: bytes.toString("utf8") }];
  });
}

test("the pin names one release with well-formed archive and executable digests", () => {
  assert.match(GOMODEL_RELEASE.version, /^\d+\.\d+\.\d+$/);
  assert.equal(GOMODEL_RELEASE.tag, "v" + GOMODEL_RELEASE.version);
  assert.match(GOMODEL_RELEASE.commit, hex(40));
  assert.match(GOMODEL_RELEASE.checksumsSha256, hex(64));
  assert.match(GOMODEL_RELEASE.sourceArchiveSha256, hex(64));
  assert.equal(goModelField("sourceArchiveSha256"), GOMODEL_RELEASE.sourceArchiveSha256);
  assert.deepEqual(Object.keys(GOMODEL_RELEASE.linux), ["amd64", "arm64"]);
  for (const [arch, asset] of Object.entries(GOMODEL_RELEASE.linux)) {
    assert.equal(asset.archive, `gomodel_${GOMODEL_RELEASE.version}_linux_${arch}.tar.gz`);
    assert.ok(Number.isSafeInteger(asset.archiveSize) && asset.archiveSize > 0);
    assert.match(asset.archiveSha256, hex(64));
    assert.match(asset.binarySha256, hex(64));
    assert.equal(goModelAsset(arch).url,
      "https://github.com/ENTERPILOT/GoModel/releases/download/" + GOMODEL_RELEASE.tag + "/" + asset.archive);
  }
  assert.equal(GOMODEL_ARCHIVE, GOMODEL_RELEASE.linux.amd64.archive);
  assert.equal(GOMODEL_ARCHIVE_SHA256, GOMODEL_RELEASE.linux.amd64.archiveSha256);
  assert.equal(GOMODEL_BINARY_SHA256, GOMODEL_RELEASE.linux.amd64.binarySha256);
  assert.ok(Object.isFrozen(GOMODEL_RELEASE) && Object.isFrozen(GOMODEL_RELEASE.linux.amd64));
  assert.throws(() => goModelAsset("toString"));
  assert.throws(() => goModelField("nope", "amd64"), /Unknown GoModel asset field/);
  assert.throws(() => goModelField("linux"), /Unknown GoModel release field/);
});

test("shell callers read single pin fields and an unknown field fails", () => {
  const cli = (...args) => spawnSync(process.execPath, [join(root, pinPath), ...args],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
  assert.deepEqual(cli("binarySha256", "amd64").stdout, GOMODEL_BINARY_SHA256 + "\n");
  assert.deepEqual(cli("version").stdout, GOMODEL_RELEASE.version + "\n");
  assert.deepEqual(cli("archiveSize", "arm64").stdout, GOMODEL_RELEASE.linux.arm64.archiveSize + "\n");
  for (const args of [[], ["nope"], ["binarySha256", "riscv64"], ["version", "amd64", "extra"]]) {
    const result = cli(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
});

test("no other file restates a GoModel version, digest or source revision", () => {
  const pinned = new Set([GOMODEL_RELEASE.tag, GOMODEL_RELEASE.commit, "$tag"]);
  const digests = [GOMODEL_RELEASE.checksumsSha256, GOMODEL_RELEASE.sourceArchiveSha256, ...Object.values(GOMODEL_RELEASE.linux)
    .flatMap(asset => [asset.archiveSha256, asset.binarySha256])];
  const findings = [];
  for (const { path, text } of textFiles()) {
    for (const [, ref] of text.matchAll(/ENTERPILOT\/GoModel\/(?:blob|tree|raw|archive|releases\/tag|releases\/download)\/([^/\s)"'`>#]+)/g)) {
      if (!pinned.has(ref.replace(/\.tar\.gz$/, ""))) findings.push(`${path}: GoModel reference ${ref}`);
    }
    for (const [name] of text.matchAll(/gomodel_\d+\.\d+\.\d+_/gi)) findings.push(`${path}: archive name ${name}`);
    for (const [mention] of text.matchAll(/GoModel[ _-]v?\d+\.\d+\.\d+/gi)) findings.push(`${path}: version ${mention}`);
    for (const digest of digests) if (text.includes(digest)) findings.push(`${path}: pinned digest ${digest.slice(0, 12)}`);
    text.split("\n").forEach((line, index) => {
      if (/gomodel/i.test(line) && /\b[0-9a-f]{64}\b/.test(line)) findings.push(`${path}:${index + 1}: GoModel digest literal`);
    });
  }
  assert.deepEqual(findings, []);
});
