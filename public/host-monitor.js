// Presentation model for the host monitor (issue #11). Pure: no DOM, no clock except the arguments.
// Every reading shows its source and sample time, and is marked ok, stale or unavailable. A reading is stale
// when the server judged it stale, or when this page last received it too long ago (the desk could not refresh).

const size = (value) => {
  if (!Number.isFinite(value)) return "unavailable";
  if (value < 1024) return value + " B";
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let n = value / 1024, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(1) + " " + units[i];
};
const pct = (value) => (Number.isFinite(value) ? value.toFixed(1) + "%" : "—");
const time = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 19) + " UTC" : "unknown time");

// status: "ok" | "stale" | "unavailable". Age grows with the time since this page received the sample.
function statusOf(section, monitor, receivedAt, now) {
  if (!section || section.state !== "ok") return "unavailable";
  const sinceReceipt = Number.isFinite(receivedAt) ? Math.max(0, now - receivedAt) : 0;
  const age = (Number.isFinite(section.ageMs) ? section.ageMs : 0) + sinceReceipt;
  return section.stale || age > (section.staleAfterMs ?? Infinity) ? "stale" : "ok";
}

function section(title, raw, monitor, receivedAt, now, lines) {
  const status = statusOf(raw, monitor, receivedAt, now);
  const detail = status === "unavailable" ? [raw?.reason || "No reading yet."] : lines(raw);
  return {
    title, status, source: raw?.source ?? null,
    sampledAt: raw?.sampledAt ?? null,
    caption: (raw?.source ? "Source: " + raw.source : "Source unknown") +
      (Number.isFinite(raw?.sampledAt) ? " · sampled " + time(raw.sampledAt) : "") +
      (status === "stale" ? " · stale" : status === "unavailable" ? " · unavailable" : ""),
    lines: detail,
  };
}

export function describeHostMonitor(monitor, { receivedAt = Date.now(), now = Date.now() } = {}) {
  if (!monitor || typeof monitor !== "object") {
    return [{ title: "Host pressure and space", status: "unavailable", source: null, sampledAt: null,
      caption: "Source unknown · unavailable", lines: ["This desk did not report host pressure."] }];
  }
  const names = { cpu: "CPU", memory: "Memory", io: "I/O" };
  return [
    section("Pressure (PSI)", monitor.pressure, monitor, receivedAt, now, (p) =>
      ["cpu", "memory", "io"].map((name) => {
        const r = p[name], parts = [`some avg10 ${pct(r?.some?.avg10)} · avg60 ${pct(r?.some?.avg60)}`];
        if (r?.full) parts.push(`full avg10 ${pct(r.full.avg10)} · avg60 ${pct(r.full.avg60)}`);
        return `${names[name]}: ${parts.join(" · ")}`;
      })),
    section("Load average", monitor.load, monitor, receivedAt, now, (l) =>
      [`${l.load1} · ${l.load5} · ${l.load15} (1 / 5 / 15 min) on ${l.cpus} CPUs`]),
    section("Free space", monitor.space, monitor, receivedAt, now, (s) => [
      ...s.roots.map((r) => {
        const used = r.total > 0 ? Math.round(100 * (r.total - r.free) / r.total) : null;
        return `${r.path}${r.ramBacked ? ` (RAM-backed ${r.fsType})` : ""}: ${size(r.free)} free of ${size(r.total)}` +
          (used === null ? "" : ` · ${used}% used`);
      }),
      ...(s.problems ?? []),
    ]),
    section("Largest /tmp entries", monitor.tmpTop, monitor, receivedAt, now, (t) => {
      const lines = t.entries.length
        ? t.entries.map((e) => `${e.name}: ${e.lowerBound ? "at least " : ""}${size(e.bytes)}` + (e.unreadable > 0 ? ` (${e.unreadable} unreadable)` : "") + (e.scansAgo > 0 ? ` (last measured ${e.scansAgo} scan${e.scansAgo === 1 ? "" : "s"} ago)` : ""))
        : ["No entries."];
      lines.push(`Scanned ${t.scanned} entries in ${t.durationMs} ms` + (t.unreadable ? ` · ${t.unreadable} unreadable` : ""));
      if (t.partial) {
        const total = Number.isFinite(t.topLevelTotal) ? ` of ${t.topLevelTotal}` : "";
        const never = t.neverMeasured > 0 ? `, ${t.neverMeasured} never measured` : "";
        lines.push(t.unscannedTopLevel > 0 || t.neverMeasured > 0
          ? `Partial scan: sizes are lower bounds; ${t.unscannedTopLevel ?? 0}${total} top-level entries were not reached this time${never}.`
          : "Partial scan: directories marked \"at least\" are larger than one scan reads, so those sizes are lower bounds.");
      }
      if (t.entries.some((e) => e.unreadable > 0)) lines.push("Some contents could not be read, so a directory with unreadable parts is a lower bound, not an exact size.");
      if (t.listingTruncated) lines.push(t.listingCut
        ? "This directory is too slow or too large to list in one scan, so it is read in parts across scans; names not reached this time keep their last measured value for up to two whole passes, if memory allows: when it is full, entries in the current window take priority and the largest remaining ones fill what is left."
        : "This directory has more entries than the scan lists; the rest are not examined.");
      if (t.droppedForCapacity > 0) lines.push(`Memory of earlier measurements is at its limit: ${t.droppedForCapacity} remembered entries were dropped to stay within memory: entries in the current window are kept first, then the largest of the rest (so an older, larger entry can be dropped for a fresh smaller one, and ties are arbitrary).`);
      if (t.approximate) lines.push("Very many hard links: some files may be counted more than once.");
      return lines;
    }),
  ];
}
