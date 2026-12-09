import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/usage-report", import.meta.url));
const before = "2026-12-08T10:59:59Z";
const after = "2026-12-08T11:00:00Z";
const privateMarker = "SECRET-SYNTHETIC-NEVER-PRINT";
async function fixture(t, { wal = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "usage-report-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const t3 = join(home, "isolated-t3");
  const claude = join(home, "claude-provider");
  const codex = join(home, "codex-provider");
  const desk = join(home, "desk");
  const env = { HOME: home, PATH: process.env.PATH, DESK_DATA: desk };
  const workspace = join(home, "work");
  async function put(path, value) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  }
  async function jsonl(path, ...rows) {
    await put(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n{invalid\n");
  }
  await put(join(t3, "userdata/settings.json"), JSON.stringify({ providerInstances: {
    "anthropic-lane": { driver: "claudeAgent", environment: [
      { name: "ANTHROPIC_API_KEY", value: privateMarker, sensitive: true },
      { name: "CLAUDE_CONFIG_DIR", value: claude },
    ] },
    "codex-lane": { driver: "codex", config: { homePath: codex } },
  } }));
  await put(join(t3, "userdata/environment-id"), "env");
  const state = new DatabaseSync(join(t3, "userdata/statev2.sqlite"));
  if (wal) state.exec("PRAGMA journal_mode=WAL");
  state.exec(`
    CREATE TABLE projection_projects(project_id, workspace_root);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, payload_json);
    CREATE TABLE orchestration_v2_projection_provider_threads(
      driver, provider_thread_id, provider_session_id, provider_instance_id, thread_id);
    INSERT INTO orchestration_v2_projection_threads VALUES ('t1','p1',NULL), ('t2','p2',NULL);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('claudeAgent','claude-provider-thread','claude-session','anthropic-lane','t1'),
      ('codex','codex-session',NULL,'codex-lane','t2');
  `);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?)").run("p1", workspace);
  state.prepare("INSERT INTO projection_projects VALUES (?, ?)").run("p2", join(workspace, "nested"));
  state.close();
  await mkdir(desk);
  const roles = new DatabaseSync(join(desk, "roles.db"));
  roles.exec(`
    CREATE TABLE bindings(environment_id, project, thread, role, until);
    INSERT INTO bindings VALUES ('env','p1','t1','writer',NULL), ('env','p2','t2','researcher',NULL),
      ('another-env','p1','t1','wrong-environment',NULL);
  `);
  roles.close();
  async function canReadQuiet() {
    const uri = pathToFileURL(join(t3, "userdata/statev2.sqlite"));
    uri.searchParams.set("immutable", "1");
    try {
      const probe = new DatabaseSync(uri.href, { readOnly: true });
      probe.close();
      return true;
    } catch {
      return run("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev",
        "--overlay-src", join(t3, "userdata"), "--tmp-overlay", "/dev/usage-fixture", "--", "/usr/bin/true"])
        .then(() => true, () => false);
    }
  }
  async function invokeRange(...args) {
    return run(cli, ["--t3-home", t3, ...args], { env });
  }
  const invoke = (...args) => invokeRange("--all-history", ...args);
  return { home, claude, codex, workspace, jsonl, invoke, t3, env, canReadQuiet, invokeRange };
}

const claudeRow = ({ time = before, id, request, sessionId = "claude-session", cwd, usage }) => ({
  type: "assistant", sessionId, cwd, timestamp: time, requestId: request,
  message: { id, model: "claude-test", usage, content: privateMarker },
});

const codexEvent = (time, last, cumulative) => ({ type: "event_msg", timestamp: time,
  payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: cumulative } } });

