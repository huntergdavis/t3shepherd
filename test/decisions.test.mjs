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

test("committed records are read from HEAD, newest first, with the commit they came from and nothing about a branch", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-20-first.md", record("First decision"));
  write(dir, "2026-11-24-second.md", record("Second decision", "superseded", "No, the other way"));
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.equal(result.status, "ok");
  assert.equal(result.commit, sh(dir, "rev-parse", "HEAD").trim());
  for (const key of ["branch", "branchState"]) assert.equal(key in result, false, key + " is not reported");
  assert.deepEqual(result.records.map((r) => r.file), ["2026-11-24-second.md", "2026-11-20-first.md"]);
  const [second] = result.records;
  assert.equal(second.title, "Second decision");
  assert.equal(second.date, "2026-11-24");
  assert.equal(second.state, "superseded");
  assert.equal(second.raw, record("Second decision", "superseded", "No, the other way"), "the record's exact text");
  for (const key of ["fields", "text"]) assert.equal(key in second, false, key + " is not parsed out");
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
  assert.match(result.records[0].raw, /Committed answer/);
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

test("a repository with no commits says so; a detached HEAD is read at its commit, with no label", async (t) => {
  const dir = repo(t);
  assert.equal((await readProjectDecisions(dir)).status, "no-commits");
  write(dir, "2026-11-23-x.md", record("X"));
  commit(dir);
  sh(dir, "checkout", "-q", "--detach");
  const result = await readProjectDecisions(dir);
  assert.equal(result.status, "ok");
  assert.equal(result.commit, sh(dir, "rev-parse", "HEAD").trim());
  for (const key of ["branch", "branchState"]) assert.equal(key in result, false, key);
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
  assert.deepEqual([...new Set(calls)].sort(), ["cat-file", "ls-tree", "rev-parse"], "no symbolic-ref: no branch is looked up");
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

// VP disposition (A HOLD #43), item 1: commit-only attribution. The probes of final-probes.mjs (assertions 4-6 and the
// original 1) become regressions: whatever HEAD does while the read runs, the page gets a sha and records that belong to
// that sha, and no branch name or state is ever produced.
const titlesAt = (dir, commitSha) => sh(dir, "ls-tree", "-r", "--name-only", commitSha, "docs/decisions").trim().split("\n").filter(Boolean).sort().reverse()
  .map((file) => /^# (.*)$/m.exec(sh(dir, "show", commitSha + ":" + file))[1]);
function forkedRepo(t) {
  const dir = repo(t);
  write(dir, "2026-11-23-old.md", "# Old\n- Answer: old\n");
  commit(dir, "old");
  const main = sh(dir, "rev-parse", "HEAD").trim();
  sh(dir, "checkout", "-q", "-b", "other");
  write(dir, "2026-11-24-new.md", "# New\n- Answer: new\n");
  commit(dir, "new");
  const other = sh(dir, "rev-parse", "HEAD").trim();
  sh(dir, "checkout", "-q", "main");
  return { dir, main, other };
}
const coherent = (dir, result) => {
  assert.equal(result.status, "ok");
  for (const key of ["branch", "branchState"]) assert.equal(key in result, false, key + " is never reported");
  assert.deepEqual(result.records.map((r) => r.title), titlesAt(dir, result.commit), "the records are those of the reported commit");
};

test("probe 1 (original schedule): the sha and its records agree and no branch is reported", async (t) => {
  const { dir } = forkedRepo(t);
  const result = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "rev-parse" && args.at(-1) === "HEAD^{commit}") sh(dir, "checkout", "-q", "main");
    if (args[0] === "symbolic-ref") sh(dir, "checkout", "-q", "other");
    return runGit(root, args, options);
  } });
  coherent(dir, result);
});

test("probe 4: a detached/attached tear between lookups cannot produce a branch claim, and the sha matches its records", async (t) => {
  const { dir, main } = forkedRepo(t);
  const result = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "symbolic-ref") sh(dir, "checkout", "-q", "--detach", main);
    if (args[0] === "rev-parse" && args.at(-1) === "HEAD^{commit}") sh(dir, "checkout", "-q", "other");
    return runGit(root, args, options);
  } });
  coherent(dir, result);
});

test("probe 5: a ref rewritten between checks cannot verify a branch, and the sha matches its records", async (t) => {
  const { dir, main } = forkedRepo(t);
  sh(dir, "checkout", "-q", "-b", "third");
  write(dir, "2026-11-25-third.md", "# Third\n- Answer: third\n");
  commit(dir, "third");
  const third = sh(dir, "rev-parse", "HEAD").trim();
  sh(dir, "checkout", "-q", "other");
  const result = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "symbolic-ref") { sh(dir, "checkout", "-q", "other"); sh(dir, "update-ref", "refs/heads/main", main); sh(dir, "checkout", "-q", "main"); }
    if (args[0] === "rev-parse" && args.at(-1) === "refs/heads/main^{commit}") { sh(dir, "checkout", "-q", "other"); sh(dir, "update-ref", "refs/heads/main", third); }
    return runGit(root, args, options);
  } });
  coherent(dir, result);
});

