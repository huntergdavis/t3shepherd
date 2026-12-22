import { formatDeskTime, pacingCardLines } from "./provider-pacing-card.js";
import { pacingFallback, formatPacingPercent } from "./compact-provider-usage.js";

const tag = (name, text = "", cls = "") =>
  Object.assign(document.createElement(name), {
    textContent: text,
    className: cls,
  });

function codexBalanceText(result) {
  if (!result) return "Checking…";
  const observed = Date.parse(result.observedAt);
  const checked = Number.isFinite(observed) ? " · observed " + formatDeskTime(observed) : "";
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
  const checked = Number.isFinite(Date.parse(key.checkedAt)) ? " · checked " + formatDeskTime(key.checkedAt) : "";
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
      if (cli.lastActivityAt) lines.push(tag("p", "Last request " + formatDeskTime(cli.lastActivityAt), "meta"));
    }
  } else if (cli.state === "not-configured") {
    lines.push(tag("p", "Gemini CLI usage not configured on this desk.", "muted"));
  } else {
    lines.push(tag("p", "Gemini CLI usage unavailable: the desk could not read the configured CLI home.", "muted"));
  }
  lines.push(external("Open Google AI Studio", "https://aistudio.google.com/"));
  return lines;
}

function external(text, href) {
  try {
    const u = new URL(href);
    if (!["http:", "https:"].includes(u.protocol)) return tag("span", text);
    const a = tag("a", text);
    a.href = u.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  } catch {
    return tag("span", text);
  }
}

