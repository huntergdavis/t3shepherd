import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { assertIdentity, assertOwn, CrossProjectError, graphql, projectApi } from "./project-gh.mjs";
import { BOARD_COLUMNS, PROJECTS, projectKeys, resolveProject, STATUS_LABELS } from "./project-registry.mjs";

// Label automation for the per-project status model (#130). The merge broker (#120), the deploy
// tool (#123) and coordinators call these transitions; each call touches ONE project's repository
// and board, writes labels first (GitHub is the source of truth) and the board second (best effort).
const IN_FLIGHT = ["in-progress", "in-review"];
// GitHub's closing keywords exactly: close(s|d), fix(es|ed), resolve(s|d); "fixing" and "closing" do not link.
const CLOSING = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*:?\s+#(\d{1,9})\b/gi;
const SHA = /^[0-9a-f]{40}$/;

export class LabelRefusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new LabelRefusal(code, message); };

export const linkedIssueNumbers = body => {
  const found = new Set();
  for (const match of String(body ?? "").matchAll(CLOSING)) found.add(Number(match[1]));
  return [...found].sort((a, b) => a - b);
};

export function boardColumnFor(labels, { closed = false } = {}) {
  const has = name => labels.includes(name);
  if (has("deployed")) return "Done";
  if (has("blocked-owner")) return "Blocked on owner";
  if (has("ready-to-deploy")) return "Ready to deploy";
  if (has("in-review")) return "In review";
  if (has("in-progress")) return "In progress";
  return closed ? "Done" : "Next";
}

// GitHub's default Status options, mapped to the agreed columns they become.
const LEGACY_COLUMNS = { todo: "Next", "in progress": "In progress" };
const COLORS = { Next: "GRAY", "In progress": "YELLOW", "In review": "BLUE", "Ready to deploy": "PURPLE", "Blocked on owner": "RED", Done: "GREEN" };

// ---------------------------------------------------------------- board

export function createBoard(gh, project) {
  const { owner, number, title } = project.board;
  const read = async () => {
    const data = await graphql(gh, `query ProjectStatus { user(login: ${JSON.stringify(owner)}) { projectV2(number: ${Number(number)}) { id title
      field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } } } } }`);
    const board = data?.user?.projectV2;
    // The board must be the one the registry names, so a wrong number can never write elsewhere.
    if (!board || board.title !== title) throw new CrossProjectError(project, `board ${number} is not "${title}"`);
    if (!board.field?.id) throw new LabelRefusal("board-no-status-field", `Board "${title}" has no single-select Status field.`);
    return { id: board.id, fieldId: board.field.id, options: board.field.options };
  };
  return {
    read,
    // Idempotent. The Status options are replaced in place: an existing option keeps its id (so cards on
    // it keep their column) and is matched by name, or by GitHub's default names. An option that matches
    // no agreed column is refused rather than dropped, because dropping it would clear its cards.
    async ensureColumns() {
      const current = await read();
      const names = current.options.map(o => o.name);
      if (names.length === BOARD_COLUMNS.length && BOARD_COLUMNS.every((c, i) => c === names[i])) return { changed: false, columns: names };
      const desired = new Map(BOARD_COLUMNS.map(c => [c.toLowerCase(), c]));
      const kept = new Map(); // desired column -> existing option id
      const unmatched = [];
      for (const option of current.options) {
        const column = desired.get(option.name.toLowerCase()) ?? LEGACY_COLUMNS[option.name.toLowerCase()];
        if (!column || kept.has(column)) unmatched.push(option.name);
        else kept.set(column, option.id);
      }
      if (unmatched.length) throw new LabelRefusal("board-unrecognized-options", `Status options would be dropped with their cards: ${unmatched.join(", ")}. Move or rename them first.`);
      const options = BOARD_COLUMNS.map(name => `{ ${kept.has(name) ? `id: ${JSON.stringify(kept.get(name))}, ` : ""}name: ${JSON.stringify(name)}, color: ${COLORS[name]}, description: "" }`).join(", ");
      await graphql(gh, `mutation SetColumns { updateProjectV2Field(input: { fieldId: ${JSON.stringify(current.fieldId)}, singleSelectOptions: [${options}] }) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`);
      const after = await read();
      const result = after.options.map(o => o.name);
      if (!BOARD_COLUMNS.every((c, i) => c === result[i]) || result.length !== BOARD_COLUMNS.length)
        throw new LabelRefusal("board-columns-unverified", "Board columns did not match after the update.");
      for (const [column, id] of kept) {
        if (after.options.find(o => o.name === column)?.id !== id)
          throw new LabelRefusal("board-option-ids-changed", `Column "${column}" changed its option id; its cards may have lost their status.`);
      }
      return { changed: true, columns: result, preservedOptionIds: kept.size };
    },
    async place(issueNodeId, column) {
      const board = await read();
      const option = board.options.find(o => o.name === column);
      if (!option) throw new LabelRefusal("board-column-missing", `Board has no "${column}" column; run setup-board.`);
      const added = await graphql(gh, `mutation AddItem { addProjectV2ItemById(input: { projectId: ${JSON.stringify(board.id)}, contentId: ${JSON.stringify(issueNodeId)} }) { item { id } } }`);
      const itemId = added?.addProjectV2ItemById?.item?.id;
      if (!itemId) throw new LabelRefusal("board-item-missing", "GitHub did not return the board item.");
      await graphql(gh, `mutation SetStatus { updateProjectV2ItemFieldValue(input: { projectId: ${JSON.stringify(board.id)}, itemId: ${JSON.stringify(itemId)}, fieldId: ${JSON.stringify(board.fieldId)}, value: { singleSelectOptionId: ${JSON.stringify(option.id)} } }) { projectV2Item { id } } }`);
      return { column };
    },
  };
}

