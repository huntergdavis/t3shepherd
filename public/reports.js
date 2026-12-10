import { api } from "./t3.js";

const reportProjects = new Map([
  ["huntergdavis/poolrad-decomp", "poolrad-decomp"],
]);

export function projectReportKey(project) {
  const repo = project.repositoryIdentity;
  const name = repo?.provider === "github" ? repo.owner + "/" + repo.name : project.backlogRepository;
  return reportProjects.get(name?.toLowerCase());
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function chips(count, filled, ids = []) {
  const grid = element("div", "report-chips");
  grid.setAttribute("aria-hidden", "true");
  for (let index = 0; index < count; index++) {
    const chip = element("span", index < filled ? "report-chip filled" : "report-chip");
    if (ids[index]) chip.title = ids[index];
    grid.append(chip);
  }
  return grid;
}

export function renderProjectReport(target, report) {
  const panels = element("div", "report-panels");
  const strictFirst = report.panels.toSorted((a, b) =>
    Number(b.title === "Strict full-C") - Number(a.title === "Strict full-C"));
  for (const panel of strictFirst) {
    const card = element("section", "report-panel");
    const heading = element("div", "report-heading");
    heading.append(
      element("h3", "", panel.title),
      element("strong", "", (100 * panel.count / report.total).toFixed(1) + "%"),
    );
    card.append(heading, element("p", "meta", panel.count + " / " + report.total + " · " + panel.description));
    if (!panel.groups.length) {
      card.append(chips(report.total, panel.count));
    } else {
      const groups = element("div", "report-groups");
      for (const group of panel.groups) {
        const unit = element("section", "report-unit");
        unit.append(element("h4", "", group.label + " · " + group.ids.length),
          chips(group.ids.length, group.ids.length, group.ids));
        groups.append(unit);
      }
      card.append(groups);
      const remaining = report.total - panel.count;
      if (remaining) {
        const label = panel.remainderLabel;
        card.append(...(label ? [element("h4", "", label + " · " + remaining)] : []), chips(remaining, 0));
      }
    }
    panels.append(card);
  }
  target.replaceChildren(panels,
    element("p", "meta", report.denominatorLabel + " · One square per function · Source main " + report.revision.slice(0, 8)));
}

export function mountProjectReport(details, { enabled, visible, environmentId, get = api }) {
  const body = element("div", "report-body");
  body.setAttribute("aria-live", "polite");
  details.append(body);
  let request;
  function suspend() {
    request?.abort();
    request = undefined;
  }
  async function sync() {
    const key = enabled();
    if (!key || !details.open || !visible()) {
      suspend();
      body.replaceChildren();
      return;
    }
    if (request) return;
    const active = request = new AbortController();
    body.textContent = "Loading report…";
    try {
      const result = await get("/desk/api/reports/" + key, undefined, active.signal);
      if (active !== request) return;
      if (!visible() || !details.open || enabled() !== key) {
        request = undefined;
        return;
      }
      if (result.environmentId !== environmentId || !result.report) {
        body.textContent = "Report unavailable.";
        return;
      }
      renderProjectReport(body, result.report);
    } catch {
      if (active === request) body.textContent = "Report unavailable. Close and reopen Reports to retry.";
    }
  }
  details.addEventListener("toggle", sync);
  return { sync, suspend };
}