test("deduplicates streamed Claude usage and Codex snapshots without summing cumulative counters", async t => {
  const f = await fixture(t);
  const usage = { input_tokens: 8, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 10 };
  const complete = claudeRow({ time: after, id: "m", request: "r", usage });
  await f.jsonl(join(f.home, ".claude/projects/default/a.jsonl"),
    claudeRow({ id: "m", usage: { input_tokens: 8, output_tokens: 1 } }),
    { ...complete, type: "user" });
  await f.jsonl(join(f.claude, "projects/custom/subagents/b.jsonl"), complete,
    claudeRow({ time: after, request: "r", usage }));
  const last = { input_tokens: 42, cached_input_tokens: 12, output_tokens: 9, reasoning_output_tokens: 4 };
  const cumulative = { input_tokens: 500, cached_input_tokens: 200,
    output_tokens: 100, reasoning_output_tokens: 50, total_tokens: 600 };
  const first = codexEvent(before, last, cumulative);
  await f.jsonl(join(f.codex, "sessions/2026/12/a.jsonl"),
    { type: "session_meta", payload: { id: "codex-session", cwd: f.workspace } },
    { type: "turn_context", payload: { model: "codex-test", instructions: privateMarker } },
    first, { ...first, timestamp: after },
    codexEvent(after, last, { ...cumulative, input_tokens: 542, total_tokens: 651 }),
    codexEvent(after, null, cumulative));
  await f.jsonl(join(f.home, ".codex/sessions/copy.jsonl"),
    { type: "session_meta", payload: { id: "codex-session" } }, first);
  const { stdout, stderr } = await f.invoke("--bucket", "hour", "--json");
  const rows = JSON.parse(stdout);
  const haveMetadata = await f.canReadQuiet();
  const known = value => haveMetadata ? value : null;
  assert.deepEqual(rows, [
    { start: "2026-12-08T10:00:00.000Z", provider: "claude", model: "claude-test", project: known("p1"),
      thread: known("t1"), role: known("writer"), agent: "anthropic-lane", events: 1, input: 8, output: 10,
      cacheWrite: 20, cacheRead: 30, reasoning: null },
    ...["10", "11"].map(hour => ({ start: `2026-12-08T${hour}:00:00.000Z`,
      provider: "codex", model: "codex-test", project: known("p2"), thread: known("t2"), role: known("researcher"),
      agent: "codex-lane", events: 1, input: 30, output: 9, cacheWrite: null, cacheRead: 12, reasoning: 4 })),
  ]);
  assert.doesNotMatch(stdout + stderr, new RegExp(privateMarker));
  const day = JSON.parse((await f.invoke("--json")).stdout);
  assert.equal(day[1].events, 2);
  assert.equal(day[1].input, 60);
  assert.equal(day[1].start, "2026-12-08T00:00:00.000Z");
});

test("uses longest known cwd project, leaves absent identity unknown, and skips symlinked logs", async t => {
  const f = await fixture(t);
  const path = join(f.home, ".claude/projects/plain/a.jsonl");
  await f.jsonl(path, claudeRow({ sessionId: "missing", cwd: join(f.workspace, "nested", "src"),
    id: "first", usage: { input_tokens: 3 } }));
  const skipped = join(f.home, "private", "credential.jsonl");
  await f.jsonl(skipped, claudeRow({ id: "skipped", usage: { input_tokens: 999 } }));
  await symlink(skipped, join(dirname(path), "symlink.jsonl"));
  const [row] = JSON.parse((await f.invoke("--json")).stdout);
  assert.equal(row.project, await f.canReadQuiet() ? "p2" : null);
  assert.equal(row.thread, null);
  assert.equal(row.role, null);
  assert.equal(row.agent, null);
  assert.equal(row.events, 1);
  assert.equal(row.input, 3);
  assert.equal(row.cacheRead, null);
  const { stdout } = await f.invoke();
  assert.match(stdout, /unknown/);
  assert.match(stdout, /cacheWrite/);
  assert.doesNotMatch(stdout, /999|SECRET-SYNTHETIC/);
});

