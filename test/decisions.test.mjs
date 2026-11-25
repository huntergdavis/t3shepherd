import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MAX_RECORDS, MAX_RECORD_BYTES, MAX_TOTAL_BYTES, collectDecisions, parseOptIn, parseRecord, readOptIn, readProjectDecisions, runGit } from "../lib/decisions.mjs";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "pipe" }).toString();
function repo(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "decisions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh(dir, "init", "-q", "-b", "main");
  return dir;
}
const record = (title, state = "active", answer = "Yes") => `# ${title}\n\n- Project: demo\n- Decided by: owner, 2026-11-23\n- State: ${state}\n- Question: Should we?\n- Answer (verbatim): "${answer}"\n- Scope: everything\n- Source: VP thread\n`;
const write = (dir, name, text) => { mkdirSync(join(dir, "docs/decisions"), { recursive: true }); writeFileSync(join(dir, "docs/decisions", name), text); };
const commit = (dir, message = "records") => { sh(dir, "add", "-A"); sh(dir, "commit", "-q", "-m", message); };

test("committed records are read from HEAD, newest first, with the commit and branch they came from", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-20-first.md", record("First decision"));
  write(dir, "2026-11-24-second.md", record("Second decision", "superseded", "No, the other way"));
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.equal(result.status, "ok");
  assert.equal(result.branch, "main");
  assert.equal(result.branchState, "branch");
  assert.match(result.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(result.records.map((r) => r.file), ["2026-11-24-second.md", "2026-11-20-first.md"]);
  const [second] = result.records;
  assert.equal(second.title, "Second decision");
  assert.equal(second.date, "2026-11-24");
  assert.equal(second.state, "superseded");
  assert.deepEqual(second.fields.find((f) => f.label === "Answer (verbatim)"), { label: "Answer (verbatim)", value: "\"No, the other way\"" });
  assert.equal(second.text, null);
});

test("decisions that exist only on disk, untracked or git-excluded, are never read: no opt-in by presence", async (t) => {
  const dir = repo(t);
  writeFileSync(join(dir, "README.md"), "x");
  commit(dir, "code only");
  write(dir, "2026-11-23-on-disk.md", record("Only on disk"));
  assert.equal((await readProjectDecisions(dir)).status, "no-decisions", "untracked records are invisible");
  writeFileSync(join(dir, ".git/info/exclude"), "/docs/decisions/\n");
  assert.equal((await readProjectDecisions(dir)).status, "no-decisions", "excluded records are invisible, as on today's projects");
});

test("only the committed content is shown: later working-tree edits and deletions do not change it", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-kept.md", record("Committed title", "active", "Committed answer"));
  commit(dir);
  write(dir, "2026-11-23-kept.md", record("Edited on disk", "withdrawn", "Edited answer"));
  write(dir, "2026-11-24-new-uncommitted.md", record("Uncommitted"));
  const result = await readProjectDecisions(dir);
  assert.deepEqual(result.records.map((r) => r.title), ["Committed title"]);
  assert.match(result.records[0].fields.find((f) => f.label.startsWith("Answer")).value, /Committed answer/);
});

test("symlinks, executables, oversize and oddly named files are skipped and counted, never followed", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-good.md", record("Good"));
  write(dir, "2026-11-23-exec.md", record("Executable"));
  chmodSync(join(dir, "docs/decisions/2026-11-23-exec.md"), 0o755);
  write(dir, "notes.md", record("Badly named"));
  write(dir, "2026-11-23-big.md", record("Big") + "x".repeat(MAX_RECORD_BYTES + 10));
  writeFileSync(join(dir, "secret.txt"), "private");
  symlinkSync("../../secret.txt", join(dir, "docs/decisions/2026-11-23-link.md"));
  mkdirSync(join(dir, "docs/decisions/nested"));
  write(dir, "nested/2026-11-23-deeper.md", record("Nested"));
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.deepEqual(result.records.map((r) => r.title), ["Good"]);
  assert.equal(result.skipped >= 4, true, `skipped ${result.skipped}`);
  assert.ok(!JSON.stringify(result).includes("private"), "a symlink target is never read");
});

