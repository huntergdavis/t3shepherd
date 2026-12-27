# Planned T3 restart (#594, part of #576)

T3's memory grows about 0.31 GiB/h, so the owner may choose a planned quiet-hour
restart over waiting for a heap failure. This change **prepares** that restart and
**arms nothing**. No unit is installed, enabled or started by the repository, and the
shipped timer has no schedule, so even an installed timer never fires until the owner
sets a time.

Files:

- `scripts/planned-t3-restart.mjs`, `lib/planned-t3-restart.mjs` (flow, effects injected),
  `lib/planned-t3-restart-host.mjs` (host adapters).
- `packaging/t3shepherd-planned-t3-restart.service` and `.timer`.
- `test/planned-t3-restart.test.mjs`: offline, with fakes for every branch.

The job runs **outside T3**, from the systemd user manager. The service has no
`Wants=`, `Requires=`, `BindsTo=` or `PartOf=` on `t3shepard-t3.service`, so restarting
T3 does not stop it. Never start it from inside a T3 agent thread unless the owner has
approved a live restart.

## What a run does

1. **Pre-check (read only).** No run in `preparing`, `starting`, `running` or `waiting` on a live
   (not archived, not deleted) thread, read from T3's `statev2.sqlite` with a read-only
   connection, and the Switch device detached (see "Switch probe"). If either is not
   true it checks again every minute.
   - **Up to 30 minutes:** both must be clear.
   - **From 30 minutes:** running and waiting turns may be cut off, and so may an
     **unknown** Switch state (the probe could not tell): the restart goes ahead and the
     message says "Switch state unknown: <reason>".
   - **Switch known to be attached:** it keeps waiting, up to 60 minutes in total, and
     restarts the moment the Switch is detached (or unknown).
   - **At 60 minutes, Switch still attached:** if T3's RSS + swap is **above 6.5 GiB**
     (the monitor's latest fresh sample for the current MainPID in
     `desk/provider-alarm/t3-memory-history.ndjson`, else `/proc/<MainPID>/status`) it
     restarts anyway and the message says so. Otherwise T3 is **not** restarted: the run
     fails loud (exit 7), records the state, and still sends its one message ("not
     restarted, Switch attached, T3 memory X GiB"). Memory that cannot be read never
     forces a restart.

   The last read before a restart is the list of threads recorded as cut off. A run in
   `waiting` (parked on an approval or question card) blocks like a running turn and is
   listed as cut off if the restart is forced, because the restart drops the pending card.
   The message lists running turns and waiting runs separately.
   `queued` is not running.
   An unreadable turn state counts as busy and is reported as "unknown".
2. **Restart** `t3shepard-t3.service` with `systemctl --user restart`. That unit name is
   a constant, not a setting. No data migration, no backup, no rollback. (Upgrade mode,
   below, replaces steps 2 to 4 when, and only when, its two keys are set.)
3. **Health**, templated on the 0.1.17 upgrade script's checks without its stop, copy or
   link steps: wait up to 5 minutes for the descriptor
   (`http://127.0.0.1:3773/.well-known/t3/environment`, loopback only) to answer with a
   `serverVersion`, ending early if the unit enters `failed`. Then 12 tries 5 seconds
   apart; at least 3 must answer. Otherwise the run fails loud (exit 3).
4. **Helpers reconnected** (read only), within 6 minutes (a full shell read takes
   32-61 s live against a 120 s limit, then the start, ticket and a 30 s reconnect backoff): the Desk warm bootstrap
   (`t3shepherd.service`), the approval watcher and the completion wake must each have an
   active unit and a subscription-alert state file (`lib/subscription-alerts.mjs`,
   under `DESK_DATA`) written **after the restart began** with no open outage
   (`disconnectedAt: null`). Those files are rewritten on every verified fresh snapshot,
   so this shows a fresh snapshot after the restart. A helper without that state file
   (alerts not configured) fails this step by design.
5. **One message to the VP.** The VP thread is resolved at run time with the
   `team_directory` tool (`scripts/team-mcp.mjs`, role `VP`, exactly one binding) and the
   message is sent with `t3 thread send`. It lists the threads whose turn was cut off,
   whether the run waited and was forced, the Switch state, the health count and the
   helper results. There is exactly one send attempt per run, so a delivery error can
   never produce a second message; the text is kept in the run record instead.

Output: silent on success. On failure one line on stderr and a non-zero exit, which
also leaves the unit in `failed`. No environment is ever printed.

| Exit | Meaning |
|---|---|
| 0 | Restarted, healthy, helpers reconnected, message delivered |
| 1 | The restart command failed (T3 may be down) |
| 2 | Not configured, or bad usage |
| 3 | Health: fewer than 3 of 12 answers |
| 4 | A helper did not reconnect |
| 5 | The VP message was not delivered |
| 6 | The VP thread could not be resolved (nothing sent) |
| 7 | Not restarted: the Switch was still attached after 60 minutes and T3 memory was not above 6.5 GiB |
| 8 | Upgrade mode: the upgrade was not done (preflight failed, aborted before the switch, or rolled back); the old runtime is healthy |
| 9 | Upgrade mode: rollback failed, or the old runtime did not come back healthy (loud; the backup is left untouched) |
| 10 | Upgrade mode: upgraded, but the backup's quick_check failed (the backup is not safe to restore) |

The earliest failure sets the exit code. Every run, including failures, writes
`last-run.json` (mode 0600) in the state directory with the outcome, the cut-off
threads and the full message text.

## Switch probe

`scripts/switch-attached-probe.sh` is the default probe. It is read only: it runs `ss`,
`pgrep`, `find` and `timeout` and nothing else, never touches the Switch, and is silent
unless it answers "unknown". Each condition is ignored when its setting is unset:

| Condition | Setting | True when |
|---|---|---|
| Connection | `T3_RESTART_SWITCH_IP` | `ss -tnH state established dst <address>` prints anything: an established TCP connection from this PC to the Switch, on any port |
| Process | `T3_RESTART_SWITCH_RUN_PATTERN` | `pgrep -af <pattern>` finds a process other than the probe and its caller |
| Recent file | `T3_RESTART_SWITCH_RUN_DIR_GLOB` and `T3_RESTART_SWITCH_RUN_RECENT_MINUTES` (default 20) | a regular file in a matched run directory, or in one of its own subfolders, was modified within the window |

The recent-file condition covers the gaps of several minutes between runs, when the
connection is closed and no process is alive. It searches only the matched directories
(`find <dirs> -maxdepth 2 -type f -mmin -N -print -quit`), looks at file times only and never
reads contents, stops at the first hit, and is cut off after 10 seconds (a timeout is an error
for that condition). Run directories can hold tens of thousands of files. The glob is
expanded by the probe; it cannot contain spaces.

Answer: **any** configured condition true gives exit 1 (attached); **all** configured conditions
false gives exit 0 (detached); otherwise exit 2 (unknown) with a one-line reason on stderr: some
condition errored and none was true, nothing is configured, or a value is malformed (for example
"ss failed; recent-file search timed out"). The planned restart reports unknown as "Switch state
unknown: <reason>" and, after 30 minutes, does not let it hold the restart back.
`T3_RESTART_SWITCH_CHECK` can name a different read-only executable with the same exit codes;
the settings are then unused.

## Configuration

`~/.config/t3shepherd/planned-t3-restart.env` (plain `KEY=VALUE`, paths, addresses and patterns
only, no credentials), read through the unit's `EnvironmentFile=`. The Switch settings are
host-specific and are deliberately not in this public repository; the examples below are
generic:

| Key | Default |
|---|---|
| `T3_RESTART_SWITCH_IP` | none, condition off. Example: `192.0.2.7` (any port counts) |
| `T3_RESTART_SWITCH_RUN_PATTERN` | none, condition off. An extended regex for the run driver's command line, e.g. `python3?.*(job-a\|job-b)\.py` |
| `T3_RESTART_SWITCH_RUN_DIR_GLOB` | none, condition off. e.g. `/path/to/scratch-*run*` |
| `T3_RESTART_SWITCH_RUN_RECENT_MINUTES` | `20` |
| `T3_RESTART_SWITCH_CHECK` | the bundled `scripts/switch-attached-probe.sh`; an absolute path to override it |
| `T3_RESTART_T3_HOME` | `~/.local/share/t3shepard/t3` |
| `T3_RESTART_DESK_DATA` | `~/.local/share/t3shepard/desk` |
| `T3_RESTART_DESCRIPTOR_URL` | `http://127.0.0.1:3773/.well-known/t3/environment` |
| `T3_RESTART_CLI` | `~/.local/bin/t3` |
| `T3_RESTART_CLI_HOME` | none (the `--base-dir` of the CLI profile that sends the message) |
| `T3_RESTART_STATE_DIR` | `~/.local/state/t3shepherd/planned-restart` |

Only the four `T3_RESTART_SWITCH_*` probe settings are passed to the probe, with a bare
`PATH`. With none of them set the bundled probe answers "unknown", so the restart then
proceeds after 30 minutes without a Switch check. If a value in the file is in a quoted
form, systemd's `EnvironmentFile=` rules apply (quote values with spaces or `|`).

## Time budget

`TimeoutStartSec=5400` (90 minutes) covers the worst case, about 75 minutes:

| Step | Longest |
|---|---|
| Pre-check (30 min for turns, then up to 30 more for the Switch) | 60 min |
| Wait for the descriptor | 5 min |
| 12 health tries, 5 s apart | 1 min |
| Helpers reconnect | 6 min |
| VP lookup and one send (`t3 thread send` has a 180 s limit) | about 3 min |

The test suite fails if the timeout drops below this total plus 10 minutes.

## Check without restarting

```sh
node scripts/planned-t3-restart.mjs --check
```

A read-only preflight. It prints the running turns (including `waiting`), the Switch state,
whether the VP thread resolves through `team_directory`, T3 memory (informational), and whether each of the three helper
state files (`desk/warm-bootstrap/subscription-alert.json`,
`desk/approval-broker/subscription-alert-approval-watcher.json`,
`desk/completion-wake/subscription-alert-completion-wake.json`) exists and parses. It does not
restart, does not send anything, and does not check that a helper's unit is active or that its
file is fresh: those only mean something after a restart. Exit 0 only when idle, the Switch is
detached, the VP resolves and all three files are readable; otherwise 1. Run it from a shell,
not from a T3 agent, if the owner wants the live answer.

## Arm (owner decision: the time)

Nothing below happens until the owner approves a time.

```sh
install -d ~/.config/systemd/user ~/.config/t3shepherd
cp packaging/t3shepherd-planned-t3-restart.service packaging/t3shepherd-planned-t3-restart.timer ~/.config/systemd/user/
$EDITOR ~/.config/t3shepherd/planned-t3-restart.env       # the T3_RESTART_SWITCH_* conditions
systemctl --user edit t3shepherd-planned-t3-restart.timer # add the schedule, for example:
#   [Timer]
#   OnCalendar=*-*-* 04:00:00 America/Los_Angeles
systemctl --user daemon-reload
node scripts/planned-t3-restart.mjs --check               # optional, read only
systemctl --user enable --now t3shepherd-planned-t3-restart.timer
systemctl --user list-timers t3shepherd-planned-t3-restart.timer   # confirm the next run
```

The service's `WorkingDirectory` is `%h/workspace/t3shepard-current`; point it at the
deployed release that contains this script.

## Disarm

```sh
systemctl --user disable --now t3shepherd-planned-t3-restart.timer
systemctl --user list-timers --all | grep planned-t3-restart   # expect nothing
```

To remove it completely, delete the two unit files and the timer drop-in
(`~/.config/systemd/user/t3shepherd-planned-t3-restart.timer.d`), then
`systemctl --user daemon-reload`. Disabling the timer during a run does not stop a run
already in progress; `systemctl --user stop t3shepherd-planned-t3-restart.service`
does, and is safe only before the restart step.

## When T3 stays down, and the restart client's timeout

- **The VP message needs a running T3.** It is sent with `t3 thread send`, which talks to the
  server, and the VP thread is resolved through the same environment descriptor. If T3 stays
  down (the restart fails, or health fails with no answers), the message cannot be delivered.
  The outcome is then only the exit code (1 or 3), the one stderr line, the failed unit and
  `last-run.json` in the state directory, which holds the outcome, the cut-off threads and the
  full message text. There is exactly one send attempt, so nothing is retried or resent later.
- **`systemctl --user restart` has a 180 s client timeout.** The script kills only its
  `systemctl` client after 180 s. systemd's own restart job is not cancelled, so T3 may still
  come up afterwards. The run counts the restart as failed (exit 1, no health or helper check)
  and says so in the message and record. After an exit 1, check
  `systemctl --user status t3shepard-t3.service` before doing anything else; do not simply
  re-run the job.

## Limits and open points

- A run row stuck in `running` or `waiting` for a thread with no live process (an earlier crash)
  makes the pre-check wait the full 30 minutes, then restart anyway (if the Switch is
  detached). It is then listed as cut off.
- Turns cut off by the restart do not resume by themselves. The message tells the VP
  which ones to restart.
- The helper check relies on the existing subscription-alert state files; it does not
  read any logs, tokens or credentials.
- A probe that cannot tell (exit 2) does not hold the restart back: after 30 minutes the
  restart goes ahead and the message says why. Configure at least one condition, and check the
  answer with `--check` first, so an unknown does not slip through unnoticed.
- The 6.5 GiB override needs a readable memory figure; without one an attached Switch is
  never overridden.
- Each probe runs under a 30 second limit and the pre-check repeats it every minute.

## Upgrade mode (#594)

Off unless the env file sets **both** `T3_RESTART_UPGRADE_RUNTIME` (the target runtime directory,
holding `t3`) and `T3_RESTART_UPGRADE_VERSION` (for example `0.1.18`). Without them the job is
exactly the restart above. With them, after the same wait for an idle moment
(`lib/planned-t3-upgrade.mjs`, host effects in `lib/planned-t3-upgrade-host.mjs`):

1. **Preflight, read only.** Before anything is stopped:
   - `<runtime>/t3 --version` must equal the expected version (a leading `v` is ignored);
   - the live link (`T3_RESTART_LIVE_LINK`) must be a readable symlink, and its target is recorded;
   - the backup directory must not be inside the T3 home, and its filesystem must have free space of at least 1.3 × the bytes to copy, **and at least 20 GB must stay free after the backup** (VP disk rule: there is one backup of about 15 GB on a disk with about 63 GB free);
   - the live thread count (not archived, not deleted; read-only SQLite) and the running `serverVersion` are recorded.

   **On any failure nothing is switched:** a normal restart on the old runtime follows, and the one message says
   `Upgrade preflight failed: <reason>`. Exit 8.
2. **Stop.** `systemctl --user stop <unit>`, then wait until the unit has no main process and
   `fuser` finds no process holding `statev2.sqlite`, `-wal` or `-shm` (up to 3 minutes). On a timeout the
   old runtime is started again, untouched (exit 8).
3. **Backup**, consistent because T3 is stopped.
   - `cp -a --reflink=auto` of **only what the server needs**: `statev2.sqlite` with `-wal` and `-shm`, `settings.json`, `secrets`, `server-owner.sqlite` (and its journal), `relay-clients`, `model-manifest.json`, `keybindings.json`, and T3's own provider files.
     - "T3's own provider files" means everything in `providers/<driver>/<instance>/` except the provider CLI's profile directories `antigravity-acp` and `usage-home`. That keeps `config/` and `t3-runtime-modes.json`.
     - The CLI's profile is excluded because the provider CLI writes it, not the T3 server. It holds the CLI's OAuth token, conversations, brain and binaries (about 1.2 GB), and restoring it would roll back a rotated token.
     - Not copied: `logs`, `caches`, `usage-scan-cache*`, `server-browser`, worktrees and anything else.
   - On this host's ext4 that is a real copy of the database (about 14 GB): a few minutes to about 15 under load.
   - The job creates the backup directory itself and **deletes nothing it did not create**. A failed copy removes only its own partial directory. A rollback replaces only the entries it backed up, plus the new run's `-wal`/`-shm`. A successful run keeps the backup; the VP decides when to remove it. Other backups and old runtimes are never touched.
   - **Verification inside the downtime:** every file's size equals the original, plus the SQLite header (magic, and the schema cookie at offset 40 equal to the original's). The copy is deliberately not opened normally with SQLite: even a read-only open may write `-shm`, which would spoil a byte-identical restore. There is no `VACUUM` or `integrity_check`.
   - `manifest.json` records the paths, sizes, sha256 of files up to 64 MiB (not the database trio), the old link target and version, the thread count, the bytes and the duration.
   - A failed copy deletes the partial backup and starts the old runtime (exit 8).
