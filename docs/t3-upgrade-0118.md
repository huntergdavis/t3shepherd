# One-time T3 0.1.18 upgrade, 2026-12-27 23:00 PST (#594)

`scripts/t3-upgrade-0118.mjs` is one node file with every live path as a constant. It runs outside T3
from `packaging/t3shepherd-upgrade-0118.service` (oneshot, `TimeoutStartSec=infinity`), which
`packaging/t3shepherd-upgrade-0118.timer` fires once at 2026-12-27 23:00 America/Los_Angeles.

The rules: **nothing is deleted**, and **0.1.17 is started only on verified original files**. If recovery cannot prove their identity, it refuses rather than starting on uncertain data.

**The December 26 window was a NO-GO.** The approved replacement window is December 27 at 23:00 PST; arming still requires the VP's separate written GO.

## Design: swap, not restore

1. **Preflight** (read only). Every item must hold:
   - the binary reports `0.1.18`;
   - the tarball sha256 equals both the pinned value and `SHA256SUMS`;
   - the staged binary's sha256 equals the pinned value of the tarball member `t3-linux-x64/t3`;
   - `~/.local/bin/t3` points at the 0.1.17 binary;
   - `statev2.sqlite` is a regular file;
   - the backup root is on the userdata filesystem, so renames are atomic;
   - free space ≥ max(40 GB, state + 20 GB).

   1× state is enough, because the originals are renamed rather than copied: the only extra space is one working copy. 2026-12-27 02:36Z: free 65.1 GB, state 14.8 GB → OK.