// ---------------------------------------------------------------- transitions

export function createStatusLabels({
  gh, project, now = () => new Date(), auditPath = join(process.env.DESK_DATA || join(homedir(), ".local/share/t3shepard/desk"), "status-labels", "audit.jsonl"),
  ledgerPath = join(dirname(auditPath), "ledger.jsonl"), syncBoard = true,
}) {
  const api = projectApi(gh, project);
  const board = createBoard(gh, project);

  const audit = row => {
    // The audit is best effort for hooks; a write failure must not undo a label already applied.
    try {
      mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
      appendFileSync(auditPath, `${JSON.stringify({ at: now().toISOString(), project: project.key, repo: project.repo, ...row })}\n`, { mode: 0o600 });
      chmodSync(auditPath, 0o600);
      return true;
    } catch { return false; }
  };

  async function readItem(number) {
    const item = await api.get(`issues/${number}`);
    if (!item) refuse("not-found", `#${number} was not found in ${project.repo}.`);
    assertIdentity(project, item, number, "item");
    return { ...item, labelNames: (item.labels ?? []).map(l => (typeof l === "string" ? l : l.name)) };
  }

  // Applies the difference only, so a rerun is a no-op.
  async function setLabels(item, { add = [], remove = [] }) {
    for (const name of [...add, ...remove]) if (!STATUS_LABELS.includes(name)) refuse("unknown-label", `${name} is not a status label.`);
    const toAdd = add.filter(n => !item.labelNames.includes(n));
    const toRemove = remove.filter(n => item.labelNames.includes(n) && !add.includes(n));
    if (toAdd.length) await api.post(`issues/${item.number}/labels`, { "labels[]": toAdd });
    for (const name of toRemove) await api.del(`issues/${item.number}/labels/${encodeURIComponent(name)}`);
    item.labelNames = [...item.labelNames.filter(n => !toRemove.includes(n)), ...toAdd];
    return { added: toAdd, removed: toRemove };
  }

  // Confirm the board is the registry's own before any label is written; other board trouble is soft.
  async function checkBoard() {
    if (!syncBoard) return;
    try { await board.read(); }
    catch (error) { if (error instanceof CrossProjectError) throw error; }
  }

  async function sync(item) {
    if (!syncBoard || item.pull_request) return { skipped: item.pull_request ? "pull-request" : "disabled" };
    try {
      return { ok: true, ...(await board.place(item.node_id, boardColumnFor(item.labelNames, { closed: item.state === "closed" }))) };
    } catch (error) {
      if (error instanceof CrossProjectError) throw error;
      return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
    }
  }

  // GitHub records the merge commit on the "closed" event of an issue it closes through a merged PR.
  async function closedByMerge(number, mergeSha) {
    const events = (await api.get(`issues/${number}/events?per_page=100`)) ?? [];
    if (events.length >= 100) return false; // possibly truncated: do not guess
    const closing = events.filter(e => e.event === "closed").at(-1);
    return closing?.commit_id === mergeSha;
  }

  // The closing-issue set of a merged PR, fixed on the first run for (repo, PR, merge SHA). Later edits to the
  // PR body never change which issues a retry or replay acts on. Append-only; the first line for a key wins.
  // An unreadable or unwritable ledger refuses before any issue write.
  const ledgerKey = (pr, mergeSha) => `${project.repo}#${Number(pr)}@${mergeSha}`;
  function readLedger(key) {
    let text;
    try { text = readFileSync(ledgerPath, "utf8"); }
    catch (error) { if (["ENOENT", "ENOTDIR"].includes(error?.code)) return null; refuse("ledger-unreadable", "The closing-issue ledger could not be read."); }
    for (const line of text.split("\n")) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { refuse("ledger-unreadable", "The closing-issue ledger has an unreadable row."); }
      if (row.key === key) return row.issues;
    }
    return null;
  }
  // Every candidate must be a real item of this repo before the set is persisted, so a typo ("Closes #999")
  // refuses without freezing anything and a corrected description can still succeed.
  async function validateIssues(numbers) {
    for (const number of numbers) {
      try { await readItem(number); }
      catch (error) {
        if (error instanceof CrossProjectError || error instanceof LabelRefusal) throw error;
        refuse("closing-issue-invalid", `#${number} could not be read in ${project.repo}; the closing-issue set was not recorded.`);
      }
    }
  }
  async function closingSet(pull, explicit = []) {
    const key = ledgerKey(pull.number, pull.merge_commit_sha);
    const known = readLedger(key);
    if (known) return { issues: known, ledger: { key, recorded: false } };
    const issues = [...new Set([...linkedIssueNumbers(pull.body), ...explicit.map(Number)])].filter(n => n !== pull.number).sort((a, b) => a - b);
    await validateIssues(issues); // before persisting
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
      appendFileSync(ledgerPath, `${JSON.stringify({ at: now().toISOString(), key, repo: project.repo, pr: pull.number, mergeSha: pull.merge_commit_sha, issues })}\n`, { mode: 0o600 });
      chmodSync(ledgerPath, 0o600);
    } catch { refuse("ledger-unwritable", "The closing-issue set could not be recorded; nothing was changed."); }
    // A concurrent first run may have recorded first: its set wins, and is validated before use.
    const winner = readLedger(key) ?? refuse("ledger-unreadable", "The recorded closing-issue set could not be read back.");
    if (winner.length !== issues.length || winner.some((n, i) => n !== issues[i])) await validateIssues(winner);
    return { issues: winner, ledger: { key, recorded: winner.length === issues.length && winner.every((n, i) => n === issues[i]) } };
  }

  const finish = (command, results, ledger) => {
    const audited = audit({ command, results, ...(ledger ? { ledger } : {}) });
    return { ok: true, command, project: project.key, repo: project.repo, results, ...(ledger ? { ledger } : {}), ...(audited ? {} : { auditIncomplete: true }) };
  };

  return {
    board,

    // Coordinators call this when they assign work: in-progress or in-review, never both.
    async assign({ issue, state }) {
      if (!IN_FLIGHT.includes(state)) refuse("invalid-state", "state must be in-progress or in-review.");
      await checkBoard();
      const item = await readItem(issue);
      if (item.pull_request) refuse("not-an-issue", `#${issue} is a pull request.`);
      if (item.labelNames.includes("deployed")) refuse("already-deployed", `#${issue} is deployed; a stale assignment cannot reopen its status.`);
      const labels = await setLabels(item, { add: [state], remove: IN_FLIGHT.filter(s => s !== state) });
      return finish("assign", [{ number: issue, ...labels, board: await sync(item) }]);
    },

    // The merge broker calls this after a verified merge: the PR and the issues its body links with
    // GitHub's closing keywords become ready-to-deploy. An issue GitHub closed at THIS merge (its closed
    // event names the merge commit) is reopened until deployed; one closed any other way is left alone.
    // Deployed items are terminal: a replayed or stale receipt never takes them back.
    async merged({ pr, issues = [], mergeSha }) {
      await checkBoard();
      const pull = await api.get(`pulls/${pr}`);
      assertIdentity(project, pull, pr, "pull request");
      if (pull.merged !== true) refuse("pr-not-merged", `PR #${pr} is not merged.`);
      if (!SHA.test(pull.merge_commit_sha ?? "")) refuse("pr-no-merge-commit", `PR #${pr} has no merge commit.`);
      // A receipt that names its merge commit must match the PR's: a stale or mismatched receipt writes nothing.
      if (mergeSha !== undefined && mergeSha !== pull.merge_commit_sha) refuse("merge-sha-mismatch", `PR #${pr} merged at ${pull.merge_commit_sha.slice(0, 12)}, not the receipt's ${String(mergeSha).slice(0, 12)}.`);
      // The PR is merged and its merge commit is the receipt's (when given) before the set is fixed or any issue is read.
      const { issues: numbers, ledger } = await closingSet(pull, issues);
      // Read and validate everything first, so a refused response leaves nothing half-written.
      const plan = [];
      for (const number of numbers) {
        const item = await readItem(number);
        if (item.pull_request) plan.push({ number, skipped: "pull-request" });
        else if (item.labelNames.includes("deployed")) plan.push({ number, skipped: "already-deployed" });
        else if (item.state === "closed" && !(await closedByMerge(number, pull.merge_commit_sha))) plan.push({ number, skipped: "closed-other-than-by-this-merge" });
        else plan.push({ number, item });
      }
      const prItem = await readItem(pr);
      const results = [];
      for (const step of plan) {
        if (step.skipped) { results.push({ number: step.number, skipped: step.skipped }); continue; }
        const { item, number } = step;
        const labels = await setLabels(item, { add: ["ready-to-deploy"], remove: IN_FLIGHT });
        let reopened = false;
        if (item.state === "closed") {
          await api.patch(`issues/${number}`, { state: "open" });
          item.state = "open";
          reopened = true;
        }
        results.push({ number, kind: "issue", ...labels, reopened, board: await sync(item) });
      }
      // The PR is labelled last, so a failure above leaves it retryable by the same receipt.
      results.push(prItem.labelNames.includes("deployed") ? { number: Number(pr), skipped: "already-deployed" }
        : { number: Number(pr), kind: "pull-request", ...(await setLabels(prItem, { add: ["ready-to-deploy"], remove: IN_FLIGHT })) });
      return finish("merged", results, [ledger]);
    },

    // The deploy tool calls this after a verified deploy. `sha` marks every merged ready-to-deploy PR
    // contained in the deployed commit and the ready-to-deploy issues it links; `issues` marks issues
    // directly. Each PR is labelled last, after its issues are deployed and closed, so a partial failure
    // leaves the PR ready-to-deploy and the same call completes the work.
    async deployed({ sha, issues = [] }) {
      if (sha === undefined && !issues.length) refuse("invalid-arguments", "deployed needs --sha or --issue.");
      if (sha !== undefined && !SHA.test(sha)) refuse("invalid-sha", "sha must be a full 40-character commit SHA.");
      await checkBoard();
      const explicit = new Set(issues.map(Number));
      const prs = [];
      const ledgers = [];
      if (sha) {
        const rows = (await api.get(`issues?state=all&labels=ready-to-deploy&per_page=100`)) ?? [];
        if (rows.length >= 100) refuse("too-many-ready-to-deploy", "100 or more ready-to-deploy items: refusing to act on a possibly partial list.");
        for (const row of rows.filter(r => r.pull_request)) {
          assertOwn(project, row, `#${row.number}`);
          const pull = await api.get(`pulls/${row.number}`);
          assertIdentity(project, pull, row.number, "pull request");
          if (pull.merged !== true || !SHA.test(pull.merge_commit_sha ?? "")) continue;
          const relation = (await api.get(`compare/${pull.merge_commit_sha}...${sha}`))?.status;
          if (!["identical", "ahead"].includes(relation)) continue; // not contained in the deployed commit
          prs.push({ pull, ...(await closingSet(pull)) }); // merged, merge commit confirmed, set fixed before any issue write
        }
      }
      // Read and validate every item before the first write.
      const seen = new Set();
      const plan = [];
      const addIssue = async (number, requireReady) => {
        if (seen.has(number)) return;
        seen.add(number);
        const item = await readItem(number);
        const ready = item.labelNames.includes("ready-to-deploy");
        const finishing = item.labelNames.includes("deployed") && item.state !== "closed";
        if (item.pull_request) plan.push({ number, skipped: "pull-request" });
        else if (requireReady && !ready && !finishing) plan.push({ number, skipped: "not-ready-to-deploy" });
        else plan.push({ number, item });
      };
      for (const number of [...explicit].sort((a, b) => a - b)) await addIssue(number, false);
      for (const { pull, issues: recorded, ledger } of prs) {
        ledgers.push(ledger);
        // Only recorded issues the merge hook made ready-to-deploy (or a retry is finishing) are deployed.
        for (const number of recorded) await addIssue(number, true);
        plan.push({ number: pull.number, pr: await readItem(pull.number) });
      }
      const results = [];
      for (const step of plan) {
        if (step.skipped) { results.push({ number: step.number, skipped: step.skipped }); continue; }
        if (step.pr) {
          // Each PR is labelled after the issues before it, so a partial failure leaves it ready-to-deploy.
          results.push({ number: step.number, kind: "pull-request", ...(await setLabels(step.pr, { add: ["deployed"], remove: ["ready-to-deploy", ...IN_FLIGHT] })) });
          continue;
        }
        const { item, number } = step;
        const labels = await setLabels(item, { add: ["deployed"], remove: ["ready-to-deploy", ...IN_FLIGHT] });
        let closed = false;
        if (item.state !== "closed") {
          await api.patch(`issues/${number}`, { state: "closed", state_reason: "completed" });
          item.state = "closed";
          closed = true;
        }
        results.push({ number, kind: "issue", ...labels, closed, board: await sync(item) });
      }
      return finish("deployed", results, ledgers);
    },

    async setupBoard() {
      return finish("setup-board", [await board.ensureColumns()]);
    },
  };
}

