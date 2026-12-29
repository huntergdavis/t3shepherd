// Positive HTTP contract using the unpacked, pinned public runtime and synthetic private bytes.
// TMPDIR must be an external project scratch directory. No live server or media is used.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { playRuntimeIdentity } from "../lib/play-runtime.mjs";

assert.ok(process.argv[2], "Pass the verified release's extracted data directory");
const data = resolve(process.argv[2]);
const source = new URL("../", import.meta.url);
console.log("Tested checkout", execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim());
const scratch = await mkdtemp(join(tmpdir(), "play-http-"));
const media = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0x00);
const files = { game: join(scratch, "synthetic.dosz") };
const upstream = http.createServer((req, res) => {
  const cookie = req.headers.cookie;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url === "/.well-known/t3/environment" ? {environmentId: "fixture"} :
    {authenticated: Boolean(cookie), permissions: cookie === "owner" ? ["access:write"] : []}));
});
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
let child, exited;
try {
  await writeFile(files.game, media, { mode: 0o600 });
  const upstreamPort = await listen(upstream);
  const reserve = http.createServer();
  const port = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  child = spawn(process.execPath, ["server.mjs"], { cwd: source, stdio: "ignore", env: {
    ...process.env, PORT: String(port), DESK_DATA: scratch, DESK_ORIGINS: "", DESK_PLAY_URL: "",
    T3_URL: "http://127.0.0.1:" + upstreamPort, DESK_PLAY_SAVE_ID: playRuntimeIdentity(media),
    DESK_PLAY_ENVIRONMENT_ID: "fixture", DESK_PLAY_RUNTIME_DIR: data, DESK_PLAY_MEDIA: files.game,
  } });
  exited = once(child, "exit");
  async function request(path, cookie, method = "GET") {
    return fetch(origin + path, { method, headers: { cookie }, signal: AbortSignal.timeout(5000) });
  }
  let desk;
  const deadline = Date.now() + 15_000;
  while (!desk && Date.now() < deadline && child.exitCode === null) {
    try { desk = await request("/desk/", ""); } catch { await delay(50); }
  }
  assert.equal(desk?.status, 200);
  for (const name of ["document-isolation-policy", "cross-origin-opener-policy", "cross-origin-embedder-policy"])
    assert.equal(desk.headers.get(name), null, name);
  await desk.text();
  const owner = path => request(path, "owner");
  const paired = (await (await owner("/desk/play/engine.html")).text()).includes('name="play-pair" content="yes"');
  const optional = ["play-pair.js", "play-port.js", "pair/game.mjs", "pair/game.wasm"].map(name => "/desk/play/" + name);
  if (!paired) for (const path of optional) assert.equal((await owner(path)).status, 404);
  for (const path of ["/desk/play/", "/desk/play/engine.html", "/desk/play/game.jsdos", "/desk/play/play-codeword.js",
    "/desk/play/vendor/wdosbox.wasm", ...(paired ? optional : [])]) {
    assert.equal((await request(path, "")).status, 401);
    assert.equal((await request(path, "reader")).status, 403);
    const get = await owner(path), head = await request(path, "owner", "HEAD");
    assert.equal(get.status, 200);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), get.headers.get("content-length"));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal(get.headers.get("cache-control"), "no-store");
    assert.equal(get.headers.get("cross-origin-resource-policy"), "same-origin");
    for (const name of ["cross-origin-opener-policy", "cross-origin-embedder-policy", "document-isolation-policy"]) {
      assert.equal(get.headers.get(name), null, name);
      assert.equal(head.headers.get(name), null, name);
    }
    if (path.endsWith(".wasm")) assert.equal(get.headers.get("content-type"), "application/wasm");
    assert.equal((await get.arrayBuffer()).byteLength, Number(get.headers.get("content-length")));
  }
  const html = await owner("/desk/play/");
  assert.match(html.headers.get("content-security-policy"), /frame-ancestors 'self'/);
  assert.doesNotMatch(html.headers.get("content-security-policy"), /'unsafe-eval'/);
  const engine = await owner("/desk/play/engine.html");
  assert.match(engine.headers.get("content-security-policy"), /script-src 'self' blob: 'unsafe-eval'/);
  await engine.text();
  assert.doesNotMatch(desk.headers.get("content-security-policy"), /'unsafe-eval'/);
  await html.text();
  const worker = await (await owner("/desk/play/vendor/wdosbox.js")).text();
  assert.match(worker, /desk-play-sample/);
  assert.match(worker, /desk-play-stop/);
  assert.match(worker, /desk-play-pair/);
  assert.ok(
    worker.includes("var _emscripten_get_now=()=>{const t=performance.now();self.deskPlayObserve?.(HEAPU8,t);return t};"),
    "The served worker must sample when DOSBox reads the clock",
  );
  assert.ok(
    worker.includes("self.deskPlayObserve?.(HEAPU8,performance.now());++Module.sleep_count;Module.sleep_started_at=now"),
    "The served worker must sample before DOSBox sleeps",
  );
  assert.equal((await owner("/desk/play/codewheel.png")).status, 404);
  assert.equal((await owner("/desk/play/data/compression/libunrar.js")).status, 404);
  assert.equal((await request("/desk/play/", "owner", "POST")).status, 404);
  console.log("Enabled HTTP Play: auth, GET/HEAD, no-store, nonisolated headers, both pinned worker hooks and unsupported routes passed");
} finally {
  if (child) { child.kill(); await exited; }
  await new Promise(resolve => upstream.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