4. **Switch.** A symlink to `<runtime>/t3` under a temporary name, renamed over the live link (atomic).
5. **Start and up-check.** Each step must pass:
   - the descriptor answers `serverVersion` equal to the expected version within **15 minutes** (the migration of a 14 GB database may take long; the time is reported). A different version, or a `failed` unit, ends the wait.
   - the existing 3 of 12 health.
   - the live thread count is **at least** the recorded one. T3 was stopped in between, so nothing can archive; fewer means loss.
   - one MCP call: `team_directory` through `scripts/team-mcp.mjs` against the descriptor, the way the job resolves the VP. It must answer a well-formed list; an empty one, as in a rehearsal, counts. T3's own MCP endpoint needs a bearer token the host job does not hold.
   - one Pi session, with a **free model only**.
     - The model (`<provider>/<id>`, for example `opencode-go/iceman-contributor-free` via the `pilot-pi` provider) must be in `~/.pi/agent/models-store.json` with every cost at 0 (`T3_RESTART_PI_MODELS_STORE` overrides the path).
     - It runs `t3 thread start --provider <P> --model <M> --title "[planned-restart smoke] <time>" --wait <project> "Reply with the single word OK."`, which must exit 0. A failure rolls back.
     - If no free model is configured, or `T3_RESTART_UPGRADE_PI_CHECK=off`, no session is started. The check is reported as **FAILED (NOT RUN: <why>)**, but the upgrade is not rolled back for that.
     - The CLI has no archive command, so the smoke thread stays, titled.
   - helpers reconnected (6 minutes, as above).
   - **Migration record**, read only. `user_version`, `schema_version` and the applied migrations in T3's `effect_sql_migrations` table are read before the stop (live: 164 rows, `user_version` 0, `schema_version` 443) and again once the new version is up. Both go into the manifest's `migration` field, and the message says whether the new version migrated the database, i.e. whether a link-only rollback would have been enough.
