// Optional browser regression using the unpacked public Play runtime and a native-shaped fake T3.
// Set TMPDIR to an external project scratch directory.
// PLAYWRIGHT=/path/to/playwright/index.mjs node scripts/verify-play-previews.mjs <runtime-data-dir> [checkout]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
assert.ok(process.env.PLAYWRIGHT && process.argv[2], "Provide Playwright and the verified runtime data directory");
const { chromium } = await import(process.env.PLAYWRIGHT);
const source = resolve(process.argv[3] || fileURLToPath(new URL("../", import.meta.url)));
const data = resolve(process.argv[2]);
const { playRuntimeIdentity } = await import(join(source, "lib/play-runtime.mjs"));
const { installBoundWebSocket } = await import(join(source, "test/fixtures/bound-websocket.mjs"));
const media = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0x00);
const saveId = playRuntimeIdentity(media);
const env = { environmentId: "env-A", orchestrationProtocolVersion: 2, capabilities: { issues: false } };
const base = "/api/assets/eyJraW5kIjoid29ya3NwYWNlLWZpbGUifQ.c2lnLV9h/";
const preview = base + "report.html";
// Headers copied from T3 b387e3a apps/server/src/http.ts assetResponseHeaders.
const assetHeaders = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
const htmlCsp = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const upstream = http.createServer((req, res) => {
  const cookie = req.headers.cookie || "";
  const role = cookie.includes("fixture=owner") ? "access:write" : "";
  const respond = data => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data)); };
  if (req.url === "/api/auth/session") return respond({ authenticated: Boolean(role), permissions: role ? [role] : [] });
  if (req.url === "/.well-known/t3/environment") return respond(env);
  if (req.url === "/api/auth/websocket-ticket/rpc") return respond({ ticket: "fixture" });
  if (req.url === "/" || req.url === "/env-A/worker") {
    return res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache",
      "Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY",
    }).end('<!doctype html><p>Workspace fixture</p><iframe title="Report" sandbox="allow-scripts allow-forms allow-popups allow-downloads" src="' + preview + '"></iframe>');
  }
  if (req.url === preview) {
    return res.writeHead(200, { ...assetHeaders, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": htmlCsp })
      .end('<!doctype html><link rel="stylesheet" href="style.css"><p id="t">Nested native HTML preview fixture</p><img id="i" src="pixel.png"><script src="dep.js"></script>');
  }
  if (req.url === base + "style.css") return res.writeHead(200, { ...assetHeaders, "Content-Type": "text/css" }).end("#t{color:rgb(1, 2, 3)}");
  if (req.url === base + "pixel.png") return res.writeHead(200, { ...assetHeaders, "Content-Type": "image/png" }).end(png);
  if (req.url === base + "dep.js") return res.writeHead(200, { ...assetHeaders, "Content-Type": "text/javascript" }).end("document.body.dataset.dep='ok'");
  res.writeHead(404).end();
});
installBoundWebSocket(upstream, () => ({
  environment: env, settings: { providerInstances: {} },
  shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Fixture" }],
    threads: [{ id: "worker", projectId: "p", providerInstanceId: "fixture", title: "Worker", status: "idle", updatedAt: "2026-11-21T00:00:00.000Z" }] },
}));
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const upstreamPort = await listen(upstream);
let browser;
try {
  browser = await chromium.launch({
    ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
    headless: true,
  });
  console.log("Browser", browser.version(), "checkout",
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim());
  const baseline = new Map();
  for (const enabled of [false, true]) {
    const work = await mkdtemp(join(tmpdir(), "play-previews-"));
    const mediaPath = join(work, "synthetic.dosz");
    const wheelPath = join(work, "synthetic.png");
    await writeFile(mediaPath, media, { mode: 0o600 });
    await writeFile(wheelPath, png, { mode: 0o600 });
    const reserve = http.createServer();
    const port = await listen(reserve);
    await new Promise(resolve => reserve.close(resolve));
    const origin = "http://127.0.0.1:" + port;
    const desk = spawn(process.execPath, ["server.mjs"], { cwd: source, stdio: ["ignore", "ignore", "inherit"], env: {
      PATH: process.env.PATH, PORT: String(port), DESK_DATA: work, T3_URL: "http://127.0.0.1:" + upstreamPort,
      ...(enabled ? {
        DESK_PLAY_RUNTIME_DIR: data, DESK_PLAY_MEDIA: mediaPath,
        DESK_PLAY_CODEWHEEL: wheelPath, DESK_PLAY_SAVE_ID: saveId,
      } : {}),
    } });
    try {
      let ready;
      for (let i = 0; i < 80 && !ready; i++) {
        try { ready = (await fetch(origin + "/desk/")).ok; } catch { await pause(50); }
      }
      assert.ok(ready);
      const playURL = origin + "/desk/play/";
      const owner = { cookie: "fixture=owner" };
      const play = await fetch(playURL, { headers: owner });
      assert.equal(play.status, enabled ? 200 : 404);
      assert.equal((await fetch(playURL)).status, 401);
      await play.arrayBuffer();
      for (const mode of ["workspace", "direct"]) {
        const context = await browser.newContext();
        await context.addCookies([{ name: "fixture", value: "owner", url: origin }]);
        const page = await context.newPage();
        const failures = [];
        const responses = new Map();
        page.on("response", response => {
          const path = new URL(response.url()).pathname;
          if (path.startsWith(base) || path === "/env-A/worker" || path === "/desk/")
            responses.set(path, response);
        });
        page.on("requestfailed", request => {
          const p = new URL(request.url()).pathname;
          if (p.startsWith(base)) failures.push(p.slice(base.length) + ":" + request.failure()?.errorText);
        });
        let host;
        await page.goto(origin + (mode === "workspace" ? "/desk/#workspace/worker" : "/env-A/worker"));
        if (mode === "workspace") {
          await page.frameLocator("#workspace iframe").getByText("Workspace fixture").waitFor();
          host = page.frameLocator("#workspace iframe");
        } else {
          await page.getByText("Workspace fixture").waitFor();
          host = page;
        }
        const report = host.frameLocator('iframe[title="Report"]');
        await report.getByText("Nested native HTML preview fixture").waitFor({ timeout: 5000 });
        const frame = page.frames().find(f => new URL(f.url()).pathname === preview);
        await frame.waitForFunction(() => document.body.dataset.dep === "ok" &&
          document.getElementById("i").naturalWidth === 1 &&
          getComputedStyle(document.getElementById("t")).color === "rgb(1, 2, 3)", undefined, { timeout: 5000 })
          .catch(error => { throw new Error(mode + " preview dependencies did not render: " + failures.join(", "), { cause: error }); });
        assert.equal(await frame.evaluate(() => self.origin), "null");
        assert.deepEqual(failures, []);
        assert.equal(await page.evaluate(() => crossOriginIsolated), false);
        for (const path of ["/env-A/worker", preview, base + "style.css", base + "pixel.png", base + "dep.js",
          ...(mode === "workspace" ? ["/desk/"] : [])]) {
          const headers = await responses.get(path).allHeaders();
          const key = mode + path;
          // The fixture servers are started separately, so their Date headers differ.
          delete headers.date;
          if (!enabled) baseline.set(key, headers);
          else assert.deepEqual(headers, baseline.get(key), key);
          for (const name of ["document-isolation-policy", "cross-origin-opener-policy", "cross-origin-embedder-policy"])
            assert.equal(headers[name], undefined, key + " " + name);
        }
        console.log(`Play ${enabled ? "provisioned" : "disabled"}, ${mode}: sandboxed preview, relative CSS/image/script and pre-Play headers verified`);
        await context.close();
      }
      if (enabled) {
        assert.equal(play.headers.get("document-isolation-policy"), "isolate-and-require-corp");
        assert.equal(play.headers.get("cross-origin-embedder-policy"), "require-corp");
        assert.equal(play.headers.get("cross-origin-opener-policy"), "same-origin");
        assert.equal(play.headers.get("cross-origin-resource-policy"), "same-origin");
      }
    } finally {
      const exited = once(desk, "exit");
      desk.kill();
      await exited;
      await rm(work, { recursive: true, force: true });
    }
  }
} finally {
  await browser?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
