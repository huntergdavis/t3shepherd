import assert from "node:assert/strict";
import test from "node:test";
import { poolradReport } from "../scripts/reports.mjs";
import { renderProjectReport } from "../public/reports.js";

function makeNode(tag) {
  return {
    tag,
    className: "",
    textContent: "",
    children: [],
    attrs: new Map(),
    title: "",
    setAttribute(name, value) { this.attrs.set(name, value); },
    getAttribute(name) { return this.attrs.get(name); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
  };
}

function installDocument() {
  const previous = globalThis.document;
  globalThis.document = { createElement(tag) { return makeNode(tag); } };
  return () => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  };
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

function allText(node) {
  const texts = [];
  walk(node, current => {
    if (typeof current.textContent === "string" && (current.children?.length ?? 0) === 0) {
      texts.push(current.textContent);
    }
  });
  return texts;
}

test("poolradReport rejects strict rows above the total", () => {
  const rows = Array.from({ length: 814 }, (_, index) =>
    `OVL_0086_${index.toString(16).toUpperCase().padStart(4, "0")},docs/re/fixture.md`);
  assert.equal(poolradReport(
    '{"merged_c_callables":415,"locked_denominator":813}',
    "id,evidence_doc\n" + rows.join("\n") + "\n",
    "fixture",
  ), null);
});

test("poolradReport accepts strict rows above the prior bounded count", () => {
  const rows = Array.from({ length: 415 }, (_, index) =>
    `OVL_0086_${index.toString(16).toUpperCase().padStart(4, "0")},docs/re/fixture.md`);
  const report = poolradReport(
    '{"merged_c_callables":402,"locked_denominator":813}',
    "id,evidence_doc\n" + rows.join("\n") + "\n",
    "fixture",
  );
  assert.equal(report.panels.length, 1);
  assert.equal(report.panels[0].title, "Strict full-C");
  assert.equal(report.panels[0].count, 415);
  assert.equal(report.total, 813);
});

test("poolradReport carries remainder label in strict grouped panel metadata", () => {
  const report = poolradReport(
    '{"merged_c_callables":5,"locked_denominator":813}',
    "id,evidence_doc\nOVL_0086_1100,docs/re/fixture.md\nOVL_0086_1200,docs/re/fixture.md\n",
    "deadbeef",
  );
  assert.ok(report, "report should parse");
  const strict = report.panels.find(panel => panel.title === "Strict full-C");
  assert.equal(strict.remainderLabel, "Remaining strict credits");
});

test("grouped report panel remainder label comes from panel metadata", () => {
  const restore = installDocument();
  try {
    const target = makeNode("div");
    renderProjectReport(target, {
      version: 1,
      revision: "deadbeefcafebabe",
      denominatorLabel: "Working census",
      total: 10,
      panels: [
        {
          title: "Bounded callables",
          count: 3,
          groups: [{ label: "Archive and selector · 0802", ids: ["RES_0802_0001", "RES_0802_0002", "RES_0802_0003"] }],
          description: "Grouped count.",
          remainderLabel: "Remaining bounded credits",
        },
      ],
    });
    const texts = allText(target);
    assert.ok(
      texts.includes("Remaining bounded credits · 7"),
      "expected renderer to use panel metadata remainderLabel, got: " +
        texts.filter(t => t.includes("· 7") || t.includes("Remaining")).join(" | "),
    );
    assert.ok(
      !texts.some(t => t === "Remaining strict credits · 7"),
      "renderer must not hard-code strict-credits label for non-strict grouped panels",
    );
  } finally {
    restore();
  }
});