6. **Automatic rollback** on the first failed check:
   - stop the unit (kill it if it does not stop);
   - repoint the link to the recorded old target;
   - delete the new `-wal`/`-shm`;
   - restore every backed-up entry from the copy, and verify sizes and checksums;
   - start, and require the **old** version healthy (3 of 12 within 5 minutes); then check the helpers.

   Rolled back: exit 8. Rollback failed: exit 9, and the backup is left untouched.
7. **Backup quick_check, outside the downtime.** After a successful upgrade, once the main message is sent, the job runs `PRAGMA quick_check` on the **backup copy**, never the live database: `scripts/t3-backup-quickcheck.mjs` under `nice -n 19 ionice -c 3`, with a 60-minute limit.
   - The copy is opened read-only with `?immutable=1`, so SQLite writes nothing beside it and it stays byte-identical.
   - The result goes to `<backup>/quick_check.json`.
   - One short second VP message follows: `backup quick_check ok|FAILED, took N min`. On failure it says the backup is not safe to restore, and the job exits **10**.
   - It runs inside the job, not detached, because systemd stops a oneshot unit's leftover processes.
8. **The main message** adds:
   - the version before and after;
   - the backup size and duration;
   - the start/migration time;
   - each check;
   - whether a rollback happened, and how long it took.

