import { compactProviderUsage, nextProviderReset } from "./compact-provider-usage.js";
import { compactHostMetrics, createHostRefresh } from "./host-strip.js";
import { mountRoiPanel } from "./roi-panel.js";
import { installDeskResize } from "./desk-resize.js";
import { describeHostMonitor } from "./host-monitor.js";
import {
  caughtUp,
  coordinatorQuestions,
  decisionMessage,
  decisionQuestions,
  issueDecision,
  issueIdentity,
  loadingQuestions,
  ownerIssues,
  projectWork,
  projectIssueTotal,
  questionRows,
  ref,
  uniqueIssueEntries,
} from "./project.js";
import {
  api, dispatch, nativeQuestions, questionSource, readQuestionAudit, selectAuditThreads, AUDIT_OTHER_THREAD_CAP,
  readDesk, respondToQuestion, rpc, rpcInEnvironment, subscribeShell,
} from "./t3.js";
import { approvalsRole, isApprovalTarget, registeredApprover } from "./team-roles.js";
import { confirmationSequence } from "./confirmation.js";
import { workspaceRoute, workspaceThreadPath } from "./workspace.js";
const content = document.querySelector("#content"),
  workspacePanel = document.querySelector("#workspace"),
  nav = document.querySelector("nav"),
  notice = document.querySelector("#notice"),
  strip = document.querySelector("#desk-strip"),
  hostDetails = document.querySelector("#desk-host"),
  hostDetailMetrics = document.querySelector("#host-detail-metrics"),
  hostToggle = document.querySelector("#host-toggle");