// ---------------------------------------------------------------- command line

const SPEC = {
  assign: { required: ["project", "issue", "state"], repeatable: [] },
  merged: { required: ["project", "pr"], repeatable: ["issue"] },
  deployed: { required: ["project"], repeatable: ["issue"], optional: ["sha"] },
  "setup-board": { required: ["project"], repeatable: [] },
};

function parse(argv) {
  const [command, ...rest] = argv;
  const spec = SPEC[command];
  if (!spec) return { error: `Usage: status-label.mjs ${Object.keys(SPEC).join("|")} --project <${projectKeys().join("|")}> ...` };
  const values = {};
  let board = true;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--no-board") { board = false; continue; }
    const name = rest[i].startsWith("--") ? rest[i].slice(2) : "";
    const allowed = [...spec.required, ...(spec.optional ?? []), ...spec.repeatable];
    if (!allowed.includes(name)) return { error: `Unknown argument for ${command}.` };
    if (i + 1 >= rest.length) return { error: `--${name} needs a value.` };
    const value = rest[++i];
    if (spec.repeatable.includes(name)) (values[name] ??= []).push(value);
    else if (Object.hasOwn(values, name)) return { error: `Duplicate --${name}.` };
    else values[name] = value;
  }
  const missing = spec.required.filter(n => !Object.hasOwn(values, n));
  if (missing.length) return { error: `Missing ${missing.map(m => `--${m}`).join(", ")}.` };
  const project = resolveProject(values.project);
  if (!project) return { error: `--project must be one of ${projectKeys().join(", ")}.` };
  const number = v => (/^[0-9]{1,9}$/.test(String(v)) ? Number(v) : NaN);
  for (const key of ["issue", "pr"]) {
    for (const v of [].concat(values[key] ?? [])) if (Number.isNaN(number(v))) return { error: `--${key} must be a number.` };
  }
  return { command, project, values, board, number };
}


