#!/usr/bin/env node
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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
    "Resolve current VP or project team role addresses for use with your native T3 thread tools.",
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
const lines = createInterface({ input: process.stdin });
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
        result = { tools: [tool] };
        break;
      case "tools/call": {
        if (req.params?.name !== tool.name) throw new Error("Unknown tool");
        const { project = null, role = null } = req.params.arguments || {};
        const rows = db
          .prepare(
            `SELECT b.project, p.title, p.repository, b.role, b.thread
             FROM bindings b LEFT JOIN project_names p ON p.id=b.project
             WHERE b.until IS NULL AND ($project IS NULL OR b.project=$project
               OR p.title=$project COLLATE NOCASE OR p.repository=$project COLLATE NOCASE
               OR p.canonical=$project COLLATE NOCASE)
             AND ($role IS NULL OR b.role=$role COLLATE NOCASE)
             ORDER BY b.project,b.role`,
          )
          .all({ $project: project, $role: role });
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