let compactHostRefresh, compactHostEnvironment, compactHostSample, compactHostReceivedAt, compactHostReceivedWall, workspaceEnvironment;
let compactProviderPolls = [], compactProviderConfig, compactProviderGo, compactProviderGemini, compactProviderExpiry, compactProviderRenderer;
const compactProviderNode = document.querySelector("#compact-provider-usage");
compactProviderNode?.addEventListener("keydown", event => {
  if (event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  compactProviderNode.scrollLeft = event.key === "Home" ? 0 : compactProviderNode.scrollWidth;
});
function renderCompactProviders() {
  clearTimeout(compactProviderExpiry);
  if (!compactProviderNode) return;
  const now = Date.now();
  compactProviderNode.textContent = compactProviderUsage(compactProviderConfig, compactProviderGo, compactProviderGemini, now);
  const reset = nextProviderReset(compactProviderConfig, compactProviderGo, compactProviderGemini, now);
  if (reset !== null && compactHostVisible()) {
    compactProviderExpiry = setTimeout(renderCompactProviders, Math.min(reset - now, 2_147_483_647));
    compactProviderExpiry?.unref?.();
  }
}
const metricNodes = Object.fromEntries(["cpu", "ram", "disk", "temperature"]
  .map(key => [key, document.querySelector("#metric-" + key)]));
const compactHostVisible = () => pageActive && document.visibilityState !== "hidden" && strip && !strip.hidden;
function renderCompactHost(host) {
  if (compactHostSample !== host) { compactHostReceivedAt = monotonicNow(); compactHostReceivedWall = Date.now(); }
  compactHostSample = host;
  for (const [key, value] of Object.entries(compactHostMetrics(host))) {
    const node = metricNodes[key];
    if (!node) continue;
    if (key === "temperature") node.dataset.missing = String(value === null);
    if (node.textContent !== (value ?? "")) node.textContent = value ?? "";
  }
  if (hostDetails && !hostDetails.hidden) {
    const grid = tag("div", "", "host-grid");
    grid.append(historyCard("CPU", host?.history, "cpu"), historyCard("Memory", host?.history, "memory"));
    const disk = tag("p", host?.disk ? bytes(host.disk.free) + " available of " + bytes(host.disk.total) + " on /" : "Disk metrics unavailable.");
    const temp = host?.temperature ? tag("p", host.temperature.celsius + " °C · " + host.temperature.sensor) : null;
    hostDetailMetrics.replaceChildren(tag("p", host?.name || "Host metrics unavailable."), grid, disk,
      ...(temp ? [temp] : []), hostMonitorBlock(host?.monitor, compactHostReceivedAt, compactHostReceivedWall));
  }
}
// One block per reading: title, lines, then source, sample time and ok/stale/unavailable state. A block's age
// keeps being re-evaluated while it is on screen, so a desk that stops refreshing (status fetch failing) turns
// its readings stale instead of showing "ok" until the next render.
// Host readings age by a MONOTONIC clock (receipt and the age recheck both use it), so a wall-clock step in either
// direction cannot freeze or fast-forward staleness. Wall timestamps are only ever displayed.
const monotonicNow = () => performance.now();
const HOST_AGE_RECHECK_MS = 15_000;
const hostMonitorBlocks = new Map();
let hostMonitorAgeTimer = null;
let auditRun = null; // the Questions audit's current read (see questionsAuditView)
let decisionsRun = null; // the Decisions view's current read (see decisionsView)
function fillHostMonitorBlock(block, monitor, receivedAt, receivedWall) {
  const cards = [];
  for (const item of describeHostMonitor(monitor, { receivedAt, now: monotonicNow(), receivedWall, nowWall: Date.now() })) {
    const card = tag("article", "", "metric-card");
    card.dataset.state = item.status;
    card.append(tag("h3", item.title), ...item.lines.map((line) => tag("p", line, item.status === "ok" ? "" : "muted")), tag("p", item.caption, "meta"));
    cards.push(card);
  }
  block.replaceChildren(...cards);
}
function recheckHostMonitorAge() {
  if (document.visibilityState !== "hidden") {
    for (const [block, input] of hostMonitorBlocks) {
      // Browsers report isConnected; a block replaced by a newer one is dropped here.
      if (block.isConnected === false || (block.isConnected === undefined && !block.parentNode)) { hostMonitorBlocks.delete(block); continue; }
      fillHostMonitorBlock(block, input.monitor, input.receivedAt, input.receivedWall);
    }
  }
  if (!hostMonitorBlocks.size) { clearInterval(hostMonitorAgeTimer); hostMonitorAgeTimer = null; }
}
// A page that is going away stops its aging timer; pageshow re-arms it for the readings still on screen.
function stopHostMonitorAging() {
  clearInterval(hostMonitorAgeTimer);
  hostMonitorAgeTimer = null;
}
function resumeHostMonitorAging() {
  if (hostMonitorBlocks.size) hostMonitorAgeTimer ??= setInterval(recheckHostMonitorAge, HOST_AGE_RECHECK_MS);
}
function hostMonitorBlock(monitor, receivedAt, receivedWall) {
  const block = tag("section", "", "host-monitor");
  fillHostMonitorBlock(block, monitor, receivedAt, receivedWall);
  hostMonitorBlocks.set(block, { monitor, receivedAt, receivedWall });
  hostMonitorAgeTimer ??= setInterval(recheckHostMonitorAge, HOST_AGE_RECHECK_MS);
  return block;
}
function handleDeskAccessLoss(error) {
  if (error.status !== 401 && error.status !== 403) return false;
  void refresh(null, error.status === 403);
  return true;
}
function setCompactHost(next) {
  if (!strip) return;
  const environmentId = next?.env.environmentId;
  strip.hidden = !environmentId;
  if (!environmentId || environmentId !== compactHostEnvironment) {
    compactHostRefresh?.stop();
    for (const poll of compactProviderPolls) poll.stop();
    compactProviderPolls = [];
    compactProviderConfig = compactProviderGo = compactProviderGemini = undefined;
    renderCompactProviders();
    compactHostRefresh = null;
    compactHostEnvironment = environmentId;
    hostDetails.hidden = true;
    hostToggle.setAttribute("aria-expanded", "false");
  }
  renderCompactHost(next?.desk.host);
  if (environmentId && !compactHostRefresh) {
    let authority;
    compactHostRefresh = createHostRefresh({
      visible: compactHostVisible,
      read(signal) {
        authority = ++deskReadOrder;
        return api("/desk/api/status?panel=host", undefined, signal);
      },
      publish(nextStatus) {
        if (authority < verifiedDeskRead) return;
        if (!nextStatus?.environmentId || nextStatus.environmentId !== compactHostEnvironment) {
          verifyPanelEnvironment();
          return;
        }
        renderCompactHost(nextStatus.host);
      },
      failed(error) {
        if (authority >= verifiedDeskRead) handleDeskAccessLoss(error);
      },
    });
    compactHostRefresh.start();
    if (compactProviderNode) {
      let authority;
      const configPoll = createHostRefresh({
        visible: compactHostVisible,
        read(signal) {
          authority = ++deskReadOrder;
          return rpc("server.getConfig", {}, undefined, undefined, undefined, signal);
        },
        publish(config) {
          if (authority < verifiedDeskRead) {
            configPoll.request();
            return;
          }
          if (config?.environment?.environmentId !== environmentId) return verifyPanelEnvironment();
          compactProviderConfig = config;
          compactProviderRenderer?.config(config);
          renderCompactProviders();
        },
        failed(error) {
          if (authority < verifiedDeskRead) {
            configPoll.request();
            return;
          }
          if (handleDeskAccessLoss(error)) return;
          compactProviderConfig = undefined;
          compactProviderRenderer?.config(null);
          renderCompactProviders();
        },
      });
      compactProviderPolls = [
        configPoll,
        createProviderUsageRefresh(compactHostVisible, environmentId, "opencode-go-usage", next => {
          compactProviderGo = next;
          compactProviderRenderer?.go(next);
          renderCompactProviders();
        }),
        createProviderUsageRefresh(compactHostVisible, environmentId, "antigravity-quota", next => {
          compactProviderGemini = next;
          compactProviderRenderer?.antigravity(next);
          renderCompactProviders();
        }),
      ];
      for (const poll of compactProviderPolls) poll.visibilityChanged();
    }
  }
}
const stripPanels = new Map(["host", "providers", "roi", "projects", "play"].map(key => [key, {
  panel: document.querySelector("#desk-" + key),
  button: document.querySelector("#" + key + "-toggle"),
  checkbox: document.querySelector("#" + key + "-check"),
}]));
const projectPanel = stripPanels.get("projects").panel;
const deskDivider = document.querySelector("#desk-resize");
if (deskDivider) installDeskResize(deskDivider, document.querySelector("#desk-upper"), workspacePanel);
const panelsToggle = document.querySelector("#panels-toggle");
const panelsPopover = document.querySelector("#panels-popover");
const narrowStrip = globalThis.matchMedia?.("(max-width: 850px)");
const openPanels = new Set();
const stripRefresh = new Map();
const populatedPanels = new Set();
const legacyUsageRefresh = [];
let selectedRoiDays = 1;
let embeddedProjects, selectedStripProject, stopEmbeddedShell, embeddedShellTimer;
let embeddedProjectsSequence, embeddedShellProbe, embeddedShellNeedsWork = false;

function closePanelPicker(returnFocus = false) {
  if (!panelsPopover || panelsPopover.hidden) return;
  panelsPopover.hidden = true;
  panelsToggle.setAttribute("aria-expanded", "false");
  if (returnFocus) panelsToggle.focus();
}
if (panelsToggle) panelsToggle.onclick = () => {
  if (!panelsPopover.hidden) return closePanelPicker();
  panelsPopover.hidden = false;
  panelsToggle.setAttribute("aria-expanded", "true");
  panelsPopover.querySelector("input")?.focus();
};
strip?.addEventListener("keydown", event => {
  if (event.key === "Escape" && !panelsPopover.hidden) {
    event.preventDefault();
    closePanelPicker(true);
  }
});
document.addEventListener?.("pointerdown", event => {
  if (panelsPopover && !panelsPopover.contains(event.target) && event.target !== panelsToggle)
    closePanelPicker();
});
narrowStrip?.addEventListener("change", event => {
  const active = document.activeElement;
  const former = [...stripPanels.values()].find(({ button }) => button === active);
  if (event.matches && former) panelsToggle.focus();
  if (!event.matches && (active === panelsToggle || panelsPopover.contains(active))) {
    closePanelPicker();
    stripPanels.get("host").button.focus();
  }
});

let cancelPlayFocus;

function focusOpenedPlay(frame, opener) {
  if (!document.hasFocus() || document.hidden) return;
  // WebKit does not necessarily focus a button when it is clicked.
  opener.focus({preventScroll:true});
  const controller = new AbortController();
  const {signal} = controller;
  const cancel = () => { clearTimeout(timeout); controller.abort(); };
  const timeout = setTimeout(cancel, 10_000);
  const options = {capture:true, signal};
  document.addEventListener("focusin", event => { if (event.target !== opener) cancel(); }, options);
  document.addEventListener("pointerdown", cancel, options);
  document.addEventListener("keydown", cancel, options);
  document.addEventListener("visibilitychange", cancel, options);
  window.addEventListener("blur", cancel, options);
  frame.addEventListener("load", () => {
    cancel();
    if (!frame.isConnected || document.activeElement !== opener || !document.hasFocus() || document.hidden) return;
    const shell = frame.contentDocument;
    if (shell?.location.pathname !== "/desk/play/") return;
    const engine = shell.querySelector("#players > iframe:not(.staged-player)")?.contentDocument;
    if (engine?.location.pathname === "/desk/play/engine.html")
      engine.getElementById("game")?.focus({preventScroll:true});
  }, {once:true, signal});
  return cancel;
}

function setPanel(key, open, hasFreshBootstrap = false, playOpener) {
  const { panel, button, checkbox } = stripPanels.get(key);
  if (!panel) return;
  if (!open && panel.contains(document.activeElement)) {
    (narrowStrip?.matches ? panelsToggle : button)?.focus();
  }
  if (open) openPanels.add(key);
  else openPanels.delete(key);
  panel.hidden = !open;
  if (!open && key === "projects") embeddedProjects?.suspend();
  button.setAttribute("aria-expanded", String(open));
  checkbox.checked = open;
  if (key === "play") {
    if (!open) {
      cancelPlayFocus?.();
      cancelPlayFocus = undefined;
      return panel.replaceChildren();
    }
    if (!state?.desk.browserPlay) {
      panel.replaceChildren(tag("p", state?.desk.browserPlayError ??
        "Browser Play is unavailable until its private runtime and game files are configured."));
    } else if (!panel.querySelector("iframe")) {
      const frame = tag("iframe");
      frame.setAttribute("title", "Pool of Radiance");
      frame.setAttribute("allow", "autoplay; fullscreen");
      frame.src = "/desk/play/";
      if (playOpener) cancelPlayFocus = focusOpenedPlay(frame, playOpener);
      panel.replaceChildren(frame);
    }
    return;
  }
  if (key === "host") {
    if (open) renderCompactHost(compactHostSample);
    return;
  }
  if (key === "roi") {
    if (open && state && !stripRefresh.has(key))
      stripRefresh.set(key, createRoiRefresh(panel, state.env.environmentId));
    stripRefresh.get(key)?.visibilityChanged();
    return;
  }
  if (open && state && !populatedPanels.has(key)) {
    populatedPanels.add(key);
    const environmentId = state.env.environmentId, generation = version;
    const visible = () => compactHostVisible() && !panel.hidden && generation === version &&
      (key !== "projects" || embeddedProjects?.expanded());
    const read = key === "providers" ? providerRenderer(panel) : null;
    let authority;
    if (key === "projects") embeddedProjects = projects(selectedStripProject, panel);
    if (read && compactProviderNode) {
      compactProviderRenderer = read;
      read.config(compactProviderConfig);
      read.go(compactProviderGo);
      read.antigravity(compactProviderGemini);
      for (const [path, publish] of providerUsageReads(read)) {
        if (path === "opencode-go-usage" || path === "antigravity-quota") continue;
        stripRefresh.set(path, createProviderUsageRefresh(visible, environmentId, path, publish));
      }
    } else {
    stripRefresh.set(key, createHostRefresh({
      visible,
      read: async signal => {
        if (read) {
          authority = ++deskReadOrder;
          return rpc("server.getConfig", {}, undefined, undefined, undefined, signal);
        }
        if (await retryBoundary(signal) && !signal.aborted && visible()) {
          embeddedShellNeedsWork = false;
          await embeddedProjects?.reload(signal);
        }
      },
      publish(result) {
        if (!read || authority < verifiedDeskRead) return;
        if (result?.environment?.environmentId !== environmentId) {
          verifyPanelEnvironment();
        } else read.config(result);
      },
      failed(error) {
        if (!read || authority < verifiedDeskRead) return;
        if (error.status === 401 && handleDeskAccessLoss(error)) return;
        read.config(null);
      },
    }));
    if (read) for (const [path, publish] of providerUsageReads(read))
      stripRefresh.set(path, createProviderUsageRefresh(visible, environmentId, path, publish));
    }
  }
  if (key === "providers") for (const path of ["opencode-go-usage", "codex-credit-balance", "gemini-status", "antigravity-quota"])
    stripRefresh.get(path)?.visibilityChanged();
  const poll = stripRefresh.get(key);
  if (key === "projects" && hasFreshBootstrap) poll?.start();
  else poll?.visibilityChanged();
  if (key === "projects") syncEmbeddedShell();
}
for (const [key, { button, checkbox }] of stripPanels) {
  if (button) button.onclick = event => setPanel(key, !openPanels.has(key), false,
    key === "play" && event?.isTrusted ? button : undefined);
  if (checkbox && key === "play") {
    // Scripted checkbox activation can produce a trusted change event.
    checkbox.onclick = event => setPanel(key, checkbox.checked, false,
      event?.isTrusted ? checkbox : undefined);
  } else if (checkbox) {
    checkbox.onchange = () => setPanel(key, checkbox.checked);
  }
}
function stopEmbeddedShellUpdates() {
  stopEmbeddedShell?.();
  stopEmbeddedShell = null;
  clearTimeout(embeddedShellTimer);
  embeddedShellProbe?.abort();
  embeddedShellProbe = null;
  embeddedShellNeedsWork = false;
}
function resetStripPanels(clear = false) {
  compactProviderRenderer = undefined;
  embeddedProjects?.suspend();
  embeddedProjects = null;
  stopEmbeddedShellUpdates();
  closePanelPicker();
  if (clear) {
    openPanels.clear();
    selectedRoiDays = 1;
  }
  for (const poll of stripRefresh.values()) poll.stop();
  stripRefresh.clear();
  populatedPanels.clear();
  for (const [key, { panel }] of stripPanels) {
    if (!panel || (key === "play" && !clear)) continue;
    panel.hidden = true;
    if (key !== "host") panel.replaceChildren();
    if (clear) setPanel(key, false);
  }
}
function syncEmbeddedShell() {
  if (!compactHostVisible() || !openPanels.has("projects") || !embeddedProjects?.expanded()) {
    stopEmbeddedShellUpdates();
    return;
  }
  function checkShell(reload) {
    ++nextBoundaryRead;
    embeddedShellProbe?.abort();
    embeddedShellNeedsWork ||= reload;
    if (embeddedShellNeedsWork) {
      stripRefresh.get("projects")?.cancel();
      embeddedProjects?.suspend({ keepMemorySearch: true });
    }
    // A full snapshot or rejected ticket can signal a different environment
    // even without a newer sequence. Verify it without discarding useful reads.
    invalidateNativeQuestions(!embeddedShellNeedsWork);
    clearTimeout(embeddedShellTimer);
    embeddedShellTimer = setTimeout(() => {
      if (embeddedShellNeedsWork) return stripRefresh.get("projects")?.request();
      const read = embeddedShellProbe = new AbortController();
      void retryBoundary(read.signal, true).then(changed => {
        if (!changed || read.signal.aborted) return;
        embeddedProjects?.suspend({ keepMemorySearch: true });
        return embeddedProjects?.reload(read.signal);
      }).catch(error => {
        if (!read.signal.aborted) feedback(error.message);
      }).finally(() => {
        if (embeddedShellProbe === read) embeddedShellProbe = null;
      });
    }, 500);
  }
  stopEmbeddedShell ??= subscribeShell((sequence, snapshot) => {
    if (!snapshot && sequence <= embeddedProjectsSequence) return;
    checkShell(!snapshot || sequence > embeddedProjectsSequence);
  }, () => checkShell(false));
}
function syncStripVisibility() {
  compactHostRefresh?.visibilityChanged();
  renderCompactProviders();
  for (const poll of compactProviderPolls) poll.visibilityChanged();
  for (const poll of legacyUsageRefresh) poll.visibilityChanged();
  for (const poll of stripRefresh.values()) poll.visibilityChanged();
  if (!compactHostVisible()) embeddedProjects?.suspend();
  syncEmbeddedShell();
}
document.addEventListener?.("visibilitychange", () => {
  syncStripVisibility();
  syncDeskVisibility();
});
let state,
  version = 0,
  noticeTimer;
// Replace the whole cache on pairing or environment changes. Pending work owns its old object.
let issueCache = {}, issueCapabilityRevision = 0;
let nativeCountVersion = 0, nativeCountRead;
let completedNative = new Map(), nativeCompletionRevision = 0, nativeObservation = 0, nativeAccepted = new Map(), nativeEvidenceRows = new Map(), nativeOutcomeVersion = new Map(), nativeOutcomeErrors = new Map();
const nativeKey = (request) => JSON.stringify([request.thread.id, request.id, request.thread.projectId]);
function retireNativeCompletions(result, startedRevision, observation, includeNewer = false) {
  const verified = new Set(result.verifiedThreads || []);
  const present = new Set(result.entries.filter((entry) => !entry.unverified).map(nativeKey));
  for (const [key, revision] of completedNative)
    if (revision <= startedRevision && verified.has(JSON.parse(key)[0]) && observation >= (nativeOutcomeVersion.get(JSON.parse(key)[0]) ?? 0) && !present.has(key)) completedNative.delete(key);
  const outcomes = result.threadResults || [];
  for (const item of outcomes) {
    const thread = item.threadId;
    if (observation < (nativeOutcomeVersion.get(thread) ?? 0)) continue;
    nativeOutcomeVersion.set(thread, observation);
    if (item.error) {
      nativeOutcomeErrors.set(thread, item.error);
      // Keep previously known requests visible but never actionable on a failed read.
      const rows = new Map((nativeEvidenceRows.get(thread) || []).map((entry) =>
        [nativeKey(entry), { ...entry, unverified: true, nativeOnly: true }]));
      for (const entry of item.entries) if (!rows.has(nativeKey(entry))) rows.set(nativeKey(entry), entry);
      nativeEvidenceRows.set(thread, [...rows.values()]);
    } else {
      nativeOutcomeErrors.delete(thread);
      nativeAccepted.set(thread, observation);
      nativeEvidenceRows.set(thread, item.entries);
    }
  }
  if (outcomes.length || includeNewer) {
    const threads = new Set(outcomes.map((item) => item.threadId));
    if (includeNewer) {
      const active = new Set((state?.threads || []).map((thread) => thread.id));
      for (const [thread, version] of nativeOutcomeVersion)
        if (version > observation && active.has(thread)) threads.add(thread);
    }
    result.entries = result.entries.filter((entry) => !threads.has(entry.thread.id));
    for (const thread of threads) result.entries.push(...(nativeEvidenceRows.get(thread) || []));
    result.errors = [...threads].flatMap((thread) => nativeOutcomeErrors.has(thread) ? [nativeOutcomeErrors.get(thread)] : []);
  }
}
// A verified shell departure clears obsolete coverage errors, but completion
// filters require a subsequent thread projection to prove request absence.
function syncNativeDepartures(threads, previousThreads = []) {
  const current = new Map(threads.map((thread) => [thread.id, thread]));
  const previous = new Map(previousThreads.map((thread) => [thread.id, thread]));
  const tracked = new Set([...nativeOutcomeErrors.keys(), ...nativeEvidenceRows.keys()]);
  for (const thread of tracked) {
    const next = current.get(thread);
    // A repeated empty summary is not new evidence against a more recent
    // projection. Clear only on an actual departure or a removed thread.
    const prior = previous.get(thread);
    const sameProject = next && prior && next.projectId === prior.projectId;
    if (next && (!prior || sameProject && (next.pendingRuntimeRequest || !prior.pendingRuntimeRequest))) continue;
    const oldRequest = prior?.pendingRuntimeRequest;
    const remaining = sameProject && oldRequest
      ? (nativeEvidenceRows.get(thread) || []).filter((entry) => entry.id !== oldRequest.id)
      : [];
    if (remaining.length) nativeEvidenceRows.set(thread, remaining);
    else {
      nativeOutcomeErrors.delete(thread);
      nativeEvidenceRows.delete(thread);
    }
    nativeOutcomeVersion.set(thread, ++nativeObservation);
  }
}
const completionThreads = () => new Set([...completedNative.keys()].map((key) => JSON.parse(key)[0]));
// A projection can reveal requests before the shell summary catches up. Keep
// querying that thread until a later projection verifies the requests are gone.
const evidenceThreads = () => new Set([
  ...completionThreads(),
  ...[...nativeEvidenceRows].filter(([, rows]) => rows.length).map(([thread]) => thread),
  ...nativeOutcomeErrors.keys(),
]);
const nextIssueRevision = (cache) => cache.revision = (cache.revision ?? 0) + 1;
const nextIssueEvidence = (cache) => cache.evidence = (cache.evidence ?? 0) + 1;
const issueSourceKey = (entry) => JSON.stringify([entry.projectId, entry.tracker, entry.host, entry.scope]);
const anonymousIssueSignature = (entry) => JSON.stringify([entry.title, entry.body, entry.displayKey || "#" + entry.number,
  typeof entry.state === "string" ? entry.state : entry.state?.name || entry.state?.category,
  entry.reviewDecision, entry.checksState,
  (entry.assignees || []).map(a => a.login).filter(Boolean).sort(),
  (Array.isArray(entry.labels) ? entry.labels : []).map(label => typeof label === "string" ? label : label.name)
    .filter(label => /^p[0-9]\b/i.test(label || "")).sort()]);
// Anonymous rows have no durable identity. Preserve the largest observed
// multiplicity of each distinguishable row until complete coverage returns.
function mergePartialIssues(observed, known) {
  const rows = [...observed], groups = new Map();
  for (const entry of known) {
    const id = issueIdentity(entry);
    if (id === entry) {
      const key = issueSourceKey(entry);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    } else if (!rows.some((item) => item.projectId === entry.projectId && issueIdentity(item) === id)) rows.push(entry);
  }
  for (const [key, prior] of groups) {
    const current = observed.filter((entry) => issueIdentity(entry) === entry && issueSourceKey(entry) === key);
    const available = new Map();
    for (const entry of current) available.set(anonymousIssueSignature(entry), (available.get(anonymousIssueSignature(entry)) || 0) + 1);
    for (const entry of prior) {
      const sig = anonymousIssueSignature(entry), matches = available.get(sig) || 0;
      if (matches) { available.set(sig, matches - 1); continue; }
      rows.push(entry);
    }
  }
  return rows;
}
function retainKnownIssues(cache, queue, projectResults, startedEvidence) {
  if (!queue.errors.length) return;
  const complete = new Set((projectResults || []).filter((result) =>
    !result.errors.length && (cache.acceptedEvidence?.get(result.project) ?? 0) <= startedEvidence
  ).map((result) => result.project));
  let known = [...(cache.queue?.entries || [])];
  for (const observation of cache.scopedIssueObservations?.values() || [])
    known = mergePartialIssues(observation.rows, known);
  queue.entries = mergePartialIssues(queue.entries, known.filter((entry) => !complete.has(entry.projectId)));
}
function retireIssueCompletions(cache, queue, projects, startedEvidence) {
  cache.acceptedEvidence ??= new Map();
  cache.projectEvidenceRows ??= new Map();
  // Filter the original response before overlaying newer project evidence.
  // A later positive may legitimately represent a reopened decision.
  queue.entries = queue.entries.filter((entry) =>
    (cache.detailClosedAt?.get(issueIdentity(entry))?.evidence ?? 0) <= startedEvidence &&
    (cache.projectDepartedAt?.get(entry.projectId) ?? 0) <= startedEvidence);
  const results = queue.projectResults || (queue.errors.length ? [] :
    [...(projects || new Set([...(cache.completedAt?.values() || [])].map((item) => item.project)))].map((project) => ({
      project, entries: queue.entries.filter((entry) => entry.projectId === project), errors: [],
    })));
  for (const result of results) {
    if (result.errors.length || startedEvidence < (cache.acceptedEvidence.get(result.project) ?? 0)) continue;
    for (const [url, completion] of cache.completedAt || []) {
      if (completion.project === result.project && completion.evidence <= startedEvidence && !result.entries.some((entry) => entry.url === url)) {
        cache.completed.delete(url);
        cache.completedAt.delete(url);
      }
    }
    cache.acceptedEvidence.set(result.project, startedEvidence);
    cache.projectEvidenceRows.set(result.project, result.entries);
    const observation = cache.scopedIssueObservations?.get(result.project);
    if (observation && observation.evidence <= startedEvidence)
      cache.scopedIssueObservations.delete(result.project);
  }
  // Do not publish an older global response over newer project-scoped evidence.
  for (const [project, evidence] of cache.acceptedEvidence) {
    if (evidence <= startedEvidence || (projects && !projects.has(project))) continue;
    queue.entries = queue.entries.filter((entry) => entry.projectId !== project);
    queue.entries.push(...(cache.projectEvidenceRows.get(project) || []).filter((entry) =>
      (cache.detailClosedAt?.get(issueIdentity(entry))?.evidence ?? 0) <= evidence));
  }
  for (const [project, observation] of cache.scopedIssueObservations || []) {
    if (observation.evidence <= startedEvidence || (projects && !projects.has(project))) continue;
    if (!observation.errors.length) continue; // Complete observations are handled above.
    const newerRows = observation.rows.filter((entry) =>
      (cache.detailClosedAt?.get(issueIdentity(entry))?.evidence ?? 0) <= observation.evidence);
    queue.entries = mergePartialIssues(newerRows, queue.entries);
    queue.errors.push(...observation.errors);
  }
}
// A project refresh is also evidence for the global badge.  Keep other
// projects intact and retain known rows if the scoped listing is partial.
function publishScopedIssueEvidence(cache, queue, startedEvidence) {
  if (!queue.projectResults) return;
  cache.scopedIssueObservations ??= new Map();
  for (const result of queue.projectResults) {
    const prior = cache.scopedIssueObservations.get(result.project);
    if (startedEvidence < (prior?.evidence ?? 0) ||
        startedEvidence < (cache.acceptedEvidence?.get(result.project) ?? 0)) continue;
    const current = (cache.queue?.entries || prior?.rows || []).filter((entry) => entry.projectId === result.project);
    const observed = result.entries.filter((entry) => (cache.detailClosedAt?.get(issueIdentity(entry))?.evidence ?? 0) <= startedEvidence);
    const rows = result.errors.length ? mergePartialIssues(observed, current) : observed;
    cache.scopedIssueObservations.set(result.project, { evidence: startedEvidence, errors: result.errors, rows });
    if (cache.queue) cache.queue.entries = cache.queue.entries.filter((entry) => entry.projectId !== result.project)
      .concat(rows.filter((entry) => !cache.completed?.has(entry.url)));
  }
  if (!cache.queue) return;
  cache.queue.baseErrors ??= [...cache.queue.errors];
  cache.queue.errors = [...cache.queue.baseErrors, ...[...cache.scopedIssueObservations.values()].flatMap((item) => item.errors)];
  cache.checkedAt = Date.now();
  navBar(scope()[0]);
}
const projectWorkCache = new Map();
const projectQuestionCache = new Map();
const questionRevalidators = new Set();
const roleRenderers = new Set();
let boundaryReads = 0, nextBoundaryRead = 0, boundaryCandidate = null, agentNamesRead = null;
let boundaryVerified = false, validatedRenderGeneration = 0;
// Only a verified bootstrap supersedes Host or Providers reads issued before it.
let deskReadOrder = 0, verifiedDeskRead = 0;
let pageLifecycleEpoch = 0, pageActive = true;
function roleBindings(roles) {
  if (!Array.isArray(roles) || roles.some((r) => !r || typeof r.role !== "string" || typeof r.project !== "string")) return null;
  return JSON.stringify(roles.map((r) => [r.project, r.role.toLowerCase(), r.thread ?? null, registeredApprover(r)])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}
function invalidateNativeQuestions(keepRows = false) {
  boundaryVerified = false;
  const active = document.activeElement;
  const key = active?.closest?.("article")?.dataset?.nativeKey;
  if (key && active?.dataset?.nativeResponse)
    interruptedQuestionFocus = { key, text: active.textContent, environmentId: state?.env.environmentId };
  for (const item of questionRevalidators) item.invalidate(keepRows);
  if (state) navBar(scope()[0]);
}
function beginBoundaryRead(signal, keepRows = false) {
  if (boundaryReads++ === 0) boundaryCandidate = null;
  invalidateNativeQuestions(keepRows);
  return { id: ++nextBoundaryRead, generation: version, order: ++deskReadOrder, signal };
}
function currentBoundaryRead(ticket) {
  return ticket.id === nextBoundaryRead && ticket.generation === version &&
    !ticket.signal?.aborted;
}
function endBoundaryRead(ticket, next) {
  if (!boundaryCandidate || ticket.id > boundaryCandidate.ticket.id) {
    boundaryCandidate?.ticket.projects?.resolve(false);
    boundaryCandidate = { ticket, next };
  } else ticket.projects?.resolve(false);
  if (--boundaryReads !== 0) return;
  const candidate = boundaryCandidate;
  boundaryCandidate = null;
  let accepted = false;
  try {
    accepted = commitBoundaryRead(candidate);
  } finally {
    candidate.ticket.projects?.resolve(accepted);
  }
}
function commitBoundaryRead(candidate) {
  const projects = candidate.ticket.projects;
  // A shell/status invalidation supersedes reads before the debounce starts.
  if (candidate.ticket.id !== nextBoundaryRead || candidate.ticket.signal?.aborted) return;
  if (candidate.ticket.generation !== version) {
    // Only a successfully validated newer render can restore its own authority.
    boundaryVerified = Boolean(state && validatedRenderGeneration === version);
    if (boundaryVerified) {
      // A rerender can have no mounted question view, while newer projection
      // evidence still needs a global count and coverage refresh.
      reconcileNativeCounts(state.threads);
      for (const item of questionRevalidators) item.revalidate(state.threads);
    }
    return;
  }
  if (!candidate?.next || candidate.next.env.environmentId !== state?.env.environmentId) {
    invalidateNativeQuestions(Boolean(projects));
    return;
  }
  const rolesChanged = roleBindings(state.desk.roles) !== roleBindings(candidate.next.desk.roles);
  const issuesChanged = Boolean(state.env.capabilities.issues) !== Boolean(candidate.next.env.capabilities.issues);
  const reload = !projects?.probeOnly || candidate.next.sequence !== embeddedProjectsSequence || rolesChanged || issuesChanged;
  state.env = candidate.next.env;
  if (issuesChanged) {
    issueCapabilityRevision++;
    nextIssueRevision(issueCache);
    issueCache.load = null;
    issueCache.queue = null;
    issueCache.checkedAt = 0;
    for (const [id, groups] of projectWorkCache)
      projectWorkCache.set(id, groups.filter(group => group.title !== "Issues"));
  }
  state.desk.roles = candidate.next.desk.roles;
  syncNativeDepartures(candidate.next.threads, state.threads);
  state.threads = candidate.next.threads;
  state.rawThreads = candidate.next.rawThreads;
  state.rawProjects = candidate.next.rawProjects;
  // Any accepted read can change the inputs to mounted Projects actions.
  if (strip) state.projects = candidate.next.projects;
  // Projects can consume an update without redrawing the Inbox.
  if (projects) embeddedProjectsSequence = candidate.next.sequence;
  embeddedProjects?.reconcile();
  if (rolesChanged) for (const render of roleRenderers) render();
  verifiedDeskRead = Math.max(verifiedDeskRead, candidate.ticket.order);
  boundaryVerified = true;
  // A scoped render can be the first verified consumer of a replacement
  // environment's deferred global count. Settled counts stay settled on probes.
  if (!projects || state.loadQuestions) reconcileNativeCounts(candidate.next.threads, candidate.next.sequence);
  for (const item of questionRevalidators)
    item.revalidate(candidate.next.threads, Boolean(projects), issuesChanged, projects?.probeOnly);
  if (projects?.probeOnly) navBar(scope()[0]);
  if (!hostTimer && shellViewVisible()) resumeStatusPolling?.();
  if (shellGeneration === version && candidate.next.sequence > state.sequence) {
    // Verification can advance the snapshot without rendering the shell view.
    shellDirty = true;
    scheduleShellRefresh();
  }
  return reload;
}
function updateQuestionLinks(questions) {
  const asking = new Set(questions.map((question) => question.thread.id));
  for (const link of content.querySelectorAll("[data-question-thread]"))
    link.hidden = !asking.has(link.dataset.questionThread);
}
function cancelNativeCount() {
  nativeCountRead?.controller.abort();
  nativeCountRead = undefined;
}
function reconcileNativeCounts(threads, sequence = state.sequence) {
  const targetState = state, generation = version, epoch = nextBoundaryRead;
  const evidence = evidenceThreads();
  const targets = threads.filter(thread => thread.pendingRuntimeRequest || evidence.has(thread.id));
  const key = JSON.stringify([sequence, targets]);
  // An equal, verified snapshot can adopt the same read. An older observer
  // cannot publish while authority is unverified or after a new read wins.
  if (nativeCountRead?.state !== targetState || nativeCountRead?.key !== key ||
      nativeCountRead?.serial !== nativeCountVersion || targetState.loadQuestions !== nativeCountRead?.load) {
    cancelNativeCount();
    const controller = new AbortController();
    const promise = nativeQuestions(targets, undefined, rpcInEnvironment(targetState.env.environmentId, controller.signal), evidence);
    const load = () => promise;
    nativeCountRead = { state: targetState, key, serial: ++nativeCountVersion, controller, load,
      completionRevision: nativeCompletionRevision, observation: ++nativeObservation };
    targetState.loadQuestions = load;
  }
  const read = nativeCountRead;
  const current = () => state === targetState && generation === version && epoch === nextBoundaryRead &&
    read.serial === nativeCountVersion && targetState.loadQuestions === read.load && boundaryVerified && !boundaryReads;
  navBar(scope()[0]);
  read.load().then((result) => {
    if (!current()) return;
    retireNativeCompletions(result, read.completionRevision, read.observation, true);
    targetState.questions = result.entries.filter((entry) => !completedNative.has(nativeKey(entry)));
    targetState.questionErrors = result.errors;
    targetState.loadQuestions = null;
    nativeCountRead = undefined;
    updateQuestionLinks(targetState.questions);
    navBar(scope()[0]);
  }).catch((error) => {
    if (!current()) return;
    targetState.questionErrors = [error.message];
    targetState.loadQuestions = null;
    nativeCountRead = undefined;
    navBar(scope()[0]);
  });
}
async function retryBoundary(signal, probeOnly = false) {
  // Scoped Projects reads verify the boundary before starting any data reload.
  // Keep settled question rows visible, with actions blocked during verification.
  const ticket = beginBoundaryRead(signal, Boolean(signal));
  const commit = signal && Promise.withResolvers();
  if (commit) ticket.projects = { resolve: commit.resolve, probeOnly };
  let next;
  try {
    next = await readDesk({ deferQuestions: true, signal });
    if (!currentBoundaryRead(ticket)) return;
    if (!next || next.env.environmentId !== state?.env.environmentId || pendingDirectGeneration === version) {
      await refresh(next, false, ticket);
      return;
    }
  } catch (error) {
    // Access loss can tear down the desk, so only the current read may report it.
    if (!currentBoundaryRead(ticket) || handleDeskAccessLoss(error)) return;
    throw error;
  } finally {
    endBoundaryRead(ticket, next);
  }
  if (commit && !signal.aborted) {
    // Keep the scoped poll single-flight while an older read still holds the
    // boundary open. Closing the panel cancels the wait and any follow-up reads.
    const cancel = () => commit.resolve(false);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await commit.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}
function verifyPanelEnvironment() {
  const verification = retryBoundary();
  const ticket = nextBoundaryRead;
  void verification.catch(error => {
    if (ticket === nextBoundaryRead) feedback(error.message);
  });
}
function refreshIssueCounts(generation) {
  const cache = issueCache;
  if (!cache.load) {
    const revision = nextIssueRevision(cache);
    const evidence = nextIssueEvidence(cache);
    const load = ownerIssues(rpcInEnvironment(state.env.environmentId)).catch((e) => ({ entries: [], errors: [e.message] }))
      .then((queue) => ({ queue, revision, evidence }))
      .finally(() => { if (cache.load === load) cache.load = null; });
    cache.load = load;
  }
  return cache.load.then(({ queue, revision, evidence }) => {
    if (cache !== issueCache || cache.revision !== revision || !pageActive || !state) return;
    const baseErrors = [...queue.errors];
    if (!baseErrors.length) {
      for (const [project, observation] of cache.scopedIssueObservations || [])
        if (observation.evidence <= evidence) cache.scopedIssueObservations.delete(project);
    } else {
      // An incomplete list cannot establish that previously seen issues have
      // disappeared.  Merge positives before applying newer scoped evidence,
      // which may itself establish an authoritative absence for a project.
      retainKnownIssues(cache, queue);
    }
    retireIssueCompletions(cache, queue, new Set(state.projects.map((project) => project.id)), evidence);
    const activeProjects = new Set(state.projects.map((project) => project.id));
    cache.queue = { ...queue, baseErrors, entries: queue.entries.filter((entry) => activeProjects.has(entry.projectId) && !cache.completed?.has(entry.url)) };
    cache.checkedAt = Date.now();
    if (generation === version) navBar(scope()[0]);
  });
}
let pendingQuestionFocus, interruptedQuestionFocus;
const issueQuestions = (project) =>
  (issueCache.queue?.entries || []).filter(
    (i) => !project || i.projectId === project,
  );
function countLabel(project) {
  if (!boundaryVerified || boundaryReads || state.loadQuestions) return "…";
  const native = state.questions.filter(
    (q) => !project || q.thread.projectId === project,
  ).length;
  const known = native + (project ? issueQuestions(project) : uniqueIssueEntries(issueQuestions())).length;
  if (state.questionErrors?.length) return known ? known + "+" : "?";
  if (!state.env.capabilities.issues) return known ? known + "+" : "…";
  return !issueCache.queue || issueCache.queue.errors.length
    ? known
      ? known + "+"
      : "…"
    : known;
}
const viewLabels = {
  inbox: "Inbox", questions: "Questions", projects: "Projects",
  workspace: "Workspace", memory: "Memory", play: "Play", "questions-audit": "Questions audit", decisions: "Decisions",
};
// Questions is retired as an owner surface (docs/decisions/2026-11-23-retire-questions-view.md): no tab and no
// badge. The #questions route stays for audit, reached from the "Questions audit" link beside Memory.
const views = ["projects", "workspace"];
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
  const [route = "workspace", id = ""] = (location.hash.slice(1) || "workspace").split(
    "/",
  );
  return [route === "providers" && !strip ? "projects" : route, decodeURIComponent(id)];
}
function feedback(text) {
  notice.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (notice.textContent = ""), 6000);
}
function action(label, fn, shouldSchedule = () => true) {
  const b = tag("button", label);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    b.dataset.actionPending = "true";
    try {
      await fn();
    } catch (e) {
      feedback(e.message);
    } finally {
      b.disabled = b.dataset.verificationBlocked === "true";
      delete b.dataset.actionPending;
      if (shouldSchedule()) scheduleShellRefresh();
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
  (t.modelSelection?.options || []).filter((o) => o && o.id !== undefined && o.value !== undefined);
// In-session changes only: no reads, no store. "was X -> now Y" for a selection
// that changed while this desk was open.
function laneChangeNote(t) {
  const current = { instanceId: t.providerInstanceId || "", model: t.modelSelection?.model || "" };
  const seen = seenLanes.get(t.id);
  if (!seen) {
    seenLanes.set(t.id, { current, note: "" });
    return "";
  }
  const previous = seen.current;
  if (previous.instanceId === current.instanceId && previous.model === current.model) return seen.note;
  const describe = (lane) => [lane.model, lane.instanceId].filter(Boolean).join(" on ") || "unknown";
  const note = "changed while this desk was open: was " + describe(previous) + " → now " + describe(current);
  seenLanes.set(t.id, { current, note });
  return note;
}
function laneLine(t, { role = true } = {}) {
  const line = tag("p", "", "lane");
  const options = laneOptions(t);
  const first = options.length ? options[0].id + "=" + options[0].value : "";
  if (role && address(t)) line.append(tag("strong", address(t)));
  const rest = [laneAgent(t), t.modelSelection?.model, first, t.runtimeMode].filter(Boolean);
  if (rest.length) line.append(tag("span", (role && address(t) ? " · " : "") + rest.join(" · "), "meta"));
  if (options.length) line.setAttribute("title", "Options: " + options.map((o) => o.id + "=" + o.value).join(" "));
  const changed = laneChangeNote(t);
  if (changed) line.append(tag("small", changed, "meta"));
  return line;
}
// Same-origin, via the desk's own workspace path; a thread the desk does not
// list is absence, not a dead link.
const laneLink = (t) =>
  t.id && state.env.environmentId
    ? external("Open in T3", location.origin + workspaceThreadPath(state.env.environmentId, t.id))
    : tag("span", "Not in this desk's thread list");
function input(label, type = "text") {
  const x = tag("input");
  x.type = type;
  x.setAttribute("aria-label", label);
  x.placeholder = label;
  return x;
}
function navBar(view) {
  nav?.replaceChildren(
    ...views.map((key) => {
      const a = link(viewLabels[key], h(key));
      // Inbox, Memory and the Questions audit are sub-views of Projects, so Projects stays marked.
      if ((view === "inbox" || view === "memory" || view === "questions" || view === "questions-audit" || view === "decisions" ? "projects" : view) === key) a.setAttribute("aria-current", "page");
      return a;
    }),
  );
  // Not shown to anyone: the settled count is kept as a diagnostic attribute so the count reconciliation, which still
  // decides each thread's "Answer questions" link, stays observable by tests. No badge is rendered.
  if (nav) { if (state) nav.dataset.questionsCount = countLabel(); else delete nav.dataset.questionsCount; }
}
function compose(thread) {
  const generation = version, environmentId = state.env.environmentId;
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
  let sendEpoch, sendLifecycle;
  form.append(
    select,
    text,
    action("Send", async () => {
      const epoch = sendEpoch = nextBoundaryRead, lifecycle = sendLifecycle = pageLifecycleEpoch;
      const current = () => generation === version && state?.env.environmentId === environmentId &&
        lifecycle === pageLifecycleEpoch && pageActive && boundaryVerified && boundaryReads === 0 &&
        epoch === nextBoundaryRead && content.contains(form);
      const requireCurrent = () => { if (!current()) throw new Error("The thread view changed. Review your message before sending."); };
      requireCurrent();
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
        }, requireCurrent, environmentId);
        requireCurrent();
      } catch (error) {
        // A stale completion must not surface feedback in a replacement view.
        if (current()) throw error;
        return;
      }
      feedback("Sent to " + address(recipient));
      await refresh();
    }, () => generation === version && state?.env.environmentId === environmentId &&
      sendLifecycle === pageLifecycleEpoch && pageActive && boundaryVerified && boundaryReads === 0 &&
      sendEpoch === nextBoundaryRead && content.contains(form)),
  );
  return form;
}
// Open Inbox drawers are keyed by thread id: shell views rebuild `content` on any
// newer snapshot, so an open conversation and its fetched messages must outlive
// the re-render without a second read.
const inboxDrawers = new Map();
const drawerKey = (thread) => JSON.stringify([thread.projectId, thread.id]);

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
  if (drawer.loading || inboxDrawers.get(drawerKey(t)) !== drawer || state?.env.environmentId !== drawer.environmentId) return;
  const current = () => inboxDrawers.get(drawerKey(t)) === drawer && state?.env.environmentId === drawer.environmentId;
  drawer.loading = true;
  drawer.error = null;
  renderDrawer(t, drawer);
  try {
    const projection = await rpcInEnvironment(drawer.environmentId)(
      "orchestration.getThreadProjection", { threadId: t.id },
    );
    if (projection.thread?.id !== t.id || projection.thread?.projectId !== t.projectId)
      throw new Error("Thread message scope changed.");
    if (current()) drawer.messages = (projection?.messages || []).slice(-8);
  } catch (error) {
    if (current()) drawer.error = error.message;
  } finally {
    drawer.loading = false;
    if (current() && drawer.panel &&
        content.contains(drawer.panel))
      renderDrawer(t, drawer);
  }
}