export function providerRenderer(target, options = {}) {
  const now = () => (typeof options.now === "number" ? options.now : Date.now());
  const providerGrid = tag("div", "", "provider-grid");
  const providerBoxes = new Map();
  let antigravity;
  for (const name of ["Claude", "Codex", "OpenCode Go", "Gemini", "Pacing", "OpenRouter"]) {
    const box = tag("article", "", "card");
    box.append(tag("h3", name), tag("p", "Loading provider usage…", "muted"));
    providerBoxes.set(name, box);
    providerGrid.append(box);
  }
  target.append(providerGrid);
  let config, goUsage, codexBalance, geminiStatus, pacing;
  function render(name, box) {
    const children = [tag("h3", name)];
    if (name === "Pacing") {
      for (const line of pacingCardLines(pacing))
        children.push(tag("p", line.text, line.meta ? "meta" : line.muted ? "muted" : ""));
      box.replaceChildren(...children);
      return;
    }
    if (name === "OpenRouter") {
      const service = pacing?.services?.find((s) => s.service === "openrouter-free");
      const nowMs = now();
      if (!service || service.state !== "reported") {
        children.push(tag("p", "OpenRouter Free usage unavailable.", "muted"));
      } else {
        const observed = Date.parse(service.observedAt ?? "");
        const observedToday = Number.isFinite(observed)
          && new Date(observed).toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
        const observedRecent = Number.isFinite(observed) && observed <= nowMs && nowMs - observed <= 30 * 60_000;
        const primary = service.primary && service.primary.window === "daily" ? service.primary : null;
        const resetsAt = primary && primary.resetsAt ? Date.parse(primary.resetsAt) : NaN;
        const resetFuture = Number.isFinite(resetsAt) && resetsAt > nowMs;
        const used = Number.isSafeInteger(service.used) ? service.used : null;
        const limit = Number.isSafeInteger(service.limit) && service.limit > 0 ? service.limit : null;
        const remaining = Number.isSafeInteger(service.remaining) ? service.remaining : null;
        const countsValid = used != null && limit != null && remaining != null && used + remaining === limit;
        const refusal = service.quotaRefusal && Date.parse(service.quotaRefusal.resetsAt ?? "") > nowMs;
        const valid = !service.stale && !refusal && observedToday && observedRecent && primary && resetFuture && countsValid;
        if (!valid) {
          if (service.capped || refusal || service.stale) children.push(tag("p", service.action, "muted"));
          else children.push(tag("p", "OpenRouter Free usage unavailable.", "muted"));
        } else {
          const bar = document.createElement("progress");
          bar.setAttribute("max", String(limit));
          bar.setAttribute("value", String(used));
          bar.setAttribute("aria-label", "OpenRouter Free daily usage");
          const pct = (used / limit) * 100;
          children.push(bar);
          children.push(tag("p", used + " of " + limit + " daily requests · " + remaining + " remaining"));
          children.push(tag("p", pct.toFixed(2) + "% used"));
          if (primary && primary.resetsAt)
            children.push(tag("p", "Resets " + formatDeskTime(primary.resetsAt), "meta"));
          if (service.capped || refusal) children.push(tag("p", service.action, "muted"));
          else children.push(tag("p", service.action));
        }
      }
      box.replaceChildren(...children);
      return;
    }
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
              (window.resetsAt ? " · resets " + formatDeskTime(window.resetsAt) : " · reset time unavailable")));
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
        children.push(tag("p", "Antigravity checked " + formatDeskTime(Math.min(...checks)), "meta"));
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
            (window.resetsAt ? " · resets " + formatDeskTime(window.resetsAt) : "")));
        }
        children.push(tag("p", "Last checked " + formatDeskTime(checked), "meta"));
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
            ? " · resets " + formatDeskTime(window.resetsAt)
            : " · reset time unavailable") : label + " usage unavailable.", window ? "" : "muted"));
      }
      children.push(tag("p", "Checked " + formatDeskTime(goUsage.checkedAt), "meta"));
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
    const driverKey = name === "Claude" ? "claude" : name === "Codex" ? "codex" : null;
    const t3Present = (provider) => {
      if (provider.enabled === false) return false;
      const usage = provider.usageLimits;
      if (!usage || usage.unavailable) return false;
      const windows = usage.windows || [];
      if (name === "Codex") return windows.some((w) => w.windowDurationMins !== 300);
      return windows.length > 0;
    };
    const renderPacingFallback = (fb) => {
      if (driverKey !== "codex" && fb.fiveHour != null)
        children.push(tag("p", "5-hour: " + formatPacingPercent(fb.fiveHour) + " used" +
          (fb.fiveHourResetsAt ? " · resets " + formatDeskTime(fb.fiveHourResetsAt) : "")));
      if (fb.weekly != null)
        children.push(tag("p", "Weekly: " + formatPacingPercent(fb.weekly) + " used" +
          (fb.weeklyResetsAt ? " · resets " + formatDeskTime(fb.weeklyResetsAt) : "")));
      if (fb.observedAt) {
        const observed = Date.parse(fb.observedAt);
        if (Number.isFinite(observed) && observed <= now()) {
          children.push(tag("p", "Checked " + formatDeskTime(observed) + (fb.stale ? " (stale)" : ""), fb.stale ? "muted" : "meta"));
        }
      }
      children.push(tag("p", "Reset credits not reported.", "meta"));
    };
    for (const provider of accounts) {
      const usage = provider.usageLimits;
      if (name !== "Codex" || accounts.length > 1 || (provider.displayName || provider.instanceId) !== name)
        children.push(tag("strong", provider.displayName || provider.instanceId));
      const fb = driverKey ? pacingFallback(pacing, driverKey, now()) : null;
      const present = !driverKey || t3Present(provider);
      if (driverKey && !present && fb) {
        renderPacingFallback(fb);
        continue;
      }
      if (!usage) { children.push(tag("p", "Reset credits and usage windows unavailable.", "muted")); continue; }
      children.push(tag("p", "Checked " + formatDeskTime(usage.checkedAt) + (usage.unavailable ? " · " + (usage.unavailable.message || usage.unavailable.reason) : ""), "meta"));
      children.push(tag("p", usage.resetCredits ? usage.resetCredits.availableCount + " reset credits" : "Reset credits not reported.", "meta"));
      if (usage.zeroSpendCap) children.push(tag("p", "Monthly spend cap: $0"));
      const genericOpenCode = name === "OpenCode Go" && !/opencode.*go|go.*opencode/i.test([provider.instanceId, provider.driver, provider.displayName].filter(Boolean).join(" "));
      let windows = (usage.windows || []).filter((window) => !genericOpenCode || /(?:^|[^a-z])go(?:$|[^a-z])/i.test([window.id, window.label, ...(window.modelIds || []), ...(window.providerIds || [])].join(" ")));
      if (name === "Codex") windows = windows.filter((window) => window.windowDurationMins !== 300);
      for (const window of windows) {
        const scope = [window.modelIds?.length ? "models: " + window.modelIds.join(", ") : "", window.providerIds?.length ? "providers: " + window.providerIds.join(", ") : ""].filter(Boolean).join(" · ");
        children.push(tag("p", window.label + ": " + window.usedPercent + "% used" + (window.resetsAt ? " · resets " + formatDeskTime(window.resetsAt) : "") + (scope ? " · " + scope : " · scope not specified")));
      }
      if (!windows.some((window) => window.windowDurationMins === 60))
        children.push(tag("p", "Hourly usage not reported.", "meta"));
      for (const [kind, label] of [["weekly", "Weekly"], ["monthly", "Monthly"]])
        if (!windows.some((window) => window.kind === kind)) children.push(tag("p", label + " usage not reported.", "meta"));
    }
    if (name === "OpenCode Go" && goUsage?.unavailable)
      children.push(tag("p", goUsage.unavailable, "muted"));
    else if (!matches.length && !(name === "OpenCode Go" && goUsage?.windows)) {
      const fb = driverKey ? pacingFallback(pacing, driverKey, now()) : null;
      if (fb) renderPacingFallback(fb);
      else children.push(tag("p", "Credits and usage limits unavailable.", "muted"));
    }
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
    pacing(next) {
      pacing = next;
      render("Pacing", providerBoxes.get("Pacing"));
      render("Claude", providerBoxes.get("Claude"));
      render("Codex", providerBoxes.get("Codex"));
      render("OpenRouter", providerBoxes.get("OpenRouter"));
    },
  };
}
