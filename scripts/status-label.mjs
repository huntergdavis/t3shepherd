#!/usr/bin/env node
// Status label and board hooks for ONE project (#130). One JSON line per command on stdout.
//   assign      --project P --issue N --state in-progress|in-review      (coordinators, when they assign)
//   merged      --project P --pr N [--issue N ...]                        (merge broker, after a verified merge)
//   deployed    --project P (--sha FULL_SHA and/or --issue N ...)  (deploy tool, after a verified deploy)
//   setup-board --project P                                               (idempotent: the six board columns)
// Add --no-board to skip the board. Exit 0 ok, 2 refusal or bad arguments, 4 cross-project data, 1 internal.
// The GitHub identity is whatever `gh` is authenticated as; callers set GH_TOKEN for their own role.
import { createGh } from "../lib/project-gh.mjs";
import { runLabelCli } from "../lib/status-labels.mjs";

const { code, stdout } = await runLabelCli(process.argv.slice(2), { gh: createGh() });
process.stdout.write(stdout);
process.exitCode = code;
