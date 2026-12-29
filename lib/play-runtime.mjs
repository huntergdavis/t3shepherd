import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { patchPlayWorker } from "./play-worker.mjs";

// Published npm archives for js-dos and emulators 8.4.1.
export const playReleaseSha = "e8e45ce111c5c536105f067d983bc58a4e8f53a32db6ffadc7098ac07d936c1a";
export const emulatorReleaseSha = "a9b6f7925164a5ad46439cb6cddaed5465bb3e5a0ec25d23f2ce8c11f93d209c";
const runtimeFiles = {
  "emulators.js": "5d9ca14da8fe75d2f1abb5a374aee14774fafd9f87c159cbcc411ca80c51c645",
  "js-dos.css": "3c3e0512901781f3076deb31027e2f4528662617527ccb72da661a7cdda98fbf",
  "js-dos.js": "9e083d840e4de87d9089463faff596b41beb56d5181ff3bd5b7c12b4c07b7982",
  "wdosbox.js": "71397a28a933269e9e3f2e91fd917c0ec05958adf3b2052574fc57eb6b1ee5e1",
  "wdosbox.wasm": "aea62e7ea836424ce912728692d3168df63828b5fabfebc2b18cd1d2b19beda2",
  "wlibzip.js": "b8e55c2aa4c96e961c9965f289c0f40b5d44f02a557dcf980ddc29787b493842",
  "wlibzip.wasm": "25064d970c42ca7ea0fdb8b058204d6e41cc8826a676219677772f5591e8337b",
};
const MB = 1024 * 1024;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const playRuntimeIdentity = media =>
  sha256("js-dos-complete-dos-files-v1:" + playReleaseSha + ":" + emulatorReleaseSha + ":" + sha256(media));
const types = { mjs: "text/javascript", js: "text/javascript", css: "text/css", html: "text/html; charset=utf-8", wasm: "application/wasm" };

function readBounded(filename, limit, privateData = false) {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > limit ||
        (privateData && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
      throw new Error("Invalid Play runtime file.");
    const bytes = Buffer.alloc(stat.size);
    // Consume the exact inode and inspect its metadata again before publishing.
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) throw new Error("Play runtime file changed.");
      offset += n;
    }
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      throw new Error("Play runtime file changed.");
    return bytes;
  } finally { closeSync(fd); }
}

// Optional, private r14 (creation successor) Emscripten adapter. Treat the
// loader and the WASM as one release. A missing or bad pair never disables DOS.
export function readPairRuntime(directory) {
  const release = [
    ["game.mjs", 145255, "1aa5174f216df5c52a00ddf99b827105b18d6dbca25429f59b4077c806616be8"],
    ["game.wasm", 823296, "68568cc6dcfbb8e57922a328f0400173106e48e5dd9ce034b62246cd6fece290"],
  ];
  if (!directory || !isAbsolute(directory)) return null;
  try {
    return release.map(([name, size, digest]) => {
      const bytes = readBounded(join(directory, name), size, true);
      if (sha256(bytes) !== digest) throw new Error("Unverified Play adapter.");
      return ["pair/" + name, bytes];
    });
  } catch { return null; }
}

export function createPlayRuntime({ dataDirectory, mediaPath, saveIdentity, pairDirectory = process.env.DESK_PLAY_PAIR_DIR }) {
  if (!dataDirectory && !mediaPath) return null;
  if (![dataDirectory, mediaPath].every(value => typeof value === "string" && isAbsolute(value)))
    throw new Error("Play runtime and media require absolute provisioning paths.");
  const files = new Map();
  const add = (name, body) => files.set(name, { body, type: types[name.split(".").pop()] ?? "application/octet-stream" });
  const media = readBounded(mediaPath, 64 * MB, true);
  if (media.readUInt32LE(0) !== 0x04034b50 || playRuntimeIdentity(media) !== saveIdentity)
    throw new Error("The private ZIP does not match DESK_PLAY_SAVE_ID.");
  for (const [name, digest] of Object.entries(runtimeFiles)) {
    const bytes = readBounded(join(dataDirectory, name), 4 * MB);
    if (sha256(bytes) !== digest) throw new Error("Play runtime asset digest mismatch.");
    add("vendor/" + name, name === "wdosbox.js" ? Buffer.from(patchPlayWorker(bytes.toString())) : bytes);
  }
  add("game.jsdos", media);
  const pair = readPairRuntime(pairDirectory ?? join(dataDirectory, "../../side-by-side"));
  if (pair) {
    for (const [name, bytes] of pair) add(name, bytes);
    for (const name of ["play-pair.js", "play-port.js"])
      add(name, readFileSync(new URL("../public/" + name, import.meta.url)));
  }
  for (const [path, source] of [["index.html", "play-shell.html"], ["engine.html", "play.html"]]) {
    add(path, Buffer.from(readFileSync(new URL("../public/" + source, import.meta.url), "utf8")
      .replace("__PLAY_IDENTITY__", saveIdentity)
      .replace("__PAIR_AVAILABLE__", pair ? "yes" : "no")));
  }
  add("play-shell.js", readFileSync(new URL("../public/play-shell.js", import.meta.url)));
  add("play.js", readFileSync(new URL("../public/play.js", import.meta.url)));
  add("play-restore.js", readFileSync(new URL("../public/play-restore.js", import.meta.url)));
  add("play-codeword.js", readFileSync(new URL("../public/play-codeword.js", import.meta.url)));
  add("play-keyboard.js", readFileSync(new URL("../public/play-keyboard.js", import.meta.url)));
  add("play.css", readFileSync(new URL("../public/play.css", import.meta.url)));

  return (req, res, name) => {
    const path = name || "index.html";
    const asset = files.get(path);
    if (!asset || !["GET", "HEAD"].includes(req.method)) return false;
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    // WebKit requires unsafe-eval for the pinned loader's WebAssembly
    // compilation even with wasm-unsafe-eval. This policy is Play-only.
    res.setHeader("Content-Security-Policy", [
      "default-src 'none'",
      path === "engine.html" ? "script-src 'self' blob: 'unsafe-eval'" :
        path === "play-port.js" ? "script-src 'self' 'wasm-unsafe-eval'" : "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "worker-src 'self' blob:", "connect-src 'self' blob:", "img-src 'self' data: blob:",
      "media-src 'self' blob:", "font-src 'self' data:",
      path === "index.html" ? "frame-src 'self'" : "frame-src 'none'",
      path === "index.html" || path === "engine.html" ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
      "base-uri 'none'", "form-action 'none'",
    ].join("; "));
    res.setHeader("Content-Type", asset.type);
    res.setHeader("Content-Length", asset.body.length);
    res.end(req.method === "HEAD" ? undefined : asset.body);
    return true;
  };
}
