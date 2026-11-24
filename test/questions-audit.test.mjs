import assert from "node:assert/strict";
import test from "node:test";
import { answerText, auditEntries, readQuestionAudit } from "../public/t3.js";

test("answerText renders strings, id maps, arrays and says nothing it cannot read", () => {
  assert.equal(answerText(null), null);
  assert.equal(answerText(undefined), null);
  assert.equal(answerText("Yes"), "Yes");
  assert.equal(answerText(7), "7");
  assert.equal(answerText({ format: "Markdown" }), "format: Markdown");
  assert.equal(answerText({ a: "one", b: "two" }), "a: one\nb: two");
  assert.equal(answerText([{ id: "a", value: "x" }, { id: "b", answer: "y" }]), "a: x\nb: y");
  assert.equal(answerText({ choice: ["x", "y"] }), "choice: x, y");
  assert.equal(answerText({ nested: { deeper: 1 } }), null, "an unknown shape is not guessed at");
  assert.equal(answerText([]), null);
});

const thread = { id: "t1", projectId: "p1", title: "Coordinator" };
test("auditEntries joins requests with their question items and classifies pending, answered and closed", () => {
  const projection = {
    runtimeRequests: [
      { id: "r1", kind: "user_input", status: "pending", createdAt: "2026-11-22T10:00:00Z" },
      { id: "r2", kind: "user_input", status: "resolved", createdAt: "2026-11-21T10:00:00Z" },
      { id: "r3", kind: "user_input", status: "cancelled", createdAt: "2026-11-20T10:00:00Z" },
      { id: "r4", kind: "permission", status: "pending", createdAt: "2026-11-19T10:00:00Z" },
    ],
    turnItems: [
      { type: "user_input_request", requestId: "r1", questions: [{ id: "a", question: "Pending?" }] },
      { type: "user_input_request", requestId: "r2", questions: [{ id: "a", question: "Done?" }], questionAnswer: { a: "Yes" } },
      { type: "user_input_request", requestId: "r3", questions: [{ id: "a", header: "Cancelled?" }] },
      { type: "user_input_request", requestId: "orphan", createdAt: "2026-11-01T00:00:00Z", questions: [{ id: "a", question: "No runtime row" }], questionAnswer: "ok" },
      { type: "message", requestId: "ignored" },
    ],
  };
  const rows = auditEntries(thread, projection);
  assert.deepEqual(rows.map((r) => [r.id, r.status]), [["r1", "pending"], ["r2", "answered"], ["r3", "closed"], ["orphan", "answered"]], "permission requests are not questions");
  assert.equal(rows[1].answer, "a: Yes");
  assert.equal(rows[2].questions[0].question, "Cancelled?");
  assert.equal(rows[3].createdAt, "2026-11-01T00:00:00Z");
  assert.ok(rows.every((r) => r.projectId === "p1" && r.thread === thread));
});

test("a pending request whose item already carries an answer is answered, and a missing answer shape is flagged, not invented", () => {
  const rows = auditEntries(thread, {
    runtimeRequests: [{ id: "r1", kind: "user_input", status: "pending", createdAt: "2026-11-22T10:00:00Z" }],
    turnItems: [{ type: "user_input_request", requestId: "r1", questions: [], questionAnswer: { weird: { shape: true } } }],
  });
  assert.equal(rows[0].status, "answered");
  assert.equal(rows[0].answer, null);
  assert.equal(rows[0].answerRecorded, true);
});

test("readQuestionAudit sorts newest first across threads, reads each thread once, and keeps going past a failure or a scope change", async () => {
  const calls = [];
  const threads = [thread, { id: "t2", projectId: "p2", title: "VP" }, { id: "t3", projectId: "p3", title: "Broken" }, { id: "t4", projectId: "p4", title: "Moved" }];
  const get = async (tag, payload) => {
    calls.push([tag, payload.threadId]);
    if (payload.threadId === "t3") throw new Error("offline");
    const id = payload.threadId;
    if (id === "t4") return { thread: { id: "t4", projectId: "elsewhere" }, runtimeRequests: [], turnItems: [] };
    return { thread: { id, projectId: id === "t1" ? "p1" : "p2" }, runtimeRequests: [{ id: "r-" + id, kind: "user_input", status: "pending", createdAt: id === "t1" ? "2026-11-20T00:00:00Z" : "2026-11-22T00:00:00Z" }], turnItems: [] };
  };
  const result = await readQuestionAudit(threads, get);
  assert.deepEqual(result.rows.map((r) => r.id), ["r-t2", "r-t1"], "newest first");
  assert.deepEqual(calls.map((c) => c[0]), Array(4).fill("orchestration.getThreadProjection"), "only the read-only projection call is made");
  assert.equal(result.threadsRead, 4);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors.join(" "), /Broken: offline/);
  assert.match(result.errors.join(" "), /Moved: scope changed/);
});
