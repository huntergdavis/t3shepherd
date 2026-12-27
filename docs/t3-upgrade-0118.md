# One-time T3 0.1.18 upgrade, 2026-12-26 23:00 PST (#594)

`scripts/t3-upgrade-0118.mjs` is a single node file with every live path as a constant. Two
units run it outside T3: `packaging/t3-upgrade-0118.service`, a oneshot with `flock` and
`TimeoutStartSec=infinity`, and `packaging/t3-upgrade-0118.timer`, which fires once at
2026-12-26 23:00 America/Los_Angeles.

The rules: **nothing is deleted**, and on **any doubt 0.1.17 is started again**.

## Steps

1. **Preflight** (`--preflight` at 22:15, and again at the start of `--run`). Read only:
   - `runtime/t3-0.1.18-linux-x64/t3 --version` contains `0.1.18`;
   - the tarball's sha256 matches `runtime/t3-0.1.18.SHA256SUMS`;
   - `~/.local/bin/t3` points at `runtime/t3-0.1.17-linux-x64/t3`;
   - `statev2.sqlite` is a regular file;
   - at least 40 GB are free.
2. **Idle wait**, at most 30 min, using the planned restart's read-only predicate (active runs on live threads). The descriptor must report 0.1.17. The live thread count and the descriptor's `databaseMigration` are recorded.
3. **Stop** (3 min limit). T3 counts as stopped only when `is-active` is inactive, MainPID is 0, **and** a `/proc/*/fd` scan finds no holder of the database trio. A check error counts as not stopped. Not stopped: start 0.1.17 again and end (exit 8).
4. **Backup** into a new `~/.local/share/t3shepard/upgrade-backups/<UTC stamp>/` (0700). The `statev2.sqlite` trio must be regular files (the main one must exist), plus `settings.json`, `server-owner.sqlite` (+ journal), `relay-clients`, `secrets`, `keybindings.json` and `model-manifest.json`.
   - Symlinks are refused; `cp -a --reflink=auto` with a 15 min limit per entry.
   - **Inside the downtime:** sizes equal per file, and an SQLite header check (magic and schema cookie).
   - **The full `PRAGMA quick_check`** runs afterwards on the copy: immutable, `nice 19`, `ionice` idle, after T3 is up. A 14 GB quick_check would likely exceed 10 min.
   - A failed backup starts 0.1.17 again and ends (exit 8). The partial backup is kept.
5. **Switch** the link (temp symlink, then rename), start, and check within 15 minutes:
   - the descriptor version contains 0.1.18 (3 answers in a row);
   - the database migration before → after is recorded;
   - the thread count is ≥ before;
   - one MCP call (`team_directory`);
   - one Pi turn with the free model `opencode-go/iceman-contributor-free` via `pilot-pi` (`t3 thread start --wait --json` must exit 0 and print JSON).
6. **Rollback** on any failure:
   - stop (KILL after the limit);
   - **rename** the database trio to `<name>.failed-0118`;
   - copy the backup back over `userdata` (directories merged, nothing removed);
   - relink to the recorded 0.1.17 target, start, and require 0.1.17 to answer.
7. **T3 down at the end:** `notify-send`, plus `~/Desktop/T3-DOWN-run-this-to-restore-0.1.17.txt` with the one restore line (also in `manifest.json` as `recovery`), plus a `gh issue comment 594`.
8. **Messages:** always one VP message once T3 is up (versions, backup size and time, checks, rollback yes/no), and one short second message with the quick_check result.
9. **Logs:** `<backup>/upgrade.log`, `<backup>/manifest.json`, and the journal.

Exit codes: 0 upgraded; 8 not upgraded, 0.1.17 running; 9 T3 down or rollback failed; 2 refused or bad usage.

## Install (VP)

```sh
cd ~/workspace/t3shepard-current                      # the deployed checkout with this change
systemctl --user disable --now t3shepherd-planned-t3-restart.timer 2>/dev/null   # never two restarts at 23:00
nice -n 10 node scripts/t3-upgrade-0118.mjs --preflight   # 22:15, read only: must print "preflight OK"
cp packaging/t3-upgrade-0118.service packaging/t3-upgrade-0118.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now t3-upgrade-0118.timer
systemctl --user list-timers t3-upgrade-0118.timer   # next: Sat 2026-12-26 23:00:00 PST
journalctl --user -fu t3-upgrade-0118.service         # watch
# afterwards: systemctl --user disable t3-upgrade-0118.timer
```

Abort before 23:00: `systemctl --user disable --now t3-upgrade-0118.timer`.

## Rehearsal (required for GO)

`sh scripts/t3-upgrade-0118-rehearsal.sh` runs against a throwaway unit (`t3-rehearsal-0118.service`): the real binaries, an empty base directory, and port 3796.
- The script, run with `--rehearsal`, takes `T3U_*` overrides.
- It refuses if the unit, the link itself, the home, the backup root or the descriptor is live (realpath compare).
- It sends nothing: the messages are printed.
- The Pi turn is not rehearsed, because an empty T3 has no provider.

Results on 2026-12-27 01:25Z (2026-12-26 17:25 PST):

| Case | Exit | End state |
|---|---|---|
| (a) success | 0 | link → 0.1.18, unit active, 0.1.18 answering; DB migration 164 → 185 (so a link-only rollback would not be enough); backup and quick_check ok |
| manual restore with `manifest.json`'s `recovery` line | 0 | back on 0.1.17, active; the migrated DB kept as `statev2.sqlite.failed-0118` |
| (b) failing health check (expect 0.1.99, 2 min) | 8 | rolled back: link → 0.1.17, 0.1.17 answering, failed DB kept as `.failed-0118.1`, backup kept |
| (c) failing backup (unreadable file in `secrets`) | 8 | 0.1.17 started again, link unchanged, nothing switched, partial backup kept |

Nothing was deleted in any case. The throwaway unit ended stopped.
