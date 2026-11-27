// Opt-in real-game check. Supply a disposable private Slot A bundle, the
// verified public runtime, and the path to Playwright. Never uses live data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { playRuntimeIdentity } from "../lib/play-runtime.mjs";
import { installBoundWebSocket } from "../test/fixtures/bound-websocket.mjs";

const [runtime, fixture, engine] = process.argv.slice(2);
assert.ok(process.env.PLAYWRIGHT && runtime && fixture && ["chromium", "webkit"].includes(engine),
  "Set PLAYWRIGHT and pass <runtime directory> <private Slot A bundle> chromium|webkit");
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
const origin = "http://127.0.0.1:" + port;
const directory = await mkdtemp(join(tmpdir(), "desk-codeword-"));
const child = spawn(process.execPath, ["server.mjs"], {
  cwd:new URL("../", import.meta.url), stdio:"ignore",
  env:{PATH:process.env.PATH, PORT:String(port), DESK_DATA:directory,
    T3_URL:"http://127.0.0.1:"+upstreamPort, DESK_PLAY_ENVIRONMENT_ID:environment.environmentId,
    DESK_PLAY_SAVE_ID:identity, DESK_PLAY_RUNTIME_DIR:resolve(runtime), DESK_PLAY_MEDIA:media},
});
const exited = once(child, "exit");
let browser;
try {
  let ready;
  for (let i=0; i<150 && !ready; i++) {
    try { ready = (await fetch(origin+"/desk/", {signal:AbortSignal.timeout(500)})).ok; }
    catch { await wait(75); }
  }
  assert.ok(ready, "The disposable desk started");
  browser = await browserType.launch(engine === "chromium" && process.env.CHROMIUM ?
    {executablePath:process.env.CHROMIUM} : {});
  const context = await browser.newContext();
  await context.addCookies([{name:"fixture",value:"owner",url:origin}]);
  await context.addInitScript(() => {
    window.inputSummary = {down:0, up:0, returns:0, unfocused:0};
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      postMessage(message, ...rest) {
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
  });
  const page = await context.newPage();
  await page.goto(origin+"/desk/");
  await page.locator("#play-toggle").click();
  const game = page.frameLocator('iframe[title="Pool of Radiance"]')
    .frameLocator('iframe[title="DOS game"]');
  await game.getByText("Codeword entered once.", {exact:true}).waitFor({timeout:210_000});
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
  console.log(JSON.stringify({engine,version:browser.version(),...summary,slotAAccepted:true}));
} finally {
  await browser?.close();
  child.kill();
  await exited;
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(directory, {recursive:true,force:true});
}