test("a project inside a larger repository, a non-repository, a missing path and a relative path are not read", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-x.md", record("X"));
  mkdirSync(join(dir, "sub/project"), { recursive: true });
  writeFileSync(join(dir, "sub/project/f"), "1");
  commit(dir);
  assert.equal((await readProjectDecisions(join(dir, "sub/project"))).status, "not-a-repository");
  const plain = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "decisions-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal((await readProjectDecisions(plain)).status, "not-a-repository");
  assert.equal((await readProjectDecisions(join(dir, "missing"))).status, "not-a-repository");
  assert.equal((await readProjectDecisions("relative/path")).status, "unreadable");
  assert.equal((await readProjectDecisions(undefined)).status, "unreadable");
});

test("a repository with no commits says so; a detached HEAD has no branch", async (t) => {
  const dir = repo(t);
  assert.equal((await readProjectDecisions(dir)).status, "no-commits");
  write(dir, "2026-11-23-x.md", record("X"));
  commit(dir);
  sh(dir, "checkout", "-q", "--detach");
  const result = await readProjectDecisions(dir);
  assert.equal(result.status, "ok");
  assert.equal(result.branch, null);
  assert.equal(result.branchState, "detached");
});

test("the list is capped and says it was truncated", async (t) => {
  const dir = repo(t);
  for (let i = 0; i < MAX_RECORDS + 5; i++) write(dir, `2026-01-01-r${String(i).padStart(4, "0")}.md`, `# R${i}\n\n- State: active\n`);
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.equal(result.records.length, MAX_RECORDS);
  assert.equal(result.truncated, true);
  assert.equal(result.records[0].file, `2026-01-01-r${String(MAX_RECORDS + 4).padStart(4, "0")}.md`, "newest names first");
});

test("ambient git environment cannot redirect the read", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-x.md", record("X"));
  commit(dir);
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = "/nonexistent/.git"; process.env.GIT_WORK_TREE = "/nonexistent";
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  assert.equal((await readProjectDecisions(dir)).status, "ok");
});

test("git is only ever called with read-only subcommands", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-x.md", record("X"));
  commit(dir);
  const calls = [];
  const result = await readProjectDecisions(dir, { git: (root, args, options) => { calls.push(args[0]); return runGit(root, args, options); } });
  assert.equal(result.status, "ok");
  assert.deepEqual([...new Set(calls)].sort(), ["cat-file", "ls-tree", "rev-parse", "symbolic-ref"]);
});

test("the tree is listed and read by the resolved commit, never by the moving name HEAD", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-x.md", record("X"));
  commit(dir);
  const calls = [];
  const result = await readProjectDecisions(dir, { git: (root, args, options) => { calls.push(args); return runGit(root, args, options); } });
  const sha = result.commit;
  const tree = calls.find((a) => a[0] === "ls-tree");
  assert.ok(tree.includes(sha), "ls-tree names the resolved commit: " + tree.join(" "));
  assert.ok(!tree.includes("HEAD"), "and not HEAD");
});

// BLOCKER 1 (broker #41): a branch is displayed only with a coherent, verified ref/sha attribution; never guessed.
test("a branch is shown with the sha its own ref resolves to, and a detached HEAD says so", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-x.md", record("X"));
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.equal(result.branchState, "branch");
  assert.equal(result.branch, "main");
  assert.equal(result.commit, sh(dir, "rev-parse", "refs/heads/main").trim(), "the sha is that branch's own tip");
  sh(dir, "checkout", "-q", "--detach");
  const detached = await readProjectDecisions(dir);
  assert.deepEqual([detached.branchState, detached.branch], ["detached", null]);
});

