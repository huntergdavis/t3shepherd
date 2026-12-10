#!/usr/bin/env node
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModelTierRouter } from "../lib/decisions/model-tier-router.mjs";
import { isApprovalsRole } from "../public/team-roles.js";

// Agents resolve addresses here, then send through their own T3 session.
const db = new DatabaseSync(
  path.join(
    process.env.DESK_DATA ||
      path.join(homedir(), ".local/share/t3shepard/desk"),
    "roles.db",
  ),
  { readOnly: true },
);
const tool = {
  name: "team_directory",
  description:
    "Resolve current VP or project team role addresses. Approvals resolves the environment-wide registered thread.",
  inputSchema: {
    type: "object",
    properties: {
      project: {
        type: "string",
        description: "Project ID, title, or repository name (owner/name).",
      },
      role: { type: "string" },
    },
    additionalProperties: false,
  },
};
const recommendModelTierTool = {
  name: "recommend_model_tier",
  description:
    "Read-only advisory model-tier recommendation for planned repository paths. Offline default only (no live provider calls, no dispatch). Returns JSON advice and any policy warning; callers decide whether to act.",
  inputSchema: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Planned repository-relative paths to evaluate.",
      },
    },
    required: ["paths"],
    additionalProperties: false,
  },
};
const tools = [tool, recommendModelTierTool];
const lines = createInterface({ input: process.stdin });
async function currentEnvironment() {
  const t3 = new URL(process.env.T3_URL || "http://127.0.0.1:3773");
  const response = await fetch(new URL("/.well-known/t3/environment", t3), { redirect: "error", signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error("T3 environment unavailable");
  const { environmentId } = await response.json();
  if (typeof environmentId !== "string" || !environmentId.trim()) throw new Error("T3 environment unavailable");
  return environmentId;
}
for await (const line of lines) {
  let req;
  try {
    req = JSON.parse(line);
    if (req.id === undefined) continue;
    let result;
    switch (req.method) {
      case "initialize":
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "t3shepard-teams", version: "1" },
        };
        break;
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools };
        break;
      case "tools/call": {
        if (req.params?.name === recommendModelTierTool.name) {
          const { paths = null } = req.params?.arguments || {};
          const recommend = createModelTierRouter(undefined, {
            tierTablePath: process.env.MODEL_TIER_TABLE_PATH || undefined,
          });
          const advice = await recommend(paths);
          result = { content: [{ type: "text", text: JSON.stringify(advice) }] };
          break;
        }
        if (req.params?.name !== tool.name) throw new Error("Unknown tool");
        const { project = null, role = null } = req.params.arguments || {};
        const environmentId = await currentEnvironment();
        const approvals = typeof role === "string" && isApprovalsRole(role);
        const hasAuthority = db.prepare("PRAGMA table_info(bindings)").all()
          .some(column => column.name === "approval_authority");
        const authority = hasAuthority ? "b.approval_authority" : "0";
        const rows = db
          .prepare(
            `SELECT b.project, p.title, p.repository, b.role, b.thread, ${authority} AS approvalAuthority
             FROM bindings b LEFT JOIN scoped_project_names p ON p.id=b.project AND p.environment_id=b.environment_id
             WHERE b.environment_id=$environment AND b.until IS NULL AND ($approvals=1 OR $project IS NULL OR b.project=$project
               OR p.title=$project COLLATE NOCASE OR p.repository=$project COLLATE NOCASE
               OR p.canonical=$project COLLATE NOCASE)
             AND ($role IS NULL OR b.role=$role COLLATE NOCASE)
             AND (lower(b.role)<>'approvals' OR ${authority}=1)
             ORDER BY b.project,b.role`,
          )
          .all({ $environment: environmentId, $project: project, $role: role, $approvals: Number(approvals) })
          .map(({ approvalAuthority, ...binding }) => approvalAuthority === 1
            ? { ...binding, approvalAuthority, scope: "environment" }
            : binding);
        if (approvals && rows.length > 1) throw new Error("Approvals binding is ambiguous");
        if (await currentEnvironment() !== environmentId) throw new Error("T3 environment changed");
        result = { content: [{ type: "text", text: JSON.stringify(rows) }] };
        break;
      }
      default:
        throw new Error("Unsupported method");
    }
    console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
  } catch {
    console.log(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req?.id ?? null,
        error: { code: -32602, message: "Invalid team directory request" },
      }),
    );
  }
}
db.close();
