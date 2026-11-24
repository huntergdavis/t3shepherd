#!/usr/bin/env node
// Real-Chromium check of the Workspace pending/Stay behaviour against a disposable fixture T3.
// Not part of `npm test`: it needs Playwright. Usage:
//   PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs node scripts/verify-workspace-browser.mjs [REPO_DIR]
// REPO_DIR defaults to the current directory; its server.mjs and public/ are exercised unmodified.
// Scratch data goes under os.tmpdir(): set TMPDIR to a project-specific workspace path to keep it out of /tmp.
// The upstream is a hand-written fixture, not a native T3 server. Exit code 1 means a check failed.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";

const repo = resolve(process.argv[2] || ".");
const playwright = process.env.PLAYWRIGHT;
if (!playwright) { console.error("Set PLAYWRIGHT to the playwright index.mjs path."); process.exit(2); }
const { chromium } = await import(playwright);
const { installBoundWebSocket } = await import(join(repo, "test/fixtures/bound-websocket.mjs"));
const SLOW_MS = Number(process.env.SLOW_MS || 3000);
const env = { environmentId: "env-A", orchestrationProtocolVersion: 2, capabilities: { issues: false } };
const json = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
const slow = { subresources: [], otherRequested: 0 };
const upstream = http.createServer((req, res) => {
  if (req.url === "/api/auth/session") return json(res, { authenticated: (req.headers.cookie || "").includes("paired"), permissions: ["access:write"] });
  if (req.url === "/.well-known/t3/environment") return json(res, env);
  if (req.url === "/api/auth/websocket-ticket/rpc") return json(res, { ticket: "fixture" });
  const doc = { "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'" };
  if (req.url === "/env-A/worker") {
    // Commits at once; the image keeps the load event waiting. After load the document navigates away to a
    // destination whose response is delayed, so that navigation stays pending for a while.
    res.writeHead(200, doc);
    return res.end(`<!doctype html><title>worker</title><p>T3 worker</p><img src="/slow.png"><script>
      addEventListener("load", () => { if (location.hash === "#leave") setTimeout(() => location.assign("/env-A/other"), 300); });</script>`);
  }
  // Phase 3: the request is redirected (same origin) to a sandboxed document, which Chromium commits before its
  // held image loads and which the desk cannot read (opaque origin).
  if (req.url === "/env-A/redirect") { res.writeHead(302, { location: "/env-A/opaque" }); return res.end(); }
  if (req.url === "/env-A/opaque") { res.writeHead(200, { "content-type": "text/html", "content-security-policy": "sandbox" }); return res.end("<!doctype html><title>opaque</title><img src='/opaque-image'>"); }
  if (req.url === "/opaque-image") return setTimeout(() => { if (!res.destroyed) res.end(""); }, 4000);
  if (req.url === "/env-A/other") { slow.otherRequested++; return setTimeout(() => { if (!res.destroyed) { res.writeHead(200, doc); res.end("<!doctype html><title>other</title><p>other</p>"); } }, 4000); }
  if (req.url.startsWith("/slow.png")) {
    const entry = { ended: false, closedEarly: false }; slow.subresources.push(entry);
    res.on("close", () => { if (!entry.ended) entry.closedEarly = true; });
    return setTimeout(() => { if (!res.destroyed) { entry.ended = true; res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.alloc(0)); } }, SLOW_MS);
  }
  json(res, {});
});
installBoundWebSocket(upstream, () => ({ environment: env, settings: { providerInstances: { shared: { driver: "pi", displayName: "Agent A" } } },
  shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot" }],
    threads: [{ id: "worker", projectId: "p", providerInstanceId: "shared", title: "Worker", status: "idle", updatedAt: "2026-11-21T00:00:00.000Z" }] } }));
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const deskPort = await new Promise((r) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const dataDir = mkdtempSync(join(tmpdir(), "verify-workspace-"));
const child = spawn(process.execPath, ["server.mjs"], { cwd: repo, stdio: "ignore",
  env: { ...process.env, PORT: String(deskPort), DESK_DATA: dataDir, T3_URL: "http://127.0.0.1:" + upstream.address().port } });
const origin = "http://127.0.0.1:" + deskPort;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [], report = { slowMs: SLOW_MS };
const check = (ok, message) => { if (!ok) failures.push(message); };
const browser = await chromium.launch({ headless: true });
const snapshot = (page) => page.evaluate(() => {
  const q = (id) => document.getElementById(id), frame = document.querySelector("iframe");
  const shown = (el) => (el ? (el.hidden ? "hidden" : "shown") : "absent");
  let path = null, ready = null;
  try { path = frame?.contentWindow?.location.pathname ?? null; ready = frame?.contentDocument?.readyState ?? null; } catch { path = "cross-origin"; }
  return { framePath: path, ready, pending: q("workspace-pending")?.textContent ?? "", pendingShown: shown(q("workspace-pending")), stay: shown(q("workspace-stay")),
    retry: shown(q("workspace-retry")), current: q("workspace-current")?.textContent ?? "", hash: location.hash };
});
try {
  for (let n = 0; n < 100; n++) { try { if ((await fetch(origin + "/desk/")).ok) break; } catch {} await sleep(50); }
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: "paired", value: "1", url: origin }]);
  const page = await context.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));

  // Phase 1: the requested document commits at once; its load waits on a slow subresource.
  await page.goto(origin + "/desk/#workspace/worker", { waitUntil: "domcontentloaded" });
  const timeline = [], t0 = Date.now();
  for (let i = 0; i < 80; i++) {
    const s = await snapshot(page); timeline.push({ t: Date.now() - t0, ...s });
    // about:blank is also "complete"; only the requested document finishing loading ends the sampling.
    if (s.ready === "complete" && s.framePath === "/env-A/worker") break;
    await sleep(100);
  }
  // Invariants on every sample once the requested document has committed (before load): never a false
  // "Destination unavailable", never Stay here. The status may lag the commit by up to one reconciliation
  // tick (200 ms monitor, 100 ms sampling, plus host load), so "current" is required within CURRENT_BOUND_MS of
  // the first committed sample, not on it.
  const CURRENT_BOUND_MS = 1000; // observed 0-486 ms across 80+ runs, longer under host load
  const committed = timeline.filter((s) => s.framePath === "/env-A/worker" && s.ready !== "complete");
  const firstCommit = committed[0], firstCurrent = timeline.find((s) => /^Current document: \/env-A\/worker$/.test(s.current.trim()));
  const lag = firstCommit && firstCurrent ? firstCurrent.t - firstCommit.t : null;
  report.phase1 = { samples: timeline.length, committedBeforeLoad: committed.length, currentLagMs: lag, boundMs: CURRENT_BOUND_MS };
  check(committed.length > 3, "the fixture must show the document committed before load");
  check(!timeline.some((s) => /Destination unavailable/.test(s.pending)), "commit-before-load must never show 'Destination unavailable'");
  check(!committed.some((s) => s.stay === "shown"), "Stay here must not be offered once the requested document committed");
  check(!committed.some((s) => s.pendingShown === "shown" && !/Navigation pending/.test(s.pending)), "no pending text other than the initial request may show after commit");
  check(lag !== null && lag <= CURRENT_BOUND_MS, `the committed document must be shown as current within ${CURRENT_BOUND_MS} ms of commit; lag ${lag}`);
  check(committed.filter((s) => s.t - firstCommit.t > CURRENT_BOUND_MS).every((s) => /Current document: \/env-A\/worker/.test(s.current)), "after the bound every committed sample must show the current document");
  check(slow.subresources.every((s) => !s.closedEarly), "no subresource load may be cut by the desk");

  // Phase 2: a real in-frame navigation stays pending; Stay here keeps the thread route across reload.
  await page.evaluate(() => { const f = document.querySelector("iframe"); f.contentWindow.location.hash = "#leave"; });
  await page.evaluate(() => document.querySelector("iframe").contentWindow.dispatchEvent(new Event("load")));
  let pendingSeen = false;
  for (let i = 0; i < 60 && !pendingSeen; i++) { const s = await snapshot(page); pendingSeen = s.stay === "shown" && /Navigation pending/.test(s.pending); if (!pendingSeen) await sleep(100); }
  report.phase2 = { pendingSeen, otherRequested: slow.otherRequested };
  if (pendingSeen) {
    // The status controls live in the host strip's collapsed "Host details"; a user opens it to reach Stay here.
    await page.getByText("Host details", { exact: true }).first().click().catch(() => {});
    await sleep(300);
    try { await page.locator("#workspace-stay").click({ timeout: 5000 }); }
    catch (error) { check(false, "Stay here could not be clicked: " + error.message.split("\n")[0]); }
    await sleep(800);
    const after = await snapshot(page);
    report.phase2.afterStay = after;
    check(after.hash === "#workspace/worker", "Stay here must keep #workspace/worker, got " + after.hash);
    check(after.framePath === "/env-A/worker", "Stay here must leave the current document in place");
    await page.reload({ waitUntil: "domcontentloaded" });
    await sleep(1500);
    const reloaded = await snapshot(page);
    report.phase2.afterReload = reloaded;
    check(reloaded.framePath === "/env-A/worker", "a reload must reopen the thread, not the T3 root; got " + reloaded.framePath);
  } else check(false, "the in-frame navigation never showed as pending (fixture or tracking problem)");
  check(errors.length === 0, "page errors: " + errors.join("; "));
  report.pageErrors = errors; report.timelineHead = timeline.slice(0, 6);

  // Phase 3: an unreadable committed document is terminal: no re-entry (stack overflow), no stale Retry or Stay.
  const opaquePage = await context.newPage();
  const opaqueErrors = []; opaquePage.on("pageerror", (e) => opaqueErrors.push(e.message));
  await opaquePage.goto(origin + "/desk/#workspace/redirect", { waitUntil: "domcontentloaded" });
  const opaque = []; const o0 = Date.now();
  for (let i = 0; i < 40; i++) { opaque.push({ t: Date.now() - o0, ...(await snapshot(opaquePage)) }); await sleep(100); }
  const settled = opaque.at(-1);
  report.phase3 = { final: settled, errors: opaqueErrors, samples: opaque.map((x) => [x.t, x.framePath, x.pendingShown, x.retry, x.stay, x.pending.slice(0, 24)]) };
  check(opaqueErrors.length === 0, "an unreadable committed document must not raise page errors: " + opaqueErrors.join("; "));
  // Reconciliation lags the commit by at most one tick; measure from the commit, not from page start.
  const opaqueCommit = opaque.find((s) => s.framePath === "cross-origin");
  check(Boolean(opaqueCommit), "the sandboxed document must commit during the sampling window");
  const held = opaque.filter((s) => opaqueCommit && s.t > opaqueCommit.t + CURRENT_BOUND_MS && s.t < opaqueCommit.t + 3000); // committed, image still held (4 s)
  check(held.length > 5 && held.every((s) => /Destination unavailable/.test(s.pending) && s.pendingShown === "shown"), "while the unreadable document is committed but not loaded the destination is unavailable");
  check(opaque.filter((s) => opaqueCommit && s.t > opaqueCommit.t + CURRENT_BOUND_MS).every((s) => s.retry !== "shown" && s.stay !== "shown"), `no Retry or Stay may remain more than ${CURRENT_BOUND_MS} ms after an unreadable document commits`);
  check(!opaque.some((s) => s.stay === "shown"), "Stay here is never offered for an unreadable committed document");
  check(settled.retry !== "shown" && settled.stay !== "shown" && !/Maximum call stack/.test(JSON.stringify(settled)), "after load the controls stay withdrawn");
  await opaquePage.close();
} finally {
  await browser.close(); child.kill("SIGTERM"); await once(child, "exit").catch(() => {});
  upstream.closeAllConnections(); upstream.close(); rmSync(dataDir, { recursive: true, force: true });
}
console.log(JSON.stringify({ ...report, failures }, null, 1));
process.exit(failures.length ? 1 : 0);