// `merged-from-broker` reads the merge broker's one-line `accept` result on stdin, so the broker's
// output can be piped in without changing the broker: only a merged result for a registered repo counts.
function fromBroker(argv, stdin) {
  if (argv.some(a => a !== "merged-from-broker" && a !== "--no-board")) return { error: "merged-from-broker takes only --no-board; the result comes from stdin." };
  let line;
  try { line = JSON.parse(String(stdin ?? "").trim().split("\n").at(-1) ?? ""); } catch { return { error: "stdin is not the broker's JSON result." }; }
  // The broker's accept result carries ok:true; the author's slimmer hook payload {repo,pr,head,outcome,mergeSha}
  // has no ok field. Either is accepted, but an explicit ok:false never is.
  if (!line || line.ok === false || !["merged", "already-merged"].includes(line.outcome)) return { error: "The broker result is not a merge." };
  if (line.mergeSha !== undefined && !SHA.test(line.mergeSha)) return { error: "The broker result has an invalid mergeSha." };
  const project = Object.values(PROJECTS).find(p => p.repo === line.repo);
  if (!project) return { error: "The broker result names a repository that is not a registered project." };
  if (!Number.isSafeInteger(line.pr) || line.pr < 1) return { error: "The broker result has no pull request number." };
  return { command: "merged", project, values: { pr: String(line.pr) }, mergeSha: line.mergeSha, board: !argv.includes("--no-board"), number: Number };
}