test("discovers Claude homePath using launcher precedence and tilde expansion", async t => {
  const f = await fixture(t);
  const settings = join(f.t3, "userdata/settings.json");
  const config = JSON.parse(await readFile(settings, "utf8"));
  config.providerInstances["anthropic-lane"].config = { homePath: "  ~/claude-home-only  " };
  await writeFile(settings, JSON.stringify(config));
  await f.jsonl(join(f.home, "claude-home-only/projects/example/used.jsonl"),
    claudeRow({ id: "used", usage: { input_tokens: 7 } }));
  await f.jsonl(join(f.claude, "projects/example/overridden.jsonl"),
    claudeRow({ id: "overridden", usage: { input_tokens: 999 } }));
  const rows = JSON.parse((await f.invoke("--json")).stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].input, 7);
  assert.equal(rows[0].agent, "anthropic-lane");
});

test("reports quiet WAL-mode databases without creating source sidecars", async t => {
  const f = await fixture(t, { wal: true });
  const userdata = join(f.t3, "userdata");
  const before = (await readdir(userdata)).sort();
  assert.deepEqual(before, ["environment-id", "settings.json", "statev2.sqlite"]);
  await f.jsonl(join(f.claude, "projects/quiet/used.jsonl"),
    claudeRow({ id: "quiet", usage: { input_tokens: 7 } }));
  const [row] = JSON.parse((await f.invoke("--json")).stdout);
  const haveMetadata = await f.canReadQuiet();
  assert.equal(row.project, haveMetadata ? "p1" : null);
  assert.equal(row.thread, haveMetadata ? "t1" : null);
  assert.equal(row.role, haveMetadata ? "writer" : null);
  assert.deepEqual((await readdir(userdata)).sort(), before);
});

