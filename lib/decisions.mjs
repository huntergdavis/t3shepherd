import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";

// Read-only reader for a project's committed decision records (issue #76).
//
// What it reads: the files under docs/decisions/ in the COMMITTED tree (HEAD) of a project's own git repository, through
// git's object database. The working tree is never read, so a project whose decisions are only on disk and excluded
// from git (every project today) shows nothing even if it were listed. It writes nothing: no records, no commits, no
// opt-in. Whether a project is opted in is an explicit owner-edited allowlist (readOptIn); nothing is inferred from
// the repository, there is no backfill and no automatic opt-in. Git never fetches: lazy fetching is disabled, so a
// missing object (a partial clone) makes the read fail closed instead of reaching a remote.
export const DECISIONS_DIR = "docs/decisions";
export const MAX_RECORDS = 500;
export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 8000;
const FILE = /^docs\/decisions\/(\d{4}-\d{2}-\d{2})-([a-z0-9][a-z0-9-]{0,100})\.md$/;
const STATES = new Set(["active", "superseded", "withdrawn"]);

// ---- opt-in allowlist ------------------------------------------------------------------------------------------
// {"projects": [{"environmentId": "<T3 environment id>", "project": "<T3 project id>"}]}
// Anything else (bad JSON, wrong shape, non-string ids) is an error and opts nobody in: it fails closed.
export function parseOptIn(text) {
  let value;
  try { value = JSON.parse(text); } catch { return { entries: [], error: "The opt-in file is not valid JSON." }; }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.projects))
    return { entries: [], error: "The opt-in file must be {\"projects\": [...]}." };
  const entries = [];
  for (const item of value.projects) {
    const ok = item && typeof item === "object" && ["environmentId", "project"].every((key) =>
      typeof item[key] === "string" && item[key].trim() !== "" && item[key].length <= 200);
    if (!ok) return { entries: [], error: "Every opt-in entry needs a non-empty environmentId and project." };
    entries.push({ environmentId: item.environmentId, project: item.project });
  }
  return { entries, error: null };
}
export function readOptIn(file) {
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (error) { return { entries: [], error: error?.code === "ENOENT" ? null : "The opt-in file could not be read." }; }
  return parseOptIn(text);
}

// ---- record parsing --------------------------------------------------------------------------------------------
// One Markdown file per decision: "# Title", then "- Label: value" lines (a deeper-indented line continues the value).
export function parseRecord(text, path) {
  const match = FILE.exec(path);
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const titleIndex = lines.findIndex((line) => /^# \S/.test(line));
  const title = titleIndex >= 0 ? lines[titleIndex].slice(2).trim() : null;
  const fields = [], rest = [];
  let inField = false, blanks = []; // whitespace-only lines since the last field line: kept only if the field goes on
  lines.forEach((line, index) => {
    if (index === titleIndex) return;
    const field = /^- ([A-Za-z][A-Za-z0-9 ()/-]{0,40}): ?(.*)$/.exec(line);
    if (field) { fields.push({ label: field[1], value: field[2] }); inField = true; blanks = []; return; }
    // A continuation keeps its line breaks, blank lines and indentation exactly: only the two-space list indent is removed.
    if (inField && /^ {2,}\S/.test(line)) {
      fields.at(-1).value += blanks.map((blank) => "\n" + blank).join("") + "\n" + line.slice(2);
      blanks = [];
      return;
    }
    if (inField && /^\s*$/.test(line)) { blanks.push(line.startsWith("  ") ? line.slice(2) : ""); return; }
    inField = false;
    rest.push(...blanks.map(() => ""), line);
    blanks = [];
  });
  // Lines that are not part of a field (prose between or after them) are kept, whole, never dropped.
  while (rest.length && rest[0].trim() === "") rest.shift();
  while (rest.length && rest.at(-1).trim() === "") rest.pop();
  const stateText = fields.find((field) => field.label.toLowerCase() === "state")?.value.trim().toLowerCase().split(/\s/)[0];
  return {
    file: path.slice(DECISIONS_DIR.length + 1),
    date: match?.[1] ?? null,
    title: title ? title.slice(0, 300) : (match?.[2] ?? path),
    state: STATES.has(stateText) ? stateText : "unspecified",
    fields,
    // The whole file when it has no fields; otherwise the lines that are not fields; null when nothing is left over.
    text: fields.length ? (rest.length ? rest.join("\n") : null) : String(text),
  };
}

// ---- git (object database only) --------------------------------------------------------------------------------
const gitEnv = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C", LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1", // git 2.44+: a missing object in a partial clone is an error, never a network fetch
});
export function runGit(root, args, { input, timeoutMs = GIT_TIMEOUT_MS, maxBytes = MAX_TOTAL_BYTES + 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--no-lazy-fetch", "-C", root, ...args], { env: gitEnv(), stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const chunks = [];
    let size = 0, settled = false;
    const done = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(value); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(new Error("git timed out")); }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { child.kill("SIGKILL"); return done(new Error("git output too large")); }
      chunks.push(chunk);
    });
    child.on("error", (error) => done(error));
    child.on("close", (code) => (code === 0 ? done(null, Buffer.concat(chunks)) : done(new Error("git exited " + code))));
    if (input !== undefined) { child.stdin.on("error", () => {}); child.stdin.end(input); }
  });
}

