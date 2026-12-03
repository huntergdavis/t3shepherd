#!/usr/bin/env node
import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { kevTrainingRevision, maxDecisionOutcomeExportBytes, projectKevOutcomeFixtures } from "../lib/decision-learn.mjs";

async function readRedactedOutcomes() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxDecisionOutcomeExportBytes) throw new RangeError("Redacted export exceeds 16 KiB");
    chunks.push(chunk);
  }
  // Preserve any BOM so the canonical v1 parser can reject it.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes));
}

async function publishExport(destination, jsonl) {
  const directory = await mkdtemp(join(dirname(destination), ".decision-learn-"));
  try {
    const staged = join(directory, "export.jsonl");
    await writeFile(staged, jsonl, { flag: "wx", mode: 0o600, flush: true });
    // Publish the complete file atomically and fail if the destination exists.
    await link(staged, destination);
  } finally {
    await rm(directory, { force: true, recursive: true }).catch(() => {
      console.error("Could not remove the private Kev staging directory.");
    });
  }
}

async function exportKev(destination) {
  let output;
  try {
    output = projectKevOutcomeFixtures(await readRedactedOutcomes(), kevTrainingRevision);
  } catch {
    console.error("Expected 1–100 canonical redacted v1 JSONL records on stdin, up to 16 KiB.");
    return 1;
  }

  try {
    await publishExport(destination, output);
    return 0;
  } catch {
    console.error("Could not publish the Kev export to a new file.");
    return 1;
  }
}

// The redacted projection already represents one scope and carries no scope identifiers.
const [command, outFlag, destination, ...extra] = process.argv.slice(2);
if (command !== "export-kev" || outFlag !== "--out" || !destination ||
    destination.startsWith("-") || extra.length > 0 || process.stdin.isTTY) {
  console.error("Run node scripts/decision-learn.mjs export-kev --out <new-kev.jsonl> < redacted-v1.jsonl");
  process.exitCode = 2;
} else {
  process.exitCode = await exportKev(destination);
}