function toggleDrawer(t, panel, toggle, reply, answer) {
  if (inboxDrawers.has(drawerKey(t))) {
    inboxDrawers.delete(drawerKey(t));
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    return;
  }
  const drawer = {
    panel, toggle, reply, answer, environmentId: state.env.environmentId,
    messages: null, error: null, loading: false,
  };
  inboxDrawers.set(drawerKey(t), drawer);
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
  // Lane identity (#42) lives in the row renderer, not the card it replaced.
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
  const drawer = inboxDrawers.get(drawerKey(t));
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
  const activeDrawers = new Set(state.threads.map(drawerKey));
  for (const key of inboxDrawers.keys())
    if (!activeDrawers.has(key)) inboxDrawers.delete(key);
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
async function questionView(project, generation, target = content, panel) {
  const panelVisible = () => !panel || panel.visible();
  const { threads, projects, env } = state;
  const issuesEnabled = () => state?.env.environmentId === env.environmentId && Boolean(state.env.capabilities.issues);
  const selected = projects.filter((p) => !project || p.id === project);
  if (project && target === content)
    target.append(row(
      link(projectName(project), h("projects", project)),
      link("All questions", h("questions")),
    ));
  if (project && !selected.length) {
    target.append(tag("p", "This project is unavailable. Choose another project."));
    return;
  }

  const cached = target !== content && project ? projectQuestionCache.get(project) : null;
  const sources = {
    native: loadingQuestions((cached?.native || []).map((entry) => ({ ...entry, unverified: true, nativeOnly: true }))),
    issues: loadingQuestions(cached?.issues || []),
    coordinator: loadingQuestions(cached?.coordinator || []),
  };
  const status = tag("section"), entries = tag("section"), empty = tag("p");
  target.append(status, entries, empty, row(action("Refresh Questions", () => target === content ? refresh() : Promise.all([loadNative(), loadIssues()]))));
  const cards = new Map();
  const resolvedIssues = new Set();
  const requestKey = nativeKey;
  const requestShape = (request) => JSON.stringify([Boolean(request.approval), Boolean(request.nativeOnly), request.thread.projectId, request.responseCapability || null, request.fields || [], request.approvalSnapshot || null]);
  const fieldShape = (request) => JSON.stringify([Boolean(request.approval), request.fields || []]);
  function captureDraft(panel) {
    return new Map([...panel.querySelectorAll("fieldset")].map((box) => [box.dataset.fieldSignature,
      [...box.querySelectorAll("input")].map((field) => ({ type: field.type, value: field.value, checked: field.checked }))]));
  }
  function restoreDraft(panel, draft) {
    if (!draft) return;
    for (const box of panel.querySelectorAll("fieldset")) {
      const saved = draft.get(box.dataset.fieldSignature);
      if (!saved) continue;
      [...box.querySelectorAll("input")].forEach((field, index) => {
        const prior = saved[index];
        if (!prior || prior.type !== field.type) return;
        if (["radio", "checkbox"].includes(field.type)) {
          if (prior.value === field.value) field.checked = prior.checked;
        } else field.value = prior.value;
      });
    }
  }
  let verifiedIssueDetails = new Set(cached?.verifiedIssueDetails || []);
  let issueLoad = 0;
  let nativeLoad = 0;
  let globalIssueRevision, globalIssueEvidence, globalIssueResults, issueStartedEvidence;
  let latestVerifiedThreads = threads;

  function render() {
    if (generation !== version) return;
    if (target !== content && project) projectQuestionCache.set(project, {
      native: sources.native.entries, issues: sources.issues.entries,
      coordinator: sources.coordinator.entries, verifiedIssueDetails: [...verifiedIssueDetails],
    });
    status.replaceChildren(
      sourceStatus("Native T3 requests", sources.native, loadNative),
      sourceStatus("GitHub decisions", sources.issues, issuesEnabled() ? loadIssues : refresh),
      sourceStatus("Reported needs", sources.coordinator, issuesEnabled() ? retryReports : refresh),
      ...(!boundaryVerified ? [row(tag("small", "Environment not verified; answers are disabled.", "meta"), action("Retry environment check", retryBoundary))] : []),
    );
    empty.textContent = caughtUp(Object.values(sources))
      ? project ? "You're caught up for " + projectName(project) + "." : "You're caught up."
      : "";
    const rows = questionRows(
      sources.native.entries,
      issuesEnabled() ? sources.issues.entries : [],
      issuesEnabled() ? sources.coordinator.entries : [],
      verifiedIssueDetails,
    );
    for (const { key, entry, source, reports } of rows) {
      const previous = cards.get(key);
      let focusLink, draft;
      const compatibleNativeOnly = previous && !previous.initiallyUnverified && !entry.approval && entry.nativeOnly && previous.fieldShape === fieldShape(entry);
      const shapeChanged = previous && source === "native" && !entry.unverified && sources.native.status !== "loading" && previous.shape !== requestShape(entry) && !compatibleNativeOnly;
      const anonymousChanged = previous && source === "github" && issueIdentity(entry) === entry && previous.entry !== entry;
      const decisionChanged = previous && source === "github" &&
        (previous.entry.title !== entry.title || previous.entry.body !== entry.body);
      if (previous && ((previous.initiallyUnverified && !entry.unverified) || shapeChanged || anonymousChanged || decisionChanged)) {
        if (shapeChanged) draft = captureDraft(previous.panel);
        const active = document.activeElement;
        if (previous.panel.contains(active) && active?.matches?.("a"))
          focusLink = { href: active.getAttribute("href"), text: active.textContent };
        previous.panel.remove();
        cards.delete(key);
      }
      if (!cards.has(key)) {
        const panel = tag("article", "", "card");
        const attribution = tag("div");
        panel.append(attribution);
        if (source === "native") {
          panel.dataset.nativeKey = key;
          const shape = requestShape(entry);
          const canRespond = () => panelVisible() && cards.get(key)?.panel === panel && generation === version && state?.env.environmentId === env.environmentId && boundaryVerified && boundaryReads === 0 && sources.native.status !== "loading" &&
            sources.native.entries.some((current) => requestKey(current) === requestKey(entry) && !current.unverified && requestShape(current) === shape && (!current.nativeOnly && (current.approval || current.fields?.length)));
          nativeQuestionCard(entry, panel, () => answerRecorded(entry), canRespond);
          restoreDraft(panel, draft);
          cards.set(key, { panel, attribution, initiallyUnverified: Boolean(entry.unverified), shape, fieldShape: fieldShape(entry) });
        } else {
          const heading = tag("h2", entry.title.slice("[Owner decision] ".length));
          panel.append(
            tag("small", projectName(entry.projectId) + " · GitHub decision", "meta"),
            heading,
            external(entry.displayKey, entry.url),
          );
          const form = tag("section");
          let boundCoordinator;
          const canOpen = () => issuesEnabled() && panelVisible() && cards.get(key)?.panel === panel && generation === version &&
            state?.env.environmentId === env.environmentId && boundaryVerified && boundaryReads === 0 &&
            sources.issues.status !== "loading" && sources.issues.entries.some((current) => issueIdentity(current) === issueIdentity(entry) && current.title === entry.title && current.body === entry.body);
          const canRespond = () => canOpen() && decisionTargetValid(state, entry.projectId, boundCoordinator);
          const review = action("Review decision", async () => {
            if (!canOpen()) return;
            form.replaceChildren();
            const opened = await decisionCard(entry, heading, form, generation, () => resolveIssue(entry), canRespond, (thread) => { boundCoordinator = thread; }, canOpen);
            if (opened) review.remove();
          });
          panel.append(row(review), form);
          cards.set(key, { panel, attribution, review, canRespond, canOpen, entry });
        }
        entries.append(panel);
        if (focusLink) [...panel.querySelectorAll("a")].find((a) => a.getAttribute("href") === focusLink.href && a.textContent === focusLink.text)?.focus();
      }
      const card = cards.get(key);
      card.panel.hidden = false;
      if (source === "native") {
        const verified = boundaryVerified && boundaryReads === 0 && sources.native.status !== "loading" && !entry.unverified && card.shape === requestShape(entry);
        const actionable = verified && (!entry.nativeOnly && (entry.approval || entry.fields?.length));
        for (const button of card.panel.querySelectorAll("[data-native-response]")) {
          if (!actionable && document.activeElement === button) card.focusResponse = button.textContent;
          button.dataset.verificationBlocked = String(!actionable);
          button.disabled = !actionable || button.dataset.actionPending === "true";
          if (actionable && card.focusResponse === button.textContent) {
            if (document.activeElement === document.body) button.focus();
            card.focusResponse = null;
            interruptedQuestionFocus = null;
          }
        }
        const activity = card.panel.querySelector("[data-approval-activity]");
        if (activity) {
          activity.hidden = !approvalActivityRecipient(entry);
          activity.dataset.verificationBlocked = String(!actionable || activity.hidden);
          activity.disabled = !actionable || activity.hidden || activity.dataset.actionPending === "true";
        }
        const marker = card.panel.querySelector("[data-native-verification]");
        if (marker) {
          marker.hidden = verified;
          marker.textContent = verified ? "" : compatibleNativeOnly && sources.native.status !== "loading" && !entry.unverified
            ? "Answer in T3; your draft is preserved here." : "Request not verified";
        }
        if (actionable && pendingQuestionFocus?.generation === generation && pendingQuestionFocus.key === key) {
          const candidate = [...card.panel.querySelectorAll("button")].find((button) => button.textContent === pendingQuestionFocus.text && !button.disabled);
          if (candidate && document.activeElement === document.body) candidate.focus();
          if (candidate || document.activeElement !== document.body) pendingQuestionFocus = null;
        }
      }
      if (source !== "native") {
        const actionable = card.canRespond();
        for (const button of card.panel.querySelectorAll("[data-decision-response]")) {
          button.dataset.verificationBlocked = String(!actionable);
          button.disabled = !actionable || button.dataset.actionPending === "true";
        }
        const marker = card.panel.querySelector("[data-decision-verification]");
        if (marker) marker.hidden = actionable;
      }
      if (card.review) {
        card.review.hidden = sources.coordinator.status === "loading";
        card.review.dataset.verificationBlocked = String(!card.canOpen());
        card.review.disabled = !card.canOpen() || card.review.dataset.actionPending === "true";
      }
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
      // Keep compatible decision drafts mounted across capability loss. A
      // fresh list must confirm the same issue and content before showing one.
      if (card.review && (!issuesEnabled() || (card.panel.hidden && sources.issues.status === "loading"))) {
        card.panel.hidden = true;
        for (const button of [card.review, ...card.panel.querySelectorAll("[data-decision-response]")]) {
          button.disabled = true;
          button.dataset.verificationBlocked = "true";
        }
        continue;
      }
      card.panel.remove();
      cards.delete(key);
    }
  }

  function resolveIssue(issue) {
    resolvedIssues.add(issue.url);
    const cache = issueCache;
    nextIssueRevision(cache);
    cache.completed ??= new Set();
    cache.completed.add(issue.url);
    cache.completedAt ??= new Map();
    cache.completedAt.set(issue.url, { project: issue.projectId, evidence: nextIssueEvidence(cache) });
    cache.load = null;
    if (cache.queue) cache.queue = { ...cache.queue, entries: cache.queue.entries.filter((entry) => entry.url !== issue.url) };
    for (const key of ["issues", "coordinator"]) {
      const source = sources[key];
      const entries = source.entries.filter((entry) => entry.url !== issue.url);
      sources[key] = source.status === "loading"
        ? loadingQuestions(entries)
        : questionSource(entries, source.errors);
    }
    navBar(scope()[0]);
    if (!cache.queue) refreshIssueCounts(version);
    render();
  }

  async function answerRecorded(request) {
    if (generation !== version) return;
    completedNative.set(nativeKey(request), ++nativeCompletionRevision);
    ++nativeCountVersion;
    state.questions = state.questions.filter((entry) => !completedNative.has(nativeKey(entry)));
    const remaining = sources.native.entries.filter((entry) => !completedNative.has(nativeKey(entry)));
    sources.native = questionSource(remaining, sources.native.errors);
    reconcileNativeCounts(state.threads);
    render();
    await loadNative();
  }

  function invalidateNative(keepRows) {
    if (!keepRows) {
      ++nativeLoad;
      sources.native = loadingQuestions(sources.native.entries);
    }
    render();
  }
  const revalidator = { invalidate: invalidateNative, revalidate(latestThreads, scoped, issuesChanged, renderRetained) {
    latestVerifiedThreads = latestThreads;
    if (issuesChanged) {
      issueLoad++;
      verifiedIssueDetails = new Set();
      sources.issues = issuesEnabled() ? loadingQuestions() : questionSource([], ["This T3 environment does not expose Issues."]);
      sources.coordinator = issuesEnabled() ? loadingQuestions() : questionSource([], sources.issues.errors);
      render();
      if (!scoped && panelVisible()) void loadIssues();
    }
    if (!scoped && panelVisible()) return loadNative();
    if (renderRetained && !issuesChanged) render();
  } };
  questionRevalidators.add(revalidator);
  panel?.register({
    reload: (latest, signal) => Promise.all([loadNative(latest, signal), loadIssues(signal)]),
    dispose: () => questionRevalidators.delete(revalidator),
  });
  async function loadNative(latestThreads = latestVerifiedThreads, signal = panel?.signal()) {
    if (!panelVisible() || signal?.aborted) return;
    const load = ++nativeLoad;
    const completionRevision = nativeCompletionRevision;
    const observation = ++nativeObservation;
    if (!project && target === content) ++nativeCountVersion;
    const { entries } = sources.native;
    sources.native = loadingQuestions(entries);
    render();
    const queue = await nativeQuestions(latestThreads, project, rpcInEnvironment(env.environmentId, signal), evidenceThreads());
    if (!panelVisible() || signal?.aborted || generation !== version || load !== nativeLoad) return;
    const priorThreadErrors = new Map(nativeOutcomeErrors);
    retireNativeCompletions(queue, completionRevision, observation);
    sources.native = questionSource(
      queue.entries.filter((entry) => !completedNative.has(nativeKey(entry))),
      queue.errors,
    );
    if (project && !latestThreads.some((thread) => thread.pendingRuntimeRequest) &&
        completionThreads().size === 0) {
      // The shell has no pending summaries, but a newer projection can still
      // discover a request. Preserve per-thread evidence when settling a stale
      // global count, including failures that leave coverage uncertain.
      ++nativeCountVersion;
      const currentThreads = new Set(latestThreads.map((thread) => thread.id));
      state.questions = [...nativeEvidenceRows.entries()]
        .filter(([thread]) => currentThreads.has(thread))
        .flatMap(([, rows]) => rows)
        .filter((entry) => !completedNative.has(nativeKey(entry)));
      state.questionErrors = [...nativeOutcomeErrors.entries()]
        .filter(([thread]) => currentThreads.has(thread))
        .map(([, error]) => error);
      state.loadQuestions = null;
      navBar(scope()[0]);
    } else if (project && queue.threadResults?.length) {
      const observed = new Set(queue.threadResults.map((item) => item.threadId));
      const priorKnown = new Set(priorThreadErrors.values());
      const prefixes = latestThreads.filter((thread) => observed.has(thread.id)).map((thread) => thread.title + ": ");
      const unknown = (state.questionErrors || []).filter((error) => !priorKnown.has(error) &&
        !prefixes.some((prefix) => error.startsWith(prefix)) && !error.startsWith("Native T3 requests timed out after "));
      state.questions = [...state.questions.filter((entry) => !observed.has(entry.thread.id)), ...sources.native.entries];
      state.questionErrors = [...new Set([...unknown, ...nativeOutcomeErrors.values()])];
      navBar(scope()[0]);
    } else if (project && queue.errors.length) {
      state.questionErrors = [...new Set([...(state.questionErrors || []), ...queue.errors])];
      navBar(scope()[0]);
    }
    if (!project && target === content) {
      state.questions = sources.native.entries; state.questionErrors = sources.native.errors; state.loadQuestions = null;
      navBar("questions");
    }
    render();
  }

  async function loadIssues(signal = panel?.signal()) {
    if (!panelVisible() || signal?.aborted) return;
    const load = ++issueLoad, capabilityRevision = issueCapabilityRevision;
    if (!project && target === content) globalIssueRevision = nextIssueRevision(issueCache);
    const cache = issueCache, startedEvidence = nextIssueEvidence(cache);
    issueStartedEvidence = startedEvidence;
    if (!project && target === content) globalIssueEvidence = startedEvidence;
    sources.issues = loadingQuestions(sources.issues.entries);
    sources.coordinator = loadingQuestions(sources.coordinator.entries);
    verifiedIssueDetails = new Set();
    render();
    const currentProjects = state.projects.filter(item => !project || item.id === project);
    const queue = await decisionQuestions(currentProjects, issuesEnabled(), rpcInEnvironment(env.environmentId, signal));
    if (!panelVisible() || signal?.aborted || generation !== version || load !== issueLoad || capabilityRevision !== issueCapabilityRevision || cache !== issueCache) return;
    if (!project && target === content) globalIssueResults = queue.projectResults;
    retireIssueCompletions(cache, queue, new Set(currentProjects.map((item) => item.id)), startedEvidence);
    if (project) publishScopedIssueEvidence(cache, queue, startedEvidence);
    for (const url of resolvedIssues) if (!cache.completed?.has(url)) resolvedIssues.delete(url);
    sources.issues = questionSource(
      queue.entries.filter((entry) => !resolvedIssues.has(entry.url) && !issueCache.completed?.has(entry.url)),
      queue.errors,
    );
    await loadReports(load, signal, capabilityRevision);
  }

  function retryReports() {
    // A report may be missing from the issue list altogether after a list failure.
    if (!project && target === content && !sources.issues.errors.length) globalIssueRevision = nextIssueRevision(issueCache);
    return sources.issues.errors.length ? loadIssues() : loadReports(++issueLoad);
  }

  async function loadReports(load, signal = panel?.signal(), capabilityRevision = issueCapabilityRevision) {
    if (!panelVisible() || signal?.aborted) return;
    sources.coordinator = loadingQuestions(sources.coordinator.entries);
    verifiedIssueDetails = new Set();
    render();
    const cache = issueCache, detailEvidence = nextIssueEvidence(cache), listEvidence = issueStartedEvidence;
    const reports = await coordinatorQuestions(sources.issues, rpcInEnvironment(env.environmentId, signal));
    if (!panelVisible() || signal?.aborted || generation !== version || load !== issueLoad || capabilityRevision !== issueCapabilityRevision) return;
    verifiedIssueDetails = reports.verifiedIssueDetails;
    const stale = new Set(reports.stale.map(issueIdentity));
    if (project && cache === issueCache && stale.size &&
        (cache.acceptedEvidence?.get(project) ?? 0) <= listEvidence &&
        (cache.scopedIssueObservations?.get(project)?.evidence ?? 0) <= listEvidence) {
      cache.detailClosedAt ??= new Map();
      for (const key of stale) cache.detailClosedAt.set(key, { project, evidence: detailEvidence });
      if (cache.queue) cache.queue.entries = cache.queue.entries.filter((entry) =>
        !stale.has(issueIdentity(entry)) || Math.max(cache.acceptedEvidence?.get(entry.projectId) ?? 0,
          cache.scopedIssueObservations?.get(entry.projectId)?.evidence ?? 0) > detailEvidence);
      const observation = cache.scopedIssueObservations?.get(project);
      if (observation) {
        observation.rows = observation.rows.filter((entry) => !stale.has(issueIdentity(entry)));
        observation.evidence = detailEvidence;
      }
      if (cache.acceptedEvidence?.get(project) === listEvidence) {
        cache.projectEvidenceRows.set(project, (cache.projectEvidenceRows.get(project) || []).filter((entry) => !stale.has(issueIdentity(entry))));
        cache.acceptedEvidence.set(project, detailEvidence);
      }
      navBar(scope()[0]);
    }
    if (!project && cache === issueCache && issueCache.revision === globalIssueRevision) {
      for (const issue of reports.stale) {
        const id = issue.projectId;
        if (!id || (cache.acceptedEvidence?.get(id) ?? 0) > listEvidence ||
            (cache.scopedIssueObservations?.get(id)?.evidence ?? 0) > listEvidence) continue;
        cache.detailClosedAt ??= new Map();
        const key = issueIdentity(issue);
        cache.detailClosedAt.set(key, { project: id, evidence: detailEvidence });
        if (cache.queue) cache.queue.entries = cache.queue.entries.filter((entry) => issueIdentity(entry) !== key);
        const observation = cache.scopedIssueObservations?.get(id);
        if (observation) observation.rows = observation.rows.filter((entry) => issueIdentity(entry) !== key);
        if (cache.projectEvidenceRows?.has(id))
          cache.projectEvidenceRows.set(id, cache.projectEvidenceRows.get(id).filter((entry) => issueIdentity(entry) !== key));
      }
    }
    sources.issues = questionSource(
      sources.issues.entries.filter((entry) => !stale.has(issueIdentity(entry))),
      sources.issues.errors,
    );
    sources.coordinator = questionSource(
      reports.entries.filter((entry) => !resolvedIssues.has(entry.url)),
      reports.errors,
    );
    if (!project && target === content && issueCache.revision === globalIssueRevision) {
      // Keep each checkout association until project filtering is complete;
      // the global view and badge deduplicate only when presenting them.
      const entries = globalIssueResults
        ? globalIssueResults.flatMap((result) => result.entries).filter((entry) =>
            !stale.has(issueIdentity(entry)) && !resolvedIssues.has(entry.url) && !cache.completed?.has(entry.url))
        : [...sources.issues.entries];
      const queue = { entries, errors: sources.issues.errors };
      retainKnownIssues(issueCache, queue, globalIssueResults, globalIssueEvidence);
      retireIssueCompletions(issueCache, queue, new Set(selected.map((item) => item.id)), globalIssueEvidence);
      queue.entries = queue.entries.filter((entry) => !issueCache.completed?.has(entry.url));
      // Keep scope errors attached to their project so a later successful
      // project refresh can clear its own failure without hiding siblings.
      if (globalIssueResults) {
        issueCache.scopedIssueObservations ??= new Map();
        const ownedErrors = new Set(globalIssueResults.flatMap((result) => result.errors));
        queue.baseErrors = sources.issues.errors.filter((error) => !ownedErrors.has(error));
        for (const result of globalIssueResults) {
          if (!result.errors.length || globalIssueEvidence < (issueCache.acceptedEvidence?.get(result.project) ?? 0) ||
              globalIssueEvidence < (issueCache.scopedIssueObservations.get(result.project)?.evidence ?? 0)) continue;
          issueCache.scopedIssueObservations.set(result.project, { evidence: globalIssueEvidence,
            errors: result.errors, rows: queue.entries.filter((entry) => entry.projectId === result.project) });
        }
        queue.errors = [...queue.baseErrors, ...[...issueCache.scopedIssueObservations.values()].flatMap((item) => item.errors)];
      }
      issueCache.queue = queue;
      issueCache.checkedAt = Date.now();
      navBar("questions");
    }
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

function decisionTargetValid(snapshot, project, threadId) {
  if (!threadId || !Array.isArray(snapshot?.desk?.roles) || !Array.isArray(snapshot?.rawThreads) || !Array.isArray(snapshot?.rawProjects)) return false;
  const roles = snapshot.desk.roles.filter((r) => r.project === project && r.role?.toLowerCase() === "coordinator");
  const threads = snapshot.rawThreads.filter((thread) => thread.id === threadId);
  const projects = snapshot.rawProjects.filter((entry) => entry.id === project);
  return roles.length === 1 && roles[0].thread === threadId && threads.length === 1 &&
    threads[0].projectId === project && !threads[0].archivedAt && projects.length === 1 && !projects[0].archivedAt;
}

function activeProject(snapshot, project) {
  const matches = snapshot?.rawProjects?.filter((item) => item.id === project);
  return Array.isArray(matches) && matches.length === 1 && !matches[0].archivedAt;
}

function activeProjectThread(snapshot, project, threadId) {
  const matches = snapshot?.rawThreads?.filter((item) => item.id === threadId);
  return Boolean(threadId) && Array.isArray(matches) && matches.length === 1 &&
    !matches[0].archivedAt && matches[0].projectId === project;
}

const completeDecisionHistory = (detail) => detail.commentsCursor === null && Array.isArray(detail.comments) &&
  Number.isSafeInteger(detail.commentCount) && detail.commentCount >= 0 && detail.commentCount === detail.comments.length;

async function decisionCard(issue, heading, c, generation, onResolved, canRespond, bindCoordinator, canOpen) {
  const cache = issueCache;
  const environmentId = state.env.environmentId;
  const issueRpc = rpcInEnvironment(environmentId);
  const reservationApi = (operation, fields) => api("/desk/api/decision/" + operation, {
    ...fields, issue: issue.url, expectedEnvironmentId: environmentId,
  });
  const epoch = nextBoundaryRead;
  const [{ detail, field }, reservation] = await Promise.all([
    issueDecision(issue, issueRpc),
    reservationApi("read"),
  ]);
  if (generation !== version || epoch !== nextBoundaryRead || !canOpen()) return false;
  if (reservation.legacyUnassigned) {
    c.append(tag("p", "An older answer needs owner reconciliation before this decision can resume."));
    return true;
  }
  const contentHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([detail.title, detail.body])));
  const reviewedContent = "sha256:" + Array.from(new Uint8Array(contentHash), (b) => b.toString(16).padStart(2, "0")).join("");
  if (generation !== version || epoch !== nextBoundaryRead || !canOpen()) return false;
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
  const targets = state.desk.roles.filter(
    (r) =>
      r.project === issue.projectId &&
      r.role.toLowerCase() === "coordinator",
  );
  if (targets.length !== 1 || !targets[0].thread) {
    c.append(
      tag("p", "Bind a Coordinator in Projects to receive this answer."),
    );
    return true;
  }
  const target = targets[0];
  bindCoordinator(target.thread);
  if (detail.writable !== true) {
    c.append(tag("p", "This issue is read-only in the current project.", "meta"));
    return true;
  }
  const text = tag("textarea");
  text.placeholder = "Your answer";
  text.setAttribute("aria-label", "Your answer");
  const marker = "<!-- t3shepard-owner-answer -->";
  if (!completeDecisionHistory(detail)) {
    c.append(tag("p", "The full answer history is unavailable. Review this decision in GitHub before continuing.", "meta"));
    return true;
  }
  const previous = detail.comments.findLast(
    (m) =>
      detail.viewer &&
      m.author?.login === detail.viewer &&
      m.body.startsWith(marker + "\n"),
  );
  let markerObserved = Boolean(previous);
  const mismatchedReservation = typeof reservation.answer === "string" && reservation.content !== reviewedContent;
  if ((mismatchedReservation && (reservation.deliveryStarted || reservation.content == null)) ||
      (previous && (reservation.content !== reviewedContent || typeof reservation.answer !== "string")) ||
      ((reservation.deliveryStarted || reservation.markerSeen) && !previous)) {
    c.append(tag("p", "A prior answer cannot be safely matched to this decision. Reconcile its delivery before continuing.", "meta"));
    return true;
  }
  let recorded =
    previous?.body.slice(marker.length + 1) ??
    (mismatchedReservation ? undefined : reservation.answer) ??
    undefined;
  let ownClaimVersion = null, commentMayHaveSent = false;
  const choices = tag("div");
  for (const option of field.options)
    choices.append(
      action(option.label, () => {
        text.value = option.label;
      }),
    );
  const problem = tag("p");
  problem.setAttribute("role", "alert");
  const verification = tag("p", "Answer disabled until the original Coordinator and environment are verified. Your draft is preserved.", "meta");
  verification.dataset.decisionVerification = "true";
  verification.hidden = canRespond();
  const submit = action("Submit answer", async () => {
    problem.textContent = "";
    const epoch = nextBoundaryRead;
    try {
      await submitDecision(epoch);
    } catch (error) {
      if (canRespond() && epoch === nextBoundaryRead) problem.textContent = error.message;
    }
  });
  submit.dataset.decisionResponse = "true";
  submit.dataset.verificationBlocked = String(!canRespond());
  submit.disabled = !canRespond();
  function showRecorded() {
    choices.hidden = true;
    text.value = recorded;
    text.defaultValue = text.value;
    text.readOnly = true;
    submit.textContent = "Finish handoff";
  }
  if (recorded !== undefined) showRecorded();
  c.append(choices, text, submit, verification, problem);
  return true;

  async function submitDecision(epoch) {
    const requireAuthority = () => {
      if (!canRespond() || epoch !== nextBoundaryRead) throw new Error("Environment verification changed. Review the decision again before continuing.");
    };
    const verifyTarget = async () => {
      requireAuthority();
      const latest = await readDesk({ deferQuestions: true });
      requireAuthority();
      if (latest?.env?.environmentId !== environmentId || !decisionTargetValid(latest, issue.projectId, target.thread))
        throw new Error("The Coordinator thread is no longer active in this project. Refresh and review the decision again.");
    };
    requireAuthority();
    const answer = recorded ?? text.value.trim();
    if (!answer) throw new Error("Enter an answer.");
    const verifyReviewedContent = (fresh) => {
      if (fresh.detail.title !== detail.title || fresh.detail.body !== detail.body)
        throw new Error("This decision changed. Refresh Questions and review it again.");
      const current = fresh.detail;
      if (!completeDecisionHistory(current))
        throw new Error("The full answer history is unavailable. Review this decision in GitHub before continuing.");
      const completed = current.states?.find((s) => s.closeReason === "completed") ||
        current.states?.find((s) => s.category === "closed");
      if (current.writable !== true || !current.viewer || current.viewer !== detail.viewer || !current.viewerPermissions?.comment ||
          !current.viewerPermissions?.setState || !completed?.name)
        throw new Error("This issue requires current write access and a supported closing state.");
      const comments = (current.comments || []).filter((m) => m.author?.login === current.viewer && m.body?.startsWith(marker + "\n"));
      if (comments.some((m) => m.body.slice(marker.length + 1) !== answer))
        throw new Error("The GitHub answer differs from the saved decision. Review the issue before continuing.");
      if (markerObserved && !comments.length)
        throw new Error("The saved answer comment is not visible. Check the issue before continuing.");
      if (comments.length) markerObserved = true;
      return { completed, comment: comments.at(-1) };
    };
    const beforeClaim = await issueDecision(issue, issueRpc);
    requireAuthority();
    verifyReviewedContent(beforeClaim);
    await verifyTarget();
    const key = ref(issue);
    let lease, claim;
    try {
      claim = await reservationApi("claim", {
        answer,
        content: reviewedContent,
        markerObserved,
      });
      lease = claim.lease;
    } catch (error) {
      if (error.status !== 409) throw error;
      requireAuthority();
      const latest = await reservationApi("read");
      requireAuthority();
      if (typeof latest.answer !== "string") throw error;
      if (latest.content !== reviewedContent) throw new Error("A prior answer belongs to different decision content. Reconcile delivery before continuing.");
      recorded = latest.answer;
      showRecorded();
      if (recorded === answer) throw error;
      throw new Error("An answer is already recorded. Review it, then choose Finish handoff.");
    }
    try {
      requireAuthority();
      if (typeof lease !== "string" || !lease || typeof claim.priorStarted !== "boolean" || typeof claim.priorPending !== "boolean" || typeof claim.markerSeen !== "boolean" ||
          !Number.isSafeInteger(claim.previousVersion) || claim.previousVersion < 0 ||
          !Number.isSafeInteger(claim.claimVersion) || claim.claimVersion !== claim.previousVersion + 1)
        throw new Error("The decision claim could not be verified. Check the issue before continuing.");
      const ownUnsentRetry = ownClaimVersion !== null && claim.previousVersion === ownClaimVersion && !commentMayHaveSent;
      if (!markerObserved && (claim.markerSeen || ((claim.priorStarted || claim.priorPending) && !ownUnsentRetry)))
        throw new Error("A prior answer cannot be safely matched to this decision. Reconcile its delivery before continuing.");
      ownClaimVersion = claim.claimVersion;
      recorded = answer;
      showRecorded();
      const fresh = await issueDecision(issue, issueRpc);
      requireAuthority();
      // A changed question can release an unstarted claim only after a complete
      // fresh history proves this viewer has no answer marker to preserve.
      if (!markerObserved && (fresh.detail.title !== detail.title || fresh.detail.body !== detail.body) &&
          completeDecisionHistory(fresh.detail) && fresh.detail.viewer && fresh.detail.viewer === detail.viewer &&
          !fresh.detail.comments.some((m) => m.author?.login === detail.viewer && m.body?.startsWith(marker + "\n"))) {
        await reservationApi("clear-uncertainty", { lease, content: reviewedContent });
        requireAuthority();
      }
      verifyReviewedContent(fresh);
      if (markerObserved) { await reservationApi("observe", { lease, content: reviewedContent }); requireAuthority(); }
      await verifyTarget();
      await reservationApi("start", { lease, content: reviewedContent });
      requireAuthority();
      const afterStart = await issueDecision(issue, issueRpc);
      requireAuthority();
      const { comment } = verifyReviewedContent(afterStart);
      if (comment) { await reservationApi("observe", { lease, content: reviewedContent }); requireAuthority(); }
      await verifyTarget();
      if (!comment) {
        requireAuthority();
        await issueRpc("issues.comment", {
          ...key,
          body: marker + "\n" + answer,
        }, requireAuthority, () => { markerObserved = true; commentMayHaveSent = true; });
      }
      const afterComment = verifyReviewedContent(await issueDecision(issue, issueRpc));
      requireAuthority();
      if (!afterComment.comment)
        throw new Error("The saved answer comment is not visible. Check the issue before continuing.");
      await verifyTarget();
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
      requireAuthority();
      const receipt = await dispatch({
        type: "message.dispatch",
        commandId: "decision-" + id,
        messageId: "owner-" + id,
        threadId: target.thread,
        text: decisionMessage(answer, issue),
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      }, requireAuthority, environmentId);
      requireAuthority();
      if (confirmationSequence(receipt) === null)
        throw new Error("T3 did not confirm the answer: missing or invalid dispatch sequence. Check the thread in Workspace.");
      const { completed, comment: confirmedComment } = verifyReviewedContent(await issueDecision(issue, issueRpc));
      requireAuthority();
      if (!confirmedComment)
        throw new Error("The saved answer comment is not visible. Check the issue before continuing.");
      await verifyTarget();
      await issueRpc("issues.setState", { ...key, state: completed.name }, requireAuthority);
      requireAuthority();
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
      if (generation === version && state?.env.environmentId === environmentId && boundaryVerified && boundaryReads === 0 && epoch === nextBoundaryRead) await reservationApi("release", {
        lease,
      }).catch(() => {});
    }
  }
}

function approvalActivityRecipient(q) {
  const bindings = state?.desk.roles || [];
  const recipients = bindings.filter(registeredApprover);
  const targets = bindings.filter((binding) => binding.thread === q.thread.id);
  if (recipients.length !== 1 || targets.length !== 1 ||
      !isApprovalTarget(targets[0].role) || targets[0].project !== q.thread.projectId) return null;
  const [recipient] = recipients;
  if (recipient.thread === q.thread.id ||
      bindings.filter((binding) => binding.thread === recipient.thread).length !== 1 ||
      !activeProject(state, recipient.project) || !activeProject(state, q.thread.projectId) ||
      !activeProjectThread(state, recipient.project, recipient.thread)) return null;
  return recipient.thread;
}

function nativeQuestionCard(q, c, onAnswered, canRespond = () => true) {
  c.append(tag("small", projectName(q.thread.projectId) + " · " + address(q.thread), "meta"));
  const marker = tag("small", q.unverified ? "Request not verified" : "", "meta");
  marker.dataset.nativeVerification = "true";
  marker.hidden = !q.unverified;
  c.append(marker);
  if (q.approval) {
    c.append(tag("h2", "Native approval"));
    if (q.card?.title && q.card.title !== q.card.prompt) c.append(tag("p", q.card.title));
    if (q.card?.prompt) c.append(tag("pre", q.card.prompt));
    if (q.card?.appName) c.append(tag("p", q.card.appName));
    if (q.card?.reason) c.append(tag("p", q.card.reason));
    if (q.card?.fullAccessOverride === "ask_rule")
      c.append(tag("p", "An ask rule requires approval for this action."));
    if (q.card?.fullAccessOverride === "provider_check")
      c.append(tag("p", "The provider requires approval for this action."));
    if (q.unverified || q.nativeOnly) {
      // The desk cannot confirm an actionable response capability.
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
    const environmentId = state.env.environmentId;
    const decide = (decision, label) =>
      action(label, async () => {
        problem.textContent = "";
        done.textContent = "";
        if (!canRespond()) { problem.textContent = "Request is being verified."; return; }
        const epoch = nextBoundaryRead;
        try {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(q.approvalSnapshot));
          if (!canRespond() || epoch !== nextBoundaryRead) return;
          const reviewedCard = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
          const result = await api("/desk/api/approval", {
            threadId: q.thread.id,
            requestId: q.id,
            expectedEnvironmentId: environmentId,
            expectedProjectId: q.thread.projectId,
            reviewedCard,
            decision,
          });
          if (!canRespond() || epoch !== nextBoundaryRead) return;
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
          if (canRespond() && epoch === nextBoundaryRead) problem.textContent = error.message;
        }
      });
    const controls = q.decisions.map((decision) => {
      const option = q.card.options?.find(choice => choice.decision === decision);
      const label = option?.label || (decision === "accept" ? "Approve this request" : "Deny this request");
      const button = decide(decision, label);
      button.dataset.nativeResponse = "true";
      return option?.warning ? row(button, tag("small", option.warning)) : button;
    });
    const activityStatus = tag("p", "", "meta");
    activityStatus.setAttribute("role", "status");
    const sendActivity = action("Send to Approvals", async () => {
      const recipient = approvalActivityRecipient(q), epoch = nextBoundaryRead;
      const current = () => canRespond() && epoch === nextBoundaryRead && approvalActivityRecipient(q) === recipient;
      if (!recipient || !current()) return;
      activityStatus.textContent = "";
      try {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(q.approvalSnapshot));
        if (!current()) return;
        const reviewedCard = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        const result = await api("/desk/api/approval/activity", {
          expectedEnvironmentId: environmentId, projectId: q.thread.projectId, threadId: q.thread.id,
          requestId: q.id, approverThreadId: recipient, reviewedCard,
        });
        if (current()) activityStatus.textContent = confirmationSequence(result) === null
          ? "Delivery is unconfirmed. Check the Approvals thread."
          : "T3 recorded the handoff. Provider delivery is unverified.";
      } catch (error) {
        if (current()) activityStatus.textContent = error.message;
      }
    });
    sendActivity.dataset.approvalActivity = "true";
    c.append(
      row(...controls, sendActivity),
      activityStatus,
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
    box.dataset.fieldSignature = JSON.stringify(field);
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
      custom.defaultValue = custom.value;
      box.append(custom);
    }
    fields.push({ field, choices, custom });
    form.append(box);
  }
  const problem = tag("p");
  problem.setAttribute("role", "alert");
  const submit = action("Submit answer", async () => {
      if (!canRespond()) { problem.textContent = "Request is being verified."; return; }
      const epoch = nextBoundaryRead;
      const requireAuthority = () => {
        if (!canRespond() || epoch !== nextBoundaryRead) throw new Error("Request verification changed. Review it again before responding.");
      };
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
        await respondToQuestion(q.thread.id, q.id, answers, requireAuthority, state.env.environmentId);
        requireAuthority();
      } catch (error) {
        if (canRespond() && epoch === nextBoundaryRead) problem.textContent = error.message;
        return;
      }
      feedback("Answer submitted");
      await onAnswered();
    });
  submit.dataset.nativeResponse = "true";
  form.append(submit, problem);
  form.onsubmit = (e) => e.preventDefault();
  c.append(threadLink);
}
function globalProjectLinks() {
  return [link("Memory — all projects", h("memory")), link("Questions audit", h("questions-audit")), link("Decisions", h("decisions")), link("All threads", h("inbox"))];
}

