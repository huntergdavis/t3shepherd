#!/usr/bin/env node
// Real-Chromium check of the #403/#422 embedded GoModel dashboard: the real
// Desk, the real sidecar over a private Unix socket and the real pinned embed
// artifact, against a fake T3 and a synthetic GoModel gateway on loopback.
// It opens every sidebar page, tries writes, and looks for planted secrets.
// Not part of `npm test`: it needs Playwright and a built artifact. Usage:
//   PLAYWRIGHT=/path/to/playwright/index.mjs [CHROMIUM=/path/to/chrome] \
//   GOMODEL_DASHBOARD_ARTIFACT=/abs/artifact GOMODEL_DASHBOARD_ARTIFACT_SHA256=<pin> \
//   node scripts/verify-gomodel-dashboard-browser.mjs [REPORT.json]
// Scratch goes under os.tmpdir(); set TMPDIR to a workspace path. Exit 1 means a check failed.
import http from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MEDIA_ID, PLANTED_VALUES, serveSyntheticExtras, syntheticAdmin } from "../test/fixtures/gomodel-dashboard-upstream.mjs";
import { installBoundWebSocket } from "../test/fixtures/bound-websocket.mjs";

const repo = resolve(new URL("..", import.meta.url).pathname);
const reportPath = process.argv[2];
const { PLAYWRIGHT, GOMODEL_DASHBOARD_ARTIFACT: artifact, GOMODEL_DASHBOARD_ARTIFACT_SHA256: pin } = process.env;
if (!PLAYWRIGHT || !artifact || !pin) { console.error("Set PLAYWRIGHT, GOMODEL_DASHBOARD_ARTIFACT and GOMODEL_DASHBOARD_ARTIFACT_SHA256."); process.exit(2); }
const { chromium } = await import(PLAYWRIGHT);
const key = "sk_gom_SYNTHETIC_DASHBOARD_BEARER_403_browser";
const planted = "sk_gom_PLANTED_IN_BROWSER_STORAGE";
const env = { environmentId: "env-A", orchestrationProtocolVersion: 2, capabilities: { issues: false } };
const json = (res, body, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [], report = { checks: [] };
const check = (ok, message) => { report.checks.push({ ok: Boolean(ok), message }); if (!ok) failures.push(message); };

const t3 = http.createServer((req, res) => {
  if (req.url === "/api/auth/session") return json(res, { authenticated: (req.headers.cookie || "").includes("paired"), permissions: ["access:write"] });
  if (req.url === "/.well-known/t3/environment") return json(res, env);
  if (req.url === "/api/auth/websocket-ticket/rpc") return json(res, { ticket: "fixture" });
  json(res, {});
});
installBoundWebSocket(t3, () => ({ environment: env, settings: { providerInstances: {} },
  shell: { snapshotSequence: 1, projects: [{ id: "p", title: "Pilot" }], threads: [] } }));
const upstreamRequests = [];
let failRead = null; // (path, query) => true fails that read with a 503
const liveStreams = []; // gateway live log connections, to see them close
const upstream = http.createServer((req, res) => {
  upstreamRequests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
  const [path, query = ""] = req.url.split("?");
  if (failRead?.(path, query)) return json(res, { error: "synthetic partial failure" }, 503);
  if (serveSyntheticExtras(req, res, { streams: liveStreams })) return;
  const body = syntheticAdmin(path, query);
  if (body === undefined) return json(res, { error: "not in fixture" }, 404);
  json(res, body);
});
const unrelated = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><title>unrelated</title><iframe id="victim" src="${unrelated.target}"></iframe>`);
});
const t3Port = await listen(t3), upstreamPort = await listen(upstream);
const reserve = http.createServer();
const deskPort = await listen(reserve);
await new Promise((r) => reserve.close(r));
const origin = "http://127.0.0.1:" + deskPort;
unrelated.target = origin + "/desk/gomodel/admin/dashboard/usage/costs";
const unrelatedPort = await listen(unrelated);

const scratch = mkdtempSync(join(tmpdir(), "verify-gmdash-"));
const run = join(scratch, "run"), creds = join(scratch, "creds");
mkdirSync(run, { mode: 0o700 }); chmodSync(run, 0o700);
mkdirSync(creds, { mode: 0o700 });
writeFileSync(join(creds, "gomodel-dashboard-key"), key + "\n", { mode: 0o400 });
const children = [];
const logs = { desk: "", sidecar: "" };
function startSidecar() {
  // The test-only entry takes the fixture gateway port; production's is fixed.
  const child = spawn(process.execPath, ["test/fixtures/gomodel-dashboard-sidecar.mjs", String(upstreamPort)], { cwd: repo,
    env: { PATH: process.env.PATH, RUNTIME_DIRECTORY: run, CREDENTIALS_DIRECTORY: creds, GOMODEL_DASHBOARD_ARTIFACT: artifact,
      GOMODEL_DASHBOARD_ARTIFACT_SHA256: pin } });
  child.stdout.on("data", (c) => { logs.sidecar += c; });
  child.stderr.on("data", (c) => { logs.sidecar += c; });
  children.push(child);
  return child;
}
let sidecar = startSidecar();
const desk = spawn(process.execPath, ["server.mjs"], { cwd: repo,
  env: { PATH: process.env.PATH, PORT: String(deskPort), DESK_DATA: join(scratch, "desk"), DESK_PLAY_URL: "",
    T3_URL: "http://127.0.0.1:" + t3Port, DESK_GOMODEL_DASHBOARD_SOCKET: join(run, "dashboard.sock") } });
desk.stdout.on("data", (c) => { logs.desk += c; });
desk.stderr.on("data", (c) => { logs.desk += c; });
children.push(desk);

let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}) });
  for (let n = 0; n < 100 && !existsSync(join(run, "dashboard.sock")); n++) await sleep(50);
  for (let n = 0; n < 100; n++) { try { if ((await fetch(origin + "/desk/")).ok) break; } catch {} await sleep(50); }

  for (const storage of ["empty", "planted"]) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, timezoneId: "America/Los_Angeles" });
    await context.addCookies([{ name: "paired", value: "1", url: origin }]);
    if (storage === "planted")
      await context.addInitScript(([k]) => { try { localStorage.setItem("gomodel_api_key", k); } catch {} }, [planted]);
    const network = [], consoleLines = [], bodies = [];
    context.on("request", (request) => network.push({ url: request.url(), method: request.method(), headers: request.headers(), frame: request.frame()?.url() }));
    context.on("response", (response) => {
      const entry = network.findLast((item) => item.url === response.url() && item.status === undefined);
      if (entry) entry.status = response.status();
      // Every data answer is kept to search for planted secrets and the key.
      if (response.url().startsWith(origin + "/desk/gomodel/admin/") && !response.url().includes("/admin/static/") &&
          !response.url().includes("/admin/live/logs"))
        bodies.push(Promise.race([response.text().then((text) => ({ url: response.url(), text })),
          sleep(10000).then(() => ({ url: response.url(), text: "", unread: true }))]).catch(() => ({ url: response.url(), text: "", unread: true })));
    });
    const page = await context.newPage();
    page.on("console", (m) => consoleLines.push(m.text()));
    page.on("pageerror", (e) => consoleLines.push("pageerror: " + e.message));
    await page.clock.install({ time: new Date("2026-12-08T20:00:00Z") });
    await page.goto(origin + "/desk/", { waitUntil: "domcontentloaded" });
    await page.locator("#roi-toggle").waitFor({ state: "visible", timeout: 15000 });
    await page.waitForFunction(() => document.querySelector("#roi-toggle") && !document.querySelector("#roi-toggle").disabled);
    await page.locator("#roi-toggle").click();
    const panel = page.locator("#desk-roi");
    await panel.locator("iframe").waitFor({ timeout: 20000 });
    // #421: no visible heading or caption above the embedded dashboard.
    check(await panel.locator(":scope > :not(.roi-status):not(.roi-frame)").count() === 0 &&
      !(await panel.locator("h1, h2, h3").count()) && (await panel.getAttribute("aria-label")) === "Cost & ROI",
      storage + ": no panel heading or caption; the section keeps its accessible name");
    const frame = page.frameLocator("#desk-roi iframe");
    await frame.getByRole("heading", { name: "Usage Analytics" }).waitFor({ timeout: 30000 });
    await page.waitForTimeout(3000);
    const frameText = await frame.locator("body").innerText();
    if (reportPath) await page.screenshot({ path: reportPath.replace(/\.json$/, "") + "-" + storage + ".png" });
    check(/4\.80|\$4\.8/.test(frameText), storage + ": total cost from the synthetic summary is rendered");
    check(!(await frame.locator("input[type=password]").count()), storage + ": no key input");
    check(!/Enter API key|Authentication required/i.test(frameText), storage + ": no API key prompt");
    check(!(await frame.locator("dialog[open], [role=dialog]").count()), storage + ": no dialog open");
    check(!(await frame.locator("nav.embed-nav").count()), storage + ": no custom embed nav");
    // Native weekly, monthly and yearly period labels reach the frame intact, usage and cache.
    const periods = await page.frames().find((f) => f.url().includes("/desk/gomodel/"))?.evaluate(async () => {
      const out = {};
      for (const interval of ["daily", "weekly", "monthly", "yearly"])
        for (const path of ["/desk/gomodel/admin/usage/daily", "/desk/gomodel/admin/cache/overview"]) {
          const response = await fetch(path + "?days=365&interval=" + interval);
          const body = response.ok ? await response.json() : null;
          out[interval + " " + path.split("/").slice(-2).join("/")] = response.status === 200
            ? (Array.isArray(body) ? body : body.daily).map((row) => row.date).join(",") : "HTTP " + response.status;
        }
      return out;
    });
    check(periods && Object.values(periods).every((labels) => /^\d{4}/.test(labels)) &&
      periods["weekly usage/daily"].includes("-W") && periods["monthly cache/overview"] === "2026-11,2026-12" &&
      periods["yearly usage/daily"] === "2025,2026", storage + ": native period labels: " + JSON.stringify(periods));
    // #422: GoModel's own sidebar, with every page reachable through the Desk.
    const embedded = page.frames().find((f) => f.url().includes("/desk/gomodel/"));
    const pages = await frame.locator("a[href^='/desk/gomodel/admin/dashboard/']").evaluateAll((links) =>
      [...new Set(links.map((a) => a.getAttribute("href")))]);
    const expectedPages = ["overview", "providers-config", "models", "playground", "requests", "usage", "budgets",
      "rate-limits", "auth-keys", "users", "workflows", "guardrails", "mcp-servers", "settings"];
    check(expectedPages.every((name) => pages.includes("/desk/gomodel/admin/dashboard/" + name)),
      storage + ": sidebar links every page: " + pages.join(", "));
    report[storage + "Pages"] = {};
    for (const href of pages) {
      const before = network.length, errorsBefore = consoleLines.filter((l) => l.startsWith("pageerror")).length;
      await frame.locator(`a[href='${href}']`).first().click();
      await page.waitForFunction((h) => [...document.querySelectorAll("iframe")].some((f) => f.contentWindow?.location.pathname === h), href, { timeout: 15000 });
      await page.waitForTimeout(2500);
      const text = await frame.locator("main").innerText();
      const reads = network.slice(before).filter((n) => n.url.startsWith(origin + "/desk/gomodel/admin/") && !n.url.includes("/admin/static/"));
      // A live log stream the page itself replaced before its headers arrived has no status yet.
      const failed = reads.filter((n) => n.status !== 200 && !(n.url.includes("/admin/live/logs?") && n.status === undefined));
      const errors = consoleLines.filter((l) => l.startsWith("pageerror")).slice(errorsBefore);
      const heading = (await frame.locator("main h1, main h2").first().innerText().catch(() => "")).trim();
      report[storage + "Pages"][href.split("/").pop()] = { heading, reads: reads.map((n) => n.method + " " + n.url.slice(origin.length) + " " + n.status) };
      check(heading && !text.includes("GoModel dashboard unavailable") && failed.length === 0 && errors.length === 0,
        storage + ": page " + href.split("/").pop() + " loads (" + heading + "): " + JSON.stringify({ failed: failed.map((n) => [n.url, n.status]), errors }));
    }
    // Write controls fail cleanly: every write the pages could send is refused with 405 before the sidecar.
    const writes = await embedded.evaluate(async () => {
      const out = {};
      for (const [method, path] of [["POST", "/admin/auth-keys"], ["PUT", "/admin/provider-credentials"],
        ["DELETE", "/admin/provider-credentials/anthropic"], ["PUT", "/admin/budgets"], ["POST", "/admin/budgets/reset"],
        ["PUT", "/admin/users"], ["DELETE", "/admin/mcp-servers/fixture-mcp"], ["POST", "/admin/workflows"],
        ["PUT", "/admin/runtime/settings/x"], ["POST", "/admin/usage/recalculate-pricing"], ["PATCH", "/admin/guardrails"],
        ["POST", "/v1/chat/completions"]]) {
        const response = await fetch("/desk/gomodel" + path, { method, headers: { "content-type": "application/json" }, body: "{}" });
        // Read the refusal: an unread body keeps Chromium's load open.
        out[method + " " + path] = response.status + " " + (await response.text());
      }
      return out;
    });
    check(Object.values(writes).every((answer) => answer.startsWith("405 ") && answer.includes("Not available in the embedded GoModel dashboard")),
      storage + ": writes refused with 405: " + JSON.stringify(writes));
    // Stored media and the invoice export read through the Desk (VP ruling 2026-12-09).
    const downloads = await embedded.evaluate(async (mediaId) => {
      const media = await fetch("/desk/gomodel/admin/media/" + mediaId);
      const invoice = await fetch("/desk/gomodel/admin/usage/invoice?format=csv&days=30");
      return { media: [media.status, media.headers.get("content-type"), (await media.blob()).size],
        invoice: [invoice.status, invoice.headers.get("content-disposition"), (await invoice.text()).split("\n")[0]] };
    }, MEDIA_ID);
    check(downloads.media[0] === 200 && downloads.media[1] === "image/png" && downloads.media[2] > 0 &&
      downloads.invoice[0] === 200 && /gomodel-invoice-2026-12\.csv/.test(downloads.invoice[1]) && downloads.invoice[2].startsWith("row_type"),
      storage + ": media and invoice downloads: " + JSON.stringify(downloads));
    // Back to Overview through the sidebar.
    await frame.locator("a[href='/desk/gomodel/admin/dashboard/overview']").first().click();
    await frame.getByRole("heading", { name: "Usage Overview" }).waitFor({ timeout: 15000 });
    await page.waitForTimeout(1500);
    const own = network.filter((n) => n.url.startsWith(origin + "/desk/gomodel/"));
    const external = network.filter((n) => !n.url.startsWith(origin + "/") && !n.url.startsWith("data:") && !n.url.startsWith("blob:"));
    check(own.length > 0 && own.filter((n) => n.method === "GET").every((n) => n.status === 200), storage + ": every dashboard read answered 200: " +
      JSON.stringify(own.filter((n) => n.status !== 200).map((n) => [n.url, n.status])));
    check(external.length === 0, storage + ": no external requests: " + JSON.stringify(external.map((n) => n.url)));
    check(network.every((n) => !JSON.stringify(n.headers).includes(key) && !JSON.stringify(n.headers).includes(planted)),
      storage + ": no browser request carries the gateway or planted key");
    check(own.every((n) => !("authorization" in n.headers)), storage + ": the embedded client sends no Authorization");
    const answers = await Promise.all(bodies);
    check(!answers.some((a) => a.unread), storage + ": every dashboard answer was read: " + answers.filter((a) => a.unread).map((a) => a.url));
    const leaks = answers.filter(({ text }) => text.includes(key) || PLANTED_VALUES.some((value) => text.includes(value)));
    check(answers.length > 20 && leaks.length === 0, storage + ": no planted secret or gateway key in " + answers.length +
      " dashboard answers: " + leaks.map((l) => l.url).join(", "));
    const stored = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage }, cookie: document.cookie }));
    check(!JSON.stringify(stored).includes(key), storage + ": gateway key absent from browser storage");
    check(storage === "planted" || !("gomodel_api_key" in stored.local), storage + ": the embed never writes gomodel_api_key");
    const cookies = await context.cookies();
    check(cookies.every((c) => c.name === "paired"), storage + ": no cookie set by the dashboard: " + cookies.map((c) => c.name));
    check(!consoleLines.some((l) => /Content Security Policy|Refused to/i.test(l)), storage + ": no CSP violations: " +
      consoleLines.filter((l) => /Content Security Policy|Refused to/i.test(l)).join(" | "));
    report[storage] = { dashboardRequests: [...new Set(own.map((n) => n.method + " " + n.url.slice(origin.length).split("?")[0] + " " + n.status))].sort(),
      console: consoleLines.filter((l) => !/Download the Svelte|devtools/i.test(l)).slice(0, 30) };

    const liveReads = own.filter((n) => n.url.includes("/admin/live/logs"));
    check(liveReads.length > 0 && liveReads.every((n) => n.method === "GET" && n.status === 200) &&
      liveStreams.some((stream) => !stream.closed), storage + ": the live log stream is open through the Desk: " +
      JSON.stringify(liveReads.map((n) => [n.url.slice(origin.length), n.status])));
    if (storage === "empty") {
      // Closing the panel drops the frame; the down state replaces it, never old figures.
      await page.locator("#roi-toggle").click();
      check(!(await page.locator("#desk-roi iframe").count()), "closed panel holds no dashboard frame");
      for (let n = 0; n < 100 && liveStreams.some((stream) => !stream.closed); n++) await sleep(50);
      check(liveStreams.every((stream) => stream.closed), "closing the panel closes every gateway live log stream");
      sidecar.kill(); await new Promise((r) => sidecar.once("exit", r));
      await page.locator("#roi-toggle").click();
      await panel.getByText("GoModel dashboard unavailable.", { exact: true }).waitFor({ timeout: 15000 });
      check(!(await page.locator("#desk-roi iframe").count()), "sidecar down: explicit unavailable state and no frame");
      sidecar = startSidecar();
      for (let n = 0; n < 100 && !existsSync(join(run, "dashboard.sock")); n++) await sleep(50);
      await sleep(300);
      await page.locator("#roi-toggle").click();
      await page.locator("#roi-toggle").click();
      await panel.locator("iframe").waitFor({ timeout: 20000 });
      check(true, "sidecar recovery restores the dashboard on reopen");
    }
    await context.close();
  }

  // A partial aggregate failure shows the explicit unavailable state in the
  // frame, never zeros or a subset of figures. The readiness probe still passes.
  for (const [name, rule] of [
    ["summary", (path, query) => path === "/admin/usage/summary" && query !== "days=1"],
    ["user-paths", (path) => path === "/admin/usage/user-paths"],
    ["daily", (path) => path === "/admin/usage/daily"],
  ]) {
    failRead = rule;
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    await context.addCookies([{ name: "paired", value: "1", url: origin }]);
    const page = await context.newPage();
    await page.goto(origin + "/desk/", { waitUntil: "domcontentloaded" });
    await page.locator("#roi-toggle").click();
    await page.locator("#desk-roi iframe").waitFor({ timeout: 20000 });
    const frame = page.frameLocator("#desk-roi iframe");
    // Usage reads no daily series; the Overview page does.
    if (name === "daily") await frame.locator("a[href='/desk/gomodel/admin/dashboard/overview']").first().click();
    await frame.getByText("GoModel dashboard unavailable. Some figures could not be read, so none are shown.").waitFor({ timeout: 30000 });
    await page.waitForTimeout(1500);
    const text = await frame.locator("body").innerText();
    check(!/TOTAL REQUESTS|ESTIMATED COST|\$\d/i.test(text) && !/\b42\b/.test(text),
      "partial failure (" + name + "): unavailable state and no figures in the frame");
    if (reportPath && name === "summary") await page.screenshot({ path: reportPath.replace(/\.json$/, "") + "-partial.png" });
    await context.close();
  }
  failRead = null;

  // An unrelated origin cannot frame it, even with the owner's cookie present.
  const context = await browser.newContext();
  await context.addCookies([{ name: "paired", value: "1", url: origin }]);
  const page = await context.newPage();
  const lines = [];
  page.on("console", (m) => lines.push(m.text()));
  await page.goto("http://127.0.0.1:" + unrelatedPort + "/", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  const child = page.frames().find((f) => f !== page.mainFrame());
  const blocked = !child || child.url().startsWith("chrome-error:") ||
    !(await child.evaluate(() => document.title).catch(() => "")).includes("GoModel");
  check(blocked, "unrelated origin frame refused (frame-ancestors 'self'): " + lines.filter((l) => /frame/i.test(l)).join(" | "));
  await context.close();

  report.upstream = {
    paths: [...new Set(upstreamRequests.map((r) => r.method + " " + r.url.split("?")[0]))].sort(),
    everyBearerSynthetic: upstreamRequests.every((r) => r.headers.authorization === "Bearer " + key),
    noCookie: upstreamRequests.every((r) => !r.headers.cookie),
    headerNames: [...new Set(upstreamRequests.flatMap((r) => Object.keys(r.headers)))].sort(),
  };
  check(report.upstream.everyBearerSynthetic && report.upstream.noCookie, "upstream sees only the sidecar's bearer, no cookie");
  check(report.upstream.paths.length > 20 && report.upstream.paths.every((p) => p.startsWith("GET /admin/") && !/\/audit\//.test(p)) &&
    ["GET /admin/live/logs", "GET /admin/usage/invoice", "GET /admin/media/" + MEDIA_ID].every((p) => report.upstream.paths.includes(p)),
    "upstream saw only GET reads of the allowlist: " + report.upstream.paths.join(", "));
  check(!logs.desk.includes(key) && !logs.sidecar.includes(key), "no credential in Desk or sidecar logs");
} catch (error) {
  failures.push("exception: " + (error?.stack || error));
} finally {
  await browser?.close();
  for (const child of children) child.kill();
  for (const server of [t3, upstream, unrelated]) server.close();
  rmSync(scratch, { recursive: true, force: true });
}
report.failures = failures;
if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ checks: report.checks.length, failures }, null, 2));
process.exit(failures.length ? 1 : 0);
