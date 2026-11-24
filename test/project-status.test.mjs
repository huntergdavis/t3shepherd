import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { CrossProjectError } from "../lib/project-gh.mjs";
import { PROJECTS } from "../lib/project-registry.mjs";
import { brokerVerdictReader, buildReport, ciState, readT3Lanes, renderReport, runStatusCli } from "../lib/project-status.mjs";
import { createFakeGh, FIXTURE, freshState } from "./fixtures/fake-gh.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const NOW = Date.parse("2026-11-24T12:00:00Z");
const iso = minutesAgo => new Date(NOW - minutesAgo * 60_000).toISOString();

// Every project's items carry a marker; no project's output may contain another project's marker.
const MARKERS = { t3shepherd: "T3S-", poolrad: "POOL-", lookingglass: "LG-" };
const foreign = key => Object.entries(MARKERS).filter(([k]) => k !== key).map(([, m]) => m);

let dir, dbPath, receiptDir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "project-status-"));
  dbPath = join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, requested_at TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  for (const [id, title] of [["p-t3s", "t3shepherd"], ["p-pool", "poolrad-decomp"], ["p-lg", "LookingGlassNX"], ["p-other", "monkeydluffy"]])
    db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL)").run(id, title);
  const thread = (id, project, title, archived = null) =>
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL)").run(id, project, title, archived);
  const runN = [0];
  const run = (thread_id, status, ago) =>
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)").run(`r${runN[0]++}`, thread_id, status, iso(ago));
  const card = (thread_id, kind, status, ago) =>
    db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?)").run(`q${runN[0]++}`, thread_id, kind, status, iso(ago));
  thread("thread:t3s-run", "p-t3s", "T3S-LANE running"); run("thread:t3s-run", "running", 3); run("thread:t3s-run", "queued", 1);
  thread("thread:t3s-wait", "p-t3s", "T3S-LANE stuck card"); run("thread:t3s-wait", "running", 30); card("thread:t3s-wait", "command", "pending", 9);
  thread("thread:t3s-fresh", "p-t3s", "T3S-LANE fresh card"); run("thread:t3s-fresh", "running", 5); card("thread:t3s-fresh", "file-change", "pending", 2);
  thread("thread:t3s-old", "p-t3s", "T3S-LANE resolved"); card("thread:t3s-old", "command", "resolved", 90);
  thread("thread:t3s-arch", "p-t3s", "T3S-LANE archived", "2026-11-01T00:00:00Z"); run("thread:t3s-arch", "running", 3);
  thread("thread:pool-run", "p-pool", "POOL-LANE running"); run("thread:pool-run", "running", 3); card("thread:pool-run", "command", "pending", 40);
  thread("thread:lg-q", "p-lg", "LG-LANE queued"); run("thread:lg-q", "queued", 2);
  thread("thread:other", "p-other", "OTHER-LANE"); run("thread:other", "running", 3); card("thread:other", "command", "pending", 99);
  db.close();

  receiptDir = join(dir, "receipts");
  for (const [name, at, text] of [["install-old.AAA", 1000, "source=1111\ninstalled_readback_sha256=aaaa"], ["install-new.BBB", 5000, "source=2222\ninstalled_readback_sha256=bbbb\nnoise"]]) {
    mkdirSync(join(receiptDir, name), { recursive: true });
    writeFileSync(join(receiptDir, name, "receipt.txt"), text);
    utimesSync(join(receiptDir, name, "receipt.txt"), at, at);
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

const report = (key, extra = {}, state = freshState()) => buildReport(PROJECTS[key], {
  gh: createFakeGh(state), now: () => NOW, repoRoot: join(dir, "no-deploy-script"), dbPath, brokerDb: join(dir, "absent.db"), receiptDir,
  runLocal: async () => ({ code: 0, stdout: "desk  unit  active  /releases/abc1234 abc1234def\n", timedOut: false }), ...extra,
});
const callRepos = state => state.calls.filter(a => a[0] === "api" && a[1] !== "graphql")
  .map(a => /^repos\/([^/]+\/[^/]+)\//.exec(a.find(x => x.startsWith("repos/")))[1]);

describe("per-project isolation", () => {
  for (const key of Object.keys(PROJECTS)) {
    test(`${key}: output has only its own items and reads only its own repo and T3 project`, async () => {
      const state = freshState();
      const r = await report(key, {}, state);
      const text = renderReport(r) + JSON.stringify(r);
      assert.ok(text.includes(MARKERS[key]), `own marker present for ${key}`);
      for (const marker of foreign(key)) assert.ok(!text.includes(marker), `${key} output must not contain ${marker}`);
      assert.ok(!text.includes("OTHER-LANE"), "an unrelated T3 project never appears");
      assert.ok(callRepos(state).length > 0);
      assert.deepEqual([...new Set(callRepos(state))], [PROJECTS[key].repo]);
    });
  }

  test("a response that names another repository is refused, not printed", async () => {
    const state = freshState();
    state.leakIssuesInto = FIXTURE.T3S;
    await assert.rejects(report("t3shepherd", {}, state), CrossProjectError);
  });

  test("a PR from another repository is refused", async () => {
    const state = freshState();
    state.repos[FIXTURE.POOL].pulls[0].html_url = `https://github.com/${FIXTURE.T3S}/pull/20`;
    await assert.rejects(report("poolrad", {}, state), CrossProjectError);
  });

  test("the registry keeps three distinct repositories and the private tracker for LookingGlassNX", () => {
    const repos = Object.values(PROJECTS).map(p => p.repo);
    assert.equal(new Set(repos).size, 3);
    assert.equal(PROJECTS.lookingglass.repo, "huntergdavis/LookingGlassNX-tracker");
    assert.ok(!repos.includes("huntergdavis/LookingGlassNX"));
    assert.equal(new Set(Object.values(PROJECTS).map(p => p.board.number)).size, 3);
  });
});

describe("pull requests", () => {
  test("shows head, CI and verdict state", async () => {
    const { pullRequests } = await report("t3shepherd");
    const [ok, draft, pending] = pullRequests.value.items;
    assert.equal(ok.head, FIXTURE.sha("a"));
    assert.equal(ok.ci, "passing");
    assert.deepEqual(ok.verdict.reviews, { approved: 1, changesRequested: 0 });
    assert.equal(ok.verdict.appStatus, "success");
    assert.equal(draft.draft, true);
    assert.equal(draft.ci, "failing");
    assert.equal(pending.ci, "pending");
    assert.deepEqual(pending.verdict.reviews, { approved: 0, changesRequested: 1 }, "a review at another head does not count");
  });

  test("ciState ignores the review status context and handles empty and failing states", () => {
    assert.equal(ciState([], []), "none");
    assert.equal(ciState([], [{ context: "dunkingsheep/review", state: "pending" }]), "none");
    assert.equal(ciState([{ status: "completed", conclusion: "skipped" }], []), "passing");
    assert.equal(ciState([], [{ context: "x", state: "error" }]), "failing");
    assert.equal(ciState([{ status: "queued" }], []), "pending");
  });

  test("broker verdicts are read for this repo and head only, when the store exists", () => {
    const path = join(dir, "broker.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE verdicts (id INTEGER PRIMARY KEY, repo TEXT, pr INTEGER, head TEXT, reviewer_key TEXT, verdict TEXT, blocking INTEGER NOT NULL DEFAULT 1)");
    const add = (repo, pr, head, key, verdict) => db.prepare("INSERT INTO verdicts (repo, pr, head, reviewer_key, verdict) VALUES (?,?,?,?,?)").run(repo, pr, head, key, verdict);
    add(PROJECTS.t3shepherd.repo, 10, "h1", "a", "PASS"); add(PROJECTS.t3shepherd.repo, 10, "h1", "b", "PASS");
    add(PROJECTS.t3shepherd.repo, 10, "h1", "b", "HOLD");        // latest per reviewer wins
    add(PROJECTS.t3shepherd.repo, 10, "h0", "c", "PASS");        // other head
    add(PROJECTS.poolrad.repo, 10, "h1", "d", "PASS");           // other repo, same PR number
    db.prepare("INSERT INTO verdicts (repo, pr, head, reviewer_key, verdict, blocking) VALUES (?,?,?,?,?,0)").run(PROJECTS.t3shepherd.repo, 10, "h1", "e", "HOLD");
    db.close();
    const read = brokerVerdictReader(PROJECTS.t3shepherd, { dbPath: path });
    assert.deepEqual(read(10, "h1"), { pass: 1, hold: 1, nonBlockingHold: 1 });
    assert.equal(brokerVerdictReader(PROJECTS.t3shepherd, { dbPath: join(dir, "missing.db") })(10, "h1"), null);
    const bad = join(dir, "bad.db");
    new DatabaseSync(bad).exec("CREATE TABLE verdicts (x)");
    assert.equal(brokerVerdictReader(PROJECTS.t3shepherd, { dbPath: bad })(10, "h1"), null);
  });
});

describe("issues", () => {
  test("lists issues by status label; ready-to-deploy includes merge-closed issues and drops deployed ones", async () => {
    const { issues } = await report("t3shepherd");
    assert.deepEqual(issues["in-progress"].value.items.map(i => i.number), [1]);
    assert.deepEqual(issues["in-review"].value.items.map(i => i.number), [2]);
    assert.deepEqual(issues["blocked-owner"].value.items.map(i => i.number), [5]);
    assert.deepEqual(issues["ready-to-deploy"].value.items.map(i => i.number), [3]);
    assert.equal(issues["ready-to-deploy"].value.items[0].state, "closed");
  });

  test("pull requests are not listed as issues", async () => {
    const state = freshState();
    state.repos[FIXTURE.T3S].pulls[0].labels = [{ name: "in-review" }];
    const { issues } = await report("t3shepherd", {}, state);
    assert.deepEqual(issues["in-review"].value.items.map(i => i.number), [2]);
  });
});

describe("deployed", () => {
  test("t3shepherd reports deploy.sh audit, or says exactly why it is unavailable", async () => {
    const missing = await report("t3shepherd");
    assert.equal(missing.deployed.ok, false);
    assert.match(missing.deployed.reason, /deploy\.sh not present.*#123/);
    mkdirSync(join(dir, "with-deploy", "scripts"), { recursive: true });
    writeFileSync(join(dir, "with-deploy", "scripts", "deploy.sh"), "");
    const present = await report("t3shepherd", { repoRoot: join(dir, "with-deploy"), runLocal: async (bin, args) => {
      assert.deepEqual(args, ["audit"]);
      return { code: 3, stdout: "desk u active /r/x x\nSTALE pid=1 runs from the development checkout\n", timedOut: false };
    } });
    assert.equal(present.deployed.ok, true);
    assert.equal(present.deployed.value.stale, true);
    assert.equal(present.deployed.value.lines.length, 2);
    const failed = await report("t3shepherd", { repoRoot: join(dir, "with-deploy"), runLocal: async () => ({ code: 1, stdout: "", timedOut: false }) });
    assert.match(failed.deployed.reason, /exit 1/);
  });

  test("LookingGlassNX reports the newest install receipt", async () => {
    const { deployed } = await report("lookingglass");
    assert.match(deployed.value.path, /install-new\.BBB\/receipt\.txt$/);
    assert.deepEqual(deployed.value.lines, ["source=2222", "installed_readback_sha256=bbbb"]);
    const none = await report("lookingglass", { receiptDir: join(dir, "nope") });
    assert.match(none.deployed.reason, /receipt directory not found/);
  });

  test("poolrad reports recently deployed items from its own repository", async () => {
    const { deployed } = await report("poolrad");
    assert.deepEqual(deployed.value.items.map(i => i.title), ["POOL-ISSUE deployed"]);
  });
});

describe("T3 lanes", () => {
  test("running, queued and waiting lanes, and cards waiting more than 5 minutes, per project", async () => {
    const t3s = (await report("t3shepherd")).lanes.value;
    assert.deepEqual(t3s.running.map(l => l.title), ["T3S-LANE running"]);
    assert.equal(t3s.running[0].queuedRuns, 1);
    assert.deepEqual(t3s.waiting.map(l => l.title).sort(), ["T3S-LANE fresh card", "T3S-LANE stuck card"]);
    assert.deepEqual(t3s.cardsOverFiveMinutes.map(l => l.title), ["T3S-LANE stuck card"]);
    assert.equal(Math.round(t3s.cardsOverFiveMinutes[0].waitingMs / 60_000), 9);
    const pool = (await report("poolrad")).lanes.value;
    assert.deepEqual(pool.cardsOverFiveMinutes.map(l => l.title), ["POOL-LANE running"]);
    const lg = (await report("lookingglass")).lanes.value;
    assert.deepEqual(lg.queued.map(l => l.title), ["LG-LANE queued"]);
    assert.equal(lg.cardsOverFiveMinutes.length, 0);
  });

  test("archived lanes and resolved cards are ignored", () => {
    const lanes = readT3Lanes(PROJECTS.t3shepherd, { dbPath, now: () => NOW });
    const titles = [...lanes.running, ...lanes.queued, ...lanes.waiting].map(l => l.title);
    assert.ok(!titles.some(t => /archived|resolved/.test(t)));
  });

  test("a T3 schema change makes lanes unavailable rather than guessing", async () => {
    const drift = join(dir, "drift.sqlite");
    const db = new DatabaseSync(drift);
    db.exec("CREATE TABLE projection_projects (project_id TEXT, title TEXT, deleted_at TEXT); CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT)");
    db.close();
    const r = await report("t3shepherd", { dbPath: drift });
    assert.equal(r.lanes.ok, false);
    assert.match(r.lanes.reason, /T3 schema changed/);
    assert.equal(r.complete, false);
    assert.equal(r.pullRequests.ok, true, "other sections still report");
  });

  test("an ambiguous or missing T3 project is unavailable", async () => {
    const r = await report("t3shepherd", { readLanes: () => { throw new Error('T3 project "t3shepherd" matched 0 projects'); } });
    assert.equal(r.lanes.ok, false);
    assert.match(renderReport(r), /unavailable: T3 project "t3shepherd" matched 0 projects/);
  });
});

describe("section failures", () => {
  test("one failing GitHub section is reported and the others still print", async () => {
    const state = freshState();
    state.failPath = "labels=in-review";
    const r = await report("t3shepherd", {}, state);
    assert.equal(r.issues["in-review"].ok, false);
    assert.equal(r.issues["in-progress"].ok, true);
    assert.equal(r.complete, false);
    assert.match(renderReport(r), /Issues: in-review --\n  unavailable: gh failed \(HTTP 500\)/);
  });
});

describe("status command line", () => {
  const cli = (args, state = freshState()) => runStatusCli(args, {
    gh: createFakeGh(state), now: () => NOW, repoRoot: join(dir, "none"), dbPath, brokerDb: join(dir, "absent.db"), receiptDir,
  });

  for (const key of Object.keys(PROJECTS)) {
    test(`${key}: prints one project, never another's items`, async () => {
      const r = await cli([key]);
      assert.ok([0, 3].includes(r.code), r.stderr);
      assert.match(r.stdout, new RegExp(`^${key}  \\(${PROJECTS[key].repo}\\)`, "m"));
      assert.ok(r.stdout.includes(MARKERS[key]));
      for (const marker of foreign(key)) assert.ok(!r.stdout.includes(marker));
      assert.ok(!r.stdout.includes("OTHER-LANE"));
    });
  }

  test("--json is the same single project", async () => {
    const r = await cli(["poolrad", "--json"]);
    assert.equal(JSON.parse(r.stdout).project, "poolrad");
    assert.ok(!r.stdout.includes("T3S-") && !r.stdout.includes("LG-"));
  });

  test("there is no combined view: no project, several projects, unknown or extra arguments are refused", async () => {
    for (const args of [[], ["t3shepherd", "poolrad"], ["all"], ["poolrad", "--json", "--json"], ["poolrad", "x"], ["t3shepherd/poolrad"]]) {
      const r = await cli(args);
      assert.equal(r.code, 2, `args ${JSON.stringify(args)}`);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /One project per run/);
    }
  });

  test("a cross-project response exits 4 and prints no foreign item", async () => {
    const state = freshState();
    state.leakIssuesInto = FIXTURE.POOL;
    const r = await cli(["poolrad"], state);
    assert.equal(r.code, 4);
    assert.equal(r.stdout, "");
    assert.ok(!r.stderr.includes("FOREIGN-LEAK"));
  });

  test("an unavailable section exits 3 but still prints the rest", async () => {
    const state = freshState();
    state.failPath = "labels=blocked-owner";
    const r = await cli(["t3shepherd"], state);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /Issues: blocked-owner --\n  unavailable/);
    assert.match(r.stdout, /T3S-PR open/);
  });

  // One real process through scripts/status.sh, with a stand-in gh binary and a fixture T3 database.
  test("scripts/status.sh end to end for LookingGlassNX, and usage without gh", async () => {
    const stateFile = join(dir, "e2e-state.json");
    writeFileSync(stateFile, JSON.stringify(freshState()));
    const env = { ...process.env, GH_BIN: join(root, "test/fixtures/fake-gh-cli.mjs"), FAKE_GH_STATE: stateFile, T3_STATE_DB: dbPath,
      DESK_DATA: join(dir, "no-desk"), T3SHEPHERD_LG_RECEIPT_DIR: receiptDir };
    const ok = await exec(join(root, "scripts/status.sh"), ["lookingglass"], { env });
    assert.match(ok.stdout, /^lookingglass  \(huntergdavis\/LookingGlassNX-tracker\)/m);
    assert.ok(ok.stdout.includes("LG-ISSUE") && !ok.stdout.includes("T3S-") && !ok.stdout.includes("POOL-"));
    const calls = JSON.parse(readFileSync(stateFile, "utf8")).calls;
    assert.ok(calls.length > 0 && calls.every(c => c.some(a => a.startsWith(`repos/${PROJECTS.lookingglass.repo}/`))));
    await assert.rejects(exec(join(root, "scripts/status.sh"), ["t3shepherd", "poolrad"], { env }), e => e.code === 2 && /One project per run/.test(e.stderr));
  });
});
