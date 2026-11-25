// A fake `gh` for the per-project status tests. State holds all three projects at once, with
// distinctive markers, so any cross-project read shows up in the output or the call log.
const T3S = "huntergdavis/t3shepherd", POOL = "huntergdavis/poolrad-decomp", LG = "huntergdavis/LookingGlassNX-tracker";
const sha = c => c.repeat(40);

const issue = (repo, number, title, labels, extra = {}) => ({
  number, title, state: "open", labels: labels.map(name => ({ name })), assignees: [],
  html_url: `https://github.com/${repo}/issues/${number}`, node_id: `node:${repo}:${number}`, body: "", ...extra,
});
const pull = (repo, number, title, head, extra = {}) => ({
  number, title, state: "open", draft: false, merged: false, body: "", labels: [], user: { login: "author" },
  html_url: `https://github.com/${repo}/pull/${number}`, node_id: `node:${repo}:pr${number}`,
  head: { sha: head, ref: `branch-${number}` }, base: { repo: { full_name: repo } }, ...extra,
});

const board = (id, title) => ({ id, title, nextId: 1, items: {},
  options: ["Todo", "In Progress", "Done"].map(name => ({ id: `${id}:default:${name}`, name })) });

// Test view of a board: option names and the column name each card currently shows (null = no status).
export function boardView(state, number) {
  const b = state.boards[number];
  return { options: b.options.map(o => o.name),
    items: Object.fromEntries(Object.entries(b.items).map(([content, i]) => [content, b.options.find(o => o.id === i.optionId)?.name ?? null])) };
}
export const columnOf = (state, number, content) => boardView(state, number).items[content];

export function freshState() {
  return {
    calls: [],
    repos: {
      [T3S]: {
        pulls: [
          pull(T3S, 10, "T3S-PR open", sha("a")),
          pull(T3S, 11, "T3S-PR draft failing", sha("b"), { draft: true }),
          pull(T3S, 12, "T3S-PR pending changes", sha("c")),
        ],
        checks: { [sha("a")]: [{ name: "test", status: "completed", conclusion: "success" }],
                  [sha("b")]: [{ name: "test", status: "completed", conclusion: "failure" }],
                  [sha("c")]: [{ name: "test", status: "in_progress", conclusion: null }] },
        statuses: { [sha("a")]: [{ context: "dunkingsheep/review", state: "success" }] },
        reviews: { 10: [{ user: { login: "rev1" }, state: "APPROVED", commit_id: sha("a") }],
                   12: [{ user: { login: "rev2" }, state: "CHANGES_REQUESTED", commit_id: sha("c") },
                        { user: { login: "rev3" }, state: "APPROVED", commit_id: sha("0") }] },
        issues: [
          issue(T3S, 1, "T3S-ISSUE in progress", ["in-progress"]),
          issue(T3S, 2, "T3S-ISSUE in review", ["in-review"]),
          issue(T3S, 3, "T3S-ISSUE ready closed by merge", ["ready-to-deploy"], { state: "closed" }),
          issue(T3S, 4, "T3S-ISSUE deployed already", ["ready-to-deploy", "deployed"], { state: "closed" }),
          issue(T3S, 5, "T3S-ISSUE blocked", ["blocked-owner"]),
        ],
        compare: {},
      },
      [POOL]: {
        pulls: [pull(POOL, 20, "POOL-PR open", sha("d"))],
        checks: { [sha("d")]: [{ name: "ci", status: "completed", conclusion: "success" }] },
        statuses: {}, reviews: {},
        issues: [
          issue(POOL, 1, "POOL-ISSUE in progress", ["in-progress"]),
          issue(POOL, 2, "POOL-ISSUE deployed", ["deployed"], { state: "closed" }),
        ],
        compare: {},
      },
      [LG]: {
        pulls: [], checks: {}, statuses: {}, reviews: {},
        issues: [
          issue(LG, 1, "LG-ISSUE in review", ["in-review"]),
          issue(LG, 2, "LG-ISSUE ready", ["ready-to-deploy"]),
        ],
        compare: {},
      },
    },
    // Options carry stable ids and cards point at an option id, as in GitHub: a card whose option id
    // disappears from the Status field loses its status.
    boards: {
      1: board("board-t3s", "t3shepherd"),
      2: board("board-pool", "poolrad-decomp"),
      3: board("board-lg", "LookingGlassNX"),
    },
    // Test switches.
    leakIssuesInto: null, failPath: null, failPatchOnce: false,
  };
}

const notFound = () => Object.assign(new Error("gh failed (HTTP 404)"), { status: 404 });
const page = rows => rows.slice(0, 100);