// Preserve accordion choices while live shell snapshots redraw the page.
const dashboardOpen = new Map();
try {
  const stored = JSON.parse(globalThis.localStorage?.getItem("t3shepherd.dashboardOpen") || "{}");
  for (const [key, value] of Object.entries(stored)) if (typeof value === "boolean") dashboardOpen.set(key, value);
} catch { /* Storage can be unavailable or contain invalid data. */ }
let hostTimer, resumeStatusPolling;
function accordion(key, title, open = false) {
  const d = tag("details", "", "dashboard-section");
  d.dataset.dashboardKey = key;
  d.open = dashboardOpen.has(key) ? dashboardOpen.get(key) : open;
  d.append(tag("summary", title));
  d.addEventListener("toggle", () => {
    dashboardOpen.set(key, d.open);
    try { globalThis.localStorage?.setItem("t3shepherd.dashboardOpen", JSON.stringify(Object.fromEntries(dashboardOpen))); } catch { /* Optional persistence. */ }
  });
  return d;
}
function modelDescription(thread) {
  const m = thread?.modelSelection || {};
  const option = Array.isArray(m.options) ? m.options.find((o) => o.id === "effort" || o.id === "reasoningEffort")?.value : m.options?.effort;
  return [...new Set([m.provider, m.providerInstanceId, thread?.providerInstanceId, m.model, m.modelId, thread?.model, m.reasoningEffort, m.effort, option]
    .filter((x) => typeof x === "string" && x))].join(" · ") || "Model details unavailable";
}
function bytes(value) {
  if (!Number.isFinite(value)) return "unavailable";
  if (value < 1024) return value + " B";
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let n = value / 1024, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(1) + " " + units[i];
}
function historyCard(label, samples, key) {
  const card = tag("article", "", "metric-card");
  card.append(tag("h3", label));
  const points = (samples || []).filter((s) => Number.isFinite(s.time) && Number.isFinite(s[key]));
  if (!points.length) {
    card.append(tag("p", "Collecting samples…", "muted"));
    return card;
  }
  const ns = "http://www.w3.org/2000/svg";
  const chart = document.createElementNS(ns, "svg");
  chart.setAttribute("viewBox", "0 0 300 100");
  chart.setAttribute("role", "img");
  chart.setAttribute("aria-label", label + ", last 30 minutes. Latest " + points.at(-1)[key].toFixed(1) + " percent.");
  const line = document.createElementNS(ns, "polyline");
  const now = Date.now(), start = now - 30 * 60 * 1000;
  line.setAttribute("points", points.map((s) => Math.max(0, Math.min(300, (s.time - start) / (now - start) * 300)) + "," + (100 - Math.max(0, Math.min(100, s[key])))).join(" "));
  line.setAttribute("fill", "none");
  line.setAttribute("stroke", "currentColor");
  line.setAttribute("stroke-width", "2");
  chart.append(line);
  card.append(chart, tag("p", points.at(-1)[key].toFixed(1) + "% · sampled " + new Date(points.at(-1).time).toLocaleTimeString() + " · last 30 min (history since desk start)", "meta"));
  return card;
}
function workspaceUsageLabel(usage) {
  if (!usage) return "Project size unavailable.";
  if (usage.pending) return "Calculating workspace disk use…";
  return Number.isFinite(usage.bytes) ? bytes(usage.bytes) + " allocated · sampled " + new Date(usage.checkedAt).toLocaleTimeString() : "Project size unavailable.";
}
function startStatusPolling(generation, view, update = () => {}) {
  if (generation !== version || scope()[0] !== view) return;
  resumeStatusPolling = () => startStatusPolling(generation, view, update);
  let statusSequence = 0;
  clearInterval(hostTimer);
  hostTimer = null;
  if (!pageActive || document.visibilityState === "hidden") return;
  hostTimer = setInterval(async () => {
    const request = ++statusSequence;
    const boundaryAtStart = nextBoundaryRead;
    try {
      const next = await api("/desk/api/status");
      if (generation !== version || request !== statusSequence || boundaryAtStart !== nextBoundaryRead || scope()[0] !== view) return;
      if (typeof next.environmentId !== "string" || !next.environmentId.trim() || next.environmentId !== state.env.environmentId) {
        shellDirty = true;
        shellBoundaryCheckNeeded = true;
        ++nextBoundaryRead;
        invalidateNativeQuestions();
        if (view === "projects") scheduleShellRefresh(); else retryBoundary().catch(() => {});
        return;
      }
      if (!boundaryVerified || roleBindings(next.roles) === null || roleBindings(next.roles) !== roleBindings(state.desk.roles)) {
        shellDirty = true;
        shellBoundaryCheckNeeded = true;
        ++nextBoundaryRead;
        invalidateNativeQuestions();
        if (view === "projects") scheduleShellRefresh(); else retryBoundary().catch(() => {});
        return;
      }
      update(next);
    } catch (error) {
      if (generation === version && request === statusSequence && boundaryAtStart === nextBoundaryRead && scope()[0] === view) {
        shellDirty = true;
        shellBoundaryCheckNeeded = true;
        ++nextBoundaryRead;
        invalidateNativeQuestions();
        if (view === "projects") scheduleShellRefresh(); else retryBoundary().catch(() => {});
      }
      // Keep the last telemetry sample visible while authority is revalidated.
    }
  }, 15000);
  hostTimer?.unref?.();
}
function providerUsageReads(render) {
  return [["opencode-go-usage", render.go], ["codex-credit-balance", render.codex], ["gemini-status", render.gemini], ["antigravity-quota", render.antigravity]];
}