test("a branch switch and a new commit landing mid-read still give the commit that was read and its own records", async (t) => {
  const dir = repo(t);
  write(dir, "2026-11-20-old.md", record("Old"));
  commit(dir, "first");
  const old = sh(dir, "rev-parse", "HEAD").trim();
  let moved = false;
  const result = await readProjectDecisions(dir, { git: async (root, args, options) => {
    if (args[0] === "ls-tree" && !moved) { moved = true; write(dir, "2026-11-24-newer.md", record("Newer")); commit(dir, "second"); sh(dir, "checkout", "-q", "-b", "other"); }
    return runGit(root, args, options);
  } });
  coherent(dir, result);
  assert.equal(result.commit, old);
  assert.deepEqual(result.records.map((r) => r.title), ["Old"]);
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
  assert.ok(result.records.reduce((n, r) => n + Buffer.byteLength(r.raw), 0) <= MAX_TOTAL_BYTES);
});

// VP disposition, item 2: each record is shown as its exact bounded raw text, in order, with no continuation parsing.
const rawOf = async (t, contents, file = "2026-11-24-answer.md") => {
  const dir = repo(t);
  write(dir, file, contents);
  commit(dir);
  const result = await readProjectDecisions(dir);
  assert.equal(result.status, "ok");
  return result.records[0];
};

test("probe 6: tabs after the list indent, blank lines and paragraph order are kept exactly as written", async (t) => {
  const raw = "# Decision\n- Answer (verbatim): First paragraph.\n\n  \tIndented <literal> & text.\n    A line with spaces.\n  Last paragraph.\n- Scope: synthetic\n";
  const rec = await rawOf(t, raw);
  assert.equal(rec.raw, raw, "the exact text, byte for byte, in its original order");
  assert.ok(rec.raw.indexOf("First paragraph.") < rec.raw.indexOf("Indented <literal> & text.") && rec.raw.indexOf("A line with spaces.") < rec.raw.indexOf("Last paragraph."));
});

test("the earlier multiline probe, CRLF line endings, a long answer and prose around fields all come back unchanged", async (t) => {
  const multiline = "# Decision\n- Answer (verbatim): First paragraph.\n  \n  Second paragraph.\n    An indented line.\n- Scope: synthetic\n";
  assert.equal((await rawOf(t, multiline)).raw, multiline);
  const crlf = "# Windows\r\n- Answer: one\r\n\r\n  two\r\n";
  assert.equal((await rawOf(t, crlf, "2026-11-24-crlf.md")).raw, crlf, "line endings are not normalised");
  const long = `# Long\n- Answer (verbatim): "${"word ".repeat(3000).trim()}"\n` + Array.from({ length: 40 }, (_, i) => `- Field ${i}: value ${i}`).join("\n") + "\n";
  assert.equal((await rawOf(t, long, "2026-11-24-long.md")).raw, long, "nothing is clipped and no field is dropped");
  const prose = "# T\n\nIntro paragraph.\n\n- State: active\n- Answer: yes\n\nA closing note\n\n  indented note line\n";
  assert.equal((await rawOf(t, prose, "2026-11-24-prose.md")).raw, prose, "prose between and after fields is kept in place");
  const loose = "prose ".repeat(5000);
  assert.equal((await rawOf(t, loose, "2026-11-24-loose.md")).raw, loose, "a file with no shape is shown whole");
});

test("parseRecord returns the raw text and picks out only the heading and the first word of the State line", () => {
  const text = "# Title here\n\n- Project: p\n- State: Active (since today)\n- Scope: line one\n  line two\n- Answer (verbatim): \"ok\"\n";
  const parsed = parseRecord(text, "docs/decisions/2026-11-23-title-here.md");
  assert.deepEqual(Object.keys(parsed).sort(), ["date", "file", "raw", "state", "title"], "no parsed fields and no separate text");
  assert.equal(parsed.raw, text);
  assert.equal(parsed.title, "Title here");
  assert.equal(parsed.state, "active");
  assert.equal(parseRecord("# T\n- State: maybe\n", "docs/decisions/2026-11-23-t.md").state, "unspecified");
  const loose = parseRecord("Just some prose without a shape.", "docs/decisions/2026-11-23-loose.md");
  assert.equal(loose.title, "loose");
  assert.equal(loose.raw, "Just some prose without a shape.");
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
  const read = async (root) => { reads.push(root); return { status: "ok", records: [], commit: "c" }; };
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
