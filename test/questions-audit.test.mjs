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
  assert.equal(result.threadsAttempted, 4);
  assert.equal(result.threadsRead, 2, "failed reads are not counted as read");
  assert.equal(result.errors.length, 2);
  assert.match(result.errors.join(" "), /Broken: offline/);
  assert.match(result.errors.join(" "), /Moved: scope changed/);
});

// The shape T3 itself records (client schema t3-0.1.11-nightly.20261117.4851): questionAnswer is an envelope.
const nativeAnswer = { requestId: "r2", answers: { choice: "Proceed" }, attachmentsByQuestionId: {}, questionTextById: { choice: "Proceed?" } };

test("T3's native questionAnswer envelope yields the recorded answer text, not null", () => {
  assert.equal(answerText(nativeAnswer), "choice: Proceed");
  assert.equal(answerText({ ...nativeAnswer, answers: { a: ["x", "y"], b: "z" } }), "a: x, y\nb: z");
  assert.equal(answerText({ ...nativeAnswer, answers: { a: [{ label: "Option one" }] } }), "a: Option one");
  assert.equal(answerText({ ...nativeAnswer, attachmentsByQuestionId: { choice: [{ name: "f.png" }, { name: "g.png" }] } }), "choice: Proceed\n[2 attachments not shown]");
  assert.equal(answerText({ ...nativeAnswer, answers: {} }), null, "an empty envelope has no text to show");
  assert.equal(answerText({ ...nativeAnswer, answers: { a: { odd: { shape: 1 } } } }), null, "an unreadable value is not guessed");
});

test("a native-shaped answered item is answered with its text, and the question text comes from the envelope when the item lists none", () => {
  const rows = auditEntries(thread, {
    runtimeRequests: [{ id: "r2", kind: "user_input", status: "resolved", createdAt: "2026-11-21T10:00:00Z", resolvedAt: "2026-11-21T11:30:00Z" }],
    turnItems: [{ type: "user_input_request", requestId: "r2", questions: [], questionAnswer: nativeAnswer }],
  });
  assert.equal(rows[0].status, "answered");
  assert.equal(rows[0].answer, "choice: Proceed");
  assert.deepEqual(rows[0].questions, [{ id: "choice", question: "Proceed?" }]);
  assert.equal(rows[0].answeredAt, "2026-11-21T11:30:00Z");
});

test("a resolved runtime request that carries answers is answered even when its turn item has no questionAnswer", () => {
  const rows = auditEntries(thread, {
    runtimeRequests: [{ id: "r5", kind: "user_input", status: "resolved", createdAt: "2026-11-21T10:00:00Z", resolvedAt: "2026-11-21T10:05:00Z", answers: { format: "Markdown" } }],
    turnItems: [{ type: "user_input_request", requestId: "r5", questions: [{ id: "format", question: "Which format?" }] }],
  });
  assert.equal(rows[0].status, "answered", "not closed: the request itself recorded the answer");
  assert.equal(rows[0].answer, "format: Markdown");
  assert.equal(rows[0].answeredAt, "2026-11-21T10:05:00Z");
  const closed = auditEntries(thread, {
    runtimeRequests: [{ id: "r6", kind: "user_input", status: "cancelled", createdAt: "2026-11-21T10:00:00Z", resolvedAt: "2026-11-21T10:01:00Z" }],
    turnItems: [{ type: "user_input_request", requestId: "r6", questions: [{ id: "a", question: "Never answered?" }] }],
  });
  assert.equal(closed[0].status, "closed", "resolved or cancelled with no answer anywhere stays closed");
});

import { selectAuditThreads, AUDIT_OTHER_THREAD_CAP } from "../public/t3.js";

test("selectAuditThreads always reads the priority threads, then the newest others up to the cap, and counts the rest", () => {
  const all = [
    { id: "p1", updatedAt: "2026-01-01" }, { id: "p2", updatedAt: "2026-01-02", archivedAt: "2026-02-01" },
    ...Array.from({ length: 10 }, (_, i) => ({ id: "o" + i, updatedAt: "2026-03-" + String(10 + i) })),
  ];
  const picked = selectAuditThreads(all, ["p1", "p2", "gone", "p1"], 4);
  assert.deepEqual(picked.threads.map((t) => t.id), ["p1", "p2", "o9", "o8", "o7", "o6"], "priority first (deduplicated), then newest-active others");
  assert.deepEqual([picked.priority, picked.others, picked.notRead, picked.missing], [2, 4, 6, 1]);
  assert.equal(AUDIT_OTHER_THREAD_CAP, 300);
  const noCap = selectAuditThreads(all, [], 50);
  assert.equal(noCap.notRead, 0);
  assert.equal(noCap.threads.length, 12, "archived threads are read too");
});

test("readQuestionAudit bounds concurrency, and stops reading when the render is gone without counting unread threads as failures", async () => {
  const threads = Array.from({ length: 40 }, (_, i) => ({ id: "t" + i, projectId: "p" }));
  let inFlight = 0, peak = 0;
  const get = async (tag, { threadId }) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    return { thread: { id: threadId, projectId: "p" }, runtimeRequests: [], turnItems: [] };
  };
  const all = await readQuestionAudit(threads, get, { concurrency: 4 });
  assert.equal(all.threadsRead, 40);
  assert.ok(peak <= 4, "peak " + peak);
  let reads = 0;
  const stopped = await readQuestionAudit(threads, get, { concurrency: 4, isCurrent: () => reads++ < 10 });
  assert.equal(stopped.stopped, true);
  assert.ok(stopped.threadsAttempted < 40);
  assert.equal(stopped.errors.length, 0, "threads that were never read are not failures");
});
