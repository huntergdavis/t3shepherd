import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PROJECTS } from "../lib/project-registry.mjs";
import { boardColumnFor, createStatusLabels, linkedIssueNumbers, runLabelCli } from "../lib/status-labels.mjs";
import { boardView, columnOf, createFakeGh, FIXTURE, freshState } from "./fixtures/fake-gh.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const { T3S, POOL, LG, sha } = FIXTURE;
let dir, auditPath;
before(() => { dir = mkdtempSync(join(tmpdir(), "status-labels-")); auditPath = join(dir, "audit", "audit.jsonl"); });
after(() => rmSync(dir, { recursive: true, force: true }));

// Each hook instance gets its own ledger file unless a test shares one on purpose.
let ledgerCount = 0;
const make = (key, state = freshState(), extra = {}) =>
  ({ state, labels: createStatusLabels({ gh: createFakeGh(state), project: PROJECTS[key], auditPath, ledgerPath: join(dir, `ledger-${ledgerCount++}.jsonl`), now: () => new Date("2026-11-24T12:00:00Z"), ...extra }) });
const names = item => item.labels.map(l => l.name).sort();
const writes = state => state.calls.filter(a => ["POST", "PATCH", "DELETE"].includes(a[a.indexOf("--method") + 1]) || a.some(x => x.startsWith("query=mutation")));
const repos = state => [...new Set(state.calls.filter(a => a[1] !== "graphql").map(a => /^repos\/([^/]+\/[^/]+)\//.exec(a.find(x => x.startsWith("repos/")))[1]))];
const issueOf = (state, repo, n) => state.repos[repo].issues.find(i => i.number === n);

describe("pure helpers", () => {
  test("closing keywords link same-repo issues only", () => {
    assert.deepEqual(linkedIssueNumbers("Closes #120.\nFixes: #7 and resolved #9, refs #4, closes other/repo#55, see #8"), [7, 9, 120]);
    assert.deepEqual(linkedIssueNumbers(null), []);
  });

  test("board column follows the most advanced label", () => {
    assert.equal(boardColumnFor(["in-progress"]), "In progress");
    assert.equal(boardColumnFor(["in-progress", "in-review"]), "In review");
    assert.equal(boardColumnFor(["in-review", "ready-to-deploy"]), "Ready to deploy");
    assert.equal(boardColumnFor(["ready-to-deploy", "blocked-owner"]), "Blocked on owner");
    assert.equal(boardColumnFor(["ready-to-deploy", "deployed"]), "Done");
    assert.equal(boardColumnFor([]), "Next");
    assert.equal(boardColumnFor([], { closed: true }), "Done");
  });
});

describe("assign (coordinators)", () => {
  test("sets in-review, drops in-progress, places the board card, and a rerun writes nothing", async () => {
    const { state, labels } = make("t3shepherd");
    await setBoard(labels);
    issueOf(state, T3S, 1).labels = [{ name: "in-progress" }, { name: "follow-up" }];
    const first = await labels.assign({ issue: 1, state: "in-review" });
    assert.deepEqual(first.results[0].added, ["in-review"]);
    assert.deepEqual(first.results[0].removed, ["in-progress"]);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["follow-up", "in-review"]);
    assert.equal(first.results[0].board.column, "In review");
    assert.deepEqual(Object.values(boardView(state, 1).items), ["In review"]);
    state.calls.length = 0;
    const again = await labels.assign({ issue: 1, state: "in-review" });
    assert.deepEqual(again.results[0].added, []);
    assert.deepEqual(again.results[0].removed, []);
    assert.ok(!state.calls.some(a => a.includes("POST") || a.includes("DELETE")), "no label writes on rerun");
  });

  test("a stale assignment to a deployed issue is refused", async () => {
    const { state, labels } = make("t3shepherd", freshState(), { syncBoard: false });
    await assert.rejects(labels.assign({ issue: 4, state: "in-progress" }), { code: "already-deployed" });
    assert.equal(writes(state).length, 0);
  });

  test("refuses a bad state, a pull request and a missing issue", async () => {
    const { labels } = make("t3shepherd");
    await assert.rejects(labels.assign({ issue: 1, state: "deployed" }), { code: "invalid-state" });
    await assert.rejects(labels.assign({ issue: 10, state: "in-progress" }), { code: "not-an-issue" });
    await assert.rejects(labels.assign({ issue: 999, state: "in-progress" }), /404|not-found|failed/);
  });
});

async function setBoard(labels) { await labels.board.ensureColumns(); }

describe("merged (merge broker)", () => {
  const mergedState = () => {
    const state = freshState();
    const pr = state.repos[T3S].pulls[0];
    Object.assign(pr, { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1.\nFixes #2 and refs #5. Closes other/repo#3", labels: [{ name: "in-review" }] });
    issueOf(state, T3S, 1).state = "closed"; // GitHub closed it at this merge: its closed event names the merge commit
    state.repos[T3S].events = { 1: [{ event: "closed", commit_id: sha("1") }] };
    return state;
  };

  test("labels the PR and its closing-keyword issues ready-to-deploy, reopens merge-closed issues, moves the board", async () => {
    const state = mergedState();
    const { labels } = make("t3shepherd", state);
    await setBoard(labels);
    const result = await labels.merged({ pr: 10 });
    assert.deepEqual(result.results.map(r => [r.number, r.kind]), [[1, "issue"], [2, "issue"], [10, "pull-request"]]);
    assert.deepEqual(names(state.repos[T3S].pulls[0]), ["ready-to-deploy"]);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["ready-to-deploy"]);
    assert.equal(issueOf(state, T3S, 1).state, "open");
    assert.deepEqual(names(issueOf(state, T3S, 2)), ["ready-to-deploy"]);
    assert.deepEqual(names(issueOf(state, T3S, 5)), ["blocked-owner"], "a refs-only issue is untouched");
    assert.equal(result.results[0].reopened, true);
    assert.equal(result.results[1].reopened, false);
    assert.deepEqual(Object.values(boardView(state, 1).items), ["Ready to deploy", "Ready to deploy"]);
  });

  test("an unmerged PR is refused and nothing is written", async () => {
    const { state, labels } = make("t3shepherd");
    await assert.rejects(labels.merged({ pr: 10 }), { code: "pr-not-merged" });
    assert.equal(writes(state).length, 0);
  });

  test("a rerun is a no-op, and explicit --issue is honoured", async () => {
    const state = mergedState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await labels.merged({ pr: 10, issues: [4] });
    state.calls.length = 0;
    const again = await labels.merged({ pr: 10, issues: [4] });
    assert.ok(again.results.every(r => !r.added?.length && !r.removed?.length && !r.reopened));
    assert.equal(writes(state).length, 0);
  });

  test("a deployed issue is terminal: a replayed merge receipt skips it and its PR, writes nothing and does not reopen", async () => {
    const state = mergedState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await labels.merged({ pr: 10 });
    await labels.deployed({ issues: [1, 2] });
    Object.assign(state.repos[T3S].pulls[0], { labels: [{ name: "deployed" }] });
    state.calls.length = 0;
    const replay = await labels.merged({ pr: 10 });
    assert.deepEqual(replay.results.map(r => r.skipped), ["already-deployed", "already-deployed", "already-deployed"]);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["deployed"]);
    assert.equal(issueOf(state, T3S, 1).state, "closed");
    assert.equal(writes(state).length, 0);
  });

  test("an issue closed other than by this merge is neither labelled nor reopened", async () => {
    for (const events of [[], [{ event: "closed", commit_id: null }], [{ event: "closed", commit_id: sha("7") }],
      [{ event: "closed", commit_id: sha("1") }, { event: "reopened" }, { event: "closed", commit_id: null }]]) {
      const state = mergedState();
      state.repos[T3S].events = { 1: events };
      Object.assign(issueOf(state, T3S, 1), { state: "closed", state_reason: "not_planned", labels: [] });
      const { labels } = make("t3shepherd", state, { syncBoard: false });
      const result = await labels.merged({ pr: 10 });
      assert.equal(result.results.find(r => r.number === 1).skipped, "closed-other-than-by-this-merge");
      assert.equal(issueOf(state, T3S, 1).state, "closed");
      assert.deepEqual(names(issueOf(state, T3S, 1)), []);
      assert.ok(!writes(state).some(a => a.includes("issues/1") && a.includes("PATCH")));
    }
  });

  test("only GitHub's closing keywords link an issue: fixing, closing and refs do not", async () => {
    const state = mergedState();
    state.repos[T3S].pulls[0].body = "Partly fixing #2. Closing #3. Resolving #4. refs #5. See #6.";
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    const result = await labels.merged({ pr: 10 });
    assert.deepEqual(result.results.map(r => r.number), [10]);
    assert.deepEqual(names(issueOf(state, T3S, 2)), ["in-review"]);
  });

  test("a foreign or mismatched PR or issue response is refused before any write", async () => {
    for (const mutate of [
      state => { state.repos[T3S].pulls[0].html_url = `https://github.com/${POOL}/pull/10`; },
      state => { state.repos[T3S].pulls[0].html_url = `https://github.com/${T3S}/pull/99`; },
      state => { delete state.repos[T3S].pulls[0].html_url; },
      state => { issueOf(state, T3S, 2).html_url = `https://github.com/${LG}/issues/2`; },
      state => { issueOf(state, T3S, 2).html_url = `https://github.com/${T3S}/issues/9`; },
    ]) {
      const state = mergedState();
      mutate(state);
      const { labels } = make("t3shepherd", state, { syncBoard: false });
      await assert.rejects(labels.merged({ pr: 10 }), /Refusing cross-project data/);
      assert.equal(writes(state).length, 0);
    }
  });
});

describe("deployed (deploy tool)", () => {
  const readyState = () => {
    const state = freshState();
    const repo = state.repos[T3S];
    // PR 10 merged at 1111 and ready; PR 11 merged at 2222 but is NOT contained in the deployed commit.
    for (const [n, merge, body] of [[10, sha("1"), "Closes #1"], [11, sha("2"), "Closes #2"]]) {
      const pr = repo.pulls.find(p => p.number === n);
      Object.assign(pr, { state: "closed", merged: true, merge_commit_sha: merge, body, labels: [{ name: "ready-to-deploy" }] });
    }
    issueOf(state, T3S, 1).labels = [{ name: "ready-to-deploy" }]; issueOf(state, T3S, 1).state = "open";
    issueOf(state, T3S, 2).labels = [{ name: "ready-to-deploy" }]; issueOf(state, T3S, 2).state = "open";
    repo.compare[`${sha("1")}...${sha("9")}`] = "ahead";
    repo.compare[`${sha("2")}...${sha("9")}`] = "diverged";
    return state;
  };

  test("by sha: marks only merged PRs contained in the deployed commit, closes their issues, moves the board", async () => {
    const state = readyState();
    const { labels } = make("t3shepherd", state);
    await setBoard(labels);
    const result = await labels.deployed({ sha: sha("9") });
    assert.deepEqual(names(state.repos[T3S].pulls.find(p => p.number === 10)), ["deployed"]);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["deployed"]);
    assert.equal(issueOf(state, T3S, 1).state, "closed");
    assert.equal(issueOf(state, T3S, 1).state_reason, "completed");
    assert.deepEqual(names(state.repos[T3S].pulls.find(p => p.number === 11)), ["ready-to-deploy"], "not contained: untouched");
    assert.deepEqual(names(issueOf(state, T3S, 2)), ["ready-to-deploy"]);
    assert.equal(issueOf(state, T3S, 2).state, "open");
    assert.equal(result.results.find(r => r.number === 1).closed, true);
    assert.deepEqual(Object.values(boardView(state, 1).items), ["Done"]);
  });

  test("a transient failure closing an issue leaves the PR ready-to-deploy, and the same SHA completes the work", async () => {
    const state = readyState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    state.failPatchOnce = true;
    await assert.rejects(labels.deployed({ sha: sha("9") }), /503/);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["deployed"]);
    assert.equal(issueOf(state, T3S, 1).state, "open", "the close failed");
    assert.deepEqual(names(state.repos[T3S].pulls.find(p => p.number === 10)), ["ready-to-deploy"], "the PR is labelled last");
    const retry = await labels.deployed({ sha: sha("9") });
    assert.equal(retry.results.find(r => r.number === 1).closed, true);
    assert.equal(issueOf(state, T3S, 1).state, "closed");
    assert.deepEqual(names(state.repos[T3S].pulls.find(p => p.number === 10)), ["deployed"]);
    state.calls.length = 0;
    await labels.deployed({ sha: sha("9") });
    assert.equal(writes(state).length, 0, "a further retry changes nothing");
  });

  test("by sha, only linked issues that are ready-to-deploy are deployed; others are reported, not closed", async () => {
    const state = readyState();
    state.repos[T3S].pulls.find(p => p.number === 10).body = "Closes #1, closes #5";
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    const result = await labels.deployed({ sha: sha("9") });
    assert.equal(result.results.find(r => r.number === 5).skipped, "not-ready-to-deploy");
    assert.deepEqual(names(issueOf(state, T3S, 5)), ["blocked-owner"]);
    assert.equal(issueOf(state, T3S, 5).state, "open");
  });

  test("a foreign PR detail response cannot drive writes in this project", async () => {
    for (const mutate of [
      pr => { pr.html_url = `https://github.com/${POOL}/pull/10`; },
      pr => { pr.base = { repo: { full_name: POOL } }; },
      pr => { pr.number = 11; },
    ]) {
      const state = readyState();
      mutate(state.repos[T3S].pulls.find(p => p.number === 10));
      const { labels } = make("t3shepherd", state, { syncBoard: false });
      await assert.rejects(labels.deployed({ sha: sha("9") }), /Refusing cross-project data|404/);
      assert.equal(writes(state).length, 0);
      assert.deepEqual(names(issueOf(state, T3S, 5)), ["blocked-owner"]);
    }
  });

  test("100 or more ready-to-deploy items are refused rather than acted on partially", async () => {
    const state = readyState();
    for (let n = 200; n < 300; n++) state.repos[T3S].issues.push({ number: n, title: "x", state: "open", labels: [{ name: "ready-to-deploy" }], html_url: `https://github.com/${T3S}/issues/${n}`, assignees: [] });
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await assert.rejects(labels.deployed({ sha: sha("9") }), { code: "too-many-ready-to-deploy" });
    assert.equal(writes(state).length, 0);
  });

  test("the closing set is fixed on the first run: removing a reference after a partial failure does not strand the issue", async () => {
    const state = readyState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    state.failPatchOnce = true;
    await assert.rejects(labels.deployed({ sha: sha("9") }), /503/);
    assert.equal(issueOf(state, T3S, 1).state, "open");
    state.repos[T3S].pulls.find(p => p.number === 10).body = "No issue reference any more."; // edited between attempts
    const retry = await labels.deployed({ sha: sha("9") });
    assert.equal(retry.ledger[0].recorded, false, "the retry replays the recorded set");
    assert.equal(issueOf(state, T3S, 1).state, "closed");
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["deployed"]);
    assert.deepEqual(names(state.repos[T3S].pulls.find(p => p.number === 10)), ["deployed"]);
  });

  test("the closing set is fixed on the first run: a reference added after deploy never touches another issue", async () => {
    const state = readyState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await labels.deployed({ sha: sha("9") });
    // PR 11 is not contained in this deploy, so issue 2 stays ready-to-deploy. Edit PR 10 to claim it, then replay.
    const pr10 = state.repos[T3S].pulls.find(p => p.number === 10);
    pr10.body = "Closes #1\nCloses #2";
    pr10.labels = [{ name: "ready-to-deploy" }]; // a stale state in which the PR is found again
    state.calls.length = 0;
    const replay = await labels.deployed({ sha: sha("9") });
    assert.deepEqual(replay.results.filter(r => [1, 2].includes(r.number)).map(r => r.number), [1], "only the recorded issue is considered");
    assert.deepEqual(names(issueOf(state, T3S, 2)), ["ready-to-deploy"]);
    assert.equal(issueOf(state, T3S, 2).state, "open");
    assert.ok(!writes(state).some(a => a.some(x => String(x).includes("issues/2"))));
  });

  test("a merge replay after the PR body gains a reference ignores it and uses the recorded set", async () => {
    const state = freshState();
    Object.assign(state.repos[T3S].pulls[0], { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1" });
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    const first = await labels.merged({ pr: 10 });
    assert.equal(first.ledger[0].recorded, true);
    state.repos[T3S].pulls[0].body = "Closes #1\nCloses #2\nCloses #5";
    const replay = await labels.merged({ pr: 10, issues: [3], mergeSha: sha("1") });
    assert.equal(replay.ledger[0].recorded, false);
    assert.deepEqual(replay.results.map(r => r.number), [1, 10]);
    assert.deepEqual(names(issueOf(state, T3S, 2)), ["in-review"]);
    assert.deepEqual(names(issueOf(state, T3S, 5)), ["blocked-owner"]);
  });

  test("the ledger is keyed by repo, PR and merge SHA, is private, and a failure to record it refuses before any write", async () => {
    const state = freshState();
    Object.assign(state.repos[T3S].pulls[0], { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1" });
    const path = join(dir, "ledger-keyed.jsonl");
    const { labels } = make("t3shepherd", state, { syncBoard: false, ledgerPath: path });
    await labels.merged({ pr: 10 });
    const rows = readFileSync(path, "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.deepEqual(rows.map(r => [r.key, r.issues]), [[`${T3S}#10@${sha("1")}`, [1]]]);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    // A different merge SHA for the same PR number is a different key.
    state.repos[T3S].pulls[0].merge_commit_sha = sha("3");
    await labels.merged({ pr: 10 });
    assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 2);
    // Unwritable ledger: refuse before any write.
    const blocker = join(dir, "ledger-blocker");
    writeFileSync(blocker, "");
    const fresh = freshState();
    Object.assign(fresh.repos[T3S].pulls[0], { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1" });
    const { labels: broken } = make("t3shepherd", fresh, { syncBoard: false, ledgerPath: join(blocker, "ledger.jsonl") });
    await assert.rejects(broken.merged({ pr: 10 }), { code: "ledger-unwritable" });
    assert.equal(writes(fresh).length, 0);
  });

  test("a nonexistent closing issue (#999) refuses without freezing the set; the corrected description then succeeds (merged)", async () => {
    const state = freshState();
    Object.assign(state.repos[T3S].pulls[0], { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1 and closes #999", labels: [{ name: "in-review" }] });
    const path = join(dir, "ledger-999-merged.jsonl");
    const { labels } = make("t3shepherd", state, { syncBoard: false, ledgerPath: path });
    await assert.rejects(labels.merged({ pr: 10 }), { code: "closing-issue-invalid" });
    assert.equal(writes(state).length, 0);
    assert.throws(() => readFileSync(path), { code: "ENOENT" }, "nothing was recorded");
    state.repos[T3S].pulls[0].body = "Closes #1";
    const ok = await labels.merged({ pr: 10 });
    assert.equal(ok.ledger[0].recorded, true);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["ready-to-deploy"]);
    assert.deepEqual(names(state.repos[T3S].pulls[0]), ["ready-to-deploy"]);
    assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").map(l => JSON.parse(l).issues), [[1]]);
  });

  test("a nonexistent closing issue (#999) refuses without freezing the set; the corrected description then succeeds (deployed)", async () => {
    const state = readyState();
    state.repos[T3S].pulls.find(p => p.number === 10).body = "Closes #1, closes #999";
    const path = join(dir, "ledger-999-deployed.jsonl");
    const { labels } = make("t3shepherd", state, { syncBoard: false, ledgerPath: path });
    await assert.rejects(labels.deployed({ sha: sha("9") }), { code: "closing-issue-invalid" });
    assert.equal(writes(state).length, 0);
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
    state.repos[T3S].pulls.find(p => p.number === 10).body = "Closes #1";
    await labels.deployed({ sha: sha("9") });
    assert.equal(issueOf(state, T3S, 1).state, "closed");
    assert.deepEqual(names(state.repos[T3S].pulls.find(p => p.number === 10)), ["deployed"]);
  });

  test("a recorded set that another run won with an unreadable issue is revalidated and refused before any write", async () => {
    const state = readyState();
    const path = join(dir, "ledger-winner.jsonl");
    writeFileSync(path, `${JSON.stringify({ key: `${T3S}#10@${sha("1")}`, issues: [1, 999] })}\n`, { mode: 0o600 });
    const { labels } = make("t3shepherd", state, { syncBoard: false, ledgerPath: path });
    await assert.rejects(labels.deployed({ sha: sha("9") }), /404|not-found|failed/);
    assert.equal(writes(state).length, 0);
  });

  test("an unmerged PR or a receipt for another merge commit is refused before the ledger or any issue write", async () => {
    const state = freshState();
    const path = join(dir, "ledger-refused.jsonl");
    const { labels } = make("t3shepherd", state, { syncBoard: false, ledgerPath: path });
    await assert.rejects(labels.merged({ pr: 10 }), { code: "pr-not-merged" });
    Object.assign(state.repos[T3S].pulls[0], { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1" });
    await assert.rejects(labels.merged({ pr: 10, mergeSha: sha("2") }), { code: "merge-sha-mismatch" });
    assert.equal(writes(state).length, 0);
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
  });

  test("by issue: marks one issue deployed and closes it; reruns are no-ops", async () => {
    const state = readyState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await labels.deployed({ issues: [2] });
    assert.deepEqual(names(issueOf(state, T3S, 2)), ["deployed"]);
    assert.equal(issueOf(state, T3S, 2).state, "closed");
    state.calls.length = 0;
    const again = await labels.deployed({ issues: [2] });
    assert.equal(again.results[0].closed, false);
    assert.equal(writes(state).length, 0);
  });

  test("an already deployed PR is not revisited, and a bad sha or empty call is refused", async () => {
    const state = readyState();
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await labels.deployed({ sha: sha("9") });
    state.calls.length = 0;
    await labels.deployed({ sha: sha("9") });
    assert.ok(!state.calls.some(a => a.some(x => x.includes(`compare/${sha("1")}`))), "an already deployed PR is skipped");
    await assert.rejects(labels.deployed({ sha: "abc" }), { code: "invalid-sha" });
    await assert.rejects(labels.deployed({}), { code: "invalid-arguments" });
  });
});

describe("per-project isolation", () => {
  test("the same issue number in another project is never touched; every call names only this project's repo", async () => {
    for (const [key, repo, other] of [["poolrad", POOL, T3S], ["lookingglass", LG, POOL]]) {
      const state = freshState();
      const before = JSON.stringify(state.repos[other]);
      const { labels } = make(key, state);
      await labels.board.ensureColumns();
      await labels.assign({ issue: 1, state: "in-review" });
      assert.deepEqual(repos(state), [repo]);
      assert.equal(JSON.stringify(state.repos[other]), before, `${other} unchanged`);
      const boards = Object.values(state.boards).filter(b => Object.keys(b.items).length);
      assert.equal(boards.length, 1);
      assert.equal(boards[0].title, PROJECTS[key].board.title);
    }
  });

  test("a board whose title is not the registry's is refused before any label is written", async () => {
    const state = freshState();
    state.boards[1].title = "poolrad-decomp";
    const { labels } = make("t3shepherd", state);
    await assert.rejects(labels.assign({ issue: 1, state: "in-review" }), /Refusing cross-project data/);
    assert.equal(writes(state).length, 0);
  });

  test("a response naming another repository is refused", async () => {
    const state = freshState();
    state.repos[T3S].issues[0].html_url = `https://github.com/${POOL}/issues/1`;
    const { labels } = make("t3shepherd", state, { syncBoard: false });
    await assert.rejects(labels.assign({ issue: 1, state: "in-review" }), /Refusing cross-project data/);
  });
});

describe("board", () => {
  test("setup installs the six columns once and is idempotent", async () => {
    const state = freshState();
    const { labels } = make("t3shepherd", state);
    const first = await labels.setupBoard();
    assert.equal(first.results[0].changed, true);
    assert.deepEqual(boardView(state, 1).options, ["Next", "In progress", "In review", "Ready to deploy", "Blocked on owner", "Done"]);
    assert.equal((await labels.setupBoard()).results[0].changed, false);
    assert.deepEqual(boardView(state, 2).options, ["Todo", "In Progress", "Done"], "other projects' boards are untouched");
  });

  test("setup preserves option ids: cards on a populated board keep their column; unrecognised options are refused", async () => {
    const state = freshState();
    const b = state.boards[1];
    b.items = { "node:todo": { id: "i1", optionId: b.options[0].id }, "node:prog": { id: "i2", optionId: b.options[1].id }, "node:done": { id: "i3", optionId: b.options[2].id } };
    const { labels } = make("t3shepherd", state);
    const result = await labels.setupBoard();
    assert.equal(result.results[0].preservedOptionIds, 3);
    assert.deepEqual(boardView(state, 1).items, { "node:todo": "Next", "node:prog": "In progress", "node:done": "Done" });
    // A board with an extra option would lose that option's cards: refuse, change nothing.
    const custom = freshState();
    custom.boards[1].options.push({ id: "board-t3s:custom", name: "Parked" });
    const { labels: l2 } = make("t3shepherd", custom);
    await assert.rejects(l2.setupBoard(), { code: "board-unrecognized-options" });
    assert.ok(!custom.calls.some(a => a.some(x => String(x).includes("mutation SetColumns"))));
  });

  test("a board problem is reported but the labels still apply", async () => {
    const state = freshState();
    const { labels } = make("t3shepherd", state); // columns never set up
    const result = await labels.assign({ issue: 1, state: "in-review" });
    assert.equal(result.results[0].board.ok, false);
    assert.match(result.results[0].board.reason, /run setup-board/);
    assert.deepEqual(names(issueOf(state, T3S, 1)), ["in-review"]);
  });
});

describe("audit", () => {
  test("every command appends one private row naming project, repo and results, with no credential", async () => {
    const { labels } = make("poolrad", freshState(), { syncBoard: false });
    await labels.assign({ issue: 1, state: "in-review" });
    const rows = readFileSync(auditPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
    const row = rows.at(-1);
    assert.deepEqual([row.command, row.project, row.repo, row.at], ["assign", "poolrad", POOL, "2026-11-24T12:00:00.000Z"]);
    assert.equal(row.results[0].number, 1);
    assert.equal(statSync(auditPath).mode & 0o777, 0o600);
    assert.ok(!/token|authorization|ghp_|gho_/i.test(readFileSync(auditPath, "utf8")));
  });

  test("an unwritable audit never undoes the label and is flagged", async () => {
    const state = freshState();
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "");
    const { labels } = make("poolrad", state, { syncBoard: false, auditPath: join(blocker, "audit.jsonl") });
    const result = await labels.assign({ issue: 1, state: "in-review" });
    assert.equal(result.auditIncomplete, true);
    assert.deepEqual(names(issueOf(state, POOL, 1)), ["in-review"]);
  });
});

describe("hook command line", () => {
  const cli = (args, state = freshState()) => runLabelCli(args, { gh: createFakeGh(state), auditPath });

  test("emits one JSON line with exit codes: ok, refusal, bad arguments, cross-project", async () => {
    const ok = await cli(["assign", "--project", "lookingglass", "--issue", "1", "--state", "in-progress", "--no-board"]);
    assert.equal(ok.code, 0);
    assert.equal(JSON.parse(ok.stdout).project, "lookingglass");
    const refused = await cli(["merged", "--project", "t3shepherd", "--pr", "10", "--no-board"]);
    assert.equal(refused.code, 2);
    assert.equal(JSON.parse(refused.stdout).outcome, "pr-not-merged");
    for (const args of [[], ["assign"], ["assign", "--project", "all", "--issue", "1", "--state", "in-review"],
      ["assign", "--project", "poolrad", "--issue", "x", "--state", "in-review"], ["assign", "--project", "poolrad", "--project", "t3shepherd", "--issue", "1", "--state", "in-review"],
      ["assign", "--project", "poolrad", "--repo", "huntergdavis/t3shepherd", "--issue", "1", "--state", "in-review"],
      ["deployed", "--project", "poolrad"], ["unknown", "--project", "poolrad"]]) {
      const r = await cli(args);
      assert.ok([2].includes(r.code), JSON.stringify(args));
      assert.ok(["invalid-arguments", "invalid-arguments"].includes(JSON.parse(r.stdout).outcome) || JSON.parse(r.stdout).outcome === "invalid-arguments");
    }
    const state = freshState();
    state.boards[3].title = "t3shepherd";
    const leak = await cli(["assign", "--project", "lookingglass", "--issue", "1", "--state", "in-progress"], state);
    assert.equal(leak.code, 4);
    assert.equal(JSON.parse(leak.stdout).outcome, "cross-project");
  });

  test("merged-from-broker takes the broker's accept line and derives the project from its repo", async () => {
    const state = freshState();
    const pr = state.repos[POOL].pulls[0];
    Object.assign(pr, { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1" });
    const line = extra => JSON.stringify({ ok: true, outcome: "merged", repo: POOL, pr: 20, head: sha("d"), mergeSha: sha("1"), ...extra }) + "\n";
    const run = (stdin, argv = ["merged-from-broker", "--no-board"]) => runLabelCli(argv, { gh: createFakeGh(state), auditPath, stdin });
    const ok = await run(line());
    assert.equal(ok.code, 0);
    assert.equal(JSON.parse(ok.stdout).project, "poolrad");
    assert.deepEqual(names(issueOf(state, POOL, 1)), ["ready-to-deploy"]);
    assert.deepEqual(repos(state), [POOL]);
    assert.equal((await run(line({ outcome: "already-merged" }))).code, 0);
    for (const bad of [line({ ok: false, outcome: "checks-pending" }), line({ outcome: "verdict-recorded" }), line({ repo: "huntergdavis/LookingGlassNX" }),
      line({ repo: "other/repo" }), line({ pr: "20; rm" }), "not json", ""]) {
      const r = await run(bad);
      assert.equal(r.code, 2, bad);
      assert.equal(JSON.parse(r.stdout).outcome, "invalid-arguments");
    }
    assert.equal((await run(line(), ["merged-from-broker", "--project", "t3shepherd"])).code, 2, "the project cannot be overridden");
    // The #120 author's hook payload has no ok field; a mismatched mergeSha is a stale receipt and writes nothing.
    const slim = extra => JSON.stringify({ repo: POOL, pr: 20, head: sha("d"), outcome: "merged", mergeSha: sha("1"), ...extra }) + "\n";
    assert.equal((await run(slim())).code, 0);
    state.calls.length = 0;
    const stale = await run(slim({ mergeSha: sha("2") }));
    assert.equal(stale.code, 2);
    assert.equal(JSON.parse(stale.stdout).outcome, "merge-sha-mismatch");
    assert.equal(writes(state).length, 0);
    assert.equal(JSON.parse((await run(slim({ mergeSha: "abc" }))).stdout).outcome, "invalid-arguments");
  });

  test("scripts/status-label.mjs runs end to end with a stand-in gh", async () => {
    const stateFile = join(dir, "e2e.json");
    writeFileSync(stateFile, JSON.stringify(freshState()));
    const env = { ...process.env, GH_BIN: join(root, "test/fixtures/fake-gh-cli.mjs"), FAKE_GH_STATE: stateFile, DESK_DATA: join(dir, "desk") };
    const { stdout } = await exec("node", ["--no-warnings", join(root, "scripts/status-label.mjs"), "assign", "--project", "poolrad", "--issue", "1", "--state", "in-review", "--no-board"], { env });
    assert.equal(JSON.parse(stdout).results[0].added[0], "in-review");
    const calls = JSON.parse(readFileSync(stateFile, "utf8")).calls;
    assert.ok(calls.every(c => c.some(a => a.startsWith(`repos/${POOL}/`))));
  });

  test("scripts/status-label.mjs merged-from-broker reads the broker result on stdin, as the broker and deploy wiring will pipe it", async () => {
    const state = freshState();
    Object.assign(state.repos[POOL].pulls[0], { state: "closed", merged: true, merge_commit_sha: sha("1"), body: "Closes #1" });
    const stateFile = join(dir, "e2e-broker.json");
    writeFileSync(stateFile, JSON.stringify(state));
    const env = { ...process.env, GH_BIN: join(root, "test/fixtures/fake-gh-cli.mjs"), FAKE_GH_STATE: stateFile, DESK_DATA: join(dir, "desk") };
    const child = execFile("node", ["--no-warnings", join(root, "scripts/status-label.mjs"), "merged-from-broker", "--no-board"], { env });
    child.stdin.end(`${JSON.stringify({ ok: true, outcome: "merged", repo: POOL, pr: 20, head: sha("d"), mergeSha: sha("1") })}\n`);
    const out = await new Promise((resolve, reject) => { let text = ""; child.stdout.on("data", d => { text += d; }); child.on("error", reject); child.on("close", code => resolve({ code, text })); });
    assert.equal(out.code, 0);
    assert.deepEqual(JSON.parse(out.text).results.map(r => r.number), [1, 20]);
    const after = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.deepEqual(after.repos[POOL].issues.find(i => i.number === 1).labels.map(l => l.name), ["ready-to-deploy"]);
  });
});
