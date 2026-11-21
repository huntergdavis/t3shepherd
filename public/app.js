import {
  caughtUp,
  coordinatorQuestions,
  decisionMessage,
  decisionQuestions,
  issueDecision,
  loadingQuestions,
  ownerIssues,
  projectWork,
  questionRows,
  ref,
} from "./project.js";
import {
  api, dispatch, nativeQuestions, NATIVE_QUESTIONS_DEADLINE_MS, questionSource,
  readDesk, respondToQuestion, rpc, subscribeShell,
} from "./t3.js";
import { confirmationSequence } from "./confirmation.js";
import { workspaceRoute, workspaceThreadPath } from "./workspace.js";
const content = document.querySelector("#content"),
  workspacePanel = document.querySelector("#workspace"),
  nav = document.querySelector("nav"),
  notice = document.querySelector("#notice");
let state,
  version = 0,
  environmentLifetime = 0,
  observationSerial = 0,
  acceptedObservation = 0,
  versionObservation = 0,
  foregroundRequest = 0,
  renderedRoute = "",
  agentNamesRequest = 0,
  noticeTimer;
// Replace the whole cache on pairing or environment changes. Pending work owns its old object.
let issueCache = {};
const projectWorkCache = new Map();
const issueQuestions = (project) =>
  (issueCache.queue?.entries || []).filter(
    (i) => !project || i.projectId === project,
  );
function countLabel(project) {
  if (state.loadQuestions) return "…";
  const native = state.questions.filter(
    (q) => !project || q.thread.projectId === project,
  ).length;
  if (!state.env.capabilities.issues) return native ? native + "+" : "…";
  return !issueCache.queue || issueCache.queue.errors.length
    ? native
      ? native + "+"
      : "…"
    : native + issueQuestions(project).length;
}
const viewLabels = {
  inbox: "Inbox", questions: "Questions", projects: "Projects",
  workspace: "Workspace", memory: "Memory", play: "Play",
};
const views = ["questions", "projects", "workspace", "play"];
const tag = (name, text = "", cls = "") =>
  Object.assign(document.createElement(name), {
    textContent: text,
    className: cls,
  });
function link(text, href) {
  const a = tag("a", text);
  a.href = href;
  return a;
}
function external(text, href) {
  try {
    const u = new URL(href);
    if (!["http:", "https:"].includes(u.protocol)) return tag("span", text);
    const a = link(text, u.href);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  } catch {
    return tag("span", text);
  }
}
const row = (...nodes) => {
  const e = tag("div", "", "actions");
  e.append(...nodes);
  return e;
};
const h = (view, id = "") =>
  "#" + view + (id ? "/" + encodeURIComponent(id) : "");
function scope() {
  const [view = "inbox", id = ""] = (location.hash.slice(1) || "inbox").split(
    "/",
  );
  return [view, decodeURIComponent(id)];
}
function feedback(text) {
  notice.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (notice.textContent = ""), 6000);
}
function action(label, fn) {
  const b = tag("button", label);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (e) {
      feedback(e.message);
    } finally {
      b.disabled = false;
      scheduleShellRefresh();
    }
  };
  return b;
}
function card() {
  const e = tag("article", "", "card");
  content.append(e);
  return e;
}
const projectName = (id) =>
  state.projects.find((p) => p.id === id)?.title || "Project";
const address = (t) =>
  state.desk.roles
    .filter((r) => r.thread === t.id)
    .map((r) => r.role)
    .join(", ") || t.title;

// Lane identity: the role is the desk binding; the agent comes from the server's
// provider-settings projection (driver + human name only); the model, options and
// runtime mode come from the thread shell. The model shown is the *configured*
// selection - the shell carries no per-run model for the latest message.
const seenLanes = new Map();

const laneProvider = (t) => state.desk.identities?.[t.providerInstanceId] || null;

function laneAgent(t) {
  const info = laneProvider(t);
  if (info?.displayName)
    return info.driver ? info.displayName + " (" + info.driver + ")" : info.displayName;
  if (info?.driver) return info.driver;
  return t.providerInstanceId || "";
}

const laneOptions = (t) =>
  (t.modelSelection?.options || []).filter(
    (o) => o && o.id !== undefined && o.value !== undefined,
  );

// In-session changes only: no reads, no store. "was X -> now Y" for a selection
// that changed while this desk was open.
function laneChangeNote(t) {
  const current = {
    instanceId: t.providerInstanceId || "",
    model: t.modelSelection?.model || "",
  };
  const seen = seenLanes.get(t.id);
  if (!seen) {
    seenLanes.set(t.id, { current, note: "" });
    return "";
  }
  const previous = seen.current;
  if (
    previous.instanceId === current.instanceId &&
    previous.model === current.model
  )
    return seen.note;
  const describe = (lane) =>
    [lane.model, lane.instanceId].filter(Boolean).join(" on ") || "unknown";
  const note = (
    "changed while this desk was open: was " +
    describe(previous) +
    " → now " +
    describe(current)
  );
  seenLanes.set(t.id, { current, note });
  return note;
}

function laneLine(t, { role = true } = {}) {
  const line = tag("p", "", "lane");
  const options = laneOptions(t);
  const first = options.length ? options[0].id + "=" + options[0].value : "";
  if (role && address(t)) line.append(tag("strong", address(t)));
  const rest = [laneAgent(t), t.modelSelection?.model, first, t.runtimeMode].filter(
    Boolean,
  );
  if (rest.length)
    line.append(
      tag("span", (role && address(t) ? " · " : "") + rest.join(" · "), "meta"),
    );
  if (options.length)
    line.setAttribute(
      "title",
      "Options: " + options.map((o) => o.id + "=" + o.value).join(" "),
    );
  const changed = laneChangeNote(t);
  if (changed) line.append(tag("small", changed, "meta"));
  return line;
}

// Same-origin, via the desk's own workspace path; a thread the desk does not
// list is absence, not a dead link.
const laneLink = (t) =>
  t.id && state.env.environmentId
    ? external(
        "Open in T3",
        location.origin + workspaceThreadPath(state.env.environmentId, t.id),
      )
    : tag("span", "Not in this desk's thread list");
function input(label, type = "text") {
  const x = tag("input");
  x.type = type;
  x.setAttribute("aria-label", label);
  x.placeholder = label;
  return x;
}
function navBar(view) {
  nav.replaceChildren(
    ...views.map((key) => {
      const a = link(
          viewLabels[key] + (key === "questions" && state ? " (" + countLabel() + ")" : ""),
          h(key),
        );
      if ((view === "inbox" || view === "memory" ? "projects" : view) === key) a.setAttribute("aria-current", "page");
      return a;
    }),
  );
}
function compose(thread) {
  const text = tag("textarea");
  text.rows = 2;
  text.placeholder = "Message";
  text.setAttribute("aria-label", "Message");
  const select = tag("select");
  select.setAttribute("aria-label", "Recipient");
  const bind = new Map(state.desk.roles.map((r) => [r.thread, r.role]));
  for (const t of state.threads) {
    const o = tag(
      "option",
      projectName(t.projectId) + " · " + (bind.get(t.id) || t.title),
    );
    o.value = t.id;
    select.append(o);
  }
  if (thread) select.value = thread;
  select.dataset.initialValue = select.value;
  const form = tag("div");
  form.append(
    select,
    text,
    action("Send", async () => {
      const lifetime = environmentLifetime;
      const environmentId = state?.env.environmentId;
      const isCurrent = () => lifetime === environmentLifetime && state?.env.environmentId === environmentId;
      const recipient = state.threads.find((t) => t.id === select.value);
      if (!recipient || !text.value.trim())
        throw new Error("Choose a thread and enter a message.");
      try {
        await dispatch({
        type: "message.dispatch",
        threadId: recipient.id,
        messageId: crypto.randomUUID(),
        text: text.value.trim(),
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: {
          type: recipient.activeRunId
            ? "queue_after_active"
            : "start_immediately",
        },
        }, { isCurrent });
      } catch (error) {
        if (!isCurrent()) return;
        throw error;
      }
      if (!isCurrent()) return;
      feedback("Sent to " + address(recipient));
      await refresh();
    }),
  );
  return form;
}
// Open Inbox drawers are keyed by thread id: shell views rebuild `content` on any
// newer snapshot, so an open conversation and its fetched messages must outlive
// the re-render without a second read.
const inboxDrawers = new Map();