// Result status: ok | not-a-repository | no-commits | no-decisions | unreadable. Never throws.
export async function readProjectDecisions(root, { git = runGit } = {}) {
  try {
    if (typeof root !== "string" || !root.startsWith("/")) return { status: "unreadable" };
    let real;
    try { real = realpathSync(root); if (!statSync(real).isDirectory()) return { status: "not-a-repository" }; }
    catch { return { status: "not-a-repository" }; }
    // The project root must itself be the repository's top level: a project inside a larger repository is not read.
    let top;
    try { top = (await git(real, ["rev-parse", "--show-toplevel"])).toString("utf8").trim(); }
    catch { return { status: "not-a-repository" }; }
    try { if (realpathSync(top) !== real) return { status: "not-a-repository" }; } catch { return { status: "not-a-repository" }; }
    // One consistent snapshot. The commit is resolved once (from the branch's own ref when HEAD is on a branch, so the
    // pair is coherent by construction) and the tree is listed and read BY THAT COMMIT, never by the moving name HEAD.
    // A branch is displayed only when the same ref still resolves to the same commit after the read and HEAD is still
    // on that ref; anything else is reported as an unknown branch. A branch is never guessed.
    const resolve = async () => {
      let ref = null;
      try { ref = (await git(real, ["symbolic-ref", "-q", "HEAD"])).toString("utf8").trim() || null; } catch { /* detached HEAD */ }
      let commit;
      try { commit = (await git(real, ["rev-parse", "--verify", "--quiet", (ref ?? "HEAD") + "^{commit}"])).toString("utf8").trim(); }
      catch { return null; }
      return { ref, commit };
    };
    {
      const before = await resolve();
      if (!before) return { status: "no-commits" };
      const { commit } = before;
      const tree = (await git(real, ["ls-tree", "-z", "-l", commit, "--", DECISIONS_DIR + "/"])).toString("utf8");
      const attribution = async () => {
        const after = await resolve();
        const verified = Boolean(after) && after.ref === before.ref && after.commit === commit;
        if (!verified) return { branch: null, branchState: "unknown" };
        return before.ref ? { branch: before.ref.replace(/^refs\/heads\//, ""), branchState: "branch" } : { branch: null, branchState: "detached" };
      };
      const listed = [];
      let skipped = 0;
      for (const entry of tree.split("\0")) {
        if (!entry) continue;
        const m = /^(\d+) (\w+) +([0-9a-f]{40,64}) +(\d+|-|BAD)\t(.+)$/.exec(entry);
        // "BAD" is how git reports the size of a blob it cannot read (missing from the object database, as in a partial
        // clone). A record that cannot be read fails the whole read closed; it is not skipped as if it were absent.
        if (m && m[2] === "blob" && m[4] === "BAD" && FILE.test(m[5])) return { status: "unreadable" };
        // Only regular committed files with the record naming; symlinks, executables, submodules and oddly named files are skipped.
        if (!m || m[1] !== "100644" || m[2] !== "blob" || !FILE.test(m[5]) || Number(m[4]) > MAX_RECORD_BYTES) { skipped++; continue; }
        listed.push({ sha: m[3], path: m[5], size: Number(m[4]) });
      }
      if (!listed.length && !skipped) return { status: "no-decisions", commit, ...(await attribution()) };
      listed.sort((a, b) => b.path.localeCompare(a.path));
      // Bounded results: the newest records that fit the count and byte budgets are read; the rest are reported as truncated.
      const chosen = [];
      let bytes = 0;
      for (const entry of listed) {
        if (chosen.length >= MAX_RECORDS || bytes + entry.size > MAX_TOTAL_BYTES) break;
        chosen.push(entry); bytes += entry.size;
      }
      const records = [];
      if (chosen.length) {
        const out = await git(real, ["cat-file", "--batch"], { input: chosen.map((e) => e.sha).join("\n") + "\n", maxBytes: bytes + chosen.length * 256 });
        let offset = 0;
        for (const entry of chosen) {
          const lineEnd = out.indexOf(0x0a, offset);
          if (lineEnd < 0) break;
          const header = out.subarray(offset, lineEnd).toString("utf8").split(" ");
          const length = Number(header[2]);
          if (header[1] !== "blob" || !Number.isSafeInteger(length) || lineEnd + 1 + length > out.length) break;
          records.push(parseRecord(out.subarray(lineEnd + 1, lineEnd + 1 + length).toString("utf8"), entry.path));
          offset = lineEnd + 1 + length + 1;
        }
        // A missing or malformed object (a partial clone, a damaged repository) fails the whole read closed.
        if (records.length !== chosen.length) return { status: "unreadable" };
      }
      return { status: "ok", commit, ...(await attribution()), records, skipped, truncated: listed.length > chosen.length };
    }
  } catch {
    return { status: "unreadable" };
  }
}

// The desk's answer: every live (non-archived) project of the environment, with records only for the ones the owner
// opted in. A project that is not opted in is listed by name and its filesystem is never touched.
export async function collectDecisions({ environmentId, projects, optInEntries, optInError = null, read = readProjectDecisions }) {
  const opted = new Set(optInEntries.filter((entry) => entry.environmentId === environmentId).map((entry) => entry.project));
  const live = projects.filter((project) => !project.archivedAt);
  const known = new Set(live.map((project) => project.id));
  const result = [];
  for (const project of live) {
    const base = { id: project.id, title: typeof project.title === "string" ? project.title : project.id };
    if (!opted.has(project.id)) { result.push({ ...base, optedIn: false }); continue; }
    result.push({ ...base, optedIn: true, ...(await read(project.workspaceRoot)) });
  }
  return { environmentId, optInError, projects: result, unknownOptIns: [...opted].filter((id) => !known.has(id)) };
}