test("reads active committed WAL rows through a read-only mount or leaves attribution unknown", async t => {
  const f = await fixture(t, { wal: true });
  const state = join(f.t3, "userdata/statev2.sqlite");
  const writer = new DatabaseSync(state);
  try {
    writer.exec(`PRAGMA wal_autocheckpoint=0;
      UPDATE orchestration_v2_projection_threads SET thread_id = 'new-thread' WHERE thread_id = 't1';
      UPDATE orchestration_v2_projection_provider_threads SET thread_id = 'new-thread' WHERE thread_id = 't1';`);
    await f.jsonl(join(f.claude, "projects/active/used.jsonl"),
      claudeRow({ id: "active", usage: { input_tokens: 7 } }));
    const files = [state, state + "-wal", state + "-shm"];
    const before = await Promise.all(files.map(file => readFile(file)));
    assert.ok(before[1].length > 0);
    // Check the same mount capability used by the production query without local data.
    const available = await run("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "--", "/usr/bin/true"])
      .then(() => true, () => false);
    const [row] = JSON.parse((await f.invoke("--json")).stdout);
    assert.equal(row.thread, available ? "new-thread" : null);
    assert.equal(row.project, available ? "p1" : null);
    assert.equal(row.input, 7);
    assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
    const directCli = fileURLToPath(new URL("../scripts/usage-report.mjs", import.meta.url));
    const { stdout } = await run(process.execPath, [directCli, "--t3-home", f.t3, "--json", "--all-history"],
      { env: { ...f.env, PATH: join(f.home, "missing-tools") } });
    const [unavailable] = JSON.parse(stdout);
    assert.equal(unavailable.thread, null);
    assert.equal(unavailable.project, null);
    assert.equal(unavailable.input, 7);
    assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
  } finally { writer.close(); }
});

test("defaults to recent usage, supports explicit ranges and full history, and keeps progress on stderr", async t => {
  const f = await fixture(t);
  const file = join(f.claude, "projects/range/usage.jsonl");
  await f.jsonl(file, claudeRow({ id: "old", time: "2000-01-01T00:00:00Z", usage: { input_tokens: 4 } }),
    claudeRow({ id: "recent", time: new Date().toISOString(), usage: { input_tokens: 7 } }));
  const report = await f.invokeRange("--json");
  assert.equal(JSON.parse(report.stdout).reduce((sum, row) => sum + row.input, 0), 7);
  assert.match(report.stderr, /Scanned 1 log files/);
  assert.equal(JSON.parse((await f.invokeRange("--since", "1999-01-01", "--json")).stdout)
    .reduce((sum, row) => sum + row.input, 0), 11);
  assert.equal(JSON.parse((await f.invoke("--json")).stdout).reduce((sum, row) => sum + row.input, 0), 11);
});

test("does not expand a literal tilde in an instance environment override", async t => {
  const f = await fixture(t);
  const settings = join(f.t3, "userdata/settings.json");
  const config = JSON.parse(await readFile(settings, "utf8"));
  const row = config.providerInstances["anthropic-lane"].environment.find(entry => entry.name === "CLAUDE_CONFIG_DIR");
  row.value = "~/claude-provider";
  await writeFile(settings, JSON.stringify(config));
  await f.jsonl(join(f.claude, "projects/unrelated/sample.jsonl"),
    claudeRow({ id: "unrelated", usage: { input_tokens: 999 } }));
  assert.deepEqual(JSON.parse((await f.invoke("--json")).stdout), []);
});

test("preserves quiet rollback database attribution without bwrap", async t => {
  const f = await fixture(t);
  const state = join(f.t3, "userdata/statev2.sqlite");
  const userdata = (await readdir(dirname(state))).sort();
  const before = await readFile(state);
  await f.jsonl(join(f.claude, "projects/rollback/sample.jsonl"),
    claudeRow({ id: "rollback", usage: { input_tokens: 7 } }));
  const directCli = fileURLToPath(new URL("../scripts/usage-report.mjs", import.meta.url));
  const { stdout } = await run(process.execPath, [directCli, "--t3-home", f.t3, "--json", "--all-history"],
    { env: { ...f.env, PATH: join(f.home, "missing-tools"), TMPDIR: tmpdir() } });
  const [row] = JSON.parse(stdout);
  assert.equal(row.project, "p1");
  assert.equal(row.thread, "t1");
  assert.equal(row.role, "writer");
  assert.deepEqual((await readdir(dirname(state))).sort(), userdata);
  assert.deepEqual(await readFile(state), before);
});

test("finds usage markers split across chunks and an unterminated last record", async t => {
  const f = await fixture(t);
  const path = join(f.codex, "sessions", "boundary.jsonl");
  await mkdir(dirname(path), { recursive: true });
  const first = JSON.stringify({ type: "session_meta", payload: { id: "codex-session" } }) + "\n";
  const event = JSON.stringify(codexEvent(after, { input_tokens: 9, cached_input_tokens: 2 }, { total_tokens: 9 }));
  const pad = 256 * 1024 - first.length - event.indexOf('"token_count"') - 4;
  await writeFile(path, first + " ".repeat(pad) + event);
  const [row] = JSON.parse((await f.invoke("--json")).stdout);
  assert.equal(row.events, 1);
  assert.equal(row.input, 7);
  assert.equal(row.cacheRead, 2);
});

// Spell a JSON string token with \u escapes; alternate hex case, which JSON permits.
const escapeToken = (line, word) => line.replaceAll(JSON.stringify(word), '"' + [...word].map((char, index) => {
  const hex = char.charCodeAt(0).toString(16).padStart(4, "0");
  return "\\u" + (index % 2 ? hex.toUpperCase() : hex);
}).join("") + '"');
const escapedClaude = row => escapeToken(escapeToken(JSON.stringify(row), "assistant"), "usage");
const escapedCodex = row => ["session_meta", "turn_context", "token_count"].reduce(escapeToken, JSON.stringify(row));
async function writeLines(path, ...lines) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.join("\n") + "\n");
}