const relativeTime = (iso) => {
  const then = Date.parse(iso || "");
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " h ago";
  return Math.floor(hours / 24) + " d ago";
};

const snippet = (text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, 160);

const stampLabel = (iso) =>
  typeof iso === "string" && iso.length >= 19
    ? iso.replace("T", " ").slice(0, 19) + " UTC"
    : String(iso || "");

// T3 keeps sender identity on conversation messages only (`senderThreadId`),
// and most messages carry none, so the fallback names the message role rather
// than inventing a person.
const senderLabel = (m) => {
  if (m.senderThreadId) {
    const role = state.desk.roles
      .filter((r) => r.thread === m.senderThreadId)
      .map((r) => r.role)
      .join(", ");
    if (role) return role;
    const known = state.threads.find((t) => t.id === m.senderThreadId);
    return known ? known.title : "thread " + m.senderThreadId.slice(0, 8);
  }
  if (m.role === "assistant") return "agent";
  if (m.role === "system") return "system";
  return "unattributed";
};

const inertLink = (label, title) => {
  const span = tag("span", label);
  span.setAttribute("title", title);
  return span;
};

// Agents paste `t3-thread://` links in message text. A same-environment thread
// becomes a desk link; anything else stays text (external() refuses non-http).
function messageLink(label, href) {
  if (href.startsWith("t3-thread://")) {
    // t3-thread://v2/<environmentId>/<threadId>; older links omit the version.
    const parts = href.replace("t3-thread://", "").split("/").filter(Boolean);
    const offset = parts[0] === "v2" ? 1 : 0;
    const environmentId = parts[offset];
    const threadId = parts[offset + 1];
    if (threadId && environmentId === state.env.environmentId) {
      try {
        const id = decodeURIComponent(threadId);
        const a = link(label, h("workspace", id));
        a.dataset.relatedThread = id;
        return a;
      } catch {
        // Malformed percent-encoding in a pasted link must not blank the drawer.
        return inertLink(label, "This thread link cannot be opened here");
      }
    }
    return inertLink(label, "Thread in another environment");
  }
  return external(label, href);
}

function messageBody(text) {
  const nodes = [];
  const pattern = /\[([^\]]+)\]\((t3-thread:\/\/[^)\s]+|https?:\/\/[^)\s]+)\)/g;
  let last = 0,
    match;
  while ((match = pattern.exec(text || ""))) {
    if (match.index > last) nodes.push(tag("span", text.slice(last, match.index)));
    nodes.push(messageLink(match[1], match[2]));
    last = pattern.lastIndex;
  }
  if (last < (text || "").length) nodes.push(tag("span", text.slice(last)));
  return nodes.length ? nodes : [tag("span", text || "")];
}

const quoteText = (m) =>
  "> " + senderLabel(m) + ", " + stampLabel(m.createdAt) + ": " + snippet(m.text) + "\n\n";

function renderDrawer(t, drawer) {
  const panel = drawer.panel;
  if (!panel) return;
  panel.replaceChildren();
  if (drawer.loading) {
    panel.append(tag("p", "Loading messages…", "meta"));
    return;
  }
  if (drawer.error) {
    panel.append(tag("p", drawer.error));
    panel.append(action("Retry messages", () => loadMessages(t, drawer)));
    return;
  }
  const messages = drawer.messages || [];
  if (!messages.length) {
    panel.append(tag("p", "No recent messages.", "meta"));
    return;
  }
  const attributed = [...messages].reverse().find((m) => m.senderThreadId);
  if (attributed) {
    const strip = tag("p", "Sent by " + senderLabel(attributed), "meta");
    const related = state.threads.find((x) => x.id === attributed.senderThreadId);
    if (related) {
      const a = link("Open that thread", h("workspace", related.id));
      a.dataset.relatedThread = related.id;
      strip.append(" · ", a);
    }
    panel.append(strip);
  }
  const list = tag("ol", "", "messages");
  for (const m of messages) list.append(messageItem(m, drawer));
  panel.append(list);
}

function messageItem(m, drawer) {
  const li = tag("li");
  const head = tag("div", "", "row");
  const time = tag("time", stampLabel(m.createdAt));
  if (m.createdAt) time.setAttribute("datetime", m.createdAt);
  head.append(time, tag("strong", senderLabel(m)));
  li.append(head, ...messageBody(m.text));
  li.append(
    action("Quote", () => {
      if (drawer.reply) drawer.reply.open = true;
      if (drawer.answer) {
        // Append: a quote must never replace something the owner already typed.
        const existing = drawer.answer.value;
        const quote = quoteText(m);
        drawer.answer.value = existing.trim()
          ? existing.replace(/\s+$/, "") + "\n\n" + quote
          : quote;
        feedback(
          existing.trim()
            ? "Quote appended to the reply box."
            : "Quoted in the reply box.",
        );
      }
    }),
  );
  return li;
}

async function loadMessages(t, drawer) {
  if (drawer.loading || inboxDrawers.get(t.id) !== drawer) return;
  drawer.loading = true;
  drawer.error = null;
  renderDrawer(t, drawer);
  try {
    const { projection } = await api(
      "/api/orchestration/threads/" + encodeURIComponent(t.id) + "/bounded",
    );
    drawer.messages = (projection?.messages || []).slice(-8);
  } catch (error) {
    drawer.error = error.message;
  } finally {
    drawer.loading = false;
    if (inboxDrawers.get(t.id) === drawer && drawer.panel &&
        content.contains(drawer.panel))
      renderDrawer(t, drawer);
  }
}

function toggleDrawer(t, panel, toggle, reply, answer) {
  if (inboxDrawers.has(t.id)) {
    inboxDrawers.delete(t.id);
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    return;
  }
  const drawer = {
    panel, toggle, reply, answer,
    messages: null, error: null, loading: false,
  };
  inboxDrawers.set(t.id, drawer);
  panel.hidden = false;
  toggle.setAttribute("aria-expanded", "true");
  renderDrawer(t, drawer);
  loadMessages(t, drawer);
}

// One row per thread: relative time, the thread's bound role, the latest
// message's role, a one-line excerpt, and the drawer as the inline action.
function threadRow(t) {
  const li = tag("li", "", "thread-row");
  const message = t.latestVisibleMessage;
  const head = tag("div", "", "row");
  const time = tag("time", message ? relativeTime(message.updatedAt) : "");
  if (message) time.setAttribute("datetime", message.updatedAt);
  head.append(
    time,
    tag("strong", address(t)),
    tag("span", message ? message.role + " message" : "no messages", "meta"),
  );
  li.append(head);
  // Lane identity (#42) lives in the row renderer #41 introduced, not the card
  // it replaced; the card's own lane line could not survive that rewrite.
  li.append(laneLine(t, { role: false }));
  if (message) {
    const excerpt = tag("span", snippet(message.text), "snippet");
    excerpt.setAttribute("title", message.text.slice(0, 400));
    li.append(excerpt);
  }
  if (t.lastError) li.append(tag("p", t.lastError, "error"));
  const reply = tag("details");
  reply.append(tag("summary", "Reply"), compose(t.id));
  const answer = reply.querySelector("textarea");
  const panel = tag("section", "", "thread-messages");
  const toggle = action(
    Number.isFinite(t.itemCount) ? "Messages (" + t.itemCount + ")" : "Messages",
    () =>
      toggleDrawer(t, panel, toggle, reply, answer),
  );
  const drawer = inboxDrawers.get(t.id);
  panel.hidden = !drawer;
  toggle.setAttribute("aria-expanded", drawer ? "true" : "false");
  const actions = row(toggle, link("Open conversation", h("workspace", t.id)));
  if (t.pendingRuntimeRequest && t.pendingRuntimeRequest.kind !== "user_input")
    actions.append(link("Review approval in T3", h("workspace", t.id)));
  const questionsLink = link("Answer questions", h("questions", t.projectId));
  questionsLink.dataset.questionThread = t.id;
  questionsLink.hidden = !state.questions.some((q) => q.thread.id === t.id);
  actions.append(questionsLink);
  li.append(actions, reply, panel);
  if (drawer) {
    drawer.panel = panel;
    drawer.toggle = toggle;
    drawer.reply = reply;
    drawer.answer = answer;
    renderDrawer(t, drawer);
    if (!drawer.messages && !drawer.loading && !drawer.error)
      loadMessages(t, drawer);
  }
  return li;
}