2. **Idle wait**, at most 30 minutes, using the planned restart's read-only predicate. 0.1.17 must answer. The live thread count and the descriptor's `databaseMigration` (164) are recorded.
3. **Stop with proof** (3 min). Every item must hold:
   - `systemctl show` reports `Id` = the expected unit (every query's exit status is checked; a failed query = not proven);
   - `ActiveState` is inactive or failed;
   - MainPID is 0;
   - the unit cgroup reports `populated 0` in `cgroup.events` (covers the whole subtree), or the cgroup is gone;
   - no process of this user holds a state file, compared by **device+inode** over `/proc/*/fd`.

   The proof is structural, with no command-line heuristics:
   - every readable process of this user is checked by inode;
   - a process whose fds are unreadable (non-dumpable or capability-holding) is accepted only if its always-readable `/proc/<pid>/cgroup` is **outside** the unit's cgroup subtree (VP ruling; zombies included) **and** its parent chain does not reach the former T3 MainPID;
   - an unreadable cgroup means not proven.

   `--preflight` prints every unreadable pid with how the proof judges it.

   **Residual risk:** a foreign process of the same user, outside T3's cgroup and not descended from T3, that opened the database by hand and made itself non-dumpable cannot be seen.

   Before stopping, write a durable, unsealed recovery intent with the main DB's identity and the manual recovery command. Until the intent is sealed, no files may have moved: recovery requires an empty backup, the 0.1.17 link, and the same regular main DB inode. If 0.1.17 is already answering, recovery is a no-op. Otherwise, recovery proves the stop and records the quiescent state before starting.

   Not proven: restart 0.1.17 unchanged and end, exit 8 (or alert if it doesn't answer).
4. **No checkpoint (VP rule, swap design).** Nothing writes the originals: they are only renamed and stay bit-exact, WAL included. The post-upgrade `quick_check` of the original runs only if its WAL is empty or absent, otherwise it is skipped with a note.
5. **Swap.**
   - A new 0700 folder `upgrade-backups/<UTC stamp>/userdata/` holds the originals. Preflight creates nothing. After proving the stop and **before the first rename**, the script fsyncs the sealed manifest (allowlisted names and their device, inode, size and mtime) and the phase journal. The main DB must be a regular file. If sealing or journaling fails, nothing is renamed.
   - The **originals are renamed** into it: the `statev2.sqlite` trio as-is, `settings.json`, `server-owner.sqlite` (+ journal), `relay-clients`, `secrets`, `keybindings.json` and `model-manifest.json`.
   - Free space is measured again with T3 stopped (copy size + 20 GB) and the backup folder must be on the same mount.
   - A **working copy** is made back into `userdata` (`cp -a --reflink=auto`, sizes per file, SQLite header magic, a 25-minute shared budget). **Never copy `statev2.sqlite-shm`** or count it in the copy budget: 0.1.18 builds its own WAL index. The original `-shm` stays in the backup alongside the DB and WAL. The new binary's sha256 is checked again.
   - Any failure renames the partial working entries aside, renames the originals back, and starts 0.1.17 (exit 8).
6. **Switch** the link (temp symlink + rename), start, then check against **one absolute 15-minute deadline that starts before the link switch**; a late reply counts as a failure. The checks:
   - version contains 0.1.18 (3 answers in a row);
   - DB migration before → after;
   - thread count ≥ before;
   - one MCP call (`team_directory`, up to 3 tries);
   - one Pi turn with the free model `opencode-go/iceman-contributor-free` via `pilot-pi`, with a 5-minute limit. The CLI JSON must have a non-empty `runId`, `status: "completed"` and the reply exactly `OK`; anything else rolls back.
     - Preflight also checks that the model is zero-cost in `~/.pi/agent/models-store.json`.
     - Smoke against the **live 0.1.17** T3, 2026-12-27T02:58Z, an allowed one-off on the free model: `t3 thread start --base-dir … --provider pilot-pi --model opencode-go/iceman-contributor-free --title "[smoke 0.1.18 prep]" --wait --json /home/hunter/workspace/t3shepard "Reply with the single word OK."`.
     - Result: exit 0 in 10 s, with `{"threadId":"mcp:0303151f-…","runId":"run:thread:…:ordinal:1","status":"completed","reply":"OK","error":null}`. The 0.1.18 CLI's `finishRun` prints the same fields.
7. **Rollback**, one control flow for failures after the journaled intent (including SIGTERM/SIGINT/SIGHUP). A durable `phase` file records swapping/swapped/copied/linked/started/upgraded/rollback/rolled-back.
   - Validate **before stopping or moving anything**. The backup must be a canonical run directory and the manifest must match its stamp, unit, link and old target. Reject missing/malformed manifests, missing main DB, duplicate names, non-allowlisted paths and unexpected backup entries (exit 9). For a sealed manifest every original is matched by identity in the backup or already in `userdata`. A working copy with the right name is not an original. If the main DB is already back, an unrecorded SQLite sidecar also blocks startup.
   - Stop with proof; if needed, KILL and prove again. Not provable after KILL: **nothing is renamed**, exit 9 with alerts.
   - Move working counterparts aside (`<name>.failed-0118[.N]`, collision-safe), then restore each original not already in place. Small files first; quarantine foreign SQLite sidecars before restoring the DB trio in order `-shm`, `-wal`, main. An interrupted rollback can resume after any of these renames.
   - Verify every original in `userdata`, record a durable restore receipt, verify the 0.1.17 link, and check the main DB is still the recorded regular file (inode, size and mtime). **Only then start** and require 0.1.17 to answer. A failed rename or relink leaves T3 stopped and alerts with the recovery command.
   - **Recovery entrypoint:** `node scripts/t3-upgrade-0118.mjs --recover <canonical backup folder>`, in `manifest.json` and the desktop note. After SIGKILL, rerun this command, not `--run`. Once the verified 0.1.17 is answering on the recorded main DB inode, recovery is a no-op even if SQLite has changed sidecars since start. The receipt is not permission to start on a changed DB.
8. **Alerts**, each independent: a desktop file `~/Desktop/T3-DOWN-run-this-to-restore-0.1.17.txt`, `notify-send`, and `gh issue comment 594`. They fire when T3 is down at the end, when the stop cannot be proven during a rollback, or on any unexpected error after the stop.
9. **Messages:** one VP message once T3 is up. After a success, a non-fatal `quick_check` of the ORIGINAL database follows (immutable, nice 19, ionice idle), run only if its WAL is empty; otherwise it is skipped with a note.
10. **Timers:** the planned-restart timer is re-enabled (`enable --now`) at the end of every path, success or rollback, and this one-shot timer is disabled. The planned-restart unit file is never touched.
11. **Lock:** live `--run` and `--recover` share one `flock` (`$XDG_RUNTIME_DIR/t3-upgrade-0118.lock`) on a file the script itself opened. The lock lasts for the process lifetime. Rehearsals lock only their own backup root. A live `--run` refused by the lock still re-enables the planned-restart timer.
12. **Timer state:** after re-enabling, the script checks that the planned-restart timer is `enabled/active`, and alerts if not. That timer has `Persistent=false`, so re-arming after 23:00 does not fire a second restart tonight; its next fire is tomorrow 23:00 PST.

**Worst case ≤ 90 min** (sum of the step limits):

| Step | Limit |
|---|---|
| preflight (two sha256 checks) | ~2 |
| idle wait | 30 |
| 0.1.17 answering | 5 |
| stop proof | 3 |
| working copy | 25 |
| up-check (version, threads, MCP, Pi ≤ 5 inside it) | 15 |
| rollback (stop 3, kill + re-prove 1, renames, start 5) | 9 |

With `T3_UPGRADE_UP_MINUTES=30` the total is 105 min. After a success, the non-fatal helper check (≤ 6 min) and the quick_check run with T3 already up, outside the downtime.

**Expected downtime and the migration risk:**
- **Rehearsal:** on an empty database the downtime was about 16 s (02:59:25 stopped → 02:59:41 0.1.18 answering, migration 164 → 185). That is **not representative** of the 14.8 GB database.
- **Live:** the downtime is the working copy (14.8 GB on ext4: roughly 1–5 min, longer under load) plus 0.1.18's start with **21 migrations**. How long those take on 14 GB is **not known**. I have not measured it, and I cannot size the long ones from here.
- **If 0.1.18 does not answer within the up-check limit:** **automatic rollback** to 0.1.17 on the original files (renames, about 1 min plus start). The migrated working copy is kept as `*.failed-0118`.
- **If the VP prefers a longer migration window** (decide knowingly: the total becomes 105 min), add before arming:

  ```sh
  mkdir -p ~/.config/systemd/user/t3shepherd-upgrade-0118.service.d
  printf '[Service]\nEnvironment=T3_UPGRADE_UP_MINUTES=30\n' > ~/.config/systemd/user/t3shepherd-upgrade-0118.service.d/up.conf
  systemctl --user daemon-reload
  ```

  `T3_UPGRADE_UP_MINUTES` is the only setting live mode reads. It accepts 15 to 30 and refuses anything else.

**Helpers (non-fatal):** after a success, the VP message reports whether the Desk, the approval watcher and the completion wake reconnected (active unit, and a subscription-alert state written after the restart with `disconnectedAt: null`, waiting up to 6 min), as a warning. The fatal checks are only version, thread count, MCP call and Pi turn. The quick_check comes after success, outside this budget.

Exit codes: 0 upgraded; 10 upgraded but the quick_check of the original database failed (no rollback, loud message); 8 not upgraded, 0.1.17 running on the originals; 9 T3 down, stop not provable, or rollback failed; 2 refused, locked or bad usage.

## Install (VP) — December 27, 2026 (PST)

Before 22:15, any time:

```sh
cd ~/workspace/t3shepard-current                                    # with this merged
cp packaging/t3shepherd-upgrade-0118.service packaging/t3shepherd-upgrade-0118.timer ~/.config/systemd/user/
systemctl --user daemon-reload
```

At 22:15:

```sh
nice -n 10 node scripts/t3-upgrade-0118.mjs --preflight             # must print "preflight OK" (exit 0)
```

**Only after the VP's written GO at 22:15**, run the reversible command pair. It disables the normal timer, so never run it without a GO:

```sh
systemctl --user disable --now t3shepherd-planned-t3-restart.timer && systemctl --user enable --now t3shepherd-upgrade-0118.timer
systemctl --user list-timers --all | grep -E "planned-t3-restart|upgrade-0118"   # expect only t3shepherd-upgrade-0118 at 23:00
journalctl --user -fu t3shepherd-upgrade-0118.service               # watch
```

Undo (abort before 23:00 PST on December 27, 2026). This re-arms that night's normal restart:

```sh
systemctl --user disable --now t3shepherd-upgrade-0118.timer && systemctl --user enable --now t3shepherd-planned-t3-restart.timer
systemctl --user list-timers --all | grep -E "planned-t3-restart|upgrade-0118"   # expect t3shepherd-planned-t3-restart at 23:00, no upgrade timer
```

(The units were renamed to `t3shepherd-upgrade-0118.*`; there is no `t3-upgrade-0118.timer`.)

**If the install block is never run** (no GO), there is nothing to do: the normal planned-restart timer stays armed and does its 23:00 restart on 0.1.17. Copying the unit files and running `daemon-reload` arms nothing.

After the run the script itself re-enables the planned-restart timer and disables the one-shot timer. The backup folder stays; the VP decides when to remove it.

## Rehearsal

`sh scripts/t3-upgrade-0118-rehearsal.sh` creates a unique directory under `~/workspace/t3shepherd-scratch` and a matching temporary user unit. It starts copies of the real release binaries with an allowlisted environment, synthetic userdata, a scratch Desk registry and a new loopback port. It stops and unlinks only that throwaway unit and retains its logs in scratch.

- The script uses `T3U_*` overrides only in rehearsal mode; it refuses the live unit, paths and loopback port 3773. It does not send VP messages or touch the live timer. The Pi turn is skipped because the throwaway server has no provider.
- On the success path the rehearsal checks migration **164 → 185** and a real, isolated MCP round trip. The working-WAL failure case commits row 18 and SIGKILLs the writer without a checkpoint; restored 0.1.17 must answer with **17 rows, max 17**. Other cases cover unprovable stop, interrupted restore, and failure to start the restored old unit.
- The crash matrix sends SIGKILL and SIGTERM at each named boundary: read-only checks, the durable stop intent, the stop and sealed journal, each original rename and copy, link/start, each health check, and each rollback quarantine and restore. Recovery must put 0.1.17 back on its original DB. SHA-256 fingerprints cover the stopped original files, including the WAL, before first rename and again before restored 0.1.17 can modify them. The derived `-shm` is checked separately at the copy boundary. A second recovery must preserve the running PID and do no more moves.
- The malformed-state cases require exit 9 with no stop, relink or rename. They cover absent/truncated manifests, invalid `originals`, incorrect run binding, foreign inode/size, a missing or non-regular main DB, unrecorded sidecars, and noncanonical run paths.
