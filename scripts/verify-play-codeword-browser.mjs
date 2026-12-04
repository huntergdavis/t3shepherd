// Opt-in real-game check. Supply a disposable private Slot A bundle, the
// verified public runtime, and the path to Playwright. Never uses live data.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { playRuntimeIdentity } from "../lib/play-runtime.mjs";
import { installBoundWebSocket } from "../test/fixtures/bound-websocket.mjs";

const sourceRoot = new URL("../", import.meta.url);

function readSourceCommit() {
  try {
    if (!existsSync(new URL(".git", sourceRoot))) {
      const archivedCommit = readFileSync(new URL("./play-browser-source-commit.txt", import.meta.url), "utf8").trim();
      return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(archivedCommit) ? archivedCommit : null;
    }
    const git = (...args) => execFileSync("git", ["--no-optional-locks", ...args], {
      cwd: sourceRoot, encoding: "utf8", env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const head = git("rev-parse", "--verify", "HEAD^{commit}");
    return git("status", "--porcelain", "--untracked-files=normal") ? null : head;
  } catch {
    return null;
  }
}

const provenance = { sourceCommit: readSourceCommit() };
if (process.argv.length === 3 && process.argv[2] === "--source-commit") {
  writeSync(process.stdout.fd, JSON.stringify(provenance) + "\n");
  process.exit(0);
}

const [runtime, fixture, engine, entry = "button"] = process.argv.slice(2);
assert.ok(process.env.PLAYWRIGHT && runtime && fixture && ["chromium", "webkit"].includes(engine) &&
  ["button", "canvas", "lan", "worker-gap"].includes(entry) && (entry !== "lan" || engine === "chromium"),
  "Set PLAYWRIGHT and pass <runtime directory> <private Slot A bundle> chromium|webkit [button|canvas|lan|worker-gap]. LAN uses Chromium.");
const { [engine]: browserType } = await import(process.env.PLAYWRIGHT);
const media = resolve(fixture);
const identity = playRuntimeIdentity(await readFile(media));
const environment = {environmentId:"fixture", orchestrationProtocolVersion:2, capabilities:{issues:false}};
const upstream = http.createServer((req, res) => {
  const owner = req.headers.cookie?.includes("fixture=owner");
  let result;
  if (req.url === "/.well-known/t3/environment") result = environment;
  else if (req.url === "/api/auth/session") result = {authenticated:Boolean(owner), permissions:owner ? ["access:write"] : []};
  else if (req.url === "/api/auth/websocket-ticket/rpc") result = {ticket:"fixture"};
  else return res.end("<!doctype html><p>Workspace fixture</p>");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(result));
});
installBoundWebSocket(upstream, () => ({
  environment, settings:{providerInstances:{}}, shell:{snapshotSequence:1, projects:[], threads:[]},
}));
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const upstreamPort = await listen(upstream);
const reservation = http.createServer();
const port = await listen(reservation);
await new Promise(resolve => reservation.close(resolve));
const loopback = "http://127.0.0.1:" + port;
// Keep the fixture on loopback while the browser sees a plain HTTP LAN-like
// origin. An actual loopback origin would silently provide SubtleCrypto.
const origin = entry === "lan" ? "http://desk-play.test:" + port : loopback;
const directory = await mkdtemp(join(tmpdir(), "desk-codeword-"));
const child = spawn(process.execPath, ["server.mjs"], {
  cwd:sourceRoot, stdio:"ignore",
  env:{PATH:process.env.PATH, PORT:String(port), DESK_DATA:directory,
    T3_URL:"http://127.0.0.1:"+upstreamPort, DESK_ORIGINS:origin, DESK_PLAY_ENVIRONMENT_ID:environment.environmentId,
    DESK_PLAY_SAVE_ID:identity, DESK_PLAY_RUNTIME_DIR:resolve(runtime), DESK_PLAY_MEDIA:media},
});
const exited = once(child, "exit");
let browser;
try {
  let ready;
  for (let i=0; i<150 && !ready; i++) {
    try { ready = (await fetch(loopback+"/desk/", {signal:AbortSignal.timeout(500)})).ok; }
    catch { await wait(75); }
  }
  assert.ok(ready, "The disposable desk started");
  const launch = engine === "chromium" && process.env.CHROMIUM ? {executablePath:process.env.CHROMIUM} : {};
  if (entry === "lan") launch.args = ["--host-resolver-rules=MAP desk-play.test 127.0.0.1", "--no-proxy-server"];
  browser = await browserType.launch(launch);
  const context = await browser.newContext();
  await context.addCookies([{name:"fixture",value:"owner",url:origin}]);
  await context.addInitScript(loseSample => {
    window.inputSummary = {down:0, up:0, returns:0, unfocused:0};
    window.sampleDropped = false;
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      constructor(...args) {
        super(...args);
        if (loseSample) this.addEventListener("message", event => {
          if (event.data?.name === "desk-play-sample" && event.data.state) this.hasSample = true;
        }, true);
      }
      postMessage(message, ...rest) {
        if (loseSample && !sampleDropped && this.hasSample && message?.name === "desk-play-sample") {
          window.sampleDropped = true;
          return;
        }
        if (message?.name === "wc-add-key") {
          if (message.props.pressed) {
            inputSummary.down++;
            if (message.props.key === 257) inputSummary.returns++;
            if (!document.hasFocus() ||
                !document.activeElement?.matches("#game, #game canvas")) inputSummary.unfocused++;
          } else inputSummary.up++;
        }
        return super.postMessage(message, ...rest);
      }
    };
  }, entry === "worker-gap");
  const page = await context.newPage();
  await page.goto(origin + (entry === "canvas" ? "/desk/#play" : "/desk/"));
  if (entry !== "canvas") await page.locator("#play-toggle").click();
  const game = page.frameLocator('iframe[title="Pool of Radiance"]')
    .frameLocator('iframe[title="DOS game"]');
  await game.locator("#game canvas").waitFor();
  const menu = game.locator("#play-menu");
  const assist = game.locator("#assist");
  const outcome = /Manual code entry is available|Codeword (entered once|assist stopped)/;
  async function waitForAssist(text, timeout) {
    try { await assist.filter({hasText:text}).waitFor({state:"attached", timeout}); }
    catch (error) { throw new Error("Codeword status at timeout: " + await assist.textContent(), {cause:error}); }
  }
  assert.equal(await menu.evaluate(details => details.open), false);
  assert.equal(await game.locator("#save").isVisible(), false);
  if (entry === "lan") {
    assert.deepEqual(await game.locator("#game").evaluate(() => [isSecureContext, Boolean(crypto.subtle)]), [false, false]);
  }
  if (entry === "canvas") {
    const canvasOutcome = new RegExp("Codeword prompt found\\. Click the game|" + outcome.source);
    await waitForAssist(canvasOutcome, 100_000);
    assert.equal(await assist.textContent(), "Codeword prompt found. Click the game to enter it.");
    assert.equal(await game.locator("#game").evaluate(() => inputSummary.down), 0);
    await game.locator("#game canvas").click();
  }
  await waitForAssist(outcome, 210_000);
  assert.equal(await assist.textContent(), "Codeword entered once.");
  if (entry === "worker-gap") assert.equal(await game.locator("#game").evaluate(() => sampleDropped), true);
  const summary = await game.locator("#game").evaluate(() => inputSummary);
  assert.deepEqual(summary, {down:7,up:7,returns:1,unfocused:0});
  // Verify guest acceptance through the pinned Slot A menu, not the sent-key
  // notice. Only the known position result leaves the worker.
  for (const key of ["Enter","l","a"]) {
    await page.keyboard.press(key, {delay:85});
    await wait(1100);
  }
  const worker = page.workers().at(-1);
  assert.ok(worker, "The game uses a dedicated worker");
  let accepted = false;
  for (let i=0; i<20 && !accepted; i++) {
    accepted = await worker.evaluate(() => {
      const heap = self.Module.HEAPU8;
      const view = new DataView(heap.buffer);
      const base = view.getUint32(488096,true);
      const ds = view.getUint16(21592366,true);
      const read = addr => heap[(view.getInt32(488096+(addr>>>12)*4,true)||base)+addr];
      return read(ds*16+0x6aad)===15 && read(ds*16+0x6aae)===4 && read(ds*16+0x6aaf)===6;
    });
    if (!accepted) await wait(200);
  }
  assert.ok(accepted, "The DOS game accepted the answer and reached the known Slot A state");
  if (entry === "canvas") await page.setViewportSize({width:420,height:720});
  const toggle = menu.locator("summary");
  await toggle.click();
  assert.equal(await menu.evaluate(details => details.open), true);
  assert.ok(await game.locator("#save").isVisible());
  assert.ok(await assist.isVisible());
  await game.locator("#load").click();
  await game.locator("#status").filter({hasText:"No quick save is available."}).waitFor();
  assert.equal(await menu.evaluate(details => details.open), true, "save and load feedback stays visible");
  assert.ok(await game.locator(".play-menu-body").evaluate(body => body.getBoundingClientRect().right <= innerWidth));
  await page.keyboard.press("Escape");
  assert.equal(await menu.evaluate(details => details.open), false);
  await toggle.click();
  const canvas = game.locator("#game canvas");
  await canvas.scrollIntoViewIfNeeded();
  // Find a visible part of the canvas outside the open menu.
  const point = await canvas.evaluate(node => {
    const {left, right, top, bottom} = node.getBoundingClientRect();
    const x = Math.min(right, innerWidth) - 4;
    for (let y = Math.min(bottom, innerHeight) - 4; y > Math.max(top, 0); y -= 4) {
      if (document.elementFromPoint(x, y) === node) return {x:x - left,y:y - top};
    }
    return null;
  });
  assert.ok(point, "the open menu leaves part of the game clickable");
  await canvas.click({position:point});
  assert.equal(await menu.evaluate(details => details.open), false);
  assert.ok(await game.locator("#game").evaluate(node => document.hasFocus() && node.contains(document.activeElement)));
  assert.ok(await worker.evaluate(() => self.Module?.HEAPU8?.length > 0), "the same guest survives menu use");
  console.log(JSON.stringify({...provenance,engine,entry,version:browser.version(),...summary,slotAAccepted:true,menuVerified:true}));
} finally {
  await browser?.close();
  child.kill();
  await exited;
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(directory, {recursive:true,force:true});
}