test("the reviewer's torn probe: HEAD switching branch between the two samples never produces a branch/sha pair that did not exist", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-23-old.md", record("Old"));
  commit(dir, "old");
  const main = sh(dir, "rev-parse", "HEAD").trim();
  sh(dir, "checkout", "-q", "-b", "other");
  write(dir, "2026-11-24-new.md", record("New"));
  commit(dir, "new");
  const other = sh(dir, "rev-parse", "HEAD").trim();
  sh(dir, "checkout", "-q", "main");
  // The probe's switches: HEAD is moved back to main before each commit lookup and to other before each symbolic-ref.
  const result = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "rev-parse" && args.at(-1) === "HEAD^{commit}") sh(dir, "checkout", "-q", "main");
    if (args[0] === "symbolic-ref") sh(dir, "checkout", "-q", "other");
    return runGit(root, args, options);
  } });
  assert.equal(result.status, "ok");
  const attributed = result.branchState === "branch";
  assert.ok(!(result.branch === "other" && result.commit === main), "never branch other with main's sha");
  assert.ok(!(result.branch === "main" && result.commit === other), "never branch main with other's sha");
  if (attributed) assert.equal(result.commit, sh(dir, "rev-parse", "refs/heads/" + result.branch).trim(), "an attributed pair is the ref's own tip");
  assert.deepEqual(result.records.map((r) => r.title), result.commit === other ? ["New", "Old"] : ["Old"], "and the records are those of the reported commit");
});

test("a branch that cannot be verified after the read is shown as unknown, with the records of the commit that was read", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-20-old.md", record("Old"));
  commit(dir, "first");
  const old = sh(dir, "rev-parse", "HEAD").trim();
  let moved = false;
  const result = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "ls-tree" && !moved) { // a new commit and a branch switch land while the read is in flight
      moved = true;
      write(dir, "2026-11-24-newer.md", record("Newer"));
      commit(dir, "second");
      sh(dir, "checkout", "-q", "-b", "other");
    }
    return runGit(root, args, options);
  } });
  assert.equal(result.status, "ok");
  assert.deepEqual([result.branchState, result.branch], ["unknown", null], "branch: unknown, never main and never other");
  assert.equal(result.commit, old, "the commit is the one that was read");
  assert.deepEqual(result.records.map((r) => r.title), ["Old"], "and the records are that commit's");
  // A ref that keeps moving under the read is unknown too, never guessed.
  let n = 0;
  const churn = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "ls-tree") { write(dir, `2026-12-${String(10 + ++n)}-moving.md`, record("Moving " + n)); commit(dir, "move " + n); }
    return runGit(root, args, options);
  } });
  assert.equal(churn.branchState, "unknown");
  assert.equal(churn.branch, null);
});

test("the byte budget keeps the newest records that fit and says it truncated, instead of failing the whole read", async (t) => {
  const dir = repo(t);
  const big = (i) => `# Big ${i}\n\n- State: active\n- Answer (verbatim): "${"x".repeat(60 * 1024)}"\n`;
  const count = Math.ceil(MAX_TOTAL_BYTES / (60 * 1024)) + 12;
  for (let i = 0; i < count; i++) write(dir, `2026-02-01-big${String(i).padStart(3, "0")}.md`, big(i));
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.equal(result.status, "ok", "bounded results, not unreadable");
  assert.equal(result.truncated, true);
  assert.ok(result.records.length > 100 && result.records.length < count, `read ${result.records.length} of ${count}`);
  assert.equal(result.records[0].file, `2026-02-01-big${String(count - 1).padStart(3, "0")}.md`, "newest first");
  assert.ok(result.records.reduce((n, r) => n + r.fields.reduce((m, f) => m + f.value.length, 0), 0) <= MAX_TOTAL_BYTES);
});

test("an owner's answer is shown whole: no clipping of long values, many fields, or a non-conforming file", () => {
  const long = "word ".repeat(3000).trim();
  const many = Array.from({ length: 40 }, (_, i) => `- Field ${i}: value ${i}`).join("\n");
  const parsed = parseRecord(`# T\n\n- Answer (verbatim): "${long}"\n${many}\n`, "docs/decisions/2026-11-23-t.md");
  assert.equal(parsed.fields[0].value, `"${long}"`);
  assert.equal(parsed.fields.length, 41, "no field is dropped");
  const loose = "prose ".repeat(5000);
  assert.equal(parseRecord(loose, "docs/decisions/2026-11-23-loose.md").text, loose);
});