test("selects usage records whose JSON marker fields are escaped", async t => {
  const f = await fixture(t);
  const claude = escapedClaude(claudeRow({ time: after, id: "escaped", usage: { input_tokens: 5, output_tokens: 2 } }));
  assert.doesNotMatch(claude, /"assistant"|"usage"/);
  assert.deepEqual(JSON.parse(claude).message.usage, { input_tokens: 5, output_tokens: 2 });
  await writeLines(join(f.claude, "projects/escaped/a.jsonl"), claude);
  const meta = escapedCodex({ type: "session_meta", payload: { id: "codex-session" } });
  const event = escapedCodex(codexEvent(after, { input_tokens: 9, cached_input_tokens: 2 }, { total_tokens: 9 }));
  assert.doesNotMatch(meta + event, /"session_meta"|"token_count"/);
  assert.equal(JSON.parse(event).payload.type, "token_count");
  await writeLines(join(f.codex, "sessions/escaped.jsonl"), meta, event);
  // The only marker of this record is an escape split across the 256 KiB read boundary.
  const split = JSON.stringify(codexEvent(after, { input_tokens: 4, cached_input_tokens: 1 }, { total_tokens: 4 }))
    .replace('"token_count"', '"\\u0074oken_count"');
  assert.equal(split.split("\\u").length, 2);
  const lead = JSON.stringify({ type: "session_meta", payload: { id: "codex-session" } }) + "\n";
  const pad = 256 * 1024 - lead.length - split.indexOf("\\u") - 2;
  await writeFile(join(f.codex, "sessions/split.jsonl"), lead + " ".repeat(pad) + split + "\n");
  const rows = JSON.parse((await f.invoke("--json")).stdout);
  const byProvider = Object.fromEntries(rows.map(row => [row.provider, row]));
  assert.equal(byProvider.claude.events, 1);
  assert.equal(byProvider.claude.input, 5);
  assert.equal(byProvider.claude.output, 2);
  assert.equal(byProvider.codex.events, 2);
  assert.equal(byProvider.codex.input, 10);
  assert.equal(byProvider.codex.cacheRead, 3);
  if (await f.canReadQuiet()) assert.equal(byProvider.codex.thread, "t2");
});

test("reads in-window events from copied logs whose mtime predates the window", async t => {
  const f = await fixture(t);
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const old = new Date(Date.now() - 30 * 86_400_000);
  const copied = join(f.claude, "projects/copied/a.jsonl");
  await f.jsonl(copied, claudeRow({ time: recent, id: "copied", usage: { input_tokens: 6 } }),
    claudeRow({ time: old.toISOString(), id: "stale", usage: { input_tokens: 100 } }));
  const codexCopy = join(f.codex, "sessions/copied.jsonl");
  await f.jsonl(codexCopy, { type: "session_meta", payload: { id: "codex-session" } },
    codexEvent(recent, { input_tokens: 11, cached_input_tokens: 3 }, { total_tokens: 11 }));
  // As cp -p, rsync -t or touch -d would leave them.
  await utimes(copied, old, old);
  await utimes(codexCopy, old, old);
  const rows = JSON.parse((await f.invokeRange("--json")).stdout);
  const total = field => rows.reduce((sum, row) => sum + (row[field] ?? 0), 0);
  assert.equal(total("events"), 2);
  assert.equal(total("input"), 6 + 8);
  assert.equal(total("cacheRead"), 3);
});

