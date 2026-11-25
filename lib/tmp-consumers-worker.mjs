import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const bytes = stat => Number(stat.blocks) * 512;
const safeName = name => !name.includes("\uFFFD");
const displayName = name => name.replace(/[\p{Cc}\p{Cf}]/gu,
  character => "\\u{" + character.codePointAt(0).toString(16) + "}");

function openDirectory(path, expected) {
  const fd = openSync(path, flags);
  const anchored = "/proc/self/fd/" + fd;
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!same(stat, expected)) throw new Error("Directory replaced");
    const mount = /^mnt_id:\s*(\d+)/m.exec(readFileSync("/proc/self/fdinfo/" + fd, "utf8"))?.[1];
    if (!mount) throw new Error("Mount identity unavailable");
    const dir = opendirSync(anchored, { bufferSize: 16 });
    return {
      anchored, dir, mount, stat,
      close() { try { dir.closeSync(); } finally { closeSync(fd); } },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function createTmpScanner({
  root = "/tmp", maxDepth = 3, rootLimit = 128, directoryLimit = 512,
  entryLimit = 8192, budgetMs = 250, now = () => performance.now(),
} = {}) {
  let cursor, continued = false;
  function close() {
    const previous = cursor;
    cursor = undefined;
    continued = false;
    previous?.close();
  }

  function sample() {
    const started = now();
    let entries = 0, scanned = 0, rootEntries = 0, finished = false;
    const top = [];
    const stat = lstatSync(root, { bigint: true });
    if (cursor && !same(cursor.stat, stat)) close();
    cursor ??= openDirectory(root, stat);
    let partial = continued;
    const exhausted = () => entries >= entryLimit || now() - started >= budgetMs;

    function walk(path, stat, depth, budget, seen) {
      let directory;
      try {
        directory = openDirectory(path, stat);
        if (directory.mount !== cursor.mount) { partial = true; return null; }
        let total = bytes(stat);
        while (!exhausted() && budget.used < directoryLimit) {
          const entry = directory.dir.readSync();
          if (!entry) return total;
          entries++;
          budget.used++;
          if (!safeName(entry.name)) { partial = true; continue; }
          const childPath = directory.anchored + "/" + entry.name;
          try {
            const child = lstatSync(childPath, { bigint: true });
            if (child.dev !== cursor.stat.dev) { partial = true; continue; }
            if (child.isDirectory()) {
              if (depth < maxDepth) total += walk(childPath, child, depth + 1, budget, seen) ?? 0;
              else partial = true;
            } else if (child.isFile() && !seen.has(child.ino)) {
              total += bytes(child);
              if (child.nlink > 1n) seen.add(child.ino);
            }
          } catch { partial = true; }
        }
        partial = true;
        return total;
      } finally {
        directory?.close();
      }
    }

    try {
      while (rootEntries < rootLimit && !exhausted()) {
        const entry = cursor.dir.readSync();
        if (!entry) { finished = true; break; }
        entries++;
        rootEntries++;
        if (!safeName(entry.name)) { partial = true; continue; }
        const path = cursor.anchored + "/" + entry.name;
        try {
          const stat = lstatSync(path, { bigint: true });
          if (!stat.isDirectory()) continue;
          if (stat.dev !== cursor.stat.dev) { partial = true; continue; }
          const size = walk(path, stat, 0, { used: 0 }, new Set());
          if (size === null) continue;
          if (!same(stat, lstatSync(path, { bigint: true }))) { partial = true; continue; }
          scanned++;
          top.push({ name: displayName(entry.name), bytes: size });
          top.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
          if (top.length > 5) top.pop();
        } catch { partial = true; }
      }
      if (!same(stat, lstatSync(root, { bigint: true }))) throw new Error("Temporary root changed");
      if (finished) close();
      else continued = true;
      return { rows: top, partial: partial || !finished, scanned };
    } catch (error) {
      close();
      throw error;
    }
  }

  return { sample, close };
}

if (parentPort) {
  const scanner = createTmpScanner({ root: workerData?.root, budgetMs: workerData?.budgetMs });
  parentPort.on("message", () => {
    try { parentPort.postMessage({ state: "ok", ...scanner.sample() }); }
    catch {
      scanner.close();
      parentPort.postMessage({ state: "unavailable", reason: "Temporary directory scan unavailable." });
    }
  });
  // Startup is over: the listener is attached and the scanner exists. The desk starts its per-sample watchdog from here.
  parentPort.postMessage({ ready: true });
}
