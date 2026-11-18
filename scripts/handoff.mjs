// Run under the migration operator's own DS identity. Snapshot only the work visible to that identity.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const destination = process.argv[2];
if (!destination) throw new Error("Specify a new, private handoff directory.");
const response = JSON.parse(
  execFileSync(
    "dunkingsheep",
    ["--json", "task", "list", "global", "--limit", "10000"],
    { maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
  ),
);
if (!Array.isArray(response.tasks))
  throw new Error("Task list was unavailable.");
mkdirSync(destination, { mode: 0o700 });
const save = (name, body) =>
  writeFileSync(path.join(destination, name), body, {
    mode: 0o600,
    flag: "wx",
  });
save("visible-tasks.json", JSON.stringify(response, null, 2));
const columns = [
  "DS task",
  "Repository",
  "Title",
  "State",
  "DS assignees",
  "Blocker or owner question",
  "PR",
  "Dependencies",
  "Disposition",
  "Destination issue",
  "T3 role/thread",
  "Next action",
  "Accountable owner",
];
const rows = response.tasks.map((t) => [
  t.id,
  t.repo,
  t.title,
  t.status,
  t.assignees?.join(", "),
  t.block_reason,
  t.pr,
  t.depends_on?.join(", "),
  "",
  "",
  "",
  "",
  "",
]);
function csv(cell) {
  // Avoid opening untrusted task text as a spreadsheet formula.
  let s = String(cell ?? "");
  if (/^[=+@\-\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
}
save(
  "handoff.csv",
  [columns, ...rows].map((row) => row.map(csv).join(",")).join("\r\n") + "\r\n",
);
const ownerQuestions = response.tasks.filter((t) =>
  t.block_reason?.startsWith("needs-owner:"),
);
save(
  "owner-questions.json",
  JSON.stringify(
    ownerQuestions.map((t) => ({
      sourceTask: t.id,
      title: t.title,
      context: t.body,
      reason: t.block_reason,
      repository: t.repo,
      pullRequest: t.pr,
      assignees: t.assignees,
      destinationIssue: null,
      receivingCoordinator: null,
    })),
    null,
    2,
  ),
);
const schedules = JSON.parse(
  execFileSync("dunk-poll", ["--all"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }),
).dunks;
if (!Array.isArray(schedules?.dunks))
  throw new Error("Fleet schedule list unavailable.");
save(
  "schedules.json",
  JSON.stringify(
    { scope: schedules.scope, total: schedules.total, dunks: schedules.dunks },
    null,
    2,
  ),
);
const units = execFileSync(
  "systemctl",
  [
    "--user",
    "list-unit-files",
    "--type=service,timer",
    "--no-pager",
    "--no-legend",
    "--plain",
    "dunkingsheep*",
  ],
  { encoding: "utf8" },
);
const dependencies = [
  [
    "Source",
    "Name or ID",
    "State",
    "Current destination",
    "Disposition",
    "Successor",
    "Accountable owner",
  ],
  ...schedules.dunks.map((d) => [
    "DS schedule",
    d.id,
    d.status,
    d.target_agent || d.target_label || d.target_pane_id,
    "",
    "",
    "",
  ]),
  ...units
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, state] = line.trim().split(/\s+/);
      return ["User unit", name, state, "", "", "", ""];
    }),
];
save(
  "dispatch-handoff.csv",
  dependencies.map((row) => row.map(csv).join(",")).join("\r\n") + "\r\n",
);
console.log(
  JSON.stringify({
    scope: response.scope,
    pane: response.pane_id,
    visible: rows.length,
    ownerQuestions: ownerQuestions.length,
    schedules: schedules.dunks.length,
    dispatchDependencies: dependencies.length - 1,
    destination,
  }),
);