// BLOCKER 2 (broker #41): the owner's multiline answers keep their paragraphs and indentation.
test("a multiline verbatim answer keeps its blank lines and indentation, the reviewer's probe", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-24-answer.md", "# Decision\n- Answer (verbatim): First paragraph.\n  \n  Second paragraph.\n    An indented line.\n- Scope: synthetic\n");
  commit(dir);
  const [rec] = (await readProjectDecisions(dir)).records;
  assert.equal(rec.fields[0].value, "First paragraph.\n\nSecond paragraph.\n  An indented line.");
  assert.equal(rec.fields[1].value, "synthetic");
  assert.equal(rec.text, null);
});

test("parseRecord keeps paragraph breaks, deeper indentation, several blank lines, and drops only the list indent", () => {
  const parsed = parseRecord("# T\n\n- Answer: line one\n\n  para two\n\n\n    deep\n      deeper\n  back\n- Next: x\n", "docs/decisions/2026-11-23-t.md");
  assert.equal(parsed.fields[0].value, "line one\n\npara two\n\n\n  deep\n    deeper\nback");
  assert.equal(parsed.fields[1].value, "x");
  // Blank lines after the last continuation belong to nobody and are not added to the value.
  assert.equal(parseRecord("# T\n- A: x\n  y\n\n\n- B: z\n", "docs/decisions/2026-11-23-t.md").fields[0].value, "x\ny");
  // A value's first line keeps what follows the colon, apart from the single space after it.
  assert.equal(parseRecord("# T\n- A:   spaced\n", "docs/decisions/2026-11-23-t.md").fields[0].value, "  spaced");
});

test("prose around the fields is kept, not dropped", () => {
  const parsed = parseRecord("# T\n\nIntro paragraph.\n\n- State: active\n- Answer: yes\n\nA closing note\n\n  indented note line\n", "docs/decisions/2026-11-23-t.md");
  assert.equal(parsed.fields.length, 2);
  // The two blank lines are the ones around the removed field block, kept as they were.
  assert.equal(parsed.text, "Intro paragraph.\n\n\nA closing note\n\n  indented note line");
  assert.equal(parseRecord("# T\n\n- State: active\n", "docs/decisions/2026-11-23-t.md").text, null, "nothing left over means no text");
});

test("git never fetches: the lazy-fetch switches are set, and a missing object fails the read closed", async (t) => {
  // runGit is the only place git is spawned; a stub on PATH shows exactly what it is given.
  const bin = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "decisions-bin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "git"), '#!/bin/sh\necho "args:$*"\necho "lazy:$GIT_NO_LAZY_FETCH"\n');
  chmodSync(join(bin, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = bin + ":" + savedPath;
  let out;
  try { out = (await runGit("/somewhere", ["ls-tree", "x"])).toString(); } finally { process.env.PATH = savedPath; }
  assert.match(out, /args:--no-lazy-fetch -C \/somewhere ls-tree x/);
  assert.match(out, /lazy:1/);
  // A loose blob removed from the object database: the read fails closed, with no partial list.
  const dir = repo(t);
  write(dir, "2026-11-24-a.md", record("A"));
  write(dir, "2026-11-23-b.md", record("B"));
  commit(dir);
  const blob = sh(dir, "rev-parse", "HEAD:docs/decisions/2026-11-23-b.md").trim();
  unlinkSync(join(dir, ".git/objects", blob.slice(0, 2), blob.slice(2)));
  assert.equal((await readProjectDecisions(dir)).status, "unreadable");
});

test("a partial clone with its blobs missing fails closed and does not fetch them", async (t) => {
  const source = repo(t);
  write(source, "2026-11-24-a.md", record("A"));
  commit(source);
  sh(source, "config", "uploadpack.allowFilter", "true");
  sh(source, "config", "uploadpack.allowAnySHA1InWant", "true");
  const clone = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "decisions-partial-"));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  try { sh(clone, "clone", "-q", "--no-checkout", "--no-local", "--filter=blob:none", "file://" + source, "."); }
  catch (error) { return t.skip("this git cannot make a local partial clone: " + String(error.message).slice(0, 80)); }
  const blobs = () => sh(clone, "--no-lazy-fetch", "rev-list", "--objects", "--missing=print", "HEAD").split("\n").filter((l) => l.startsWith("?"));
  const before = blobs();
  assert.ok(before.length > 0, "the clone really is missing blobs");
  const result = await readProjectDecisions(clone);
  assert.equal(result.status, "unreadable", "a missing object fails closed");
  assert.deepEqual(blobs(), before, "and nothing was fetched from the remote");
});

