import { DatabaseSync } from "node:sqlite";
import { opencodeSource } from "../lib/opencode-source.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

test("capture resumes after a failed ingest and only accepts Pi files inside its configured root", async () => {
  const scratch = await mkdtemp(path.join(process.cwd(), ".ingest-test-"));
  const codex = "01900000-0000-7000-8000-000000000001";
  const claude = "aaaaaaaa-1111-4000-8000-aaaaaaaaaaaa";
  const day = new Date(parseInt(codex.replaceAll("-", "").slice(0, 12), 16))
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "/");
  const piDir = path.join(scratch, "pi");
  const pi = path.join(piDir, "session.jsonl");
  const escaped = path.join(piDir, "unrelated.jsonl");
  const files = [
    path.join(scratch, "codex", day, "rollout-" + codex + ".jsonl"),
    path.join(scratch, "claude", "-work-repo", claude + ".jsonl"),
    pi,
  ];
  const refs = [
    ["codex", codex],
    ["claudeAgent", claude],
    ["pi", pi],
    ["pi", escaped],
  ];
  const accepted = [];
  let failClaude = true;
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell")
      return res.end(
        JSON.stringify({
          projects: [{ id: "p", title: "Pilot", workspaceRoot: "/work/repo" }],
          threads: [{ id: "t", projectId: "p", latestRunId: "r" }],
          archivedThreads: [],
        }),
      );
    if (req.url === "/api/orchestration/threads/t/bounded")
      return res.end(
        JSON.stringify({
          projection: {
            providerThreads: refs.map(([driver, nativeId]) => ({
              nativeThreadRef: { driver, nativeId },
            })),
          },
        }),
      );
    if (req.url !== "/v1/ingest") {
      res.writeHead(404);
      return res.end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    if (data.harness === "claude" && failClaude) {
      res.writeHead(503);
      return res.end("{}");
    }
    accepted.push(data);
    res.end("{}");
  });
  try {
    for (const file of files) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{}\n");
    }
    const outside = path.join(scratch, "outside.jsonl");
    await writeFile(outside, "{}\n");
    await symlink(outside, escaped);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const run = () =>
      promisify(execFile)(process.execPath, ["scripts/sync-codex.mjs"], {
        env: {
          ...process.env,
          T3_URL: base,
          RECALL_URL: base,
          T3SHEPHERD_DESK_DATA: path.join(scratch, "desk"),
          T3_CODEX_SESSIONS: path.join(scratch, "codex"),
          T3_CLAUDE_PROJECTS: path.join(scratch, "claude"),
          T3_PI_SESSIONS: piDir,
        },
      });
    await assert.rejects(run());
    failClaude = false;
    await run();
    await run();
    assert.deepEqual(
      accepted,
      files.map((file, index) => ({
        path: file,
        harness: ["codex", "claude", "pi"][index],
        project: "Pilot",
      })),
    );
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
});

test("OpenCode handoff includes a single native session and refreshes its snapshot when that session advances", async () => {
  const scratch = await mkdtemp(path.join(process.cwd(), ".ingest-test-"));
  const file = path.join(scratch, "live.db");
  const source = new DatabaseSync(file);
  const dir = path.join(scratch, "exports");
  try {
    source.exec(`CREATE TABLE session(id,title,directory,time_created,time_updated);
      CREATE TABLE message(id,session_id,time_created,time_updated,data);
      CREATE TABLE part(id,message_id,session_id,time_created,time_updated,data);`);
    for (const id of ["ses_pilot", "ses_neighbour"]) {
      source
        .prepare("INSERT INTO session VALUES(?,?,?,?,?)")
        .run(id, id, "/pilot", 1, 1);
      source
        .prepare("INSERT INTO message VALUES(?,?,?,?,?)")
        .run(id, id, 1, 1, '{"role":"user"}');
      source
        .prepare("INSERT INTO part VALUES(?,?,?,?,?,?)")
        .run(id, id, id, 1, 1, JSON.stringify({ text: id, type: "text" }));
    }
    const capture = () => opencodeSource(file, dir, "ses_pilot");
    const output = await capture();
    function readParts() {
      const db = new DatabaseSync(output, { readOnly: true });
      try {
        assert.deepEqual(
          db
            .prepare("SELECT id FROM session")
            .all()
            .map((row) => row.id),
          ["ses_pilot"],
        );
        return db
          .prepare("SELECT data FROM part ORDER BY time_created")
          .all()
          .map((row) => JSON.parse(row.data).text);
      } finally {
        db.close();
      }
    }
    assert.deepEqual(readParts(), ["ses_pilot"]);
    const initial = (await stat(output)).ino;
    assert.equal(await capture(), output);
    assert.equal((await stat(output)).ino, initial);
    source
      .prepare("INSERT INTO part VALUES(?,?,?,?,?,?)")
      .run(
        "next",
        "ses_pilot",
        "ses_pilot",
        2,
        2,
        '{"type":"text","text":"continued"}',
      );
    assert.equal(await capture(), output);
    assert.deepEqual(readParts(), ["ses_pilot", "continued"]);
    assert.equal(await opencodeSource(file, dir, "ses_missing"), undefined);
  } finally {
    source.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
