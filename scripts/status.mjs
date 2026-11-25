#!/usr/bin/env node
// Deterministic per-project status (#130). One project per run; there is no combined view.
//   scripts/status.sh <t3shepherd|poolrad|lookingglass> [--json]
// Exit: 0 complete, 2 usage, 3 a section was unavailable, 4 cross-project data refused.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGh } from "../lib/project-gh.mjs";
import { runStatusCli } from "../lib/project-status.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const { code, stdout, stderr } = await runStatusCli(process.argv.slice(2), { gh: createGh(), repoRoot });
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