test("parseRecord reads fields and continuation lines, normalizes the state, and keeps a non-conforming file as text", () => {
  const text = "# Title here\n\n- Project: p\n- State: Active (since today)\n- Scope: line one\n  line two\n- Answer (verbatim): \"ok\"\n";
  const parsed = parseRecord(text, "docs/decisions/2026-11-23-title-here.md");
  assert.equal(parsed.title, "Title here");
  assert.equal(parsed.state, "active");
  assert.equal(parsed.fields.find((f) => f.label === "Scope").value, "line one\nline two");
  assert.equal(parseRecord("# T\n\n- State: maybe\n", "docs/decisions/2026-11-23-t.md").state, "unspecified");
  const loose = parseRecord("Just some prose without a shape.", "docs/decisions/2026-11-23-loose.md");
  assert.equal(loose.title, "loose");
  assert.equal(loose.text, "Just some prose without a shape.");
});

test("the opt-in file is an explicit allowlist and fails closed", () => {
  assert.deepEqual(parseOptIn('{"projects":[{"environmentId":"e","project":"p"}]}'), { entries: [{ environmentId: "e", project: "p" }], error: null });
  assert.deepEqual(parseOptIn('{"projects":[]}'), { entries: [], error: null });
  for (const bad of ["not json", "[]", "{}", '{"projects":{}}', '{"projects":[{"environmentId":"e"}]}', '{"projects":[{"environmentId":"e","project":1}]}',
    '{"projects":[{"environmentId":"e","project":"p"},{"environmentId":"","project":"q"}]}', '{"projects":[null]}']) {
    const result = parseOptIn(bad);
    assert.deepEqual(result.entries, [], "no one is opted in by a bad file: " + bad);
    assert.equal(typeof result.error, "string");
  }
  const missing = readOptIn("/nonexistent/decisions-optin.json");
  assert.deepEqual(missing, { entries: [], error: null }, "no file means nobody is opted in, and it is not an error");
});

test("collectDecisions reads only opted-in live projects of this environment and never touches the others", async () => {
  const reads = [];
  const read = async (root) => { reads.push(root); return { status: "ok", records: [], commit: "c", branch: "main" }; };
  const projects = [
    { id: "a", title: "A", workspaceRoot: "/r/a" }, { id: "b", title: "B", workspaceRoot: "/r/b" },
    { id: "c", title: "C", workspaceRoot: "/r/c", archivedAt: "2026-01-01" }, { id: "d", workspaceRoot: "/r/d" },
  ];
  const result = await collectDecisions({ environmentId: "env-1", projects, read, optInEntries: [
    { environmentId: "env-1", project: "a" }, { environmentId: "env-1", project: "c" }, { environmentId: "env-1", project: "zzz" },
    { environmentId: "env-2", project: "b" }] });
  assert.deepEqual(reads, ["/r/a"], "only the opted-in live project's folder is read; b is opted in for another environment, c is archived");
  assert.deepEqual(result.projects.map((p) => [p.id, p.optedIn]), [["a", true], ["b", false], ["d", false]]);
  assert.deepEqual(Object.keys(result.projects[1]).sort(), ["id", "optedIn", "title"], "a project that is not opted in carries nothing else");
  assert.equal(result.projects[2].title, "d", "a project without a title is named by its id");
  assert.deepEqual(result.unknownOptIns.sort(), ["c", "zzz"], "an opt-in naming an archived or missing project is reported");
  assert.equal(result.environmentId, "env-1");
  const none = await collectDecisions({ environmentId: "env-1", projects, read, optInEntries: [], optInError: "bad file" });
  assert.deepEqual(reads, ["/r/a"], "an empty or unusable opt-in reads nothing");
  assert.equal(none.optInError, "bad file");
  assert.ok(none.projects.every((p) => p.optedIn === false));
});