| Key | Default |
|---|---|
| `T3_RESTART_UPGRADE_RUNTIME` | none (mode off) |
| `T3_RESTART_UPGRADE_VERSION` | none (mode off) |
| `T3_RESTART_UPGRADE_LIVE` | unset. Set `1` **only** in the live env file |
| `T3_RESTART_UNIT` | `t3shepard-t3.service` |
| `T3_RESTART_LIVE_LINK` | `~/.local/bin/t3` |
| `T3_RESTART_T3_HOME`, `T3_RESTART_DESCRIPTOR_URL`, `T3_RESTART_CLI_HOME` | as above |
| `T3_RESTART_BACKUP_ROOT` | `~/.local/share/t3shepard/upgrade-backups` |
| `T3_RESTART_BACKUP_DIR` | `<backup root>/<UTC stamp>` |
| `T3_RESTART_UPGRADE_PI_PROJECT`, `_PROVIDER`, `_MODEL` | required unless `T3_RESTART_UPGRADE_PI_CHECK=off` |

**Rehearsal** (owner decision 2026-12-26: no copy of the live data). Run it against a throwaway unit with an **empty** new base directory on its own port: start that unit once on the old runtime so it creates its database, then run the job against it.
- Without `T3_RESTART_UPGRADE_LIVE=1`, the run is a rehearsal. It **refuses** (exit 2, nothing touched) unless the unit, the live link, the T3 home and the descriptor URL **all** differ from the live defaults.
- A rehearsal sends **no** VP message: it prints it, prefixed `[REHEARSAL]`, and records it in `last-run.json`. It also skips the live helper check.
- Point `T3_RESTART_STATE_DIR` at a rehearsal directory too.