function inbox() {
  // The prune runs before the empty-state return, and always against the *full*
  // shell: a filtered membership set would drop every drawer outside the current
  // project, so switching projects would reset open conversations.
  for (const id of [...inboxDrawers.keys()])
    if (!state.threads.some((t) => t.id === id)) inboxDrawers.delete(id);
  if (!state.threads.length) {
    content.append(
      tag(
        "p",
        "There are no threads yet. Open Workspace to start a conversation.",
      ),
      link("Open Workspace", h("workspace")),
    );
    return;
  }
  const composeRow = tag("details");
  composeRow.append(tag("summary", "Compose"), compose());
  content.append(composeRow);
  const list = tag("ol", "", "inbox-list");
  list.setAttribute("aria-label", "Threads");
  // One sort key, stated: the latest visible message's time. `updatedAt` ticks
  // while a run streams and would reorder the list under the owner.
  for (const t of [...state.threads].sort((a, b) =>
    (b.latestVisibleMessage?.updatedAt || "").localeCompare(
      a.latestVisibleMessage?.updatedAt || "",
    ),
  ))
    list.append(threadRow(t));
  content.append(list);
}
async function questionView(project, generation) {
  const { threads, projects, env } = state;
  const selected = projects.filter((p) => !project || p.id === project);
  if (project)
    content.append(row(
      link(projectName(project), h("projects", project)),
      link("All questions", h("questions")),
    ));
  if (project && !selected.length) {
    content.append(tag("p", "This project is unavailable. Choose All questions."));
    return;
  }

  const sources = {
    native: loadingQuestions(),
    issues: loadingQuestions(),
    coordinator: loadingQuestions(),
  };
  const status = tag("section"), entries = tag("section"), empty = tag("p");
  content.append(status, entries, empty, row(action("Refresh Questions", refresh)));
  const cards = new Map();
  const resolvedIssues = new Set();
  const answeredRequests = new Set();
  const requestKey = (request) => JSON.stringify([request.thread.id, request.id]);
  let verifiedIssueDetails = new Set();
  let issueLoad = 0;
  let nativeLoad = 0;

  function render() {
    if (generation !== version) return;
    status.replaceChildren(
      sourceStatus("Native T3 requests", sources.native, loadNative),
      sourceStatus("GitHub decisions", sources.issues, env.capabilities.issues ? loadIssues : refresh),
      sourceStatus("Reported needs", sources.coordinator, env.capabilities.issues ? retryReports : refresh),
    );
    empty.textContent = caughtUp(Object.values(sources))
      ? project ? "You're caught up for " + projectName(project) + "." : "You're caught up."
      : "";
    const rows = questionRows(
      sources.native.entries,
      sources.issues.entries,
      sources.coordinator.entries,
      verifiedIssueDetails,
    );
    for (const { key, entry, source, reports } of rows) {
      const previous = cards.get(key);
      if (previous && previous.unverified !== entry.unverified) {
        previous.panel.remove();
        cards.delete(key);
      }
      if (!cards.has(key)) {
        const panel = tag("article", "", "card");
        const attribution = tag("div");
        panel.append(attribution);
        if (source === "native") {
          nativeQuestionCard(entry, panel, () => answerRecorded(entry));
          cards.set(key, { panel, attribution, unverified: entry.unverified });
        } else {
          const heading = tag("h2", entry.title.slice("[Owner decision] ".length));
          panel.append(
            tag("small", projectName(entry.projectId) + " · GitHub decision", "meta"),
            heading,
            external(entry.displayKey, entry.url),
          );
          const form = tag("section");
          const review = action("Review decision", async () => {
            form.replaceChildren();
            await decisionCard(entry, heading, form, generation, () => resolveIssue(entry));
            review.remove();
          });
          panel.append(row(review), form);
          cards.set(key, { panel, attribution, review });
        }
        entries.append(panel);
      }
      const card = cards.get(key);
      if (card.review) card.review.hidden = sources.coordinator.status === "loading";
      const reportKey = JSON.stringify(reports);
      if (card.reportKey !== reportKey) {
        card.reportKey = reportKey;
        card.attribution.replaceChildren(...reports.map((report) => row(
          tag("small", "Filed on GitHub by " + report.actor + " · " + report.filedAt, "meta"),
          external(report.label, report.url),
        )));
      }
    }
    const visible = new Set(rows.map(({ key }) => key));
    for (const [key, card] of cards) {
      if (visible.has(key)) continue;
      card.panel.remove();
      cards.delete(key);
    }
  }

  function resolveIssue(issue) {
    resolvedIssues.add(issue.url);
    for (const key of ["issues", "coordinator"]) {
      const source = sources[key];
      const entries = source.entries.filter((entry) => entry.url !== issue.url);
      sources[key] = source.status === "loading"
        ? loadingQuestions(entries)
        : questionSource(entries, source.errors);
    }
    render();
  }

  async function answerRecorded(request) {
    if (generation !== version) return;
    answeredRequests.add(requestKey(request));
    const remaining = sources.native.entries.filter((entry) => !answeredRequests.has(requestKey(entry)));
    sources.native = questionSource(remaining, sources.native.errors);
    render();
    await loadNative();
  }

  async function loadNative() {
    const load = ++nativeLoad;
    const { entries } = sources.native;
    sources.native = loadingQuestions(entries);
    render();
    // The source deadline follows the fetch abort so thread errors win.
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(questionSource(entries, [
        `Native T3 requests timed out after ${NATIVE_QUESTIONS_DEADLINE_MS / 1000} seconds.`,
      ])), NATIVE_QUESTIONS_DEADLINE_MS);
    });
    const queue = await Promise.race([nativeQuestions(threads, project), timeout])
      .finally(() => clearTimeout(timer));
    if (generation !== version || load !== nativeLoad) return;
    sources.native = questionSource(
      queue.entries.filter((entry) => !answeredRequests.has(requestKey(entry))),
      queue.errors,
    );
    render();
  }

  async function loadIssues() {
    const load = ++issueLoad;
    sources.issues = loadingQuestions(sources.issues.entries);
    sources.coordinator = loadingQuestions(sources.coordinator.entries);
    verifiedIssueDetails = new Set();
    render();
    const queue = await decisionQuestions(selected, env.capabilities.issues);
    if (generation !== version || load !== issueLoad) return;
    sources.issues = questionSource(
      queue.entries.filter((entry) => !resolvedIssues.has(entry.url)),
      queue.errors,
    );
    await loadReports(load);
  }

  function retryReports() {
    // A report may be missing from the issue list altogether after a list failure.
    return sources.issues.errors.length ? loadIssues() : loadReports(++issueLoad);
  }

  async function loadReports(load) {
    sources.coordinator = loadingQuestions(sources.coordinator.entries);
    verifiedIssueDetails = new Set();
    render();
    const reports = await coordinatorQuestions(sources.issues);
    if (generation !== version || load !== issueLoad) return;
    verifiedIssueDetails = reports.verifiedIssueDetails;
    const stale = new Set(reports.stale.map(({ url }) => url));
    sources.issues = questionSource(
      sources.issues.entries.filter((entry) => !stale.has(entry.url)),
      sources.issues.errors,
    );
    sources.coordinator = questionSource(
      reports.entries.filter((entry) => !resolvedIssues.has(entry.url)),
      reports.errors,
    );
    render();
  }

  await Promise.all([loadNative(), loadIssues()]);
}

function sourceStatus(label, source, retry) {
  const summary = {
    loading: "Loading…",
    available: source.entries.length + " unresolved",
    empty: "Confirmed empty",
    unavailable: source.entries.length
      ? "Unavailable in part · " + source.entries.length + " known"
      : "Unavailable",
  };
  const item = tag("div");
  item.append(row(tag("strong", label), tag("span", summary[source.status])));
  if (source.status === "unavailable")
    item.append(row(tag("small", source.errors.join(" · ")), action("Retry " + label, retry)));
  return item;
}