function createRoiRefresh(panel, environmentId) {
  const generation = version;
  const visible = () => compactHostVisible() && !panel.hidden && generation === version;
  let authority;
  const view = mountRoiPanel(panel, selectedRoiDays, days => {
    if (generation !== version || days === selectedRoiDays) return;
    selectedRoiDays = days;
    view.loading();
    poll.cancel();
    poll.request();
  });
  const poll = createHostRefresh({
    visible,
    read(signal) {
      authority = ++deskReadOrder;
      return api("/desk/api/roi?days=" + selectedRoiDays, undefined, signal);
    },
    publish(report) {
      if (authority < verifiedDeskRead) return poll.request();
      if (report?.environmentId === environmentId) return view.publish(report, selectedRoiDays);
      view.unavailable();
      if (typeof report?.environmentId === "string" && report.environmentId) verifyPanelEnvironment();
    },
    failed(error) {
      if (authority < verifiedDeskRead) return poll.request();
      view.unavailable();
      handleDeskAccessLoss(error);
    },
  });
  return {
    stop: poll.stop,
    visibilityChanged() {
      if (!visible()) view.loading();
      poll.visibilityChanged();
    },
  };
}

function createProviderUsageRefresh(visible, environmentId, path, publish) {
  const balance = path === "codex-credit-balance";
  const antigravity = path === "antigravity-quota";
  let authority, expiry, checkingAntigravity = false;
  const poll = createHostRefresh({
    visible,
    refreshDelay: () => checkingAntigravity ? 3_000 : undefined,
    read(signal) {
      authority = ++deskReadOrder;
      if (antigravity) checkingAntigravity = true;
      if (balance || antigravity) publish();
      return api("/desk/api/" + path, undefined, signal);
    },
    publish(result) {
      if (authority < verifiedDeskRead) {
        poll.request();
        return;
      }
      if (result?.environmentId !== environmentId) {
        verifyPanelEnvironment();
        return;
      }
      checkingAntigravity = antigravity && (result.usage?.state === "checking" || result.usage?.refreshing === true);
      publish(result.usage);
      clearTimeout(expiry);
      if (balance && ["balance", "unlimited"].includes(result.usage?.state)) {
        const remaining = Date.parse(result.usage.validUntil) - Date.now();
        const expire = () => publish({ state: "stale", observedAt: result.usage.observedAt });
        if (remaining > 0) {
          expiry = setTimeout(expire, remaining);
          expiry?.unref?.();
        } else {
          expire();
        }
      }
    },
    failed(error) {
      if (authority < verifiedDeskRead) {
        poll.request();
        return;
      }
      if (handleDeskAccessLoss(error)) return;
      if (antigravity) {
        checkingAntigravity = false;
        return publish({ state: "unavailable" });
      }
      clearTimeout(expiry);
      publish(balance ? { state: "error" } : path === "gemini-status" ? { failed: true } :
        { unavailable: "Could not refresh OpenCode Go usage." });
    },
  });
  return {
    ...poll,
    stop() {
      clearTimeout(expiry);
      poll.stop();
    },
  };
}

function legacyProjectPanels(usageNodes) {
  const host = state.desk.host;
  const hostPanel = accordion("host", "Host", true);
  const hostGrid = tag("div", "", "host-grid"), monitorSlot = tag("div");
  function updateHost(host) {
    const diskCard = tag("article", "", "metric-card");
    diskCard.append(tag("h3", "Disk"), tag("p", host.disk ? bytes(host.disk.free) + " available of " + bytes(host.disk.total) + " on / · sampled " + new Date(host.disk.sampledAt).toLocaleTimeString() : "Unavailable", "meta"));
    const tempCard = tag("article", "", "metric-card");
    tempCard.append(tag("h3", "Temperature"), tag("p", host.temperature ? host.temperature.celsius.toFixed(1) + " °C · " + host.temperature.sensor + " · sampled " + new Date(host.temperature.sampledAt).toLocaleTimeString() : "Unavailable", "meta"));
    hostGrid.replaceChildren(historyCard("CPU", host.history, "cpu"), historyCard("Memory", host.history, "memory"), diskCard, tempCard);
    monitorSlot.replaceChildren(hostMonitorBlock(host.monitor, monotonicNow(), Date.now()));
  }
  updateHost(host);
  hostPanel.append(tag("p", host.name), hostGrid, monitorSlot);
  content.append(hostPanel);
  const generation = version;
  startStatusPolling(generation, "projects", (next) => {
    updateHost(next.host);
    for (const [dir, nodes] of usageNodes)
      for (const node of nodes) node.textContent = workspaceUsageLabel(next.workspaceUsage?.[dir]);
  });
  const providers = accordion("providers", "Providers", true);
  providers.id = "providers-panel";
  const render = providerRenderer(providers);
  const environmentId = state.env.environmentId;
  rpc("server.getConfig", {}).then(config => {
    if (generation === version) render.config(config?.environment?.environmentId === environmentId ? config : null);
  }).catch(() => { if (generation === version) render.config(null); });
  content.append(providers);
  const visible = () => pageActive && document.visibilityState !== "hidden" &&
    generation === version && content.contains(providers) && providers.open;
  for (const [path, publish] of providerUsageReads(render)) {
    const poll = createProviderUsageRefresh(visible, environmentId, path, publish);
    legacyUsageRefresh.push(poll);
    providers.addEventListener("toggle", poll.visibilityChanged);
    poll.visibilityChanged();
  }
}

function codexBalanceText(result) {
  if (!result) return "Checking…";
  const observed = Date.parse(result.observedAt);
  const checked = Number.isFinite(observed) ? " · observed " + new Date(observed).toLocaleString() : "";
  if (result.state === "stale" || (["balance", "unlimited"].includes(result.state) &&
      !(Date.parse(result.validUntil) > Date.now()))) return "Stale · refresh needed" + checked;
  if (result.state === "balance") return result.balance + " credits" + checked;
  if (result.state === "unlimited") return "Unlimited" + checked;
  if (result.state === "absent") return "Not reported by Codex" + checked;
  if (result.state === "not-configured") return "Unavailable · account read not configured";
  if (result.state === "scope-unverified") return "Unavailable · provider scope could not be verified";
  if (result.state === "unavailable-account") return "Unavailable · no supported ChatGPT account";
  return "Unavailable · account read failed";
}

// Codex instances that T3 reports as the same signed-in account (same continuation group, sign-in
// type, account email and workspace, all present) share one account's usage, so the Codex card shows
// it once. Two entries merge only when the card would show the same thing for both: either one has
// no usage snapshot at all, or their snapshots are identical apart from the check time, and then the
// most recently checked one is kept. Any other difference (figures, reset credits, an unavailable
// reason or message, an empty successful read beside a failed one) keeps both rows, as do entries
// without that account evidence and all other providers.
// This groups the Providers card only; which instances the model picker offers is T3 configuration.
const reportedUsage = provider => JSON.stringify({ ...provider.usageLimits, checkedAt: undefined });
const checkedTime = provider => { const time = Date.parse(provider.usageLimits?.checkedAt); return Number.isFinite(time) ? time : -Infinity; };
const nonEmptyText = value => typeof value === "string" && value.length > 0;
function singleAccountProviders(providers) {
  const builtin = entry => entry.instanceId === entry.driver;
  const rows = [], accounts = new Map();
  for (const provider of providers) {
    const auth = provider.auth || {};
    const proven = provider.driver === "codex" && provider.enabled !== false && auth.status === "authenticated" &&
      [provider.continuation?.groupKey, auth.type, auth.email, auth.workspaceId].every(nonEmptyText);
    if (!proven) { rows.push([provider]); continue; }
    const key = JSON.stringify([provider.continuation.groupKey, auth.type, auth.email, auth.workspaceId]);
    if (!accounts.has(key)) accounts.set(key, []);
    const kept = accounts.get(key);
    const match = kept.find(row => !row[0].usageLimits || !provider.usageLimits || reportedUsage(row[0]) === reportedUsage(provider));
    if (!match) {
      const row = [provider];
      kept.push(row);
      rows.push(row);
    } else if ((provider.usageLimits && !match[0].usageLimits) ||
        (Boolean(provider.usageLimits) === Boolean(match[0].usageLimits) && (checkedTime(provider) > checkedTime(match[0]) ||
          (checkedTime(provider) === checkedTime(match[0]) && builtin(provider) && !builtin(match[0]))))) {
      match[0] = provider;
    }
  }
  return rows.map(row => row[0]);
}

const tokenCount = value => Number(value).toLocaleString();
function geminiUsageLine(label, usage) {
  return label + ": " + tokenCount(usage.total) + " tokens · " + tokenCount(usage.requests) + " requests (" +
    tokenCount(usage.input) + " in, " + tokenCount(usage.cached) + " cached, " + tokenCount(usage.output) + " out, " +
    tokenCount(usage.thoughts) + " thinking)";
}
function geminiStatusLines(status) {
  if (!status) return [tag("p", "Loading Gemini status…", "muted")];
  if (status.failed) return [tag("p", "Could not refresh Gemini status.", "muted")];
  const lines = [], key = status.key || {}, cli = status.cli || {};
  const checked = Number.isFinite(Date.parse(key.checkedAt)) ? " · checked " + new Date(key.checkedAt).toLocaleTimeString() : "";
  const keyText = {
    working: "API key: working" + (key.serviceTier ? " · " + key.serviceTier + " tier" : ""),
    "out-of-credit": "API key: out of prepaid credit (Google returned 402). Add credit in AI Studio.",
    "rate-limited": "API key: rate limited right now (Google returned 429).",
    rejected: "API key: rejected by Google. Check the key.",
    unreachable: "API key: could not reach Google.",
    error: "API key: check failed.",
    "scope-unverified": "API key: the desk could not read the configured key file.",
  }[key.state];
  lines.push(keyText ? tag("p", keyText + checked, key.state === "working" ? "" : "muted")
    : tag("p", "API key check not configured on this desk.", "muted"));
  if (cli.state === "recorded") {
    if (cli.partial) lines.push(tag("p", "Partial: some session logs were skipped or cut short, so these are minimums.", "muted"));
    if (!cli.all.requests) lines.push(tag("p", cli.partial ? "No requests found in the logs that were read." : "No Gemini CLI requests recorded yet.", "muted"));
    else {
      lines.push(tag("p", geminiUsageLine("Gemini CLI · Last 24 hours", cli.day)));
      lines.push(tag("p", geminiUsageLine("Gemini CLI · Last 7 days", cli.week)));
      for (const model of cli.models || [])
        lines.push(tag("p", model.model + ": " + tokenCount(model.total) + " tokens · " + tokenCount(model.requests) + " requests (7 days)", "meta"));
      if (cli.lastActivityAt) lines.push(tag("p", "Last request " + new Date(cli.lastActivityAt).toLocaleString(), "meta"));
    }
  } else if (cli.state === "not-configured") {
    lines.push(tag("p", "Gemini CLI usage not configured on this desk.", "muted"));
  } else {
    lines.push(tag("p", "Gemini CLI usage unavailable: the desk could not read the configured CLI home.", "muted"));
  }
  lines.push(external("Open Google AI Studio", "https://aistudio.google.com/"));
  return lines;
}

