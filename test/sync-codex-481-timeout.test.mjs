import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const SCRATCH_ROOT = "/home/hunter/workspace/t3shepherd-scratch/lane-481";

test("sync-codex shell read uses 120s while other calls use 15s", async () => {
  const scratch = await mkdtemp(path.join(SCRATCH_ROOT, "case-"));
  const codexRoot = path.join(scratch, "codex");
  const claudeRoot = path.join(scratch, "claude");
  const piDir = path.join(scratch, "pi");
  const desk = path.join(scratch, "desk");
  await mkdir(codexRoot, { recursive: true });
  await mkdir(claudeRoot, { recursive: true });
  await mkdir(piDir, { recursive: true });
  await mkdir(desk, { recursive: true });

  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell") {
      return res.end(
        JSON.stringify({
          projects: [{ id: "p", title: "Pilot", workspaceRoot: scratch }],
          threads: [{ id: "t", projectId: "p", latestRunId: "r" }],
          archivedThreads: [],
        }),
      );
    }
    if (req.url === "/api/orchestration/threads/t/bounded") {
      return res.end(
        JSON.stringify({ projection: { providerThreads: [] } }),
      );
    }
    res.writeHead(404);
    res.end("{}");
  });

  const preload = path.join(scratch, "spy.mjs");
  const log = path.join(scratch, "timeouts.txt");
  await writeFile(log, "");
  await writeFile(
    preload,
    `const fs = await import("node:fs");
const orig = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => {
  try { fs.appendFileSync(process.env.SYNC_CODEX_TIMEOUT_LOG, String(ms) + "\\n"); } catch {}
  return orig(ms);
};
`,
  );

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    await promisify(execFile)(process.execPath, ["scripts/sync-codex.mjs"], {
      env: {
        ...process.env,
        NODE_OPTIONS: "--import=" + preload,
        SYNC_CODEX_TIMEOUT_LOG: log,
        T3_URL: base,
        RECALL_URL: base,
        DESK_DATA: desk,
        T3_CODEX_SESSIONS: codexRoot,
        T3_CLAUDE_PROJECTS: claudeRoot,
        T3_PI_SESSIONS: piDir,
      },
    });
    const raw = await readFile(log, "utf8");
    const timeouts = raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((n) => Number(n));
    assert.ok(timeouts.length >= 2, "expected at least two timeout calls");
    assert.equal(timeouts[0], 120000, "shell read must use 120s");
    for (const ms of timeouts.slice(1)) {
      assert.equal(ms, 15000, "other calls must use 15s");
    }
  } finally {
    if (server.listening) await new Promise((r) => server.close(r));
    await rm(scratch, { recursive: true, force: true });
  }
});