// Exit 0 ok, 2 refusal or bad arguments, 4 cross-project data, 1 internal.
export async function runLabelCli(argv, { gh, stdin, ...options }) {
  const result = await (async () => {
    const parsed = argv[0] === "merged-from-broker" ? fromBroker(argv, stdin) : parse(argv);
    if (parsed.error) return { ok: false, outcome: "invalid-arguments", message: parsed.error };
    const { command, project, values, board, number, mergeSha } = parsed;
    try {
      const labels = createStatusLabels({ gh, project, syncBoard: board, ...options });
      const issues = [].concat(values.issue ?? []).map(number);
      if (command === "assign") return await labels.assign({ issue: number(values.issue), state: values.state });
      if (command === "merged") return await labels.merged({ pr: number(values.pr), issues, mergeSha });
      if (command === "deployed") return await labels.deployed({ sha: values.sha, issues });
      return await labels.setupBoard();
    } catch (error) {
      if (error instanceof CrossProjectError) return { ok: false, outcome: "cross-project", message: error.message };
      if (error instanceof LabelRefusal) return { ok: false, outcome: error.code, message: error.message };
      return { ok: false, outcome: "internal-error", message: String(error?.message ?? "Status label hook failed.").slice(0, 200) };
    }
  })();
  const code = result.ok ? 0 : result.outcome === "internal-error" ? 1 : result.outcome === "cross-project" ? 4 : 2;
  return { code, stdout: `${JSON.stringify(result)}\n` };
}