function providerRenderer(target) {
  const providerGrid = tag("div", "", "provider-grid");
  const providerBoxes = new Map();
  let antigravity;
  for (const name of ["Claude", "Codex", "OpenCode Go", "Gemini"]) {
    const box = tag("article", "", "card");
    box.append(tag("h3", name), tag("p", "Loading provider usage…", "muted"));
    providerBoxes.set(name, box);
    providerGrid.append(box);
  }
  target.append(providerGrid);
  let config, goUsage, codexBalance, geminiStatus;
  function render(name, box) {
    const children = [tag("h3", name)];
    if (name === "Gemini") {
      const instances = (config?.providers || []).filter(provider => provider.driver === "antigravity" && provider.enabled !== false);
      let hasQuota = false;
      const cliQuota = antigravity?.quota?.state === "reported";
      const cliCredits = antigravity?.aiCredits?.state === "reported";
      const cliChecking = antigravity?.state === "checking" || antigravity?.refreshing === true;
      if (antigravity && antigravity.state !== "not-configured") {
        if (cliQuota) {
          for (const [kind, label] of [["weekly", "Gemini weekly"], ["5h", "Gemini five-hour"]]) {
            const window = antigravity.quota.windows.find(window => window.window === kind);
            if (!window) continue;
            const left = Number((100 * window.remainingFraction).toFixed(2));
            const used = Number((100 - left).toFixed(2));
            children.push(tag("p", label + ": " + used + "% used · " + left + "% left" +
              (window.resetsAt ? " · resets " + new Date(window.resetsAt).toLocaleString() : " · reset time unavailable")));
          }
        } else if (!cliChecking) {
          children.push(tag("p", "Antigravity CLI Gemini quota unavailable.", "muted"));
        }
        if (cliCredits) {
          children.push(tag("p", "Antigravity AI credits: " + antigravity.aiCredits.balance.toLocaleString()));
        } else if (!cliChecking) {
          children.push(tag("p", "Antigravity AI credit balance unavailable.", "muted"));
        }
      }
      if (cliChecking) children.push(tag("p", "Checking Antigravity quota…", "muted"));
      children.push(...geminiStatusLines(geminiStatus));
      const checks = [cliQuota ? antigravity.quota.checkedAt : undefined,
        cliCredits ? antigravity.aiCredits.checkedAt : undefined].map(value => Date.parse(value)).filter(Number.isFinite);
      if (checks.length)
        children.push(tag("p", "Antigravity checked " + new Date(Math.min(...checks)).toLocaleString(), "meta"));
      for (const provider of instances) {
        const usage = provider.usageLimits;
        const checked = Date.parse(usage?.checkedAt);
        const windows = (usage?.windows || []).filter(window => /^gemini-/.test(window.id) &&
          Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100);
        if (usage?.unavailable || !Number.isFinite(checked) || !windows.length) continue;
        hasQuota = true;
        const name = provider.displayName || provider.instanceId;
        const label = instances.length > 1 ? name + " (instance: " + provider.instanceId + ")" : name;
        children.push(tag("p", "T3 Antigravity quota · " + label, "meta"));
        for (const window of windows) {
          children.push(tag("p", window.label + ": " + window.usedPercent + "% used" +
            (window.resetsAt ? " · resets " + window.resetsAt : "")));
        }
        children.push(tag("p", "Last checked " + new Date(checked).toLocaleString(), "meta"));
      }
      const keySignIn = provider => provider.auth?.status === "authenticated" && provider.auth.type === "gemini-api-key" &&
        provider.usageLimits?.unavailable?.reason === "unsupported";
      if (!hasQuota && !cliQuota && !cliChecking && instances.some(keySignIn))
        children.push(tag("p", "T3 Antigravity is signed in with a Gemini API key; T3 reports no quota for that sign-in.", "meta"));
      else if (!hasQuota && !cliQuota && !cliChecking) children.push(tag("p", "T3 Antigravity reports no Gemini quota.", "muted"));
      box.replaceChildren(...children);
      return;
    }
    if (name === "OpenCode Go" && goUsage?.windows) {
      for (const [kind, label] of [["rolling", "Rolling 5-hour"], ["weekly", "Weekly"], ["monthly", "Monthly"]]) {
        const window = goUsage.windows[kind];
        children.push(tag("p", window ? label + ": " + window.usedPercent + "% used · " +
          Number(window.remainingPercent.toFixed(2)) + "% left" + (window.resetsAt
            ? " · resets " + new Date(window.resetsAt).toLocaleString()
            : " · reset time unavailable") : label + " usage unavailable.", window ? "" : "muted"));
      }
      children.push(tag("p", "Checked " + new Date(goUsage.checkedAt).toLocaleString(), "meta"));
    }
    if (name === "Codex") {
      const balance = codexBalanceText(codexBalance);
      children.push(tag("p", "Codex credit balance: " + balance, "meta"));
    }
    const matches = (config?.providers || []).filter((p) => {
      const id = [p.instanceId, p.driver, p.displayName].filter(Boolean).join(" ").toLowerCase();
      const goWindow = (p.usageLimits?.windows || []).some((window) => /(?:^|[^a-z])go(?:$|[^a-z])/i.test([window.id, window.label, ...(window.modelIds || []), ...(window.providerIds || [])].join(" ")));
      return name === "Claude" ? /claude/.test(id) : name === "Codex" ? /codex/.test(id) : /opencode.*go|go.*opencode/.test(id) || (/opencode/.test(id) && goWindow);
    });
    const accounts = name === "Codex" ? singleAccountProviders(matches) : matches;
    for (const provider of accounts) {
      const usage = provider.usageLimits;
      if (name !== "Codex" || accounts.length > 1 || (provider.displayName || provider.instanceId) !== name)
        children.push(tag("strong", provider.displayName || provider.instanceId));
      if (!usage) { children.push(tag("p", "Reset credits and usage windows unavailable.", "muted")); continue; }
      children.push(tag("p", "Checked " + usage.checkedAt + (usage.unavailable ? " · " + (usage.unavailable.message || usage.unavailable.reason) : ""), "meta"));
      children.push(tag("p", usage.resetCredits ? usage.resetCredits.availableCount + " reset credits" : "Reset credits not reported.", "meta"));
      if (usage.zeroSpendCap) children.push(tag("p", "Monthly spend cap: $0"));
      const genericOpenCode = name === "OpenCode Go" && !/opencode.*go|go.*opencode/i.test([provider.instanceId, provider.driver, provider.displayName].filter(Boolean).join(" "));
      const windows = (usage.windows || []).filter((window) => !genericOpenCode || /(?:^|[^a-z])go(?:$|[^a-z])/i.test([window.id, window.label, ...(window.modelIds || []), ...(window.providerIds || [])].join(" ")));
      for (const window of windows) {
        const scope = [window.modelIds?.length ? "models: " + window.modelIds.join(", ") : "", window.providerIds?.length ? "providers: " + window.providerIds.join(", ") : ""].filter(Boolean).join(" · ");
        children.push(tag("p", window.label + ": " + window.usedPercent + "% used" + (window.resetsAt ? " · resets " + window.resetsAt : "") + (scope ? " · " + scope : " · scope not specified")));
      }
      if (!windows.some((window) => window.windowDurationMins === 60))
        children.push(tag("p", "Hourly usage not reported.", "meta"));
      for (const [kind, label] of [["weekly", "Weekly"], ["monthly", "Monthly"]])
        if (!windows.some((window) => window.kind === kind)) children.push(tag("p", label + " usage not reported.", "meta"));
    }
    if (name === "OpenCode Go" && goUsage?.unavailable)
      children.push(tag("p", goUsage.unavailable, "muted"));
    else if (!matches.length && !(name === "OpenCode Go" && goUsage?.windows))
      children.push(tag("p", "Credits and usage limits unavailable.", "muted"));
    box.replaceChildren(...children);
  }
  return {
    antigravity(next) {
      if (next === undefined && antigravity) return;
      antigravity = next ?? { state: "checking" };
      render("Gemini", providerBoxes.get("Gemini"));
    },
    config(next) {
      config = next;
      for (const [name, box] of providerBoxes) render(name, box);
    },
    codex(next) {
      if (next !== undefined) codexBalance = next;
      render("Codex", providerBoxes.get("Codex"));
    },
    gemini(next) {
      geminiStatus = next;
      render("Gemini", providerBoxes.get("Gemini"));
    },
    go(next) {
      goUsage = next;
      render("OpenCode Go", providerBoxes.get("OpenCode Go"));
    },
  };
}

function projects(selected, target = content) {
  const embedded = target !== content;
  const generation = version, environmentId = state.env.environmentId;
  const usageNodes = new Map();
  if (!embedded) legacyProjectPanels(usageNodes);
  const group = accordion("projects", "Projects", true);
  if (embedded && selected) group.open = true;
  if (!selected || embedded) group.append(row(...globalProjectLinks()));
  else group.append(link("All projects", h("projects")));
  target.append(group);
  // Agent names: the explicit re-projection lives with Projects, where the lane identity is shown.
  const identityStatus = tag("p", "", "meta");
  const showIdentityStatus = () => {
    identityStatus.textContent = state.desk.identitiesCheckedAt
      ? "Agent names checked " + state.desk.identitiesCheckedAt.replace("T", " ").slice(0, 19) + " UTC" +
        (state.desk.identitiesError ? " · " + state.desk.identitiesError : "")
      : state.desk.identitiesError || "Agent names have not been checked yet.";
  };
  showIdentityStatus();
  const namesButton = action("Refresh agent names", async () => {
    // One read at a time; it uses the same boundary ticket and generation fences as a shell refresh.
    if (generation !== version || state?.env.environmentId !== environmentId || !target.contains(namesButton)) return;
    agentNamesRead?.abort();
    const read = agentNamesRead = new AbortController();
    const ticket = beginBoundaryRead(read.signal);
    let next;
    try {
      next = await readDesk({ refreshProviders: true, deferQuestions: true, signal: read.signal });
      if (!currentBoundaryRead(ticket)) return;
      if (next && next.env.environmentId === environmentId && shellEditorBusy(namesButton)) {
        feedback("Agent names refresh paused while you have unsent edits.");
        return;
      }
      await refresh(next, false, ticket);
    } catch (error) {
      if (!currentBoundaryRead(ticket) || handleDeskAccessLoss(error)) return;
      throw error;
    } finally {
      endBoundaryRead(ticket, next);
      if (agentNamesRead === read) agentNamesRead = null;
    }
  });
  group.append(row(identityStatus, namesButton));
  const projectStatus = tag("div");
  group.append(projectStatus);
  const orphanNodes = new Map(), orphanRows = tag("div");
  const orphan = tag("article", "", "card"), orphanCount = tag("p", "", "meta");
  orphan.append(tag("h2", "Project not in this desk's project list (archived or removed)"), orphanCount, orphanRows);
  const emptyProjects = tag("p", "No active T3 projects.");
  projectStatus.append(orphan, emptyProjects);
  function updateProjectStatus(projects) {
    const ids = new Set(projects.map(p => p.id));
    const unbound = !selected || embedded ? state.threads.filter(t => !ids.has(t.projectId)) : [];
    orphan.hidden = !unbound.length;
    orphanCount.textContent = unbound.length + " threads";
    reconcileItems(orphanRows, orphanNodes, unbound, t => t.id, (t, existing) => {
      if (!existing) existing = link(t.title, h("workspace", t.id));
      if (existing.textContent !== t.title) existing.textContent = t.title;
      return existing;
    });
    emptyProjects.hidden = Boolean(projects.length);
  }
  const records = new Map();
  const visible = () => !embedded || (group.open && !target.hidden && compactHostVisible() && generation === version);
  function mountProject(p) {
    let ts = state.threads.filter((t) => t.projectId === p.id);
    const project = accordion("project:" + p.id, p.title, p.id === selected);
    if (embedded && p.id === selected) project.open = true;
    group.append(project);
    if (!embedded) project.append(row(link("View project questions", h("questions", p.id)), link("Project details", h("projects", p.id))));
    const agents = accordion(p.id + ":agents", "Agents", true);
    const disk = accordion(p.id + ":disk", "Disk", true);
    const questions = accordion(p.id + ":questions", "Questions", true);
    const projectMemory = accordion(p.id + ":memory", "Memory", true);
    const backlog = accordion(p.id + ":backlog", "Backlog", true);
    project.append(agents, disk, questions, projectMemory, backlog);
    const usage = tag("p", workspaceUsageLabel(p.workspaceUsage), "muted");
    const diskPath = tag("p"), diskFree = tag("p", "", "meta");
    disk.append(diskPath, diskFree, usage);
    let usageRoot;
    function updateDisk() {
      const root = p.workspaceRoot;
      if (usageRoot !== root) {
        const prior = usageNodes.get(usageRoot);
        prior?.delete(usage);
        if (prior?.size === 0) usageNodes.delete(usageRoot);
        if (root) {
          if (!usageNodes.has(root)) usageNodes.set(root, new Set());
          usageNodes.get(root).add(usage);
        }
        usageRoot = root;
      }
      diskPath.textContent = root || "Workspace path unavailable.";
      diskFree.textContent = p.workspaceDisk
        ? bytes(p.workspaceDisk.free) + " available of " + bytes(p.workspaceDisk.total) + " on workspace filesystem · sampled " +
          new Date(p.workspaceDisk.sampledAt).toLocaleTimeString()
        : "Filesystem space unavailable.";
      usage.textContent = workspaceUsageLabel(p.workspaceUsage);
    }
    updateDisk();
    let loaded = false, controller, questionControls, loading;
    const projectVisible = () => visible() && project.open && target.contains(project);
    function suspend({ keepMemorySearch = false } = {}) {
      controller?.abort();
      controller = null;
      if (!keepMemorySearch) projectSearch.cancel();
    }
    function loadProject() {
      if (!projectVisible()) { suspend(); return; }
      if (controller) return loading;
      controller = new AbortController();
      const { signal } = controller;
      const firstLoad = !loaded;
      loaded = true;
      const questionsLoad = firstLoad
        ? questionView(p.id, generation, questions, embedded ? {
          visible: projectVisible, signal: () => controller?.signal,
          register: controls => { questionControls = controls; },
        } : undefined)
        : questionControls?.reload(state.threads, signal);
      return loading = Promise.all([questionsLoad, loadWork(signal)]).catch(error => {
        if (!signal.aborted && projectVisible()) feedback(error.message);
      });
    }
    project.addEventListener("toggle", loadProject);
    const projectAliases = () => [...new Set([p.title, p.workspaceRoot?.split(/[\\/]/).filter(Boolean).at(-1),
      p.repositoryIdentity?.name].filter(value => typeof value === "string" && value.trim()))];
    let aliases = projectAliases();
    const projectSearch = memorySearch(projectMemory, () => aliases,
      () => projectVisible() && projectMemory.open && pageActive && document.visibilityState !== "hidden");
    projectMemory.addEventListener("toggle", () => {
      if (!projectMemory.open) projectSearch.cancel();
    });
    const threadSummary = tag("p", "", "meta");
    agents.append(threadSummary, row(link("Inbox — all threads", h("inbox"))));
    const roleRows = tag("div");
    agents.append(roleRows);
    const roleNodes = new Map();
    function renderRoleRows() {
      const active = document.activeElement;
      const hadFocus = active && roleRows.contains(active);
      const projectThreads = state.threads.filter(thread => thread.projectId === p.id);
      const occurrences = new Map();
      reconcileItems(roleRows, roleNodes, state.desk.roles.filter(r => r.project === p.id), r => {
        const identity = JSON.stringify([r.role.toLowerCase(), r.thread, registeredApprover(r)]);
        const occurrence = (occurrences.get(identity) ?? 0) + 1;
        occurrences.set(identity, occurrence);
        return JSON.stringify([identity, occurrence]);
      }, (r, existing) => {
        const thread = projectThreads.find(thread => thread.id === r.thread);
        const roleName = registeredApprover(r) ? (r.role.toLowerCase() === "vp" ? "VP · Approvals · all projects" : "Approvals · all projects") : r.role;
        const title = thread?.title || "Previous thread";
        const model = modelDescription(thread);
        if (existing) {
          for (const [index, text] of [roleName, title, model].entries())
            if (existing.children[index].textContent !== text) existing.children[index].textContent = text;
          return existing;
        }
        return row(
          tag("strong", roleName),
          link(title, h("workspace", r.thread)),
          tag("small", model, "meta"),
          ...(selected && r.role.toLowerCase() === "vp" ? globalProjectLinks() : []),
          ...(registeredApprover(r) ? [action("Revoke Approvals", async () => {
            const environmentId = state.env.environmentId, epoch = nextBoundaryRead;
            const current = () => generation === version && state?.env.environmentId === environmentId &&
              epoch === nextBoundaryRead && boundaryVerified && boundaryReads === 0 && target.contains(roleRows) &&
              state.desk.roles.some(binding => registeredApprover(binding) && binding.project === r.project && binding.thread === r.thread);
            if (!current()) return;
            try {
              await api("/desk/api/role/revoke-approvals", { expectedEnvironmentId: environmentId, project: r.project, thread: r.thread });
              if (current()) await refresh();
            } catch (error) {
              if (current()) throw error;
            }
          })] : []),
        );
      });
      if (hadFocus && !roleRows.contains(active)) agents.querySelector("summary")?.focus?.();
    }
    renderRoleRows();
    roleRenderers.add(renderRoleRows);
    let refreshAssignment;
    if (ts.length || embedded) {
      const role = input("Role, e.g. Coordinator");
      const select = tag("select");
      const assignmentEnvironment = state.env.environmentId;
      select.setAttribute("aria-label", "Role thread");
      function updateOptions() {
        const current = select.value;
        const signature = JSON.stringify(ts.map(t => [t.id, t.title]));
        if (select.dataset.options === signature) return;
        const initial = select.dataset.options === undefined;
        select.dataset.options = signature;
        const placeholder = Object.assign(tag("option", "Choose a thread"), { value: "" });
        select.replaceChildren(placeholder, ...ts.map(t => Object.assign(tag("option", t.title), { value: t.id })));
        select.value = ts.some(t => t.id === current) ? current : initial && !embedded ? ts[0]?.id ?? "" : "";
      }
      updateOptions();
      select.dataset.initialValue = select.value;
      const canAssign = () => projectVisible() && generation === version && state?.env.environmentId === assignmentEnvironment &&
        boundaryVerified && boundaryReads === 0 && agents.contains(assign) && activeProject(state, p.id) &&
        Boolean(select.value) && activeProjectThread(state, p.id, select.value);
      const assignRole = async (roleName, approvalAuthority) => {
        if (!canAssign()) return;
        const epoch = nextBoundaryRead;
        try {
          await api("/desk/api/role", { project: p.id, role: roleName, thread: select.value, expectedEnvironmentId: assignmentEnvironment, ...(approvalAuthority ? { approvalAuthority } : {}) });
          if (canAssign() && epoch === nextBoundaryRead) await refresh();
        } catch (error) {
          if (canAssign() && epoch === nextBoundaryRead) throw error;
        }
      };
      const assign = action("Assign role", () => assignRole(role.value.trim()));
      const register = action("Register Approvals for all projects", () => assignRole(approvalsRole, true));
      const updateAssign = () => {
        const blocked = !canAssign();
        for (const button of [assign, register]) {
          button.dataset.verificationBlocked = String(blocked);
          button.disabled = blocked || button.dataset.actionPending === "true";
        }
      };
      agents.append(
        row(
          role,
          select,
          assign,
          register,
        ),
      );
      updateAssign();
      select.addEventListener("change", updateAssign);
      const assignmentValidator = { invalidate: updateAssign, revalidate: updateAssign };
      questionRevalidators.add(assignmentValidator);
      refreshAssignment = () => { updateOptions(); updateAssign(); };
      refreshAssignment.dispose = () => questionRevalidators.delete(assignmentValidator);
    }
    const setup = tag("div");
    agents.append(setup);
    function roleSetupInputs() {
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
      return { missing, modelSelection: p.defaultModelSelection || ts[0]?.modelSelection };
    }
    const coordinatorMode = tag("select");
    coordinatorMode.append(
      Object.assign(tag("option", "Full access"), { value: "full-access" }),
      Object.assign(tag("option", "Supervised"), { value: "approval-required" }),
    );
    coordinatorMode.value = coordinatorMode.dataset.initialValue = "full-access";
    const coordinatorPermissions = tag("label", "New Coordinator permissions ");
    coordinatorPermissions.append(coordinatorMode);
    const setupRenderedGeneration = generation, setupRenderedEnvironment = state.env.environmentId;
    const setupButton = action("Set up missing team roles", async () => {
      if (setupRenderedGeneration !== version || state?.env.environmentId !== setupRenderedEnvironment || !target.contains(setupButton) || !activeProject(state, p.id)) return;
      const { missing, modelSelection } = roleSetupInputs();
      if (!missing.length || !modelSelection) return;
      const newCoordinatorMode = coordinatorMode.value === "full-access" ? "full-access" : "approval-required";
      const setupGeneration = version, environmentId = state.env.environmentId, epoch = nextBoundaryRead, lifecycle = pageLifecycleEpoch;
      const requireSetup = () => {
        if (setupGeneration !== version || state?.env.environmentId !== environmentId || epoch !== nextBoundaryRead || !boundaryVerified || boundaryReads !== 0 || !target.contains(setupButton) || !activeProject(state, p.id))
          throw new Error("Environment or team setup changed. Review the project and try again.");
      };
      try {
        for (const role of missing) {
          requireSetup();
          if (state.desk.roles.some((r) => r.project === p.id && r.role.toLowerCase() === role.toLowerCase())) continue;
          const seed = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(p.id + "/" + role),
          );
          requireSetup();
          const id =
            "team-" +
            Array.from(new Uint8Array(seed).slice(0, 16), (x) =>
              x.toString(16).padStart(2, "0"),
            ).join("");
          const prior = state.rawThreads.filter((t) => t.id === id);
          if (prior.length && !activeProjectThread(state, p.id, id)) throw new Error("The existing team thread is ambiguous or inactive.");
          if (!prior.length)
            await dispatch({
              type: "thread.create",
              commandId: "create-" + id,
              createdBy: "user",
              creationSource: "web",
              threadId: id,
              projectId: p.id,
              title: role,
              modelSelection,
              runtimeMode: role === "Coordinator" ? newCoordinatorMode : "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            }, requireSetup, environmentId);
          requireSetup();
          await api("/desk/api/role", { project: p.id, role, thread: id, ifVacant: true, expectedEnvironmentId: environmentId });
          requireSetup();
        }
        await refresh();
      } catch (error) {
        if (setupGeneration === version && state?.env.environmentId === environmentId && epoch === nextBoundaryRead) throw error;
        if (setupGeneration === version && state?.env.environmentId === environmentId && lifecycle === pageLifecycleEpoch && target.contains(setupButton))
          feedback("Team setup paused for verification. Some threads may exist without a role; review and retry.");
      }
    });
    const setupHint = tag("small", "Choose a default project model in T3 to set up the team.");
    function renderRoleSetup() {
      const { missing, modelSelection } = roleSetupInputs();
      coordinatorPermissions.hidden = !missing.includes("Coordinator");
      const control = !missing.length ? null : modelSelection ? setupButton : setupHint;
      if (!control) {
        if (setup.children.length) setup.replaceChildren();
      } else if (!setup.contains(control)) {
        if (control === setupButton) setup.replaceChildren(coordinatorPermissions, setupButton);
        else setup.replaceChildren(setupHint);
      }
    }
    renderRoleSetup();
    roleRenderers.add(renderRoleSetup);
    const threadRows = tag("div"), threadNodes = new Map();
    agents.append(threadRows);
    function renderThreads() {
      threadSummary.textContent = ts.length + " threads · " + ts.filter(t => t.activeRunId).length + " running";
      reconcileItems(threadRows, threadNodes, ts, t => t.id, (t, existing) => {
        if (!existing) {
          existing = tag("div");
          existing.append(row(link(t.title, h("workspace", t.id)), tag("small", t.status, "meta"), laneLink(t)), laneLine(t), tag("div"));
          existing.threadWorkRows = new Map();
        }
        const [heading, lane, work] = existing.children;
        const [workspaceLink, status] = heading.children;
        if (workspaceLink.textContent !== t.title) workspaceLink.textContent = t.title;
        if (status.textContent !== t.status) status.textContent = t.status;
        // Rebuild only when the identity text changed, so focus and selection survive snapshots.
        const nextLane = laneLine(t);
        if (lane.outerHTML !== nextLane.outerHTML) lane.replaceWith(nextLane);
        const linked = [...(t.issues || []), ...(t.pullRequests || [])].flatMap(item => {
          const url = item.url || item.pullRequest?.url;
          return url ? [{ url, label: item.displayKey || item.title || url }] : [];
        });
        const occurrences = new Map();
        reconcileItems(work, existing.threadWorkRows, linked, ({ url }) => {
          const occurrence = (occurrences.get(url) ?? 0) + 1;
          occurrences.set(url, occurrence);
          return JSON.stringify([url, occurrence]);
        }, ({ url, label }, current) => {
          if (!current) return row(external(label, url));
          if (current.children[0].textContent !== label) current.children[0].textContent = label;
          return current;
        });
        return existing;
      });
    }
    renderThreads();
    const counts = tag("p", state.env.capabilities.issues ? "Loading issue totals…" : "Open and closed issue totals unavailable.", "meta");
    const work = tag("section");
    const lists = tag("div");
    lists.setAttribute("aria-live", "polite");
    backlog.append(counts, work);
    work.append(lists);
    const repositoryKnowledge = external("Repository knowledge", "https://github.com/");
    const githubIssues = external("Open GitHub Issues", "https://github.com/");
    backlog.append(repositoryKnowledge);
    work.append(githubIssues);
    function updateRepositoryLinks() {
      const repo = p.repositoryIdentity;
      const available = repo?.provider === "github" && Boolean(repo.owner && repo.name);
      repositoryKnowledge.hidden = !available;
      githubIssues.hidden = !available || Boolean(state.env.capabilities.issues);
      if (available) {
        const url = "https://github.com/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.name);
        repositoryKnowledge.href = url + "#readme";
        githubIssues.href = url + "/issues";
      } else {
        repositoryKnowledge.removeAttribute("href");
        githubIssues.removeAttribute("href");
      }
    }
    updateRepositoryLinks();
    const workStatus = tag("p", "", "meta"), workGroups = new Map();
    lists.append(workStatus);
    function renderWork(groups, refreshing) {
      workStatus.textContent = refreshing ? (groups.length ? "Refreshing issues and pull requests…" : "Loading issues and pull requests…") : "";
      reconcileItems(lists, workGroups, groups, group => group.title, (group, node) => {
        if (!node) {
          node = tag("section");
          node.append(tag("h3", group.title), tag("p", "", "muted"), tag("div"));
          node.workRows = new Map();
        }
        const [, summary, items] = node.children;
        summary.textContent = group.errors.length
          ? [group.entries.length ? "List may be stale. Showing available results." : "", ...group.errors].filter(Boolean).join(" ")
          : group.entries.length ? "" : "None open.";
        const occurrences = new Map();
        const rowKey = i => {
          const identity = issueIdentity(i);
          const key = JSON.stringify([issueSourceKey(i), identity === i ? anonymousIssueSignature(i) : identity]);
          const occurrence = (occurrences.get(key) ?? 0) + 1;
          occurrences.set(key, occurrence);
          return JSON.stringify([key, occurrence]);
        };
        reconcileItems(items, node.workRows, group.entries, rowKey, (i, existing) => {
          const title = (i.displayKey || "#" + i.number) + " " + i.title;
          const labels = (Array.isArray(i.labels) ? i.labels : []).map(label => typeof label === "string" ? label : label.name)
            .filter(label => /^p[0-9]\b/i.test(label || "")).join(", ");
          const status = [typeof i.state === "string" ? i.state : i.state?.name || i.state?.category,
            i.reviewDecision, i.checksState, i.assignees?.map(a => a.login).join(", ")].filter(Boolean).join(" · ");
          if (!existing) return row(external(title, i.url), tag("small", labels, "meta"), tag("small", status, "meta"));
          for (const [index, value] of [title, labels, status].entries())
            if (existing.children[index].textContent !== value) existing.children[index].textContent = value;
          return existing;
        });
        return node;
      });
    }
    let workLoad = 0;
    let lastIssuesAvailable = Boolean(state.env.capabilities.issues);
    function loadWork(signal) {
      const load = ++workLoad, capabilityRevision = issueCapabilityRevision;
      const current = () => !signal?.aborted && generation === version && projectVisible() &&
        load === workLoad && capabilityRevision === issueCapabilityRevision;
      const issuesAvailable = Boolean(state.env.capabilities.issues);
      if (lastIssuesAvailable !== issuesAvailable) {
        lastIssuesAvailable = issuesAvailable;
        counts.textContent = issuesAvailable ? "Loading issue totals…" : "Open and closed issue totals unavailable.";
      }
      const readWork = rpcInEnvironment(environmentId, signal);
      if (issuesAvailable) {
        Promise.all([projectIssueTotal(p.id, "open", readWork), projectIssueTotal(p.id, "closed", readWork)]).then(([open, closed]) => {
          if (current()) counts.textContent = open + " open · " + closed + " closed";
        }).catch(() => { if (current()) counts.textContent = "Open and closed issue totals unavailable."; });
      }
      const previous = (projectWorkCache.get(p.id) || []).filter((group) => issuesAvailable || group.title !== "Issues");
      renderWork(previous, true);
      return projectWork(p.id, issuesAvailable, readWork).then((groups) => {
        if (!current()) return;
        const next = groups.map((group) => {
          if (!group.errors.length) return group;
          const cached = previous.find((entry) => entry.title === group.title);
          return { ...group, entries: mergePartialIssues(group.entries, cached?.entries || []) };
        });
        projectWorkCache.set(p.id, next);
        renderWork(next, false);
      });
    }
    loadProject();
    return {
      project, suspend,
      update(next) {
        p = next;
        ts = state.threads.filter(t => t.projectId === p.id);
        const summary = project.querySelector("summary");
        if (summary.textContent !== p.title) summary.textContent = p.title;
        updateDisk();
        updateRepositoryLinks();
        const nextAliases = projectAliases();
        if (JSON.stringify(aliases) !== JSON.stringify(nextAliases)) {
          aliases = nextAliases;
          projectSearch.cancel();
          projectSearch.results.replaceChildren();
        }
        renderThreads();
        renderRoleRows();
        renderRoleSetup();
        refreshAssignment?.();
      },
      async reload(signal) {
        if (!projectVisible() || signal.aborted) return;
        if (!controller) return loadProject();
        await loading;
        if (!projectVisible() || signal.aborted || !controller) return;
        const combined = AbortSignal.any([signal, controller.signal]);
        return loading = Promise.all([loadWork(combined), questionControls?.reload(state.threads, combined)]);
      },
      dispose() {
        suspend();
        questionControls?.dispose();
        usageNodes.get(usageRoot)?.delete(usage);
        refreshAssignment?.dispose();
        roleRenderers.delete(renderRoleRows);
        roleRenderers.delete(renderRoleSetup);
        project.remove();
      },
    };
  }
  function reconcileProjects(projects) {
    updateProjectStatus(projects);
    const active = projects.filter(p => embedded || !selected || p.id === selected);
    const ids = new Set(active.map(p => p.id));
    for (const [id, item] of records) if (!ids.has(id)) {
      item.dispose();
      records.delete(id);
      projectWorkCache.delete(id);
      projectQuestionCache.delete(id);
    }
    for (const p of active) {
      if (records.has(p.id)) records.get(p.id).update(p);
      else records.set(p.id, mountProject(p));
    }
    placeOrderedItems(group, [...ids].map(id => records.get(id).project));
  }
  reconcileProjects(state.projects);
  function suspend(options) { for (const item of records.values()) item.suspend(options); }
  let projectsOpen = group.open;
  if (embedded) group.addEventListener("toggle", () => {
    if (group.open === projectsOpen) return;
    projectsOpen = group.open;
    if (!projectsOpen) suspend();
    stripRefresh.get("projects")?.visibilityChanged();
    syncEmbeddedShell();
  });
  return {
    expanded: () => group.open,
    suspend,
    reconcile() {
      reconcileProjects(state.projects);
    },
    async reload(signal) {
      if (!visible() || signal.aborted) return;
      await Promise.all([...records.values()].map(item => item.reload(signal)));
    },
  };
}
function reconcileItems(container, nodes, items, keyFor, update) {
  const active = new Set(), ordered = [];
  for (const item of items) {
    const key = keyFor(item);
    if (active.has(key)) continue;
    active.add(key);
    const current = nodes.get(key);
    const next = update(item, current);
    if (!current) nodes.set(key, next);
    ordered.push(next);
  }
  for (const [key, node] of nodes) if (!active.has(key)) {
    node.remove();
    nodes.delete(key);
  }
  placeOrderedItems(container, ordered);
}

function placeOrderedItems(container, ordered) {
  // Use the focused row as a pivot so neither it nor its controls detach.
  // The other rows can move around it even without state-preserving moveBefore.
  const focus = document.activeElement;
  const pivot = focus ? ordered.findIndex(node => node.parentNode === container && node.contains(focus)) : -1;
  let anchor = null;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const node = ordered[i];
    if (i !== pivot && (node.parentNode !== container || node.nextSibling !== anchor)) {
      if (node.parentNode === container && typeof container.moveBefore === "function")
        container.moveBefore(node, anchor);
      else container.insertBefore(node, anchor);
    }
    anchor = node;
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

const workspacePendingDocuments = new WeakMap();
const workspacePendingMonitors = new WeakMap();
const workspaceReconcilers = new WeakMap();
// Frames whose committed document cannot be read (sandboxed/opaque or cross-origin): terminal until a new request.
const workspaceUnreadable = new WeakSet();
function rememberWorkspaceDocument(frame) {
  try { workspacePendingDocuments.set(frame, frame.contentWindow.document); }
  catch { workspacePendingDocuments.delete(frame); }
}

function workspace(id, hideDesk = true) {
  let frame = workspacePanel.querySelector("iframe");
  const requested = id ? workspaceThreadPath(state.env.environmentId, id) : null;
  const route = workspaceRoute(
    requested,
    frame && liveWorkspacePath(frame),
    frame?.getAttribute("src"),
  );
  if (!frame) {
    frame = tag("iframe");
    frame.title = "T3 Code workspace";
    const ownsWorkspace = () => workspacePanel.querySelector("iframe") === frame;
    const observedNavigations = new WeakSet();
    // Navigation state decides whether a later route must load a new document; nothing about it is shown any more.
    const syncNavigation = (committed = false) => {
      if (!ownsWorkspace()) return;
      if (committed) { delete frame.dataset.pendingPath; delete frame.dataset.unknownNavigation; workspaceUnreadable.delete(frame); }
      else workspaceReconcilers.get(frame)?.(); // a document that committed before load is current now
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
          workspaceReconcilers.get(frame)?.();
          monitorPending();
        });
        navigation.addEventListener("currententrychange", () => syncNavigation(false));
      } catch {
        // A cross-origin or unavailable document cannot supply navigation events.
      }
    };
    frame.addEventListener("load", () => {
      performance.mark("workspace-loaded");
      if (!ownsWorkspace()) return;
      syncNavigation(true);
      if (!liveWorkspacePath(frame)) return;
      // Same-document T3 navigation does not fire the iframe's load event.
      observeNavigation();
    });
    // A navigation commits its document before load. If the committed document is the requested
    // destination it is simply current; any other commit makes the destination unknown. Either way the
    // new document needs navigation tracking now, not at load.
    let reconciling = false;
    const reconcileCommit = () => {
      if (reconciling || workspaceUnreadable.has(frame) || !ownsWorkspace() || !(frame.dataset.pendingPath || frame.dataset.unknownNavigation)) return false;
      reconciling = true;
      try {
        let unchanged = false, readable = true;
        try { unchanged = workspacePendingDocuments.has(frame) && workspacePendingDocuments.get(frame) === frame.contentWindow.document; }
        catch { readable = false; }
        if (unchanged) return false;
        delete frame.dataset.unknownNavigation;
        if (!readable) {
          // A committed document we cannot read (sandbox, opaque origin) cannot be tracked or verified.
          // Its destination is unknown and nothing reconciles again until a new request.
          delete frame.dataset.pendingPath;
          frame.dataset.unknownNavigation = "true";
          workspacePendingDocuments.delete(frame);
          workspaceUnreadable.add(frame);
        } else {
          const committed = liveWorkspacePath(frame);
          if (committed && committed === frame.dataset.pendingPath) delete frame.dataset.pendingPath;
          else { delete frame.dataset.pendingPath; frame.dataset.unknownNavigation = "true"; }
          rememberWorkspaceDocument(frame);
          observeNavigation();
        }
        return true;
      } finally { reconciling = false; }
    };
    workspaceReconcilers.set(frame, reconcileCommit);
    const verifyPendingDocument = () => !reconcileCommit();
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
    workspacePanel.append(frame);
    workspaceUnreadable.delete(frame);
    frame.dataset.pendingPath = route.path;
    rememberWorkspaceDocument(frame);
    frame.src = route.path;
    performance.mark("workspace-mounted");
    monitorPending();
  } else if (route.load || (requested && (frame.dataset.unknownNavigation ||
      (frame.dataset.pendingPath && frame.dataset.pendingPath !== route.path)))) {
    delete frame.dataset.unknownNavigation;
    workspaceUnreadable.delete(frame);
    frame.dataset.pendingPath = route.path;
    rememberWorkspaceDocument(frame);
    frame.src = route.path;
    workspacePendingMonitors.get(frame)?.();
  }
  workspaceReconcilers.get(frame)?.(); // a document that committed before load is current now
  content.hidden = hideDesk;
  workspacePanel.hidden = false;
}
const memory = (op, body = {}, signal) => api("/desk/api/memory/" + op, body, signal);
let unattributedSessions;

