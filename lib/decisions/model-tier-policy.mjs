import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const defaultPath = join(homedir(), ".local/share/t3shepard/knowledge/model-tiers.md");
const tiers = ["FREE", "MID", "FRONTIER"];
const actions = { FREE: "fast", MID: "standard", FRONTIER: "deep" };
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const integer = /^[+\-−]?\d+$/u;
const byTier = (left, right) => tiers.indexOf(left) - tiers.indexOf(right);

class InvalidPolicy extends Error {
  constructor(section, code = "tier-table-malformed") {
    super(code);
    this.section = section;
  }
}

function tableRows(text, header) {
  const section = header[0];
  const cells = line => line.startsWith("|") && line.endsWith("|")
    ? line.slice(1, -1).split(/(?<!\\)\|/u).map(cell => cell.trim())
    : [];
  const lines = text.split(/\r?\n/u).map(line => cells(line.trim()));
  const positions = lines.flatMap((row, index) =>
    header.every((label, col) => row[col] === label) ? [index] : []);
  if (positions.length !== 1) throw new InvalidPolicy(section);
  const [position] = positions;
  const width = lines[position].length;
  const divider = lines[position + 1] ?? [];
  if (divider.length !== width || !divider.every(cell => /^:?-{3,}:?$/u.test(cell))) {
    throw new InvalidPolicy(section);
  }
  const rows = [];
  for (let index = position + 2; lines[index]?.length; index++) {
    if (lines[index].length !== width || lines[index].some(cell => !cell)) throw new InvalidPolicy(section);
    rows.push(lines[index]);
  }
  if (!rows.length) throw new InvalidPolicy(section);
  return rows;
}

function marker(cell, supported, section) {
  const matches = [...cell.matchAll(/<!--\s*t3-tier:\s*([^<>]+?)\s*-->/gu)];
  if (!matches.length) throw new InvalidPolicy(section, "tier-table-missing-marker");
  if (matches.length > 1) throw new InvalidPolicy(section, "tier-table-duplicate-marker");
  const result = {};
  for (const field of matches[0][1].trim().split(/\s+/u)) {
    const [key, value, extra] = field.split("=");
    if (!supported.includes(key) || !value || extra !== undefined) {
      throw new InvalidPolicy(section, "tier-table-unknown-marker");
    }
    const ids = value.split(",");
    if (!ids.every(id => slug.test(id))) throw new InvalidPolicy(section, "tier-table-unknown-marker");
    if (Object.hasOwn(result, key) || new Set(ids).size !== ids.length) {
      throw new InvalidPolicy(section, "tier-table-duplicate-marker");
    }
    result[key] = ids;
  }
  return result;
}

function indexById(entries, section) {
  const index = new Map();
  for (const [key, value] of entries) {
    if (index.has(key)) throw new InvalidPolicy(section, "tier-table-duplicate-marker");
    index.set(key, value);
  }
  return index;
}

function number(cell, section) {
  const value = Number(cell.replace("−", "-"));
  if (!integer.test(cell) || !Number.isSafeInteger(value)) throw new InvalidPolicy(section);
  return value;
}

function bounds(cell, section) {
  const [first, rest] = cell.split(/ (.+)/u);
  const min = number(first, section);
  if (rest === "or less") return [-Infinity, min];
  if (rest === "or more") return [min, Infinity];
  if (rest?.startsWith("to ")) {
    const max = number(rest.slice(3), section);
    if (min <= max) return [min, max];
  } else if (rest === undefined) return [min, min];
  throw new InvalidPolicy(section);
}

function choices(cell, section) {
  const value = cell.replaceAll("**", "").replace(/ \([^()]+\)$/u, "");
  const options = value.split(" or ");
  if (!options.every(tier => tiers.includes(tier)) || options.length !== new Set(options).size) {
    throw new InvalidPolicy(section);
  }
  return options;
}

export function parseFrontierByService(text) {
  const header = ["service", "providerInstanceId", "model", "options"];
  const headerLine = "| " + header.join(" | ") + " |";
  if (!text.split(/\r?\n/u).some(line => line.trim() === headerLine)) return undefined;
  const rows = tableRows(text, header); // existing tier-table parser (model-tier-policy.mjs:19)
  const frontier = {};
  for (const [service, providerInstanceId, model, options] of rows) {
    if (!slug.test(service) || Object.hasOwn(frontier, service)) {
      throw new InvalidPolicy("Frontier by service", "tier-table-duplicate-marker");
    }
    frontier[service] = { providerInstanceId, model, options };
  }
  return frontier;
}

