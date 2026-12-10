#!/usr/bin/env node
import { createReviewTriage } from "../lib/decisions/review-triage.mjs";

const USAGE = `triage-finding.mjs — advisory-only review-finding triage

Usage:
  jq .confirmedBug test/fixtures/review-triage.json | node scripts/triage-finding.mjs
  node scripts/triage-finding.mjs --help

Input (stdin, one JSON object):
  kind            finding kind (e.g. changed_behavior_bug, security_flaw, polish)
  evidence        { verified: boolean, kind: string, ref: "path:line" }
  holdRounds      integer >= 0 (optional, default 0)
  disputed        boolean (optional, default false)

Output (stdout, one JSON object):
  workflow, advisory, disposition, source, confidence, reason,
  needs_human_review, needs_vp_ruling, and related fields.

ADVISORY-ONLY: this tool never labels, blocks, approves, or merges. It only
attaches a calibrated disposition and probability; it does not silently drop
findings and has no review or merge authority.`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const inputCeilingBytes = 8_192;

async function readFinding() {
  if (process.stdin.isTTY || process.argv.length !== 2) return;
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > inputCeilingBytes) return;
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    // The advice will report invalid input without disclosing the payload.
  }
}

const triage = createReviewTriage();
console.log(JSON.stringify(await triage(await readFinding())));