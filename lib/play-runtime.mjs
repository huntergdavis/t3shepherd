import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// EmulatorJS v4.2.3 (e150dc0491ae747028919fb82d6598954976ede6).
export const playReleaseSha = "07d451bc06fa3ad04ab30d9b94eb63ac34ad0babee52d60357b002bde8f3850b";
const runtimeFiles = {
  "loader.js": "69e0903bf1e2f62ced78895e7e511fa26e11316f7eb734925c35e919ba1287b2",
  "emulator.min.js": "6aec3fd7bb2721255801b0a6af02e47e78b05e28a1822b1f213aacbd348abaee",
  "version.json": "d8991427000a96fb97daefdb62178071e9bbff911760706148e584ae8d69f9e7",
  "emulator.min.css": "16406c60b2dc3b04ae9b115e308613e6f567a0cc7068e21d9d0c1e5030fb395e",
  "compression/extract7z.js": "4ac9933b995a516cb6b3ca4027db860278372a20c21c405d93ceb1998498853a",
  "compression/extractzip.js": "3cc825428724213acd43d30552a78008e0869b2326de17dee240dbff9ee2f629",
  "cores/dosbox_pure-thread-legacy-wasm.data": "08091b90db3d99cbcc571512b909906033d2957c290cd1865ba957dadc994f21",
  "cores/dosbox_pure-thread-wasm.data": "d96b657d3f2be94fec41531575e2afafd1f3cceed046b73ca34d69564aa4cc11",
  "cores/reports/dosbox_pure.json": "2ed89393fc41fcb9c551bc2dacefcd8b4b041778c7aef23636275693e7ea6b51",
};
const MB = 1024 * 1024;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const playRuntimeIdentity = media => sha256(playReleaseSha + ":" + sha256(media));
const types = { js: "text/javascript", css: "text/css", html: "text/html; charset=utf-8",
  json: "application/json", png: "image/png" };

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

export function createPlayRuntime({ dataDirectory, mediaPath, codewheelPath, saveIdentity }) {
  if (!dataDirectory && !mediaPath && !codewheelPath) return null;
  if (![dataDirectory, mediaPath, codewheelPath].every(value => typeof value === "string" && isAbsolute(value)))
    throw new Error("Play runtime, media and codewheel require absolute provisioning paths.");
  const files = new Map();
  const add = (name, body) => files.set(name, { body, type: types[name.split(".").pop()] ?? "application/octet-stream" });
  const media = readBounded(mediaPath, 64 * MB, true);
  if (media.readUInt32LE(0) !== 0x04034b50 || playRuntimeIdentity(media) !== saveIdentity)
    throw new Error("The private ZIP does not match DESK_PLAY_SAVE_ID.");
  const codewheel = readBounded(codewheelPath, 8 * MB, true);
  if (!codewheel.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    throw new Error("Codewheel must be private PNG media.");
  for (const [name, digest] of Object.entries(runtimeFiles)) {
    const bytes = readBounded(join(dataDirectory, name), 4 * MB);
    if (sha256(bytes) !== digest) throw new Error("Play runtime asset digest mismatch.");
    let body = bytes;
    if (name === "emulator.min.js") {
      // Keep the loopback version check local and give the two supported
      // extractors their own policy instead of allowing JS eval in the page.
      const source = bytes.toString();
      const cdn = "https://cdn.emulatorjs.org/stable/data/version.json";
      const worker = "const o=await this.getWorkerFile(t),a=new Worker(URL.createObjectURL(o)),l={};";
      if (!source.includes(cdn) || !source.includes(worker)) throw new Error("Pinned Play rewrite source did not match.");
      body = Buffer.from(source.replace(cdn, "/desk/play/data/version.json").replace(worker,
        'const path=t==="7z"?"extract7z.js":t==="zip"?"extractzip.js":null;' +
        'if(!path){this.EJS.startGameError("Unsupported Play archive type.");return}' +
        'const a=new Worker(this.EJS.config.dataPath+"compression/"+path),l={};'));
    }
    add("data/" + name, body);
  }
  add("game.dosz", media);
  add("codewheel.png", codewheel);
  add("index.html", Buffer.from(readFileSync(new URL("../public/play.html", import.meta.url), "utf8")
    .replace("__PLAY_IDENTITY__", saveIdentity)));
  add("play.js", readFileSync(new URL("../public/play.js", import.meta.url)));
  add("play.css", readFileSync(new URL("../public/play.css", import.meta.url)));

  return (req, res, name) => {
    const path = name || "index.html";
    const asset = files.get(path);
    if (!asset || !["GET", "HEAD"].includes(req.method)) return false;
    // Isolate the threaded core in its own frame, independently of Workspace.
    if (path === "index.html") res.setHeader("Document-Isolation-Policy", "isolate-and-require-corp");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const extractor = name === "data/compression/extract7z.js" || name === "data/compression/extractzip.js";
    res.setHeader("Content-Security-Policy", extractor
      ? "default-src 'none'; script-src 'self' 'unsafe-eval'; frame-ancestors 'none'"
      : [
      "default-src 'none'", "script-src 'self' blob: 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'",
      "worker-src 'self' blob:", "connect-src 'self' blob:", "img-src 'self' data: blob:",
      "media-src 'self' blob:", path === "index.html" ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
      "base-uri 'none'", "form-action 'none'",
    ].join("; "));
    res.setHeader("Content-Type", asset.type);
    res.setHeader("Content-Length", asset.body.length);
    res.end(req.method === "HEAD" ? undefined : asset.body);
    return true;
  };
}