function memorySearch(container, projectAliases = null, visible = () => true) {
  const generation = version;
  let flight;
  const search = input("Search historical sessions"),
    results = tag("section");
  container.append(row(search, action("Search", run)), results);
  search.onkeydown = (e) => {
    if (e.key === "Enter") run().catch((err) => feedback(err.message));
  };
  function cancel() {
    flight?.abort();
    flight = null;
  }
  async function run() {
    if (!visible()) return;
    cancel();
    const { signal } = flight = new AbortController();
    const body = { query: search.value, limit: 20 };
    const aliases = projectAliases?.();
    const current = () => !signal.aborted && generation === version && visible() && aliases === projectAliases?.();
    let responses;
    try {
      responses = aliases
        ? await Promise.all(aliases.map((project) => memory("search", { ...body, project }, signal)))
        : [await memory("search", body, signal)];
    } catch (error) {
      if (!current()) return;
      const failure = tag("p", "Memory search failed: " + error.message);
      failure.setAttribute("role", "alert");
      results.replaceChildren(failure, link("Memory — all projects", h("memory")));
      return;
    }
    if (!current()) return;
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
    if (!current()) return;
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
  return { results, cancel };
}

// Read-only, standalone and cross-project, like Memory: user-input questions with project, time and recorded answer from
// every thread T3 lists, archived ones included. Threads bound to VP or Coordinator (now or in the past) or holding a
// pending request are always read; the other threads follow newest-activity first up to a cap, and the page counts what
// it did not read. A question answered in an ordinary Worker/Reviewer/Writer thread therefore stays in the audit. No
// response controls.
// One audit read at a time: starting one (a reload, a refresh, a route change) aborts the previous run's RPC sockets, so
// the number of simultaneous projection calls stays at the pool size however often the view is re-rendered.
async function questionsAuditView(generation) {
  auditRun?.abort();
  const run = auditRun = new AbortController();
  const targetState = state, env = targetState.env;
  const isRole = (r) => ["vp", "coordinator"].includes(String(r.role).toLowerCase());
  const activeIds = targetState.desk.roles.filter(isRole).map((r) => r.thread);
  const pastRows = (targetState.desk.roleHistory || []).filter(isRole);
  // Archived threads that still hold a pending request are priority too (the desk's own thread list hides them).
  const pendingIds = (targetState.rawThreads || targetState.threads).filter((t) => t.pendingRuntimeRequest).map((t) => t.id);
  const selection = selectAuditThreads(targetState.rawThreads || targetState.threads, [...activeIds, ...pendingIds, ...pastRows.map((r) => r.thread)]);
  const { threads } = selection;
  const archived = threads.filter((t) => t.archivedAt).length;
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const note = tag("p", "Read-only. Native user-input questions (asked in a thread, with the answer T3 recorded), newest first, with project and time. "
    + "Read: threads bound to VP or Coordinator now, threads from the " + plural(pastRows.length, "replaced binding") + " the desk remembers (newest 500), threads with a pending request, and then the " + AUDIT_OTHER_THREAD_CAP
    + " most recently active other threads, archived ones included. "
    + "Not read: older threads beyond that limit" + (selection.notRead ? " (" + plural(selection.notRead, "thread") + " this time)" : "") + ", bound or past-bound threads T3 no longer lists"
    + (selection.missing ? " (" + plural(selection.missing, "thread") + " not found)" : "") + ", owner-decision GitHub issues and coordinator reports. This is not a complete record of every question ever asked.", "meta");
  const status = tag("p", "Reading " + plural(threads.length, "thread") + "…", "meta");
  const list = tag("div");
  const reload = action("Reload audit", () => { refresh(); });
  content.append(note, status, list, row(reload));
  const isCurrent = () => generation === version && state === targetState && !run.signal.aborted;
  const audit = await readQuestionAudit(threads, rpcInEnvironment(env.environmentId, run.signal), {
    isCurrent, onProgress: (done, total) => { if (isCurrent()) status.textContent = "Reading threads… " + done + " of " + total; },
  });
  if (!isCurrent()) return;
  status.textContent = plural(audit.rows.length, "question") + " from " + audit.threadsRead + " of " + plural(threads.length, "thread") + " read"
    + " (" + archived + " archived, " + selection.others + " ordinary threads beyond the bound and pending ones)"
    + (audit.errors.length ? " · " + plural(audit.errors.length, "thread") + " could not be read" : "")
    + (selection.notRead ? " · " + plural(selection.notRead, "older thread") + " not read (limit)" : "") + (selection.missing ? " · " + selection.missing + " not found in T3" : "");
  const shown = audit.rows.slice(0, 200);
  const when = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString() : "time unknown");
  list.replaceChildren(
    ...audit.errors.map((message) => tag("p", message, "muted")),
    ...shown.map((entry) => {
      const item = tag("article", "", "metric-card");
      item.dataset.auditStatus = entry.status;
      item.append(
        tag("h3", ((targetState.rawProjects || targetState.projects).find((p) => p.id === entry.projectId)?.title || "Project") + " · " + (entry.thread.title || entry.thread.id) + (entry.thread.archivedAt ? " (archived thread)" : "")),
        tag("p", "Asked " + when(entry.createdAt) + " · " + (entry.status === "pending" ? "Pending, not answered" : entry.status === "answered" ? "Answered" + (entry.answeredAt ? " " + when(entry.answeredAt) : "") : "Closed without a recorded answer"), "meta"),
        ...(entry.questions.length ? entry.questions.map((q) => tag("p", q.question || q.id)) : [tag("p", "Question text unavailable.", "muted")]),
        ...(entry.status === "answered" ? [tag("pre", entry.answer ?? "Answered; the answer text is not in this projection.")] : []),
        laneLink(entry.thread),
      );
      return item;
    }),
    ...(audit.rows.length > shown.length ? [tag("p", "Showing the newest " + shown.length + " of " + audit.rows.length + ".", "muted")] : []),
  );
}

