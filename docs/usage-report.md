# Local provider usage

Run `scripts/usage-report` for a terminal table grouped by UTC day. The
default scans the last seven days. Use `--since YYYY-MM-DD` for a UTC
start date or `--all-history` to scan all logs. Date-limited scans use file
modification times to skip older logs and filter usage by event timestamp.
Progress goes to stderr. Use
`scripts/usage-report --bucket hour --json` for hourly JSON. Each row groups
provider, model, project, T3 thread and role, and provider agent. `events`
counts distinct usage records. The report covers local logs and makes no
network requests.

The script reads JSONL under the Claude `projects` and Codex `sessions`
directories in the default homes, active `CLAUDE_CONFIG_DIR` and
`CODEX_HOME`, and known T3 provider configuration. Add
`--t3-home PATH` for another T3 state directory. Role joins use the
environment ID and current registered bindings from the local desk or lane
registry. An exact provider session is preferred, with the deepest matching
T3 workspace or worktree as the project-only cwd fallback. Unknown and
ambiguous fields display as `unknown` or JSON `null`. An agent is a
provider-reported subagent identity when available, or a known T3 provider
instance. Current role bindings cannot reconstruct historical ownership.
Claude's configured `homePath` takes precedence over its instance
`CLAUDE_CONFIG_DIR`, matching the T3 launcher.

Metadata databases are opened without creating or updating source
sidecars. For an active journal, the report uses a read-only mount via
`bwrap`. A quiet database uses SQLite immutable mode, or an ephemeral
`bwrap` overlay on Node builds without SQLite URI support. If a safe read
is unavailable, attribution from that database is unknown. Usage records
still appear in the report. Older Node builds can also read quiet
rollback-mode metadata directly through a read-only SQLite connection.

- `input` is uncached input. Claude reports it directly. For Codex the
  report subtracts cached input from reported input when both are available.
- `cacheWrite` and `cacheRead` are input tokens written to and read from
  cache. Claude supplies these separately. Codex does not supply cache
  writes in token-count events.
- `output` is the reported output total. `reasoning` is a subset of
  output when supplied, not additional output.
- A metric is `null` when none of the grouped records supplied it.
  Otherwise it sums the available values, which can be a partial total.
  Claude streamed snapshots are merged by message or request identity.
  Codex uses `last_token_usage`; cumulative counters only identify
  duplicate snapshots. With no usable cumulative counter, exact
  event timestamp and usage are the duplicate key.

The scan streams JSONL files and spills only usage and attribution fields
to a private temporary SQLite database for deduplication. It removes
that database on completion. It omits
message content, configuration values, log paths, and credentials.
Gateway usage is outside this report.
