// Desk "Pacing" card (#420): one line per service with its action, binding
// window, headroom and reading age. A stale reading says so and shows its age;
// a failed or missing report never shows old numbers as current.

// Explicit-zone desk time (#433): ISO UTC Z, then PST in parentheses per owner
// [explicit-time-zones], so the owner never reads a bare local-clock time.
export function formatDeskTime(iso) {
  if (iso == null || iso === "") return String(iso ?? "");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const utc = d.toISOString().replace(/\.\d{3}Z$/, "Z");
  const pst = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "short",
  }).format(d);
  return `${utc} (${pst})`;
}

function percent(value) {
  return Number.isFinite(value) ? Math.round(value * 100) + "%" : "unknown";
}

function age(ms) {
  if (!Number.isFinite(ms)) return "no observation time";
  if (ms < 60_000) return "under a minute old";
  if (ms < 3_600_000) return Math.round(ms / 60_000) + " min old";
  if (ms < 172_800_000) return Math.round(ms / 3_600_000) + " h old";
  return Math.round(ms / 86_400_000) + " days old";
}

export function pacingCardLines(report) {
  if (!report) return [{ text: "Checking provider pacing…", muted: true }];
  if (report.failed || report.unavailable || !Array.isArray(report.services))
    return [{ text: typeof report.unavailable === "string" ? report.unavailable : "Provider pacing unavailable.", muted: true }];
  const lines = [];
  for (const service of report.services) {
    if (service.state !== "reported") {
      lines.push({ text: service.label + ": unavailable" + (service.reason ? " · " + service.reason : ""), muted: true });
      continue;
    }
    const primary = service.primary;
    const parts = [service.label + ": " + service.action];
    if (primary) parts.push((service.binding ?? primary.window ?? "window") + " " + percent(primary.u) +
      (Number.isFinite(primary.h) ? " · h " + (primary.h >= 0 ? "+" : "") + primary.h.toFixed(2) : ""));
    if (service.short && Number.isFinite(service.short.u)) parts.push("5-hour " + percent(service.short.u));
    else if (service.short?.stale) parts.push("5-hour stale");
    parts.push((service.stale ? "STALE, " : "reading ") + age(service.ageMs));
    if (service.stale && service.staleReason?.endsWith(" reset elapsed")) parts.push(service.staleReason);
    if (service.sourceKind === "rollout-fallback") parts.push("Codex rollout fallback");
    if (service.quotaRefusal?.source) parts.push(service.quotaRefusal.source === "auto" ? "auto refusal" : "manual refusal");
    lines.push({ text: parts.join(" · "), muted: service.stale === true, warn: service.capped === true || service.stale === true });
  }
  const rec = report.recommendations ?? {};
  lines.push({ text: "Recommended: MID " + (rec.MID?.service ?? "none eligible") + " · FRONTIER " +
    (rec.FRONTIER?.service ?? "none eligible") + " · free models first" });
  const checked = Date.parse(report.checkedAt);
  if (Number.isFinite(checked))
    lines.push({ text: "Checked " + formatDeskTime(report.checkedAt) + (report.refreshing ? " · refreshing" : ""), meta: true });
  return lines;
}
