#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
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
  const destination = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const info = await destination.stat();
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
      throw new Error("unsafe_status_directory");
    }

    // Keep the validated Linux directory open. Every write and cleanup stays
    // relative to this descriptor even if an ancestor of dir is renamed.
    const anchor = `/proc/self/fd/${destination.fd}`;
    const pending = join(anchor, `.gomodel-codex-sync-${randomUUID()}`);
    const file = await open(pending, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(status) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(pending, join(anchor, statusFilename));
    } catch (error) {
      await unlink(pending);
      throw error;
    }
    await destination.sync();
  } finally {
    await destination.close();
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