test("default-window event-time totals match a full parse of every log line", async t => {
  const f = await fixture(t);
  const day = 86_400_000;
  const inside = offset => new Date(Date.now() - day + offset * 60_000).toISOString();
  const outside = offset => new Date(Date.now() - 30 * day + offset * 60_000).toISOString();
  const old = new Date(Date.now() - 40 * day);
  const claudeUsage = n => ({ input_tokens: n, output_tokens: n + 1, cache_creation_input_tokens: n + 2,
    cache_read_input_tokens: n + 3 });
  const codexUsage = n => ({ input_tokens: 10 * n, cached_input_tokens: n, output_tokens: n + 1,
    reasoning_output_tokens: 1 });
  const meta = id => JSON.stringify({ type: "session_meta", payload: { id } });
  const files = {
    [join(f.claude, "projects/plain/a.jsonl")]: [
      JSON.stringify(claudeRow({ time: inside(1), id: "c1", usage: claudeUsage(1) })),
      JSON.stringify(claudeRow({ time: outside(1), id: "c2", usage: claudeUsage(50) })), "{invalid"],
    [join(f.claude, "projects/escaped/b.jsonl")]: [
      escapedClaude(claudeRow({ time: inside(2), id: "c3", usage: claudeUsage(2) })),
      escapedClaude(claudeRow({ time: outside(2), id: "c4", usage: claudeUsage(60) }))],
    [join(f.home, ".claude/projects/copied/c.jsonl")]: [
      JSON.stringify(claudeRow({ time: inside(3), id: "c5", usage: claudeUsage(3) })),
      escapedClaude(claudeRow({ time: inside(4), id: "c6", usage: claudeUsage(4) }))],
    [join(f.codex, "sessions/plain.jsonl")]: [meta("codex-session"),
      JSON.stringify(codexEvent(inside(5), codexUsage(5), { total_tokens: 5 })),
      JSON.stringify(codexEvent(outside(5), codexUsage(70), { total_tokens: 70 }))],
    [join(f.codex, "sessions/escaped.jsonl")]: [escapedCodex(JSON.parse(meta("codex-escaped"))),
      escapedCodex(codexEvent(inside(6), codexUsage(6), { total_tokens: 6 }))],
    [join(f.home, ".codex/sessions/copied.jsonl")]: [meta("codex-copied"),
      escapedCodex(codexEvent(inside(7), codexUsage(7), { total_tokens: 7 })),
      JSON.stringify(codexEvent(inside(8), codexUsage(8), { total_tokens: 8 })),
      JSON.stringify(codexEvent(outside(8), codexUsage(80), { total_tokens: 80 }))],
    [join(f.claude, "projects/stale/d.jsonl")]: [
      JSON.stringify(claudeRow({ time: outside(9), id: "c7", usage: claudeUsage(90) }))],
  };
  for (const [path, lines] of Object.entries(files)) {
    await writeLines(path, ...lines);
    if (/copied|stale/.test(path)) await utimes(path, old, old);
  }
  const since = Date.now() - 7 * day;
  const rows = JSON.parse((await f.invokeRange("--json")).stdout);
  // Baseline: parse every line of every log without any prefilter.
  const fields = ["events", "input", "output", "cacheWrite", "cacheRead", "reasoning"];
  const zero = () => Object.fromEntries(fields.map(field => [field, 0]));
  const expected = { claude: zero(), codex: zero() };
  for (const [path, lines] of Object.entries(files)) {
    const text = await readFile(path, "utf8");
    assert.equal(text, lines.join("\n") + "\n");
    for (const line of text.split("\n")) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (Date.parse(row.timestamp) < since) continue;
      if (row.type === "assistant" && row.message?.usage) {
        const usage = row.message.usage;
        Object.entries({ events: 1, input: usage.input_tokens, output: usage.output_tokens,
          cacheWrite: usage.cache_creation_input_tokens, cacheRead: usage.cache_read_input_tokens })
          .forEach(([field, value]) => { expected.claude[field] += value; });
      } else if (row.type === "event_msg" && row.payload?.type === "token_count") {
        const usage = row.payload.info.last_token_usage;
        Object.entries({ events: 1, input: usage.input_tokens - usage.cached_input_tokens,
          output: usage.output_tokens, cacheRead: usage.cached_input_tokens,
          reasoning: usage.reasoning_output_tokens }).forEach(([field, value]) => { expected.codex[field] += value; });
      }
    }
  }
  assert.equal(expected.claude.events, 4);
  assert.equal(expected.codex.events, 4);
  const actual = { claude: zero(), codex: zero() };
  for (const row of rows) for (const field of fields) actual[row.provider][field] += row[field] ?? 0;
  assert.deepEqual(actual, expected);
});