**Dry run.** `node scripts/planned-t3-restart.mjs --check` with the same environment also prints the upgrade preflight:
- versions;
- live thread count;
- bytes to back up and where;
- or the reason it would fail.

It is read only.

**Time.** The unit's `TimeoutStartSec` is 13500 s (225 min). The worst case is about 205 min: the 60 minute wait, stop 3, copy up to 15, migration up to 15, checks about 14, then either a full rollback (stop 4, restore up to 15, start 5, health 1, helpers 6) and the message, or, after a successful upgrade, the backup quick_check (up to 60 min, outside the downtime) and the second message.

**Roll back by hand**, in one command, for example after the job exited 0 but the owner wants 0.1.17 back:

```sh
sh scripts/t3-rollback.sh            # newest complete manifest under the backup root
sh scripts/t3-rollback.sh ~/.local/share/t3shepard/upgrade-backups/<stamp>/manifest.json
```

It loads the planned-restart env file. A backup of the live T3 needs `T3_RESTART_UPGRADE_LIVE=1` there. It then does the same restore as the automatic rollback and requires the old version healthy. Exit 0 restored and healthy; 2 no manifest, or refused; 9 restore failed or not healthy (backup untouched).

**Limits.**
- The Pi smoke thread stays in T3: there is no archive command in the CLI.
- The MCP check uses the t3shepherd `team_directory` tool, not T3's own MCP endpoint.
- The thread count reads `orchestration_v2_projection_threads`. If 0.1.18 renamed that table, the check fails and rolls back: the copy rehearsal will show it.

