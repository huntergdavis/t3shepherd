import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { prepareRoleHistory, ROLE_HISTORY_LIMIT } from "../lib/role-history.mjs";

const seeded = () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE bindings (id INTEGER PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, thread TEXT NOT NULL,
    since TEXT DEFAULT CURRENT_TIMESTAMP, until TEXT, environment_id TEXT, approval_authority INTEGER)`);
  const add = db.prepare("INSERT INTO bindings(project,role,thread,since,until,environment_id) VALUES(?,?,?,?,?,?)");
  return { db, add };
};

test("role history lists replaced VP and Coordinator bindings for one environment, newest replacement first", () => {
  const { db, add } = seeded();
  add.run("p", "VP", "vp-old", "2026-11-01", "2026-11-10", "env-A");
  add.run("p", "Coordinator", "coord-old", "2026-11-02", "2026-11-12", "env-A");
  add.run("p", "coordinator", "coord-older", "2026-10-01", "2026-11-05", "env-A");
  add.run("p", "VP", "vp-current", "2026-11-10", null, "env-A"); // active: not history
  add.run("p", "Writer", "writer-old", "2026-11-01", "2026-11-11", "env-A"); // not an owner-facing role
  add.run("p", "VP", "vp-other-env", "2026-11-01", "2026-11-13", "env-B"); // another environment
  const rows = prepareRoleHistory(db).all("env-A");
  assert.deepEqual(rows.map((r) => r.thread), ["coord-old", "vp-old", "coord-older"]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["project", "role", "since", "thread", "until"], "no approval authority or other columns leave the database");
  assert.deepEqual(prepareRoleHistory(db).all("env-none"), []);
});

test("role history is bounded to the newest 500", () => {
  const { db, add } = seeded();
  for (let i = 0; i < 520; i++) add.run("p", "VP", "t" + i, "2026-01-01", "2026-02-" + String(1 + (i % 28)).padStart(2, "0") + "T00:00:" + String(i % 60).padStart(2, "0"), "env-A");
  const rows = prepareRoleHistory(db).all("env-A");
  assert.equal(rows.length, ROLE_HISTORY_LIMIT);
  assert.equal(ROLE_HISTORY_LIMIT, 500);
});
