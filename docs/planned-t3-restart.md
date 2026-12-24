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

1. **Pre-check (read only).** No run in `preparing`, `starting` or `running` on a live
   (not archived, not deleted) thread, read from T3's `statev2.sqlite` with a read-only
   connection, and the Switch device detached (see "Switch probe"). If either is not
   true it checks again every minute for at most 30 minutes, then restarts anyway.
   The last read before the restart is the list of threads recorded as cut off. A run
   in `waiting` (approval or question) does not block; `queued` is not running.
   An unreadable state counts as busy and is reported as "unknown".
2. **Restart** `t3shepard-t3.service` with `systemctl --user restart`. That unit name is
   a constant, not a setting. No data migration, no backup, no rollback.
3. **Health**, templated on the 0.1.17 upgrade script's checks without its stop, copy or
   link steps: wait up to 5 minutes for the descriptor
   (`http://127.0.0.1:3773/.well-known/t3/environment`, loopback only) to answer with a
   `serverVersion`, ending early if the unit enters `failed`. Then 12 tries 5 seconds
   apart; at least 3 must answer. Otherwise the run fails loud (exit 3).
4. **Helpers reconnected** (read only), within 2 minutes: the Desk warm bootstrap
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

The earliest failure sets the exit code. Every run, including failures, writes
`last-run.json` (mode 0600) in the state directory with the outcome, the cut-off
threads and the full message text.

## Switch probe

The Switch check is an operator-owned, **read-only** executable named by
`T3_RESTART_SWITCH_CHECK` (absolute path). It is run with no arguments, a bare
`PATH` and a 30 second limit: exit 0 means detached, exit 1 means attached, anything
else (including a timeout) is "unknown" and counts as busy. The script refuses to run
(exit 2) until it is set. What "detached" means is the VP's definition, so the probe is
the VP's to supply. Nothing here touches the Switch.

## Configuration

`~/.config/t3shepherd/planned-t3-restart.env` (plain `KEY=VALUE`, paths only, no
credentials), read through the unit's `EnvironmentFile=`:

| Key | Default |
|---|---|
| `T3_RESTART_SWITCH_CHECK` | required, absolute |
| `T3_RESTART_T3_HOME` | `~/.local/share/t3shepard/t3` |
| `T3_RESTART_DESK_DATA` | `~/.local/share/t3shepard/desk` |
| `T3_RESTART_DESCRIPTOR_URL` | `http://127.0.0.1:3773/.well-known/t3/environment` |
| `T3_RESTART_CLI` | `~/.local/bin/t3` |
| `T3_RESTART_CLI_HOME` | none (the `--base-dir` of the CLI profile that sends the message) |
| `T3_RESTART_STATE_DIR` | `~/.local/state/t3shepherd/planned-restart` |

## Check without restarting

```sh
node scripts/planned-t3-restart.mjs --check
```

Prints the running turns and the Switch state and changes nothing. Exit 0 only when
idle and detached. Run it from a shell, not from a T3 agent, if the owner wants the
live answer.

## Arm (owner decision: the time)

Nothing below happens until the owner approves a time.

```sh
install -d ~/.config/systemd/user ~/.config/t3shepherd
cp packaging/t3shepherd-planned-t3-restart.service packaging/t3shepherd-planned-t3-restart.timer ~/.config/systemd/user/
$EDITOR ~/.config/t3shepherd/planned-t3-restart.env       # at least T3_RESTART_SWITCH_CHECK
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

## Limits and open points

- A run row stuck in `running` for a thread with no live process (an earlier crash)
  makes the pre-check wait the full 30 minutes, then restart anyway. It is then listed
  as cut off.
- Turns cut off by the restart do not resume by themselves. The message tells the VP
  which ones to restart.
- The helper check relies on the existing subscription-alert state files; it does not
  read any logs, tokens or credentials.
- The VP defines "Switch detached" (the probe above). Until a probe exists the script
  refuses to run, which keeps the timer harmless.
