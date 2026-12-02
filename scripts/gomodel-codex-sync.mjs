#!/usr/bin/env node
import { constants } from "node:fs";
import { mkdtemp, open, rename, rmdir, stat, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { inspectCodexAuth, statusFilename } from "../lib/gomodel-codex-sync.mjs";

async function readAuth(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) return undefined;

    const bytes = Buffer.alloc(64 * 1024 + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
      offset += bytesRead;
    }
  } catch {
    return undefined;
  } finally {
    await file?.close().catch(() => {});
  }
}

async function writeStatus(dir, status) {
  const info = await stat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
    throw new Error("unsafe_status_directory");
  }
  const scratch = await mkdtemp(join(dir, ".gomodel-codex-sync-"));
  const pending = join(scratch, statusFilename);
  try {
    const file = await open(pending, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(status) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, join(dir, statusFilename));
  } finally {
    await unlink(pending).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(scratch);
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { "auth-file": { type: "string" }, "status-dir": { type: "string" }, force: { type: "boolean" } },
    }));
    const authFile = values["auth-file"];
    const statusDir = values["status-dir"];
    if (!authFile || !statusDir || !isAbsolute(authFile) || !isAbsolute(statusDir) ||
        basename(resolve(authFile)) === statusFilename) throw new Error("invalid_arguments");
  } catch {
    process.stderr.write("Usage: gomodel-codex-sync --auth-file ABSOLUTE_PATH --status-dir ABSOLUTE_PATH [--force]\n");
    return 2;
  }

  try {
    const status = inspectCodexAuth(await readAuth(resolve(values["auth-file"])), { force: values.force });
    await writeStatus(resolve(values["status-dir"]), status);
    return status.status === "error" || status.status === "expired" ? 1 : 0;
  } catch {
    process.stderr.write("gomodel-codex-sync: status_write_failed\n");
    return 1;
  }
}

process.exitCode = await main();
