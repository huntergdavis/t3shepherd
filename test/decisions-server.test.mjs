import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installBoundWebSocket } from "./fixtures/bound-websocket.mjs";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "pipe" });
const record = (title, answer) => `# ${title}\n\n- Project: demo\n- Decided by: owner, 2026-11-24\n- State: active\n- Answer (verbatim): "${answer}"\n`;
function repo(base, name, files) {
  const dir = join(base, name);
  mkdirSync(join(dir, "docs/decisions"), { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, "docs/decisions", file), text);
  writeFileSync(join(dir, "README.md"), name);
  sh(dir, "add", "-A"); sh(dir, "commit", "-q", "-m", "init");
  return dir;
}

// The real desk process, a fixture T3 (session, environment, shell snapshot) and real git repositories.
async function desk(t, { optIn, projects }) {
  const base = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "decisions-server-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { environmentId: "env-A", orchestrationProtocolVersion: 2, capabilities: { issues: false } };
  const json = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
  const upstream = http.createServer((req, res) => {
    if (req.url === "/api/auth/session") {
      const cookie = req.headers.cookie || "";
      return json(res, { authenticated: cookie === "paired" || cookie === "reader", permissions: cookie === "paired" ? ["access:write"] : [] });
    }
    if (req.url === "/.well-known/t3/environment") return json(res, env);
    if (req.url === "/api/auth/websocket-ticket/rpc") return json(res, { ticket: "fixture" });
    json(res, {});
  });
  const repos = projects(base);
  installBoundWebSocket(upstream, () => ({ environment: env, settings: { providerInstances: {} }, shell: { snapshotSequence: 1, projects: repos.shell, threads: [] } }));
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const reserve = http.createServer(); reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
  const port = reserve.address().port; await new Promise((resolve) => reserve.close(resolve));
  const data = join(base, "desk-data"); mkdirSync(data, { recursive: true });
  if (optIn !== undefined) writeFileSync(join(data, "decisions-optin.json"), typeof optIn === "function" ? JSON.stringify(optIn(repos)) : optIn);
  const child = spawn(process.execPath, ["server.mjs"], { stdio: "ignore", env: { ...process.env, PORT: String(port), DESK_DATA: data,
    T3_URL: "http://127.0.0.1:" + upstream.address().port, DESK_PLAY_URL: "", SHEEP_RECALL_TOKEN: "x" } });
  t.after(async () => { child.kill("SIGTERM"); await once(child, "exit"); upstream.closeAllConnections(); upstream.close(); });
  const origin = "http://127.0.0.1:" + port;
  for (let n = 0; n < 100; n++) { try { if ((await fetch(origin + "/desk/")).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 50)); }
  return { origin, data, repos, get: (cookie, path = "/desk/api/decisions", init = {}) => fetch(origin + path, { ...init, headers: { ...(cookie ? { cookie } : {}), ...init.headers } }) };
}
const standard = (base) => {
  const optedRepo = repo(base, "opted", { "2026-11-24-newer.md": record("Newer decision", "Do it"), "2026-11-20-older.md": record("Older decision", "Maybe") });
  const otherRepo = repo(base, "not-opted", { "2026-11-24-secret.md": record("Should never be shown", "PRIVATE-ANSWER") });
  return { optedRepo, otherRepo, shell: [
    { id: "p1", title: "Opted project", workspaceRoot: optedRepo },
    { id: "p2", title: "Not opted project", workspaceRoot: otherRepo },
    { id: "p3", title: "Archived", workspaceRoot: optedRepo, archivedAt: "2026-01-01T00:00:00.000Z" },
  ] };
};

test("Decisions: owner session only; opted-in projects show their committed records, others only their name", async (t) => {
  const d = await desk(t, { projects: standard, optIn: () => ({ projects: [
    { environmentId: "env-A", project: "p1" }, { environmentId: "env-A", project: "p9" }, { environmentId: "env-OTHER", project: "p2" }] }) });
  assert.equal((await d.get()).status, 401);
  assert.equal((await d.get("reader")).status, 403);
  const response = await d.get("paired");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.environmentId, "env-A");
  assert.deepEqual(body.projects.map((p) => [p.id, p.optedIn]), [["p1", true], ["p2", false]], "live projects only, archived left out");
  const [opted, other] = body.projects;
  assert.equal(opted.status, "ok");
  assert.deepEqual(opted.records.map((r) => r.title), ["Newer decision", "Older decision"]);
  for (const key of ["branch", "branchState"]) assert.equal(key in opted, false, key + " is not sent");
  assert.match(opted.commit, /^[0-9a-f]{40}$/);
  assert.equal(opted.records[0].raw, record("Newer decision", "Do it"), "the exact raw text is what is sent");
  assert.deepEqual(Object.keys(other).sort(), ["id", "optedIn", "title"], "a project that is not opted in carries no repository data at all");
  assert.ok(!JSON.stringify(body).includes("PRIVATE-ANSWER"), "its records are never read");
  assert.deepEqual(body.unknownOptIns, ["p9"], "an opt-in naming no live project is reported, not silently dropped");
  assert.equal(body.optInError, null);
  assert.equal(JSON.stringify(body).includes(d.repos.optedRepo), false, "no filesystem path is sent to the browser");
});

test("Decisions: no opt-in file, or a bad one, opts nobody in", async (t) => {
  for (const optIn of [undefined, "{ not json", '{"projects":[{"environmentId":"env-A"}]}']) {
    const d = await desk(t, { projects: standard, optIn });
    const body = await (await d.get("paired")).json();
    assert.deepEqual(body.projects.map((p) => p.optedIn), [false, false], String(optIn));
    assert.ok(!JSON.stringify(body).includes("Newer decision"));
    assert.equal(typeof body.optInError, optIn === undefined ? "object" : "string");
  }
});

test("Decisions: the endpoint is read-only: nothing is written on disk, and other methods are not served", async (t) => {
  const d = await desk(t, { projects: standard, optIn: () => ({ projects: [{ environmentId: "env-A", project: "p1" }] }) });
  const before = [readdirSync(d.data).sort(), readdirSync(join(d.repos.optedRepo, "docs/decisions")).sort(), sh(d.repos.optedRepo, "status", "--porcelain").toString()];
  assert.equal((await d.get("paired")).status, 200);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await d.get("paired", "/desk/api/decisions", { method, body: method === "DELETE" ? undefined : "{}", headers: { "content-type": "application/json", origin: d.origin } });
    assert.notEqual(response.status, 200, method);
  }
  const after = [readdirSync(d.data).sort(), readdirSync(join(d.repos.optedRepo, "docs/decisions")).sort(), sh(d.repos.optedRepo, "status", "--porcelain").toString()];
  assert.deepEqual(after, before, "no files created or changed, and the repository stays clean");
});