// Read-only, standalone, like Memory: the decision records committed in the git repository of each project the owner has
// opted in (#76). The server reads them from git's committed tree; this view only shows what it is sent. Projects that
// are not opted in appear by name only. There is no control here that writes a record, commits one, or opts a project in.
async function decisionsView(generation) {
  decisionsRun?.abort();
  const run = decisionsRun = new AbortController();
  const targetState = state;
  const note = tag("p", "Read-only. Decision records committed to a project's own git repository under docs/decisions, for the projects you have opted in. "
    + "Only committed records are shown (HEAD of the project's checkout): records that exist only on disk are not. Projects that are not opted in are not read.", "meta");
  const status = tag("p", "Reading decision records…", "meta");
  const list = tag("div");
  content.append(note, status, list, row(action("Reload decisions", () => { refresh(); })));
  const data = await api("/desk/api/decisions", undefined, run.signal);
  if (generation !== version || state !== targetState || run.signal.aborted) return;
  const when = (date) => date || "date unknown";
  const optedIn = data.projects.filter((p) => p.optedIn);
  status.textContent = optedIn.length + " of " + data.projects.length + " projects opted in"
    + (data.optInError ? " · the opt-in file could not be used, so no project is opted in: " + data.optInError : "");
  const sections = data.projects.map((project) => {
    const section = tag("section");
    section.dataset.decisionsProject = project.id;
    section.append(tag("h2", project.title));
    if (!project.optedIn) {
      section.append(tag("p", "Not opted in. Its decision records, if any, are not read.", "muted"));
      return section;
    }
    const messages = {
      "no-decisions": "Opted in, but there is no committed docs/decisions folder in the checkout.",
      "no-commits": "Opted in, but the repository has no commits yet.",
      "not-a-repository": "Opted in, but the project's folder is not the top of a git repository, so nothing was read.",
      unreadable: "Opted in, but the repository could not be read.",
    };
    if (project.status !== "ok") {
      section.append(tag("p", messages[project.status] || messages.unreadable, "muted"));
      return section;
    }
    section.append(tag("p", project.records.length + " committed record" + (project.records.length === 1 ? "" : "s")
      + " · read at commit " + project.commit
      + (project.truncated ? " · only the newest " + project.records.length + " are shown" : "")
      + (project.skipped ? " · " + project.skipped + " file" + (project.skipped === 1 ? "" : "s") + " skipped (not a regular, correctly named, small record)" : ""), "meta"));
    for (const record of project.records) {
      const item = tag("article", "", "metric-card");
      item.dataset.decisionState = record.state;
      item.append(
        tag("h3", record.title),
        tag("p", when(record.date) + " · " + record.state + " · " + record.file, "meta"),
        // Whole and as written: line breaks, blank lines and indentation survive (textContent, pre-wrap in CSS).
        // The exact bounded text of the record, in its original order: escaped (textContent) and pre-wrapped by CSS, never
        // parsed, re-flowed or clipped.
        tag("pre", record.raw, "decision-raw"),
      );
      section.append(item);
    }
    return section;
  });
  list.replaceChildren(
    ...sections,
    ...(data.unknownOptIns.length ? [tag("p", "Opted in but not found among this environment's projects: " + data.unknownOptIns.join(", "), "muted")] : []),
  );
}

async function memoryView(id, generation) {
  const { results } = memorySearch(content);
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
let stopShell, shellTimer, shellPause, shellRefreshButton, shellRead;
let shellGeneration = 0, shellDirty = false, shellBoundaryCheckNeeded = false;
let pendingDirectGeneration = 0;
let directBootstrap, deferredBootstrap = false;

function isShellView(view) {
  return view === "inbox" || view === "projects" || view === "questions";
}

function shellEditorBusy(ignoreButton = null) {
  const active = document.activeElement;
  // A shell redraw also rebuilds embedded Projects, including collapsed editors.
  return [content, projectPanel].some(root => root && (
    (root.contains(active) && active?.matches("input, textarea, select")) ||
    [...root.querySelectorAll("button:disabled")].some((button) => button !== ignoreButton && button.dataset.actionPending === "true") ||
    [...root.querySelectorAll("input, textarea, select")].some((field) =>
      ["checkbox", "radio"].includes(field.type)
        ? field.checked !== field.defaultChecked
        : field.value !== (field.dataset.initialValue ?? field.defaultValue),
    )
  ));
}

function stopShellUpdates() {
  stopShell?.();
  stopShell = null;
  clearTimeout(shellTimer);
  shellTimer = null;
  shellRead?.abort();
  shellRead = null;
  shellDirty = false;
  shellBoundaryCheckNeeded = false;
}

function usesEmbeddedPanels(view) {
  return Boolean(strip) && ["projects", "questions", "providers", "play"].includes(view);
}

function usesLegacyShell(view) {
  return isShellView(view) && !usesEmbeddedPanels(view);
}

function hasMountedLegacyShell() {
  return shellPause && content.contains(shellPause) && usesLegacyShell(scope()[0]);
}

function shellViewVisible() {
  return pageActive && document.visibilityState !== "hidden" && hasMountedLegacyShell();
}

function suspendDirectBootstrap(defer) {
  if (!directBootstrap) return;
  directBootstrap.controller.abort();
  directBootstrap = null;
  deferredBootstrap ||= defer;
}

function syncDeskVisibility() {
  if (!pageActive) return;
  const legacyShell = usesLegacyShell(scope()[0]);
  if (document.visibilityState === "hidden") {
    suspendDirectBootstrap(true);
    if (!legacyShell) return;
    stopShellUpdates();
    clearInterval(hostTimer);
    hostTimer = null;
    ++nextBoundaryRead;
    invalidateNativeQuestions();
  } else if (deferredBootstrap) {
    void refresh();
  } else if (state && hasMountedLegacyShell() && !directBootstrap) {
    shellBoundaryCheckNeeded = true;
    startShellUpdates(version);
  }
}

function startShellUpdates(generation) {
  if (!shellViewVisible()) return;
  shellGeneration = generation;
  stopShell ??= subscribeShell((sequence, snapshot) => {
    if (!shellViewVisible()) return;
    // A full snapshot can come from a new environment with the same sequence.
    if (!snapshot && sequence <= state?.sequence) return;
    shellDirty = true;
    shellBoundaryCheckNeeded = true;
    ++nextBoundaryRead;
    invalidateNativeQuestions();
    scheduleShellRefresh();
  }, () => {
    // The stream's ticket was refused (401): read the desk to find out whether pairing ended.
    if (!shellViewVisible()) return;
    shellDirty = true;
    shellBoundaryCheckNeeded = true;
    scheduleShellRefresh();
  });
  scheduleShellRefresh();
}

function shellRefreshBlocked() {
  const paused = shellDirty && shellEditorBusy();
  shellPause.hidden = !paused;
  if (shellRefreshButton) shellRefreshButton.hidden = paused;
  return paused;
}

function scheduleShellRefresh(delay = 500) {
  if (!shellViewVisible() || shellGeneration !== version) return;
  const blocked = shellRefreshBlocked();
  if ((!shellDirty && !shellBoundaryCheckNeeded) ||
      (blocked && !shellBoundaryCheckNeeded && pendingDirectGeneration !== version) || shellTimer || shellRead) return;
  shellTimer = setTimeout(async () => {
    shellTimer = null;
    if (!shellViewVisible() || shellGeneration !== version ||
        (shellRefreshBlocked() && !shellBoundaryCheckNeeded && pendingDirectGeneration !== version)) return;
    const generation = version;
    const repaintPending = shellDirty;
    shellBoundaryCheckNeeded = false;
    shellDirty = false;
    const read = shellRead = new AbortController();
    const ticket = beginBoundaryRead(read.signal);
    let next;
    try {
      next = await readDesk({ deferQuestions: true, signal: read.signal });
      if (!currentBoundaryRead(ticket)) return;
      if (pendingDirectGeneration === generation || !next || next.env.environmentId !== state?.env.environmentId) {
        await refresh(next, false, ticket);
        return;
      }
      const changed = next.sequence !== state.sequence;
      if (shellEditorBusy() && (repaintPending || changed)) {
        shellDirty = true;
        return;
      }
      if (changed) await refresh(next, false, ticket);
    } catch (error) {
      if (!currentBoundaryRead(ticket) || handleDeskAccessLoss(error)) return;
      // Keep the current list on a failed background read and retry with a delay.
      shellDirty = true;
    } finally {
      endBoundaryRead(ticket, next);
      if (shellRead === read) {
        shellRead = null;
        if (shellViewVisible() && generation === version && shellGeneration === generation && ticket.id !== nextBoundaryRead) {
          // A competing read can win verification without repainting this view.
          shellDirty ||= repaintPending;
          shellBoundaryCheckNeeded ||= !boundaryVerified;
        }
        scheduleShellRefresh(1500);
      }
    }
  }, delay);
}

async function refresh(snapshot, ownerAccessRequired = false, snapshotTicket) {
  const [view, id] = scope();
  const visibilityManaged = Boolean(strip) || usesLegacyShell(view);
  if (snapshot === undefined && visibilityManaged && document.visibilityState === "hidden") {
    deferredBootstrap = true;
    return;
  }
  const recoveringDeferredBootstrap = deferredBootstrap;
  deferredBootstrap = false;
  directBootstrap?.controller.abort();
  const controller = snapshot === undefined && visibilityManaged ? new AbortController() : null;
  if (snapshot === undefined) invalidateNativeQuestions();
  boundaryVerified = false;
  cancelNativeCount();
  const generation = ++version;
  auditRun?.abort(); // a new render ends the audit read that belonged to the old one, sockets included
  decisionsRun?.abort();
  for (const poll of legacyUsageRefresh.splice(0)) poll.stop();
  if (snapshot === undefined) pendingDirectGeneration = generation;
  let directTicket = snapshot === undefined ? beginBoundaryRead(controller?.signal) : null;
  const read = controller && { controller, ticket: directTicket };
  directBootstrap = read;
  let next;
  if (!isShellView(view) || usesEmbeddedPanels(view)) stopShellUpdates();
  if (view !== "projects") { clearInterval(hostTimer); hostTimer = null; resumeStatusPolling = null; }
  navBar(view);
  try {
    next = snapshot === undefined
      ? await readDesk({ deferQuestions: Boolean(strip) || ["inbox", "questions", "projects"].includes(view), signal: controller?.signal })
      : snapshot;
    if (generation !== version) return;
    if (directTicket && !currentBoundaryRead(directTicket)) {
      if (isShellView(view)) startShellUpdates(generation);
      return;
    }
    pendingDirectGeneration = 0;
    if (view !== "workspace" && !strip) workspacePanel.hidden = true;
    content.hidden = false;
    if (!next) {
      resetStripPanels(true);
      setCompactHost(null);
      stopShellUpdates();
      clearInterval(hostTimer); hostTimer = null; resumeStatusPolling = null;
      workspacePanel.replaceChildren();
      workspaceEnvironment = undefined;
      hostDetailMetrics?.replaceChildren();
      state = null;
      unattributedSessions = undefined;
      issueCache = {};
      inboxDrawers.clear();
      seenLanes.clear();
      completedNative = new Map();
      nativeAccepted = new Map();
      nativeEvidenceRows = new Map();
      nativeOutcomeVersion = new Map();
      nativeOutcomeErrors = new Map();
      projectWorkCache.clear();
      projectQuestionCache.clear();
      questionRevalidators.clear();
      roleRenderers.clear();
      navBar(view);
      if (ownerAccessRequired) {
        content.replaceChildren(tag("h1", "Owner desk access required"),
          tag("p", "This T3 session no longer has owner desk access."),
          row(action("Retry", refresh), external("Open T3", location.origin + "/")));
        return;
      }
      return pairing();
    }
    const focusedAccordion = view === "projects" && content.contains(document.activeElement)
      ? document.activeElement?.closest?.("summary")?.parentElement?.dataset?.dashboardKey : null;
    const focusedLink = view === "projects" && content.contains(document.activeElement) && document.activeElement?.matches?.("a")
      ? { href: document.activeElement.getAttribute("href"), text: document.activeElement.textContent } : null;
    const focusedButton = view === "projects" && content.contains(document.activeElement) && document.activeElement?.matches?.("button")
      ? { text: document.activeElement.textContent, section: document.activeElement.closest?.("details")?.dataset?.dashboardKey,
          questionKey: document.activeElement.closest?.("article")?.dataset?.nativeKey } : null;
    const interrupted = document.activeElement === document.body && interruptedQuestionFocus?.environmentId === next.env.environmentId
      ? interruptedQuestionFocus : null;
    const targetQuestion = focusedButton?.questionKey ? { key: focusedButton.questionKey, text: focusedButton.text } : interrupted;
    pendingQuestionFocus = targetQuestion && next.env.environmentId === state?.env.environmentId
      ? { generation, key: targetQuestion.key, text: targetQuestion.text } : null;
    interruptedQuestionFocus = null;
    if (!state || next.env.environmentId !== state.env.environmentId) {
      issueCache = {};
      inboxDrawers.clear();
      seenLanes.clear();
      completedNative = new Map();
      nativeAccepted = new Map();
      nativeEvidenceRows = new Map();
      nativeOutcomeVersion = new Map();
      nativeOutcomeErrors = new Map();
      projectWorkCache.clear();
      projectQuestionCache.clear();
    }
    const projectIds = new Set(next.projects.map((project) => project.id));
    for (const previous of state?.projects || []) {
      if (!projectIds.has(previous.id)) {
        issueCache.projectDepartedAt ??= new Map();
        issueCache.projectDepartedAt.set(previous.id, nextIssueEvidence(issueCache));
      }
    }
    for (const cachedId of projectWorkCache.keys())
      if (!projectIds.has(cachedId)) projectWorkCache.delete(cachedId);
    for (const cachedId of projectQuestionCache.keys())
      if (!projectIds.has(cachedId)) projectQuestionCache.delete(cachedId);
    for (const map of [issueCache.scopedIssueObservations, issueCache.acceptedEvidence, issueCache.projectEvidenceRows])
      for (const id of map?.keys() || []) if (!projectIds.has(id)) map.delete(id);
    for (const [url, detail] of issueCache.detailClosedAt || [])
      if (!projectIds.has(detail.project)) issueCache.detailClosedAt.delete(url);
    if (issueCache.queue) {
      issueCache.queue.entries = issueCache.queue.entries.filter((entry) => projectIds.has(entry.projectId));
      if (issueCache.queue.baseErrors)
        issueCache.queue.errors = [...issueCache.queue.baseErrors,
          ...[...(issueCache.scopedIssueObservations?.values() || [])].flatMap((item) => item.errors)];
    }
    syncNativeDepartures(next.threads, state?.threads);
    if (workspaceEnvironment && next.env.environmentId !== workspaceEnvironment) {
      workspacePanel.replaceChildren();
    }
    workspaceEnvironment = next.env.environmentId;
    resetStripPanels(Boolean(state && state.env.environmentId !== next.env.environmentId));
    state = next;
    embeddedProjectsSequence = next.sequence;
    verifiedDeskRead = Math.max(verifiedDeskRead, (directTicket ?? snapshotTicket).order);
    boundaryVerified = true;
    validatedRenderGeneration = generation;
    questionRevalidators.clear();
    roleRenderers.clear();
    if (directTicket) { endBoundaryRead(directTicket, next); directTicket = null; }
    navBar(view);
    if (view === "workspace" || strip) workspace(view === "workspace" ? id : undefined, view === "workspace");
    setCompactHost(next);
    const panelRoute = usesEmbeddedPanels(view);
    selectedStripProject = panelRoute && ["projects", "questions"].includes(view) ? id : undefined;
    if (panelRoute) {
      openPanels.add(view === "questions" ? "projects" : view);
      if (view === "play") history.replaceState(history.state, "", h("workspace"));
      if (view === "questions") history.replaceState(history.state, "", h("projects", id));
    }
    for (const key of openPanels) setPanel(key, true, recoveringDeferredBootstrap);
    content.replaceChildren();
    if (panelRoute) {
      shellPause = shellRefreshButton = null;
      content.hidden = true;
      return;
    }
    if (view !== "workspace")
      content.append(
        tag("h1", viewLabels[view] || viewLabels.inbox),
      );
    if (isShellView(view)) {
      shellPause = row(
        tag("p", "Updates paused while you edit or have unsent changes."),
        action("Refresh and discard unsent edits", refresh),
      );
      shellPause.hidden = true;
      content.append(shellPause);
    }
    if (["inbox", "projects", "questions"].includes(view)) {
      if (view === "inbox") performance.mark("inbox-ready");
      if (state.loadQuestions && state.loadQuestions !== nativeCountRead?.load)
        ((load, targetState, epoch, serial, completionRevision, observation) => load()
          .then((result) => {
            if (generation !== version || state !== targetState || state.loadQuestions !== load || epoch !== nextBoundaryRead || serial !== nativeCountVersion || !boundaryVerified || boundaryReads) return;
            retireNativeCompletions(result, completionRevision, observation, true);
            state.questions = result.entries.filter((entry) => !completedNative.has(nativeKey(entry)));
            state.questionErrors = result.errors;
            state.loadQuestions = null;
            updateQuestionLinks(state.questions);
            navBar(view);
          })
          .catch((error) => {
            if (generation === version && state === targetState && state.loadQuestions === load && epoch === nextBoundaryRead && serial === nativeCountVersion && boundaryVerified && !boundaryReads) { state.loadQuestions = null; state.questionErrors = [error.message]; navBar(view); feedback(error.message); }
          }))(state.loadQuestions, state, nextBoundaryRead, nativeCountVersion, nativeCompletionRevision, ++nativeObservation);
    }
    if (view === "questions") {
      shellRefreshButton = null;
      startStatusPolling(generation, "questions");
      startShellUpdates(generation);
      return await questionView(id, generation);
    }
    let issueUpdate;
    if (view !== "play" && state.env.capabilities.issues && Date.now() - (issueCache.checkedAt ?? 0) > 15000) {
      issueUpdate = refreshIssueCounts(generation);
    }
    if (view === "projects") {
      projects(id);
      if (location.hash === "#providers") content.querySelector("#providers-panel")?.scrollIntoView?.();
      if (focusedAccordion) {
        const restored = [...content.querySelectorAll("details")].find((d) => d.dataset.dashboardKey === focusedAccordion);
        restored?.querySelector("summary")?.focus();
      } else if (focusedLink) {
        [...content.querySelectorAll("a")].find((a) => a.getAttribute("href") === focusedLink.href && a.textContent === focusedLink.text)?.focus();
      } else if (focusedButton?.section) {
        const section = [...content.querySelectorAll("details")].find((d) => d.dataset.dashboardKey === focusedButton.section);
        [...(section?.querySelectorAll("button") || [])].find((b) => b.textContent === focusedButton.text)?.focus();
      }
    }
    else if (view === "workspace") return;
    else if (view === "memory") await memoryView(id, generation);
    else if (view === "questions-audit") return await questionsAuditView(generation);
    else if (view === "decisions") return await decisionsView(generation);
    else if (view === "play") content.append(tag("p", "Open Play from the desk strip."));
    else inbox();
    if (view !== "workspace" && view !== "memory" && view !== "questions-audit" && view !== "decisions") {
      const button = action("Refresh", async () => {
        const ticket = beginBoundaryRead();
        let snapshot;
        try {
          snapshot = await readDesk({ deferQuestions: ["inbox", "questions", "projects"].includes(view) });
          if (!currentBoundaryRead(ticket)) return;
          if (snapshot && snapshot.env.environmentId === state?.env.environmentId && isShellView(view) && shellEditorBusy(button)) {
            shellDirty = true;
            shellRefreshBlocked();
            return;
          }
          await refresh(snapshot, false, ticket);
        } catch (error) {
          if (!currentBoundaryRead(ticket) || handleDeskAccessLoss(error)) return;
          throw error;
        } finally {
          endBoundaryRead(ticket, snapshot);
        }
      });
      content.append(row(button));
      if (isShellView(view)) shellRefreshButton = button;
    }
    if (isShellView(view)) startShellUpdates(generation);
  } catch (error) {
    if (generation !== version) return;
    if (directTicket && !currentBoundaryRead(directTicket)) {
      if (isShellView(view)) startShellUpdates(generation);
      return;
    }
    if (handleDeskAccessLoss(error)) return;
    stopShellUpdates();
    clearInterval(hostTimer); hostTimer = null; resumeStatusPolling = null;
    // Outstanding issue reads belong to the unavailable desk instance.
    issueCache = {};
    seenLanes.clear();
    state = null;
    resetStripPanels(true);
    setCompactHost(null);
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
  } finally {
    if (directTicket) endBoundaryRead(directTicket, next);
    if (directBootstrap === read) directBootstrap = null;
  }
}
window.addEventListener("hashchange", () => refresh());
window.addEventListener("pagehide", () => {
  pageActive = false;
  // The preceding screen can have state without a shell that can resume this route.
  suspendDirectBootstrap(!state || !hasMountedLegacyShell());
  syncStripVisibility();
  ++pageLifecycleEpoch;
  ++nextBoundaryRead;
  invalidateNativeQuestions();
  clearInterval(hostTimer);
  hostTimer = null;
  stopHostMonitorAging();
  stopShellUpdates();
});
window.addEventListener("pageshow", (event) => {
  pageActive = true;
  resumeHostMonitorAging();
  syncStripVisibility();
  if (!event.persisted || document.visibilityState === "hidden") return;
  if (directBootstrap && currentBoundaryRead(directBootstrap.ticket)) return;
  if (!state || deferredBootstrap) { refresh(); return; }
  const generation = version, lifecycle = ++pageLifecycleEpoch;
  if (usesEmbeddedPanels(scope()[0]) && pendingDirectGeneration !== generation) return;
  retryBoundary().catch(() => {
    if (generation === version && lifecycle === pageLifecycleEpoch && pageActive && pendingDirectGeneration === generation) return refresh();
  }).finally(() => {
    if (generation !== version || lifecycle !== pageLifecycleEpoch) return;
    if (!usesEmbeddedPanels(scope()[0])) {
      if (isShellView(scope()[0])) startShellUpdates(generation);
      if (!hostTimer) resumeStatusPolling?.();
    }
  });
});
for (const event of ["input", "change", "focusout"])
  window.addEventListener(event, () => scheduleShellRefresh());
refresh();