async function decisionCard(issue, heading, c, generation, onResolved) {
  const cache = issueCache;
  const [{ detail, field }, reservation] = await Promise.all([
    issueDecision(issue),
    api("/desk/api/decision/read", { issue: issue.url }),
  ]);
  if (generation !== version) return;
  heading.textContent = field.question;
  c.append(
    tag(
      "p",
      detail.body
        .split("\n")
        .filter((s) => !s.startsWith("- [ ]") && !s.startsWith("<!-- t3shepherd-owner-need"))
        .join("\n")
        .trim(),
    ),
  );
  const target = state.desk.roles.find(
    (r) =>
      r.project === issue.projectId &&
      r.role.toLowerCase() === "coordinator",
  );
  if (!target) {
    c.append(
      tag("p", "Bind a Coordinator in Projects to receive this answer."),
    );
    return;
  }
  const text = tag("textarea");
  text.placeholder = "Your answer";
  text.setAttribute("aria-label", "Your answer");
  const completed =
    detail.states.find((s) => s.closeReason === "completed") ||
    detail.states.find((s) => s.category === "closed");
  const marker = "<!-- t3shepard-owner-answer -->";
  const previous = detail.comments.findLast(
    (m) =>
      detail.viewer &&
      m.author?.login === detail.viewer &&
      m.body.startsWith(marker + "\n"),
  );
  let recorded =
    previous?.body.slice(marker.length + 1) ??
    reservation.answer ??
    undefined;
  const choices = tag("div");
  for (const option of field.options)
    choices.append(
      action(option.label, () => {
        text.value = option.label;
      }),
    );
  const problem = tag("p");
  problem.setAttribute("role", "alert");
  const submit = action("Submit answer", async () => {
    problem.textContent = "";
    try {
      await submitDecision();
    } catch (error) {
      problem.textContent = error.message;
    }
  });
  function showRecorded() {
    choices.hidden = true;
    text.value = recorded;
    text.readOnly = true;
    submit.textContent = "Finish handoff";
  }
  if (recorded !== undefined) showRecorded();
  c.append(choices, text, submit, problem);

  async function submitDecision() {
    const answer = recorded ?? text.value.trim();
    if (!answer) throw new Error("Enter an answer.");
    if (
      !detail.viewerPermissions.comment ||
      !detail.viewerPermissions.setState ||
      !completed
    )
      throw new Error("This issue requires write access.");
    const key = ref(issue);
    let lease;
    try {
      ({ lease } = await api("/desk/api/decision/claim", {
        issue: issue.url,
        answer,
      }));
    } catch (error) {
      if (error.status !== 409) throw error;
      const latest = await api("/desk/api/decision/read", { issue: issue.url });
      if (typeof latest.answer !== "string") throw error;
      recorded = latest.answer;
      showRecorded();
      if (recorded === answer) throw error;
      throw new Error("An answer is already recorded. Review it, then choose Finish handoff.");
    }
    recorded = answer;
    showRecorded();
    try {
      const fresh = await issueDecision(issue);
      const comment = fresh.detail.comments.findLast(
        (m) =>
          fresh.detail.viewer &&
          m.author?.login === fresh.detail.viewer &&
          m.body.startsWith(marker + "\n"),
      );
      if (comment && comment.body.slice(marker.length + 1) !== recorded)
        throw new Error(
          "The GitHub answer differs from the saved decision. Review the issue before continuing.",
        );
      if (!comment) {
        await rpc("issues.comment", {
          ...key,
          body: marker + "\n" + answer,
        });
      }
      // T3 deduplicates a command ID. Use the same delivery identity when finishing a recorded decision.
      const bytes = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            issue.url + "\n" + issue.createdAt + "\n" + answer,
          ),
        ),
      );
      const id = Array.from(bytes.slice(0, 16), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      await dispatch({
        type: "message.dispatch",
        commandId: "decision-" + id,
        messageId: "owner-" + id,
        threadId: target.thread,
        text: decisionMessage(answer, issue),
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      });
      await rpc("issues.setState", { ...key, state: completed.name });
      // T3 can briefly return the pre-close list from its tracker cache.
      // The successful state mutation is authoritative for this render.
      if (generation === version) onResolved();
      if (cache.queue) {
        cache.queue.entries = cache.queue.entries.filter(
          (entry) => entry.url !== issue.url,
        );
        cache.checkedAt = Date.now();
      }
      feedback("Decision recorded and sent");
    } finally {
      // A cleanup failure cannot undo delivery or replace its outcome.
      await api("/desk/api/decision/release", {
        issue: issue.url,
        lease,
      }).catch(() => {});
    }
  }
}

function nativeQuestionCard(q, c, onAnswered) {
  c.append(tag("small", projectName(q.thread.projectId) + " · " + address(q.thread), "meta"));
  if (q.unverified) c.append(tag("small", "Request not verified", "meta"));
  if (q.approval) {
    c.append(tag("h2", "Native approval"));
    if (q.unverified) {
      // The desk could not confirm this request's state, so it offers no decision.
      c.append(link("Review approval in T3", h("workspace", q.thread.id)));
      return;
    }
    c.append(
      tag("small", "Request " + q.id, "meta"),
      tag("p", "This decision applies to this request only.", "meta"),
    );
    const problem = tag("p");
    problem.setAttribute("role", "alert");
    const done = tag("p", "", "meta");
    const decide = (decision, label) =>
      action(label, async () => {
        problem.textContent = "";
        done.textContent = "";
        try {
          const result = await api("/desk/api/approval", {
            threadId: q.thread.id,
            requestId: q.id,
            decision,
          });
          if (confirmationSequence(result) === null) {
            // The server writes `failed` for this shape; if it ever answers 2xx
            // without a sequence, the desk still must not claim approval.
            problem.textContent =
              "T3 did not confirm the decision: " +
              (result?.detail || "the reply carried no dispatch sequence.") +
              " Check the thread in T3.";
            return;
          }
          done.textContent =
            (decision === "accept" ? "Approved" : "Denied") +
            " just now · audit " +
            result.auditId;
        } catch (error) {
          problem.textContent = error.message;
        }
      });
    c.append(
      row(
        decide("accept", "Approve this request"),
        decide("decline", "Deny this request"),
      ),
      problem,
      done,
      link("Review approval in T3", h("workspace", q.thread.id)),
    );
    return;
  }
  const threadLink = link("Open thread", h("workspace", q.thread.id));
  if (q.nativeOnly || !q.fields.length) {
    c.append(tag("p", "Open the request in T3 to review the available actions."), threadLink);
    return;
  }
  const form = tag("form");
  c.append(form);
  const fields = [];
  for (const field of q.fields) {
    const box = tag("fieldset");
    box.append(tag("legend", field.question));
    const choices = [];
    for (const o of field.options || []) {
      const l = tag("label"),
        i = input(o.label, field.multiSelect ? "checkbox" : "radio");
      i.name = field.id;
      i.value = o.value ?? o.label;
      l.append(i, document.createTextNode(o.label));
      if (o.description) l.append(tag("small", " · " + o.description));
      box.append(l);
      choices.push(i);
    }
    let custom;
    if (!choices.length || field.allowCustomAnswer) {
      custom = input("Your answer");
      custom.value = field.initialAnswer || "";
      box.append(custom);
    }
    fields.push({ field, choices, custom });
    form.append(box);
  }
  const problem = tag("p");
  problem.setAttribute("role", "alert");
  form.append(
    action("Submit answer", async () => {
      const answers = {};
      for (const { field, choices, custom } of fields) {
        const selected = choices.filter((x) => x.checked).map((x) => x.value);
        const value = custom?.value.trim();
        if (value && selected.length && !field.multiSelect)
          throw new Error("Choose an option or enter a custom answer.");
        if (value) selected.push(value);
        if (field.required !== false && !selected.length)
          throw new Error("Answer " + field.question);
        if (selected.length)
          answers[field.id] = field.multiSelect ? selected : selected[0];
      }
      problem.textContent = "";
      try {
        await respondToQuestion(q.thread.id, q.id, answers);
      } catch (error) {
        problem.textContent = error.message;
        return;
      }
      feedback("Answer submitted");
      await onAnswered();
    }),
  );
  form.append(problem);
  form.onsubmit = (e) => e.preventDefault();
  c.append(threadLink);
}
function globalProjectLinks() {
  return [link("Memory — all projects", h("memory")), link("All threads", h("inbox"))];
}

