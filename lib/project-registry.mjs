// The three projects the owner tracks separately (docs/status.md, owner decision 2026-11-24,
// SESSION-DIGEST [github-status-per-project]). Nothing here is combined: every consumer takes ONE
// entry and derives every GitHub path, T3 project and board from it.
export const STATUS_LABELS = Object.freeze([
  "in-progress", "in-review", "blocked-owner", "ready-to-deploy", "deployed", "follow-up",
]);

export const BOARD_COLUMNS = Object.freeze([
  "Next", "In progress", "In review", "Ready to deploy", "Blocked on owner", "Done",
]);

const project = entry => Object.freeze(entry);

export const PROJECTS = Object.freeze({
  t3shepherd: project({
    key: "t3shepherd",
    repo: "huntergdavis/t3shepherd",
    t3Project: "t3shepherd",
    board: Object.freeze({ owner: "huntergdavis", number: 1, title: "t3shepherd" }),
    deployed: "deploy-audit",
  }),
  poolrad: project({
    key: "poolrad",
    repo: "huntergdavis/poolrad-decomp",
    t3Project: "poolrad-decomp",
    board: Object.freeze({ owner: "huntergdavis", number: 2, title: "poolrad-decomp" }),
    deployed: "labels",
  }),
  lookingglass: project({
    key: "lookingglass",
    // The PRIVATE tracker holds issues and the board only. The public source repo is never read.
    repo: "huntergdavis/LookingGlassNX-tracker",
    sourceRepo: "huntergdavis/LookingGlassNX",
    t3Project: "LookingGlassNX",
    board: Object.freeze({ owner: "huntergdavis", number: 3, title: "LookingGlassNX" }),
    deployed: "install-receipt",
  }),
});

export function resolveProject(key) {
  if (typeof key !== "string" || !Object.hasOwn(PROJECTS, key)) return null;
  return PROJECTS[key];
}

export const projectKeys = () => Object.keys(PROJECTS);