export function createFakeGh(state) {
  const labelsOf = item => item.labels.map(l => l.name);
  const find = (repoState, n) => [...repoState.issues, ...repoState.pulls].find(i => i.number === Number(n));

  function graphqlHandler(query) {
    const number = /projectV2\(number: (\d+)\)/.exec(query)?.[1];
    if (query.includes("query ProjectStatus")) {
      const board = state.boards[number];
      if (!board) return { data: { user: { projectV2: null } } };
      return { data: { user: { projectV2: { id: board.id, title: board.title, field: { id: `${board.id}-status`,
        options: board.options.map(o => ({ ...o })) } } } } };
    }
    const board = Object.values(state.boards).find(b => query.includes(JSON.stringify(b.id)) || query.includes(`${b.id}-status`));
    if (query.includes("mutation SetColumns")) {
      // GitHub semantics: an option given with an existing id keeps it; one without an id is new.
      const wanted = [...query.matchAll(/\{ (?:id: "([^"]*)", )?name: "([^"]+)"/g)].map(m => ({ id: m[1], name: m[2] }));
      board.options = wanted.map(w => ({ id: w.id && board.options.some(o => o.id === w.id) ? w.id : `${board.id}:new:${board.nextId++}`, name: w.name }));
      return { data: { updateProjectV2Field: { projectV2Field: { id: `${board.id}-status` } } } };
    }
    if (query.includes("mutation AddItem")) {
      const content = /contentId: "([^"]+)"/.exec(query)[1];
      board.items[content] ??= { id: `item:${content}`, optionId: null };
      return { data: { addProjectV2ItemById: { item: { id: board.items[content].id } } } };
    }
    if (query.includes("mutation SetStatus")) {
      const item = Object.values(board.items).find(i => query.includes(JSON.stringify(i.id)));
      const optionId = /singleSelectOptionId: "([^"]+)"/.exec(query)[1];
      item.optionId = optionId;
      return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: item.id } } } };
    }
    throw new Error("fake gh: unknown GraphQL");
  }

  return async args => {
    state.calls.push(args);
    if (args[0] !== "api") throw new Error(`fake gh: only api is supported, got ${args[0]}`);
    if (args[1] === "graphql") {
      const query = args[args.indexOf("-f") + 1].replace(/^query=/, "");
      return JSON.stringify(graphqlHandler(query));
    }
    let method = "GET", path, fields = {};
    const rest = args.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--method") method = rest[++i];
      else if (rest[i] === "-f") { const [k, ...v] = rest[++i].split("="); (fields[k] ??= []).push(v.join("=")); }
      else path = rest[i];
    }
    if (state.failPath && path.includes(state.failPath)) throw Object.assign(new Error("gh failed (HTTP 500)"), { status: 500 });
    const m = /^repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path);
    const repoState = m && state.repos[m[1]];
    if (!repoState) throw notFound();
    const [route, query = ""] = m[2].split("?");
    const params = new URLSearchParams(query);
    let r;
    if (method === "GET") {
      if (route === "pulls") return JSON.stringify(page(repoState.pulls.filter(p => p.state === "open")));
      else if ((r = /^pulls\/(\d+)$/.exec(route))) { const p = repoState.pulls.find(x => x.number === Number(r[1])); if (!p) throw notFound(); return JSON.stringify(p); }
      else if ((r = /^pulls\/(\d+)\/reviews$/.exec(route))) return JSON.stringify(repoState.reviews[r[1]] ?? []);
      else if ((r = /^commits\/([0-9a-f]+)\/check-runs$/.exec(route))) return JSON.stringify({ check_runs: repoState.checks[r[1]] ?? [] });
      else if ((r = /^commits\/([0-9a-f]+)\/status$/.exec(route))) return JSON.stringify({ statuses: repoState.statuses[r[1]] ?? [] });
      else if (route === "issues") {
        const label = params.get("labels"), state_ = params.get("state");
        const rows = [...repoState.issues, ...repoState.pulls.map(p => ({ ...p, pull_request: {}, labels: p.labels }))]
          .filter(i => (state_ === "all" || i.state === state_) && (!label || labelsOf(i).includes(label)));
        if (state.leakIssuesInto === m[1] && label === "in-progress")
          rows.push(issue(Object.keys(state.repos).find(k => k !== m[1]), 99, "FOREIGN-LEAK", ["in-progress"]));
        return JSON.stringify(page(rows));
      }
      else if ((r = /^issues\/(\d+)$/.exec(route))) { const i = find(repoState, r[1]); if (!i) throw notFound(); return JSON.stringify(i.pull_request || i.head ? { ...i, pull_request: {} } : i); }
      else if ((r = /^issues\/(\d+)\/events$/.exec(route))) return JSON.stringify(repoState.events?.[r[1]] ?? []);
      else if ((r = /^compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(route))) return JSON.stringify({ status: repoState.compare[`${r[1]}...${r[2]}`] ?? "diverged" });
      throw new Error(`fake gh: unhandled GET ${route}`);
    }
    if (method === "POST" && (r = /^issues\/(\d+)\/labels$/.exec(route))) {
      const i = find(repoState, r[1]);
      for (const name of fields["labels[]"] ?? []) if (!labelsOf(i).includes(name)) i.labels.push({ name });
      return JSON.stringify(i.labels);
    }
    if (method === "DELETE" && (r = /^issues\/(\d+)\/labels\/(.+)$/.exec(route))) {
      const i = find(repoState, r[1]); const name = decodeURIComponent(r[2]);
      if (!labelsOf(i).includes(name)) throw notFound();
      i.labels = i.labels.filter(l => l.name !== name);
      return "[]";
    }
    if (method === "PATCH" && (r = /^issues\/(\d+)$/.exec(route))) {
      if (state.failPatchOnce) { state.failPatchOnce = false; throw Object.assign(new Error("gh failed (HTTP 503)"), { status: 503 }); }
      const i = find(repoState, r[1]);
      i.state = fields.state[0]; i.state_reason = fields.state_reason?.[0];
      return JSON.stringify(i);
    }
    throw new Error(`fake gh: unhandled ${method} ${route}`);
  };
}

export const FIXTURE = { T3S, POOL, LG, sha };