function renderProjectWork(panel, groups, refreshing) {
  panel.replaceChildren();
  if (refreshing)
    panel.append(tag("p", groups.length ? "Refreshing issues and pull requests…" : "Loading issues and pull requests…", "meta"));
  for (const group of groups) {
    panel.append(tag("h3", group.title));
    if (group.errors.length && group.entries.length)
      panel.append(tag("p", "List may be stale. Showing available results.", "meta"));
    for (const message of group.errors)
      panel.append(tag("p", message, "muted"));
    for (const entry of group.entries)
      panel.append(
        row(
          external((entry.displayKey || "#" + entry.number) + " " + entry.title, entry.url),
          tag(
            "small",
            entry.reviewDecision ||
              entry.checksState ||
              entry.assignees?.map((a) => a.login).join(", ") ||
              "",
          ),
        ),
      );
    if (!group.entries.length && !group.errors.length)
      panel.append(tag("p", "None open.", "muted"));
  }
}

function projects(selected, generation, issueUpdate) {
  if (selected) content.append(link("All projects", h("projects")));
  else {
    content.append(row(...globalProjectLinks()));
    const projectIds = new Set(state.projects.map((project) => project.id));
    const unbound = state.threads.filter((thread) => !projectIds.has(thread.projectId));
    if (unbound.length) {
      const group = card();
      group.append(
        tag("h2", "Project not in this desk's project list (archived or removed)"),
        tag("p", unbound.length + " threads", "meta"),
        ...unbound.map((thread) => row(link(thread.title, h("workspace", thread.id)))),
      );
    }
  }
  const host = state.desk.host;
  content.append(
    tag(
      "p",
      host.name +
        " · host load " +
        host.load.toFixed(2) +
        " · " +
        Math.round((host.free / host.total) * 100) +
        "% memory free",
      "meta",
    ),
  );
  const identityStatus = tag(
    "p",
    state.desk.identitiesCheckedAt
      ? "Agent names checked " +
          state.desk.identitiesCheckedAt.replace("T", " ").slice(0, 19) +
          " UTC" +
          (state.desk.identitiesError ? " · " + state.desk.identitiesError : "")
      : state.desk.identitiesError ||
          "Agent names have not been checked yet.",
    "meta",
  );
  const namesButton = action("Refresh agent names", async () => {
    const request = ++agentNamesRequest;
    const foregroundAtStart = foregroundRequest;
    let startedAt = version;
    const observation = ++observationSerial;
    let snapshot;
    try { snapshot = await readDesk({
      refreshProviders: true,
      onBootstrap: (paired, env) => {
        if (request !== agentNamesRequest || foregroundAtStart !== foregroundRequest || observation < acceptedObservation ||
            (startedAt !== version && !(versionObservation && versionObservation < observation))) return false;
        startedAt = version;
        acceptedObservation = observation;
        startedAt = invalidateWorkspaceOnBootstrap(startedAt, paired, env, observation);
      },
    }); } catch (error) {
      if (request !== agentNamesRequest || foregroundAtStart !== foregroundRequest || observation < acceptedObservation ||
          (startedAt !== version && !(versionObservation && versionObservation < observation))) return;
      throw error;
    }
    if (request !== agentNamesRequest || foregroundAtStart !== foregroundRequest || startedAt !== version || observation < acceptedObservation) return;
    if (snapshot && snapshot.env.environmentId === state?.env.environmentId && shellEditorBusy(namesButton)) {
      feedback("Agent names refresh paused while you have unsent edits.");
      return;
    }
    await refresh(snapshot, { sourceObservation: observation });
  });
  content.append(row(identityStatus, namesButton));
  if (!state.projects.length)
    content.append(
      tag("p", "No active T3 projects."),
      link("Open Workspace", h("workspace")),
    );
  for (const p of state.projects.filter(
    (p) => !selected || p.id === selected,
  )) {
    const c = card(),
      ts = state.threads.filter((t) => t.projectId === p.id);
    const questions = link(countLabel(p.id) + " pending questions", h("questions", p.id));
    issueUpdate?.then(() => {
      if (generation === version) questions.textContent = countLabel(p.id) + " pending questions";
    });
    c.append(
      tag("h2", p.title),
      row(
        questions,
        link("Project details", h("projects", p.id)),
      ),
      tag(
        "p",
        ts.length +
          " threads · " +
          ts.filter((t) => t.activeRunId).length +
          " running",
        "meta",
      ),
    );
    if (!selected) {
      c.append(link("Memory (this project)", h("projects", p.id)));
      continue;
    }
    const projectMemory = tag("section");
    projectMemory.append(tag("h3", "Memory"));
    const aliases = [...new Set([
      p.title,
      p.workspaceRoot?.split(/[\\/]/).filter(Boolean).at(-1),
      p.repositoryIdentity?.name,
    ].filter((value) => typeof value === "string" && value.trim()))];
    memorySearch(projectMemory, aliases);
    c.append(
      row(link("Inbox — all threads", h("inbox"))),
      projectMemory,
      tag("p", p.workspaceRoot, "muted"),
      tag("h3", "Team"),
    );
    for (const r of state.desk.roles.filter((r) => r.project === p.id))
      c.append(
        row(
          tag("strong", r.role),
          link(
            ts.find((t) => t.id === r.thread)?.title || "Previous thread",
            h("workspace", r.thread),
          ),
          ...(r.role.toLowerCase() === "vp" ? globalProjectLinks() : []),
        ),
      );
    if (ts.length) {
      const role = input("Role, e.g. Coordinator");
      const select = tag("select");
      select.setAttribute("aria-label", "Role thread");
      for (const t of ts) {
        const o = tag("option", t.title);
        o.value = t.id;
        select.append(o);
      }
      select.dataset.initialValue = select.value;
      c.append(
        row(
          role,
          select,
          action("Assign role", async () => {
            await api("/desk/api/role", {
              project: p.id,
              role: role.value.trim(),
              thread: select.value,
            });
            await refresh();
          }),
        ),
      );
    }
    const modelSelection = p.defaultModelSelection || ts[0]?.modelSelection;
    const slots = [
      "Coordinator",
      "Researcher",
      "Writer",
      "Reviewer 1",
      "Reviewer 2",
    ];
    if (!state.desk.roles.some((r) => r.role.toLowerCase() === "vp"))
      slots.unshift("VP");
    const missing = slots.filter(
      (role) =>
        !state.desk.roles.some(
          (r) =>
            r.project === p.id && r.role.toLowerCase() === role.toLowerCase(),
        ),
    );
    if (missing.length && modelSelection) {
      c.append(
        action("Set up missing team roles", async () => {
          const lifetime = environmentLifetime;
          const environmentId = state.env.environmentId;
          const isCurrent = () => lifetime === environmentLifetime && state?.env.environmentId === environmentId;
          const ensureCurrent = () => { if (!isCurrent()) throw new Error("The desk environment changed."); };
          for (const role of missing) {
            const seed = await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(p.id + "/" + role),
            );
            const id =
              "team-" +
              Array.from(new Uint8Array(seed).slice(0, 16), (x) =>
                x.toString(16).padStart(2, "0"),
              ).join("");
            ensureCurrent();
            const prior = state.threads.find((t) => t.id === id);
            if (!prior)
              await dispatch({
                type: "thread.create",
                commandId: "create-" + id,
                createdBy: "user",
                creationSource: "web",
                threadId: id,
                projectId: p.id,
                title: role,
                modelSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              }, { isCurrent });
            ensureCurrent();
            await api("/desk/api/role", { project: p.id, role, thread: id });
          }
          ensureCurrent();
          await refresh();
        }),
      );
    } else if (missing.length) {
      c.append(
        tag(
          "small",
          "Choose a default project model in T3 to set up the team.",
        ),
      );
    }
    for (const t of ts) {
      c.append(
        row(
          link(t.title, h("workspace", t.id)),
          tag("small", t.status, "meta"),
          laneLink(t),
        ),
        laneLine(t),
      );
      for (const item of [...(t.issues || []), ...(t.pullRequests || [])]) {
        const url = item.url || item.pullRequest?.url;
        if (url)
          c.append(row(external(item.displayKey || item.title || url, url)));
      }
    }
    const work = tag("section");
    const lists = tag("div");
    lists.setAttribute("aria-live", "polite");
    c.append(work);
    work.append(lists);
    const identity = p.repositoryIdentity;
    if (identity?.provider === "github" && identity.owner && identity.name)
      c.append(
        external(
          "Repository knowledge",
          "https://github.com/" +
            encodeURIComponent(identity.owner) +
            "/" +
            encodeURIComponent(identity.name) +
            "#readme",
        ),
      );
    if (!state.env.capabilities.issues && identity?.provider === "github")
      work.append(
        external(
          "Open GitHub Issues",
          "https://github.com/" +
            encodeURIComponent(identity.owner) +
            "/" +
            encodeURIComponent(identity.name) +
            "/issues",
        ),
      );
    const issuesAvailable = state.env.capabilities.issues;
    const previous = (projectWorkCache.get(p.id) || []).filter(
      (group) => issuesAvailable || group.title !== "Issues",
    );
    renderProjectWork(lists, previous, true);
    projectWork(p.id, issuesAvailable).then((groups) => {
      if (generation !== version) return;
      const next = groups.map((group) => {
        if (!group.errors.length) return group;
        const cached = previous.find((entry) => entry.title === group.title);
        const entries = new Map((cached?.entries || []).map((entry) => [entry.url, entry]));
        for (const entry of group.entries) entries.set(entry.url, entry);
        return { ...group, entries: [...entries.values()] };
      });
      projectWorkCache.set(p.id, next);
      renderProjectWork(lists, next, false);
    });
    c.append(tag("small", "Project cost attribution unavailable."));
  }
}
function liveWorkspacePath(frame) {
  try {
    const path = frame.contentWindow.location.pathname;
    return path.startsWith("/") ? path : null;
  } catch {
    // A cross-origin or unavailable frame can still use its assigned src.
    return null;
  }
}