export function parseModelTierPolicy(text) {
  const placementSection = "Who / what";
  const placementRows = tableRows(text, [placementSection, "Tier"]);
  const signalRows = tableRows(text, ["Signal", "Points"]);
  const taskRows = tableRows(text, ["Task", "Typical score", "Tier"]);
  const fixed = indexById(placementRows.map(([label, tier]) => {
    const select = marker(label, ["role", "project", "task", "signal"], placementSection);
    const floor = /^never (FREE|MID); (MID|FRONTIER) at the lowest$/u.exec(tier);
    if (floor ? byTier(floor[1], floor[2]) >= 0 : !tiers.includes(tier)) throw new InvalidPolicy(placementSection);
    const key = Object.keys(select).sort().map(name => name + "=" + [...select[name]].sort().join(",")).join(" ");
    const id = select.signal?.[0] ?? select.task?.[0] ?? select.role?.[0] ?? select.project?.[0];
    return [key, { id, select, tier: floor?.[2] ?? tier, floor: Boolean(floor) }];
  }), placementSection);

  const weights = indexById(signalRows.map(([label, points]) => {
    const { signal } = marker(label, ["signal"], "Signal");
    if (signal.length !== 1) throw new InvalidPolicy("Signal", "tier-table-unknown-marker");
    return [signal[0], number(points, "Signal")];
  }), "Signal");

  const thresholds = tableRows(text, ["Score", "Tier"]).map(([range, tier]) => {
    const options = choices(tier, "Score");
    if (options.length !== 1) throw new InvalidPolicy("Score");
    const [min, max] = bounds(range, "Score");
    return { min, max, tier: options[0] };
  }).sort((a, b) => a.min - b.min);
  if (thresholds.length !== tiers.length || thresholds[0].min !== -Infinity || thresholds.at(-1).max !== Infinity ||
      thresholds.some(({ min, tier }, i) => tier !== tiers[i] || (i > 0 && thresholds[i - 1].max + 1 !== min))) {
    throw new InvalidPolicy("Score");
  }

  const tasks = indexById(taskRows.flatMap(([label, score, tier]) => {
    const { task } = marker(label, ["task"], "Task");
    const options = choices(tier, "Task");
    bounds(score, "Task");
    return task.map(id => [id, { options, typicalScore: score }]);
  }), "Task");
  if ([...text.matchAll(/<!--\s*t3-tier:/gu)].length !== placementRows.length + signalRows.length + taskRows.length) {
    throw new InvalidPolicy("Markers", "tier-table-unknown-marker");
  }

  const roster = indexById(tableRows(text, ["Tier", "Default"]).map(([tier, defaultModel, alternates, howToRun]) => {
    if (!tiers.includes(tier) || !alternates || !howToRun) throw new InvalidPolicy("Roster");
    return [tier, { defaultModel, alternates, howToRun }];
  }), "Roster");
  if (roster.size !== tiers.length) throw new InvalidPolicy("Roster");
  const frontier = parseFrontierByService(text);
  return { fixed: [...fixed.values()], weights, thresholds, tasks, roster, ...(frontier && { frontier }) };
}

// Reload on every call. A rejected edit cannot replace the caller's last valid
// VP snapshot, and a cold caller has only its existing advisory default.
export function createModelTierPolicyReader(path = defaultPath) {
  let policy;
  return () => {
    try {
      policy = parseModelTierPolicy(readFileSync(path, "utf8"));
      return { policy };
    } catch (error) {
      const warning = error instanceof InvalidPolicy ? { code: error.message, section: error.section } :
        { code: error.code === "ENOENT" ? "tier-table-missing" : "tier-table-unreadable" };
      return { policy, warning: { ...warning, usingPrevious: policy !== undefined } };
    }
  };
}

export function recommendModelTier(policy, taskKind, metadata, tierSignals, priorLowerTierFailures) {
  const { role, projectSlug, hasSecurityOrAuthTouch } = metadata;
  if ((tierSignals !== undefined && (!Array.isArray(tierSignals) ||
       tierSignals.some(id => typeof id !== "string" || !slug.test(id)))) ||
      (priorLowerTierFailures !== undefined &&
        (!Number.isSafeInteger(priorLowerTierFailures) || priorLowerTierFailures < 0))) return;
  const signals = new Set(tierSignals);
  if (hasSecurityOrAuthTouch) signals.add("security");
  const inputs = { role: [role], project: [projectSlug], task: [taskKind], signal: [...signals] };
  const fixed = policy.fixed.filter(({ select }) => Object.entries(select).every(([key, ids]) =>
    ids.some(id => inputs[key].includes(id))));
  const placement = fixed.filter(rule => !rule.floor).sort((a, b) => byTier(a.tier, b.tier)).at(-1);
  const floor = fixed.filter(rule => rule.floor).sort((a, b) => byTier(a.tier, b.tier)).at(-1);
  const catalog = policy.tasks.get(taskKind);
  const hasScore = tierSignals !== undefined || priorLowerTierFailures !== undefined;
  let score = 0;
  for (const [id, points] of policy.weights) {
    if (id === "prior-lower-tier-failure") score += points * (priorLowerTierFailures ?? 0);
    else if (signals.has(id)) score += points;
  }
  const scoreTier = policy.thresholds.find(({ min, max }) => min <= score && score <= max)?.tier;
  let tier = placement?.tier ?? (catalog?.options.includes(scoreTier) ? scoreTier : catalog?.options[0]);
  let ruleId = placement?.id ?? (catalog ? taskKind : "score");
  if (!tier && hasScore) tier = scoreTier;
  if (floor && (!tier || byTier(tier, floor.tier) < 0)) {
    tier = floor.tier;
    ruleId = floor.id;
  }
  if (!tier) return;
  return { choice: actions[tier], ruleId, ...(hasScore && { score }),
    ...(catalog && { typicalScore: catalog.typicalScore }), roster: policy.roster.get(tier) };
}

export function rosterForAction(policy, action) {
  return policy?.roster.get(tiers.find(tier => actions[tier] === action));
}
