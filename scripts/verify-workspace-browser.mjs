#!/usr/bin/env node
// Real-Chromium Workspace continuity and layout checks against a disposable fixture T3.
// Not part of `npm test`: it needs Playwright. Usage:
//   PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs [CHROMIUM=/path/to/headless_shell] node scripts/verify-workspace-browser.mjs [REPO_DIR]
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
const env = { environmentId: "env-A", orchestrationProtocolVersion: 2, capabilities: { issues: false } };
const json = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
const terminal = { documents: 0, connections: 0, sessions: new Map() };
const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, "http://fixture");
  if (req.url === "/api/auth/session") return json(res, { authenticated: (req.headers.cookie || "").includes("paired"), permissions: ["access:write"] });
  if (req.url === "/.well-known/t3/environment") return json(res, env);
  if (req.url === "/api/auth/websocket-ticket/rpc") return json(res, { ticket: "fixture" });
  const doc = { "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'" };
  if (url.pathname === "/v1/sessions") return json(res, { sessions: [] });
  if (url.pathname === "/v1/status") return json(res, { sessions: 0, chunks: 0, queue_depth: 0 });
  if (url.pathname === "/env-A/continuity" || url.pathname === "/env-A/terminal-state") {
    terminal.documents++;
    res.writeHead(200, { ...doc, "cache-control": "no-store" });
    return res.end(`<!doctype html><title>Workspace continuity fixture</title>
      <textarea aria-label="Terminal draft"></textarea><button>Echo fixture input</button>
      <pre id="terminal-output"></pre><div style="height: 1500px"></div>
      <script>
        let session;
        const stream = new EventSource("/fixture-terminal-stream");
        stream.addEventListener("session", e => { session = e.data; document.body.dataset.session = session; });
        stream.onmessage = e => { document.querySelector("pre").textContent += e.data + String.fromCharCode(10); };
        document.querySelector("button").onclick = () => fetch("/fixture-terminal-echo?session=" +
          encodeURIComponent(session) + "&text=" + encodeURIComponent(document.querySelector("textarea").value));
      </script>`);
  }
  if (url.pathname === "/fixture-terminal-stream") {
    const session = String(++terminal.connections);
    terminal.sessions.set(session, res);
    res.on("close", () => terminal.sessions.delete(session));
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    return res.write("event: session\ndata: " + session + "\n\n");
  }
  if (url.pathname === "/fixture-terminal-echo") {
    const session = terminal.sessions.get(url.searchParams.get("session"));
    if (!session) { res.writeHead(409); return res.end(); }
    session.write("data: " + JSON.stringify(url.searchParams.get("text")) + "\n\n");
    res.writeHead(204);
    return res.end();
  }
  if (req.url === "/env-A/worker") {
    // Commits at once; the image keeps the load event waiting, so the document is committed but not loaded for a while.
    res.writeHead(200, doc);
    return res.end(`<!doctype html><title>worker</title><p>T3 worker</p><img src="/slow.png">`);
  }
  if (req.url.startsWith("/slow.png")) return setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.alloc(0)); } }, 3000);
  json(res, {});
});
installBoundWebSocket(upstream, () => ({ environment: env, settings: { providerInstances: { shared: { driver: "pi", displayName: "Agent A" } } },
  shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot" }],
    threads: [{ id: "worker", projectId: "p", providerInstanceId: "shared", title: "Worker", status: "idle", updatedAt: "2026-11-21T00:00:00.000Z" }] } }));
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const deskPort = await new Promise((r) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const dataDir = mkdtempSync(join(tmpdir(), "verify-workspace-"));
const child = spawn(process.execPath, ["server.mjs"], { cwd: repo, stdio: "ignore",
  env: { ...process.env, PORT: String(deskPort), DESK_DATA: dataDir, DESK_PLAY_URL: "",
    T3_URL: "http://127.0.0.1:" + upstream.address().port,
    RECALL_URL: "http://127.0.0.1:" + upstream.address().port, SHEEP_RECALL_TOKEN: "fixture" } });
const origin = "http://127.0.0.1:" + deskPort;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [], report = {};
const check = (ok, message) => { if (!ok) failures.push(message); };
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}) });
try {
  for (let n = 0; n < 100; n++) { try { if ((await fetch(origin + "/desk/")).ok) break; } catch {} await sleep(50); }
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: "paired", value: "1", url: origin }]);
  const page = await context.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));

  // Phase 1: switch to Projects and Memory with an active, stateful fixture connection.
  const continuity = await context.newPage();
  await continuity.goto(origin + "/desk/#workspace/continuity", { waitUntil: "domcontentloaded" });
  const terminalFrame = continuity.frameLocator("#workspace iframe");
  const draft = terminalFrame.getByRole("textbox", { name: "Terminal draft" });
  const echo = terminalFrame.getByRole("button", { name: "Echo fixture input" });
  const output = terminalFrame.locator("#terminal-output");
  await terminalFrame.locator("body[data-session]").waitFor();
  await draft.fill("first fixture echo");
  await echo.click();
  await terminalFrame.getByText('"first fixture echo"', { exact: true }).waitFor();
  await draft.fill("retained terminal draft");
  const initial = await continuity.evaluate(() => {
    const frame = document.querySelector("#workspace iframe");
    const doc = frame.contentDocument;
    frame.contentWindow.history.pushState(null, "", "/env-A/terminal-state");
    frame.contentWindow.scrollTo(0, 120);
    const state = window.fixtureWorkspace = { frame, doc, writes: 0 };
    new MutationObserver(records => { state.writes += records.length; })
      .observe(frame, { attributes: true, attributeFilter: ["src"] });
    return { session: doc.body.dataset.session, scroll: frame.contentWindow.scrollY, src: frame.getAttribute("src") };
  });

  await continuity.locator("#projects-toggle").click();
  const projects = continuity.getByRole("region", { name: "Projects", exact: true });
  await projects.waitFor({ state: "visible" });
  await projects.getByRole("link", { name: "Memory — all projects", exact: true }).click();
  await continuity.getByRole("heading", { name: "Memory", exact: true }).waitFor();
  await continuity.getByText("0 sessions · 0 chunks · 0 queued", { exact: true }).waitFor();
  // Exercise the Projects deep link too, then resume Workspace without an explicit destination.
  await continuity.evaluate(() => { location.hash = "#projects/p"; });
  await continuity.waitForFunction(() => document.querySelector("#content").hidden);
  await projects.waitFor({ state: "visible" });
  await continuity.evaluate(() => {
    const content = document.querySelector("#content");
    new MutationObserver((_, observer) => {
      if (!content.hidden) return;
      window.fixtureWorkspace.resumed = true;
      observer.disconnect();
    }).observe(content, { attributes: true, attributeFilter: ["hidden"] });
    location.hash = "#workspace";
  });
  await continuity.waitForFunction(() => window.fixtureWorkspace.resumed);

  const after = await continuity.evaluate(() => {
    const frame = document.querySelector("#workspace iframe");
    const state = window.fixtureWorkspace, doc = frame.contentDocument;
    return { sameFrame: frame === state.frame, sameDocument: doc === state.doc,
      session: doc.body.dataset.session, path: frame.contentWindow.location.pathname,
      src: frame.getAttribute("src"), writes: state.writes, scroll: frame.contentWindow.scrollY,
      draft: doc.querySelector("textarea")?.value, output: doc.querySelector("pre")?.textContent };
  });
  report.continuity = { initial, after, documentRequests: terminal.documents,
    connectionAttempts: terminal.connections, activeSessions: terminal.sessions.size };
  check(after.sameFrame && after.sameDocument, "desk navigation must retain the iframe and its document");
  check(after.path === "/env-A/terminal-state" && after.src === initial.src && after.writes === 0,
    "desk navigation must retain the live thread path with zero src assignments");
  check(initial.scroll > 0 && after.scroll === initial.scroll, `desk navigation must retain the fixture scroll position (${initial.scroll} before, ${after.scroll} after)`);
  check(after.draft === "retained terminal draft" && after.output?.includes('"first fixture echo"'),
    "desk navigation must retain the fixture draft and output");
  check(initial.session === after.session && terminal.connections === 1 && terminal.sessions.size === 1 &&
    terminal.documents === 1, "desk navigation must keep exactly one fixture document and terminal connection");
  if (after.sameDocument && initial.session === after.session) {
    await echo.click();
    await terminalFrame.getByText(/"retained terminal draft"/).waitFor();
    report.continuity.outputAfterResume = await output.textContent();
  }
  check(errors.length === 0, "page errors: " + errors.join("; "));
  await continuity.close();

  // Phase 2: the pending monitor (every 200 ms) reconciles a document that committed before load. The workspace shows no
  // navigation state any more, so the frame's own data attributes are what is read: the requested destination stops being
  // pending while the document is still loading, and is never mistaken for an unknown navigation.
  const monitorPage = await context.newPage();
  await monitorPage.goto(origin + "/desk/#workspace/worker", { waitUntil: "domcontentloaded" });
  const samples = [], m0 = Date.now();
  for (let i = 0; i < 60; i++) {
    const sample = await monitorPage.evaluate(() => {
      const frame = document.querySelector("#workspace iframe");
      let path = null, ready = null;
      try { path = frame.contentWindow.location.pathname; ready = frame.contentDocument.readyState; } catch { path = "cross-origin"; }
      return { path, ready, pending: frame.dataset.pendingPath ?? null, unknown: frame.dataset.unknownNavigation ?? null };
    });
    samples.push({ t: Date.now() - m0, ...sample });
    if (sample.ready === "complete" && sample.path === "/env-A/worker") break;
    await sleep(100);
  }
  const committed = samples.filter((x) => x.path === "/env-A/worker" && x.ready !== "complete");
  const reconciled = committed.find((x) => x.pending === null);
  report.monitor = { samples: samples.length, committedBeforeLoad: committed.length, reconciledAtMs: reconciled ? reconciled.t : null, firstCommitMs: committed[0]?.t ?? null };
  check(committed.length > 3, "the fixture must show the document committed before load");
  check(Boolean(reconciled), "the pending monitor must reconcile the committed document before load");
  check(reconciled && committed[0] && reconciled.t - committed[0].t <= 1000, `the committed document must stop being pending within 1000 ms of its commit (${reconciled && committed[0] ? reconciled.t - committed[0].t : "never"} ms)`);
  check(!samples.some((x) => x.unknown !== null), "a requested document that committed before load must never be marked unknown");
  await monitorPage.close();

  // Phase 3 (#114): the workspace fills the remaining viewport with the host details closed, open, closed and open
  // again, at a wide and a narrow viewport. Geometry is measured in the browser, not read from CSS.
  report.layout = {};
  for (const [label, viewport] of [["wide", { width: 1280, height: 900 }], ["narrow", { width: 390, height: 700 }]]) {
    const layoutContext = await browser.newContext({ viewport });
    await layoutContext.addCookies([{ name: "paired", value: "1", url: origin }]);
    const layout = await layoutContext.newPage();
    await layout.goto(origin + "/desk/#workspace/continuity", { waitUntil: "domcontentloaded" });
    await layout.locator("#workspace iframe").waitFor();
    await layout.frameLocator("#workspace iframe").locator("body[data-session]").waitFor();
    const geometry = () => layout.evaluate(() => {
      const frame = document.querySelector("#workspace iframe").getBoundingClientRect(), host = document.getElementById("desk-host");
      return { viewportWidth: innerWidth, iframeWidth: Math.round(frame.width), iframeLeft: Math.round(frame.left), iframeRight: Math.round(frame.right), viewportHeight: innerHeight, iframeTop: Math.round(frame.top), iframeBottom: Math.round(frame.bottom), iframeHeight: Math.round(frame.height),
        belowIframe: Math.round(innerHeight - frame.bottom), hostOpen: !host.hidden, hostBottom: host.hidden ? null : Math.round(host.getBoundingClientRect().bottom),
        pageScroll: document.documentElement.scrollHeight - innerHeight };
    });
    const hostOpen = () => layout.evaluate(() => !document.getElementById("desk-host").hidden);
    const toggleHost = async () => {
      if (await layout.locator("#host-toggle").isVisible()) await layout.locator("#host-toggle").click();
      else { await layout.locator("#panels-toggle").click(); await layout.locator("#host-check").click(); await layout.locator("#panels-toggle").click(); }
      await layout.waitForTimeout(250);
    };
    const steps = [["closed", await geometry()]];
    for (const name of ["open", "closed", "open"]) {
      const before = await hostOpen();
      await toggleHost();
      check((await hostOpen()) !== before, `${label}: the host details must toggle to ${name}`);
      steps.push([name, await geometry()]);
    }
    report.layout[label] = steps.map(([name, g]) => ({ step: name, ...g }));
    for (const [name, g] of steps) {
      // The only space allowed under the iframe is the page's own bottom padding (0.4em) and the iframe border.
      check(g.belowIframe >= 0 && g.belowIframe <= 16, `${label}/${name}: the workspace must fill the viewport (gap under the iframe ${g.belowIframe}px)`);
      check(g.pageScroll <= 1, `${label}/${name}: the page must not scroll (${g.pageScroll}px)`);
      // Width (the main element has auto margins): the iframe spans the page, less only the page's own side padding (1vw each).
      check(g.iframeWidth >= g.viewportWidth * 0.95, `${label}/${name}: the iframe must span the viewport width (${g.iframeWidth}px of ${g.viewportWidth}px)`);
      check(Math.abs(g.iframeLeft - (g.viewportWidth - g.iframeRight)) <= 2, `${label}/${name}: the iframe must be centred, not pushed to a side (${g.iframeLeft}px left, ${g.viewportWidth - g.iframeRight}px right)`);
      check(g.iframeHeight >= 150, `${label}/${name}: the iframe must keep a usable height (${g.iframeHeight}px)`);
      if (g.hostOpen) check(g.iframeTop >= g.hostBottom - 1, `${label}/${name}: the iframe must start below the open host details`);
    }
    const closed = steps.filter(([name]) => name === "closed").map(([, g]) => g.iframeHeight);
    const opened = steps.filter(([name]) => name === "open").map(([, g]) => g.iframeHeight);
    check(Math.abs(closed[0] - closed[1]) <= 2, `${label}: closing again must restore the closed height (${closed.join(" vs ")})`);
    check(Math.abs(opened[0] - opened[1]) <= 2, `${label}: opening again must give the same open height (${opened.join(" vs ")})`);
    check(closed[0] > opened[0], `${label}: the iframe must be taller with the details closed (${closed[0]} vs ${opened[0]})`);
    await layoutContext.close();
  }
} finally {
  await browser.close(); child.kill("SIGTERM"); await once(child, "exit").catch(() => {});
  upstream.closeAllConnections(); upstream.close(); rmSync(dataDir, { recursive: true, force: true });
}
console.log(JSON.stringify({ ...report, failures }, null, 1));
process.exit(failures.length ? 1 : 0);