function liveWorkspaceUrl(frame) {
  try {
    const url = new URL(frame.contentWindow.location.href);
    return url.origin === location.origin && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function canTrackWorkspace(frame) {
  try { return typeof frame.contentWindow.navigation?.addEventListener === "function"; }
  catch { return false; }
}

const workspacePendingDocuments = new WeakMap();
const workspacePendingMonitors = new WeakMap();
function rememberWorkspaceDocument(frame) {
  try { workspacePendingDocuments.set(frame, frame.contentWindow.document); }
  catch { workspacePendingDocuments.delete(frame); }
}

function showWorkspaceIdentity(path) {
  const identity = workspacePanel.querySelector("#workspace-identity");
  if (!identity) return;
  const normalized = path && workspaceRoute(null, path, null).path;
  const thread = normalized && state?.threads.find((t) =>
    workspaceThreadPath(state.env.environmentId, t.id) === normalized);
  if (thread) identity.replaceChildren(laneLine(thread), row(laneLink(thread)));
  else identity.replaceChildren(tag("p", "Current workspace thread is unavailable in this desk."));
}

function showWorkspaceStatus(frame, openLink) {
  const live = liveWorkspacePath(frame);
  const liveUrl = liveWorkspaceUrl(frame);
  const pending = frame.dataset.pendingPath || (frame.dataset.unknownNavigation && "Destination unavailable");
  const current = workspacePanel.querySelector("#workspace-current");
  const destination = workspacePanel.querySelector("#workspace-pending");
  const stay = workspacePanel.querySelector("#workspace-stay");
  const retry = workspacePanel.querySelector("#workspace-retry");
  if (current) current.textContent = liveUrl
    ? (pending ? "Current document (last observed; may change): " : "Current document: ") + liveUrl.pathname + liveUrl.search + liveUrl.hash
    : "Current document unavailable";
  if (destination) {
    destination.hidden = !pending;
    destination.textContent = pending ? "Navigation pending or not completed: " + pending : "";
  }
  if (stay) stay.hidden = !pending || !live;
  if (retry) retry.hidden = !frame.dataset.pendingPath;
  openLink.hidden = !liveUrl || Boolean(pending) || !canTrackWorkspace(frame);
  if (liveUrl) openLink.href = liveUrl.href;
  showWorkspaceIdentity(!pending && canTrackWorkspace(frame) ? live : null);
}

function workspace(id) {
  let frame = workspacePanel.querySelector("iframe");
  let openLink = workspacePanel.querySelector("#workspace-external");
  const requested = id ? workspaceThreadPath(state.env.environmentId, id) : null;
  const route = workspaceRoute(
    requested,
    frame && liveWorkspacePath(frame),
    frame?.getAttribute("src"),
  );
  if (!frame) {
    frame = tag("iframe");
    frame.title = "T3 Code workspace";
    openLink = external("Open T3 in a tab", location.origin + route.path);
    openLink.id = "workspace-external";
    const ownsWorkspace = () => workspacePanel.querySelector("iframe") === frame &&
      workspacePanel.querySelector("#workspace-external") === openLink;
    const observedNavigations = new WeakSet();
    const syncLink = (committed = false) => {
      if (!ownsWorkspace()) return;
      const live = liveWorkspacePath(frame);
      if ((frame.dataset.pendingPath || frame.dataset.unknownNavigation) && !committed) {
        showWorkspaceStatus(frame, openLink);
        return;
      }
      if (committed) { delete frame.dataset.pendingPath; delete frame.dataset.unknownNavigation; }
      showWorkspaceStatus(frame, openLink);
    };
    const observeNavigation = () => {
      if (!ownsWorkspace()) return;
      try {
        const navigation = frame.contentWindow.navigation;
        if (!navigation?.addEventListener || observedNavigations.has(navigation)) return;
        observedNavigations.add(navigation);
        navigation.addEventListener("navigate", (event) => {
          if (!ownsWorkspace() || event.destination?.sameDocument) return;
          try { if (frame.contentWindow.navigation !== navigation) return; }
          catch { return; }
          delete frame.dataset.pendingPath;
          delete frame.dataset.unknownNavigation;
          rememberWorkspaceDocument(frame);
          try {
            const destination = new URL(event.destination.url, location.href);
            const path = workspaceRoute(null, destination.pathname, null).path;
            if (event.formData == null && destination.origin === location.origin && destination.href === destination.origin + path)
              frame.dataset.pendingPath = path;
            else frame.dataset.unknownNavigation = "true";
          } catch { frame.dataset.unknownNavigation = "true"; }
          showWorkspaceStatus(frame, openLink);
          monitorPending();
        });
        navigation.addEventListener("currententrychange", () => syncLink(false));
      } catch {
        // A cross-origin or unavailable document cannot supply navigation events.
      }
    };
    frame.addEventListener("load", () => {
      if (!ownsWorkspace()) return;
      syncLink(true);
      if (!liveWorkspacePath(frame)) return;
      // Same-document T3 navigation does not fire the iframe's load event.
      observeNavigation();
    });
    for (const event of ["focus", "click", "pointerdown", "contextmenu"])
      openLink.addEventListener(event, () => syncLink(false));
    // Folded into the existing link row: no new block above the iframe, so the
    // geometry #15/#33/#39 verified against does not move.
    const identity = tag("span", "", "lane-inline");
    identity.id = "workspace-identity";
    const current = tag("span");
    current.id = "workspace-current";
    const destination = tag("span");
    destination.id = "workspace-pending";
    const stay = action("Stay here", async () => {
      if (!ownsWorkspace() || !(frame.dataset.pendingPath || frame.dataset.unknownNavigation) || !liveWorkspacePath(frame)) return;
      frame.contentWindow.stop();
      delete frame.dataset.pendingPath;
      delete frame.dataset.unknownNavigation;
      observeNavigation();
      location.hash = "#workspace";
      showWorkspaceStatus(frame, openLink);
    });
    stay.id = "workspace-stay";
    const retry = action("Retry destination", async () => {
      if (!ownsWorkspace() || !frame.dataset.pendingPath) return;
      if (!verifyPendingDocument()) return;
      frame.src = frame.dataset.pendingPath;
      showWorkspaceStatus(frame, openLink);
    });
    retry.id = "workspace-retry";
    const verifyPendingDocument = () => {
      try {
        if (workspacePendingDocuments.has(frame) && workspacePendingDocuments.get(frame) === frame.contentWindow.document) return true;
      } catch {}
      delete frame.dataset.pendingPath;
      frame.dataset.unknownNavigation = "true";
      observeNavigation();
      showWorkspaceStatus(frame, openLink);
      return false;
    };
    let monitoring = false;
    const monitorPending = () => {
      if (monitoring || !window.setTimeout) return;
      monitoring = true;
      const check = () => {
        if (!ownsWorkspace() || !frame.dataset.pendingPath) { monitoring = false; return; }
        if (!verifyPendingDocument()) { monitoring = false; return; }
        window.setTimeout(check, 200);
      };
      window.setTimeout(check, 200);
    };
    workspacePendingMonitors.set(frame, monitorPending);
    for (const event of ["focus", "pointerdown", "click"])
      retry.addEventListener(event, verifyPendingDocument);
    workspacePanel.append(row(openLink, current, identity, destination, stay, retry), frame);
    frame.dataset.pendingPath = route.path;
    rememberWorkspaceDocument(frame);
    frame.src = route.path;
    monitorPending();
  } else if (route.load || (requested && (frame.dataset.unknownNavigation ||
      (frame.dataset.pendingPath && frame.dataset.pendingPath !== route.path)))) {
    delete frame.dataset.unknownNavigation;
    frame.dataset.pendingPath = route.path;
    rememberWorkspaceDocument(frame);
    frame.src = route.path;
    workspacePendingMonitors.get(frame)?.();
  }
  showWorkspaceStatus(frame, openLink);
  content.hidden = true;
  workspacePanel.hidden = false;
}
const memory = (op, body = {}) => api("/desk/api/memory/" + op, body);
let unattributedSessions;

function memorySearch(container, aliases = null) {
  const search = input("Search historical sessions"),
    results = tag("section");
  container.append(row(search, action("Search", run)), results);
  search.onkeydown = (e) => {
    if (e.key === "Enter") run().catch((err) => feedback(err.message));
  };
  async function run() {
    const body = { query: search.value, limit: 20 };
    let responses;
    try {
      responses = aliases
        ? await Promise.all(aliases.map((project) => memory("search", { ...body, project })))
        : [await memory("search", body)];
    } catch (error) {
      const failure = tag("p", "Memory search failed: " + error.message);
      failure.setAttribute("role", "alert");
      results.replaceChildren(failure, link("Memory — all projects", h("memory")));
      return;
    }
    const hits = new Map();
    for (const response of responses)
      for (const hit of response.hits || [])
        hits.set(hit.citation || hit.chunk_id, hit);
    let count = null;
    if (aliases) {
      // Recall sorts the null project first, so the first page needs only one row.
      unattributedSessions ??= memory("projects", { limit: 1 })
        .then(({ projects }) => projects.find((project) => project.project === null)?.sessions ?? null)
        .catch(() => {
          unattributedSessions = undefined;
          return null;
        });
      count = await unattributedSessions;
    }
    results.replaceChildren();
    for (const hit of hits.values()) {
      const e = tag("article", "", "card");
      e.append(
        tag("small", hit.project || hit.harness || "Session"),
        tag("p", hit.text || hit.snippet || ""),
        link(hit.citation, h("memory", String(hit.chunk_id))),
      );
      results.append(e);
    }
    if (!results.childElementCount)
      results.append(tag("p", "No matching passages."));
    if (aliases) {
      const label = count === null ? "Memory — all projects" : count + " sessions with no project";
      results.append(row(link(label, h("memory"))));
    }
  }
  return results;
}

async function memoryView(id, generation) {
  const results = memorySearch(content);
  if (id && !id.startsWith("page-")) {
    const data = await memory("passage", { chunk_id: Number(id) });
    if (generation !== version) return;
    results.append(link("Recent sessions", h("memory")));
    for (const c of data.chunks)
      results.append(tag("p", c.citation, "meta"), tag("pre", c.text));
    return;
  }
  const [data, health] = await Promise.all([
    memory("sessions", {
      limit: 20,
      offset: Number(id.replace("page-", "")) || 0,
    }),
    memory("status"),
  ]);
  if (generation !== version) return;
  results.append(
    tag(
      "p",
      health.sessions +
        " sessions · " +
        health.chunks +
        " chunks · " +
        health.queue_depth +
        " queued",
      "meta",
    ),
  );
  for (const s of data.sessions) {
    const d = tag("details");
    d.append(tag("summary", s.title || s.id));
    results.append(d);
    d.ontoggle = async () => {
      if (!d.open || d.childElementCount > 1) return;
      try {
        const detail = await memory("session", { session_id: s.id, limit: 20 });
        for (const c of detail.chunks)
          d.append(
            link(c.citation, h("memory", String(c.chunk_id))),
            tag("p", c.text),
          );
      } catch (err) {
        feedback(err.message);
      }
    };
  }
  const offset = Number(id.replace("page-", "")) || 0;
  if (offset || data.sessions.length === 20)
    results.append(
      row(
        ...(offset
          ? [
              link(
                "Newer sessions",
                h("memory", "page-" + Math.max(0, offset - 20)),
              ),
            ]
          : []),
        ...(data.sessions.length === 20
          ? [link("Older sessions", h("memory", "page-" + (offset + 20)))]
          : []),
      ),
    );
}
function pairing() {
  content.replaceChildren(
    tag("h1", "Connect to your desk"),
    tag("p", "Enter a pairing code from this T3 environment."),
  );
  const code = input("T3 pairing code", "password");
  code.autocomplete = "off";
  content.append(
    row(
      code,
      action("Connect", async () => {
        await api("/api/auth/browser-session", {
          credential: code.value.trim(),
        });
        code.value = "";
        await refresh();
      }),
    ),
  );
}
let stopShell, shellTimer, shellPause, shellRefreshButton;
let shellGeneration = 0, shellDirty = false, shellReading = false;
let shellRevalidate = false;
let workspaceInvalidated = false;

function invalidateWorkspaceOnBootstrap(generation, paired, env, observation) {
  if (generation !== version) return generation;
  if (!paired || (state && env?.environmentId !== state.env.environmentId)) {
    environmentLifetime++;
    workspacePanel.replaceChildren();
    workspacePanel.hidden = true;
    workspaceInvalidated = true;
    state = null;
    seenLanes.clear();
    inboxDrawers.clear();
    issueCache = {};
    projectWorkCache.clear();
    generation = ++version;
    versionObservation = observation;
    shellGeneration = generation;
    content.hidden = false;
    content.replaceChildren(tag("p", "Revalidating desk connection…"), action("Retry", refresh));
    navBar(scope()[0]);
  }
  return generation;
}

function isShellView(view) {
  return view === "inbox" || view === "projects";
}

function isLiveShellView(view) {
  return isShellView(view) || view === "workspace";
}

function shellEditorBusy(ignoreButton = null) {
  const active = document.activeElement;
  return (
    (content.contains(active) && active?.matches("input, textarea, select")) ||
    [...content.querySelectorAll("button:disabled")].some((button) => button !== ignoreButton) ||
    [...content.querySelectorAll("input, textarea, select")].some((field) =>
      field.value !== (field.dataset.initialValue ?? field.defaultValue),
    )
  );
}

function stopShellUpdates() {
  stopShell?.();
  stopShell = null;
  clearTimeout(shellTimer);
  shellTimer = null;
  shellDirty = false;
  shellRevalidate = false;
}

function startShellUpdates(generation) {
  shellGeneration = generation;
  stopShell ??= subscribeShell((sequence, snapshot) => {
    // A full snapshot can come from a new environment with the same sequence.
    if (!snapshot && sequence <= state?.sequence) return;
    shellDirty = true;
    if (snapshot) shellRevalidate = true;
    scheduleShellRefresh();
  }, () => {
    shellRevalidate = true;
    shellDirty = true;
    scheduleShellRefresh();
  });
  scheduleShellRefresh();
}

function shellRefreshBlocked() {
  if (shellRevalidate) return false;
  if (scope()[0] === "workspace") return false;
  if (!shellPause || !shellRefreshButton || !content.contains(shellPause) || !content.contains(shellRefreshButton)) return false;
  const paused = shellDirty && shellEditorBusy();
  shellPause.hidden = !paused;
  shellRefreshButton.hidden = paused;
  return paused;
}

function scheduleShellRefresh(delay = 500) {
  if (shellGeneration !== version || !isLiveShellView(scope()[0])) return;
  if (shellRefreshBlocked() || !shellDirty || shellTimer || shellReading) return;
  shellTimer = setTimeout(async () => {
    shellTimer = null;
    if (shellGeneration !== version || !isLiveShellView(scope()[0]) || shellRefreshBlocked()) return;
    let generation = version;
    const observation = ++observationSerial;
    shellDirty = false;
    const revalidation = shellRevalidate;
    shellRevalidate = false;
    shellReading = true;
    try {
      const next = await readDesk({ deferQuestions: scope()[0] === "inbox", onBootstrap: (paired, env) => {
        if (observation < acceptedObservation ||
            (generation !== version && !(versionObservation && versionObservation < observation))) return false;
        generation = version;
        acceptedObservation = observation;
        generation = invalidateWorkspaceOnBootstrap(generation, paired, env, observation);
      } });
      if (generation !== version || observation < acceptedObservation) return;
      if (next && next.env.environmentId === state?.env.environmentId &&
          scope()[0] !== "workspace" && shellEditorBusy()) {
        shellDirty = true;
        return;
      }
      if (!next || next.env.environmentId !== state?.env.environmentId ||
          next.sequence !== state?.sequence || (workspaceInvalidated && scope()[0] === "workspace"))
        await refresh(next, { preserveWorkspace: true, sourceObservation: observation });
    } catch {
      // Keep the current list on a failed background read and retry with a delay.
      if (generation === version) {
        shellDirty = true;
        shellRevalidate ||= revalidation;
      }
    } finally {
      shellReading = false;
      scheduleShellRefresh(1500);
    }
  }, delay);
}

async function refresh(snapshot, { preserveWorkspace = false, sourceObservation = 0, discardDraft = false } = {}) {
  let generation = version;
  const lifetime = environmentLifetime;
  const request = snapshot === undefined ? ++foregroundRequest : foregroundRequest;
  const observation = ++observationSerial;
  const [view, id] = scope();
  const route = JSON.stringify([view, id]);
  if (!isLiveShellView(view)) stopShellUpdates();
  navBar(view);
  try {
    const next = snapshot === undefined
      ? await readDesk({ deferQuestions: view === "inbox" || view === "questions", onBootstrap: (paired, env) => {
        if (request !== foregroundRequest || observation < acceptedObservation ||
            (generation !== version && !(versionObservation && versionObservation < observation))) return false;
        generation = version;
        acceptedObservation = observation;
        generation = invalidateWorkspaceOnBootstrap(generation, paired, env, observation);
      } })
      : snapshot;
    if (request !== foregroundRequest ||
        (generation !== version && !(snapshot === undefined && versionObservation && versionObservation < observation))) return;
    generation = version;
    if (observation < acceptedObservation) {
      if (state && isLiveShellView(scope()[0])) startShellUpdates(generation);
      if (snapshot === undefined && (route !== renderedRoute || (discardDraft && lifetime === environmentLifetime)))
        await refresh(undefined, { discardDraft });
      return;
    }
    const sameRenderedRoute = renderedRoute === route;
    generation = ++version;
    versionObservation = sourceObservation || observation;
    renderedRoute = route;
    workspaceInvalidated = false;
    workspacePanel.hidden = true;
    content.hidden = false;
    if (!next) {
      environmentLifetime++;
      stopShellUpdates();
      workspacePanel.replaceChildren();
      state = null;
      seenLanes.clear();
      inboxDrawers.clear();
      issueCache = {};
      projectWorkCache.clear();
      navBar(view);
      return pairing();
    }
    const sameEnvironment = state && next.env.environmentId === state.env.environmentId;
    if (!sameEnvironment) {
      environmentLifetime++;
      workspacePanel.replaceChildren();
      seenLanes.clear();
      inboxDrawers.clear();
      issueCache = {};
      projectWorkCache.clear();
    }
    const projectIds = new Set(next.projects.map((project) => project.id));
    for (const cachedId of projectWorkCache.keys())
      if (!projectIds.has(cachedId)) projectWorkCache.delete(cachedId);
    state = next;
    navBar(view);
    if (view === "workspace" && preserveWorkspace && sameEnvironment && sameRenderedRoute) {
      const frame = workspacePanel.querySelector("iframe");
      if (frame) {
        showWorkspaceStatus(frame, workspacePanel.querySelector("#workspace-external"));
        content.hidden = true;
        workspacePanel.hidden = false;
        startShellUpdates(generation);
        return;
      }
    }
    content.replaceChildren();
    if (view !== "workspace")
      content.append(
        tag("h1", viewLabels[view] || viewLabels.inbox),
      );
    if (isShellView(view)) {
      shellPause = row(
        tag("p", "Updates paused while you edit or have unsent changes."),
        action("Refresh and discard unsent edits", () => refresh(undefined, { discardDraft: true })),
      );
      shellPause.hidden = true;
      content.append(shellPause);
    }
    if (view === "questions") return await questionView(id, generation);
    let issueUpdate;
    if (state.env.capabilities.issues && Date.now() - (issueCache.checkedAt ?? 0) > 15000) {
      const cache = issueCache;
      cache.load ??= ownerIssues()
        .catch((e) => ({ entries: [], errors: [e.message] }))
        .finally(() => {
          cache.load = null;
        });
      issueUpdate = cache.load.then((queue) => {
        if (cache !== issueCache) return;
        cache.queue = queue;
        cache.checkedAt = Date.now();
        if (generation === version) navBar(view);
      });
    }
    if (view === "projects") projects(id, generation, issueUpdate);
    else if (view === "workspace") workspace(id);
    else if (view === "memory") await memoryView(id, generation);
    else if (view === "play") {
      content.append(
        state.desk.play
          ? external("Open Pool of Radiance", state.desk.play)
          : tag("p", "Play has no configured game address."),
      );
    } else inbox();
    if (view === "inbox") {
      performance.mark("inbox-ready");
      if (state.loadQuestions)
        state
          .loadQuestions()
          .then((questions) => {
            if (generation !== version) return;
            state.questions = questions;
            state.loadQuestions = null;
            const asking = new Set(questions.map((q) => q.thread.id));
            for (const a of content.querySelectorAll("[data-question-thread]"))
              a.hidden = !asking.has(a.dataset.questionThread);
            navBar(view);
          })
          .catch((error) => {
            if (generation === version) feedback(error.message);
          });
    }
    if (view !== "workspace" && view !== "memory") {
      const button = action("Refresh", refresh);
      content.append(row(button));
      if (isShellView(view)) shellRefreshButton = button;
    }
    if (isLiveShellView(view)) startShellUpdates(generation);
  } catch (error) {
    if (request !== foregroundRequest ||
        (generation !== version && !(snapshot === undefined && versionObservation && versionObservation < observation))) return;
    generation = version;
    if (observation < acceptedObservation) {
      if (state && isLiveShellView(scope()[0])) startShellUpdates(generation);
      if (snapshot === undefined && (route !== renderedRoute || (discardDraft && lifetime === environmentLifetime)))
        await refresh(undefined, { discardDraft });
      return;
    }
    generation = ++version;
    versionObservation = sourceObservation || observation;
    renderedRoute = route;
    stopShellUpdates();
    environmentLifetime++;
    workspacePanel.replaceChildren();
    state = null;
    workspacePanel.hidden = true;
    content.hidden = false;
    navBar(view);
    content.replaceChildren(
      tag("h1", "Desk unavailable"),
      tag("p", error.message),
      row(
        action("Refresh", refresh),
        external("Open T3", location.origin + "/"),
      ),
    );
  }
}
window.addEventListener("hashchange", () => refresh());
for (const event of ["input", "change", "focusout"])
  window.addEventListener(event, () => scheduleShellRefresh());
refresh();
