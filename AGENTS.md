# t3shepherd pilot

Read the private owner rules in `~/.local/share/t3shepard/knowledge/SESSION-DIGEST.md` on the pilot host. During the handoff, also follow the live owner rules in the DS digest. The versioned snapshot records which instructions transferred and retains their original sources.

Use Sheep Recall to consult project history before debugging or retrying. Cite the session or passage you reuse. The project shell client works across providers: use `./scripts/recall search "<query>"` or `./scripts/recall passage <chunk-id>`. The owner and project coordinator decide which work has transferred from DS. Keep one execution owner for each job.

The VP coordinates project coordinators. The project coordinator assigns research, writing and independent review. Preserve the author's identity on each change. Authors propose changes, reviewers accept them, and authors never approve or merge their own work. Use only credentials assigned to your role. Route questions requiring an owner decision to the owner.

Keep production DS installed during the pilot. Preserve active work, use project-specific paths under the workspace for scratch, and keep credentials out of source and logs.

Resolve current role addresses with the read-only team_directory tool, then use your own native T3 thread tools for delivery. Keep the issue and PR links with the assignment. An owner decision belongs in Questions. An approval of a command applies only to the request the owner approved.

Model choice at dispatch (#420, owner P0 2026-12-09): choose each assignment's service from the pacing recommendation (`node scripts/route-task.mjs` or `node scripts/provider-pacing.mjs`), free models first. Never assign a service the report marks capped, stale, reserve-only, short-window full or over pace without a VP- or owner-flagged reserve spike; with no eligible service, ask the VP instead of defaulting to Opus or Codex. The VP's hourly check audits the provider mix against the recommendation. See docs/provider-pacing.md.
