const windows = [1, 7, 30];
const counts = [
  ["requests", "Requests"],
  ["tokens", "Total tokens"],
  ["inputTokens", "Input tokens"],
  ["outputTokens", "Output tokens"],
  ["uncachedInputTokens", "Uncached input tokens"],
  ["cachedInputTokens", "Cached input tokens"],
  ["cacheWriteInputTokens", "Cache write input tokens"],
];
const costs = [
  ["providerCost", "Provider cost"],
  ["billedCost", "Billed cost"],
];
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const countFormat = new Intl.NumberFormat();

function tag(name, text = "", className = "") {
  return Object.assign(document.createElement(name), { textContent: text, className });
}

export function mountRoiPanel(panel, initialDays, changeDays) {
  const heading = tag("div", "", "roi-heading");
  const label = tag("label", "UTC calendar window");
  const select = tag("select");
  for (const days of windows) {
    const option = tag("option", days === 1 ? "1 day" : days + " days");
    option.value = String(days);
    select.append(option);
  }
  select.value = String(initialDays);
  select.onchange = () => {
    const days = Number(select.value);
    if (windows.includes(days)) changeDays(days);
  };
  label.append(select);
  heading.append(tag("h2", "Cost & ROI"), label);

  const status = tag("p", "", "roi-status");
  status.setAttribute("role", "status");
  const details = tag("dl", "", "roi-totals");
  panel.replaceChildren(heading, status, details);

  function setStatus(text, degraded = false) {
    status.dataset.degraded = String(degraded);
    if (status.textContent !== text) status.textContent = text;
  }
  function clear(text, degraded) {
    details.hidden = true;
    details.replaceChildren();
    setStatus(text, degraded);
  }
  const loading = () => clear("Loading GoModel usage…");
  const unavailable = () => clear("Degraded · GoModel usage is unavailable.", true);
  loading();

  return {
    loading,
    unavailable,
    publish(report, days) {
      const { status, errors, scope, window: calendar, totals } = report;
      if (status === "degraded" && Array.isArray(errors) && errors.includes("usage_unconfigured")) {
        clear("GoModel usage is unconfigured.", true);
        return;
      }
      if (status !== "ok" || typeof scope !== "string" || !scope.startsWith("/projects/") ||
          calendar?.days !== days || calendar.kind !== "calendar" || calendar.timeZone !== "UTC" ||
          ![calendar.startDate, calendar.endDate].every(date => typeof date === "string" && isoDate.test(date)) || !totals ||
          !counts.every(([key]) => Number.isSafeInteger(totals[key]) && totals[key] >= 0) ||
          !costs.every(([key]) => totals[key] === null || (Number.isFinite(totals[key]) && totals[key] >= 0))) {
        unavailable();
        return;
      }
      const { startDate, endDate } = calendar;
      const dates = startDate === endDate ? startDate : startDate + " – " + endDate;
      setStatus("GoModel scope " + scope + " · " + dates + " UTC");
      function metric(name, value) {
        const group = tag("div");
        group.append(tag("dt", name), tag("dd", value));
        return group;
      }
      details.replaceChildren(
        ...counts.map(([key, name]) => metric(name, countFormat.format(totals[key]))),
        ...costs.map(([key, name]) => metric(name, totals[key] === null ? "Unavailable" : String(totals[key]))),
      );
      details.hidden = false;
    },
  };
}