### Rehearsal recipe (throwaway unit, empty base directory, port 3799, no live paths)

Run from the deployed checkout (the one that contains this script). Nothing below names the live unit, link, home, port or env file. The VP messages are printed, not sent.

```sh
R=$HOME/.local/share/t3shepard/rehearsal
RT=$HOME/.local/share/t3shepard/runtime
mkdir -p "$R/home" "$R/bin" "$R/state" "$R/backups"
ln -sfn "$RT/t3-0.1.17-linux-x64/t3" "$R/bin/t3"          # the rehearsal's own "live link", on 0.1.17
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/t3-rehearsal.service <<'UNIT'
[Unit]
Description=T3 upgrade rehearsal (#594): throwaway server, empty base dir, port 3799
[Service]
ExecStart=%h/.local/share/t3shepard/rehearsal/bin/t3 serve --host 127.0.0.1 --port 3799 --base-dir %h/.local/share/t3shepard/rehearsal/home --no-browser
Environment=T3CODE_HOME=%h/.local/share/t3shepard/rehearsal/home
Nice=10
UNIT
systemctl --user daemon-reload
systemctl --user start t3-rehearsal.service
curl -s http://127.0.0.1:3799/.well-known/t3/environment     # expect "serverVersion" 0.1.17; it creates its own statev2.sqlite
cat > "$R/rehearsal.env" <<ENV
T3_RESTART_UPGRADE_RUNTIME=$RT/t3-0.1.18-linux-x64
T3_RESTART_UPGRADE_VERSION=0.1.18
T3_RESTART_UNIT=t3-rehearsal.service
T3_RESTART_LIVE_LINK=$R/bin/t3
T3_RESTART_T3_HOME=$R/home
T3_RESTART_DESCRIPTOR_URL=http://127.0.0.1:3799/.well-known/t3/environment
T3_RESTART_BACKUP_ROOT=$R/backups
T3_RESTART_STATE_DIR=$R/state
T3_RESTART_SWITCH_CHECK=/bin/true
T3_RESTART_UPGRADE_PI_CHECK=off
ENV
( set -a; . "$R/rehearsal.env"; set +a; nice -n 10 node scripts/planned-t3-restart.mjs --check )   # read only
( set -a; . "$R/rehearsal.env"; set +a; nice -n 10 node scripts/planned-t3-restart.mjs ); echo "exit $?"
```

Expected:
- exit 0, with two printed `[REHEARSAL]` messages;
- "Upgrade to 0.1.18: done", the migration verdict, and "Pi session FAILED (NOT RUN: T3_RESTART_UPGRADE_PI_CHECK=off)";
- `readlink "$R/bin/t3"` shows the 0.1.18 runtime;
- the descriptor reports 0.1.18;
- `$R/backups/<stamp>/manifest.json` and `quick_check.json` exist.

Then rehearse the manual rollback and clean up (only the rehearsal's own files):

```sh
T3_RESTART_ENV_FILE="$R/rehearsal.env" sh scripts/t3-rollback.sh; echo "exit $?"   # expect 0, link back on 0.1.17
curl -s http://127.0.0.1:3799/.well-known/t3/environment                            # expect 0.1.17
systemctl --user stop t3-rehearsal.service
rm ~/.config/systemd/user/t3-rehearsal.service && systemctl --user daemon-reload
rm -rf "$R"
```

Not established: whether a second T3 server on the same host shares any per-user state outside its base directory. The rehearsal binds only 127.0.0.1:3799 and its own base directory; watch the live T3 while it runs.
