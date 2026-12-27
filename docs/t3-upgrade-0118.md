# One-time T3 0.1.18 upgrade, 2026-12-26 23:00 PST (#594)

`scripts/t3-upgrade-0118.mjs` is one node file with every live path as a constant. It runs outside T3
from `packaging/t3shepherd-upgrade-0118.service` (oneshot, `TimeoutStartSec=infinity`), which
`packaging/t3shepherd-upgrade-0118.timer` fires once at 2026-12-26 23:00 America/Los_Angeles.

The rules: **nothing is deleted**, and **on any doubt 0.1.17 is started again on the original files**.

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

   Not proven: start (0.1.17 unchanged) and end, exit 8.
4. **WAL rule.** With T3 stopped and proven, a non-empty `statev2.sqlite-wal` is folded in with one normal connection running `PRAGMA wal_checkpoint(TRUNCATE)`. The WAL must then be empty (or absent); otherwise 0.1.17 is started again and nothing is renamed (exit 8).
5. **Swap.**
   - A new 0700 folder `upgrade-backups/<UTC stamp>/userdata/` is created (at run time; preflight creates nothing). The manifest (with the recovery command) and the phase journal are written and fsynced **before the first rename**; if that fails, nothing is renamed.
   - The **originals are renamed** into it: the `statev2.sqlite` trio (WAL empty after step 4), `settings.json`, `server-owner.sqlite` (+ journal), `relay-clients`, `secrets`, `keybindings.json` and `model-manifest.json`. They are never touched again.
   - Free space is measured again with T3 stopped (copy size + 20 GB) and the backup folder must be on the same mount.
   - A **working copy** is then made back into `userdata` (`cp -a --reflink=auto`, sizes per file, SQLite header magic, a 25-minute shared budget). The originals' `-shm` is **not** copied; 0.1.18 builds its own. The binary's sha256 is checked again.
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
7. **Rollback**, one function for every failure after the first rename (a failed check, any exception, or SIGTERM/SIGINT/SIGHUP). A durable `phase` file in the backup folder records swapping/swapped/copied/linked/started/upgraded/rollback/rolled-back. Steps:
   - stop with proof; if needed, KILL and prove again. Not provable after KILL: **nothing is renamed**, exit 9 with alerts.
   - every recorded original must be in the backup folder, and nothing else may be there; this is checked FIRST, otherwise nothing is stopped or renamed (exit 9);
   - rename **every** allowlisted name that exists now aside (`<name>.failed-0118[.N]`, collision-safe). That includes sidecars the new server created (`-wal`, `-shm`, `-journal`), and the whole allowlist, not only the names seen before. Then it verifies no SQLite sidecar is left;
   - rename exactly the recorded originals back and verify each is in place;
   - relink to the recorded 0.1.17 target and verify the link;
   - **only then start**, and require 0.1.17 to answer. A failed rename or relink leaves T3 **stopped**, never started on a fresh database, and alerts with the recovery command.
   - **Recovery entrypoint:** `node scripts/t3-upgrade-0118.mjs --recover <backup folder>` (also in `manifest.json` and the desktop note). It takes the same lock and runs the same restore with the same stop proof. It refuses (exit 2) if the manifest belongs to another unit or link, and refuses (exit 9) any partial or ambiguous state.
8. **Alerts**, each independent: a desktop file `~/Desktop/T3-DOWN-run-this-to-restore-0.1.17.txt`, `notify-send`, and `gh issue comment 594`. They fire when T3 is down at the end, when the stop cannot be proven during a rollback, or on any unexpected error after the stop.
9. **Messages:** one VP message once T3 is up. After a success, a non-fatal `quick_check` of the ORIGINAL database follows (immutable, nice 19, ionice idle), run only if its WAL is empty; otherwise it is skipped with a note.
10. **Timers:** the planned-restart timer is re-enabled (`enable --now`) at the end of every path, success or rollback, and this one-shot timer is disabled. The planned-restart unit file is never touched.
11. **Lock:** every `--run` and `--recover`, live or rehearsal, takes one `flock` (`$XDG_RUNTIME_DIR/t3-upgrade-0118.lock`) on a file the script itself opened. The lock lasts for the process lifetime, with no environment bypass. A live `--run` refused by the lock still re-enables the planned-restart timer.
12. **Timer state:** after re-enabling, the script checks that the planned-restart timer is `enabled/active`, and alerts if not. That timer has `Persistent=false`, so re-arming after 23:00 does not fire a second restart tonight; its next fire is tomorrow 23:00 PST.

**Worst case = 90 min** (sum of the step limits):

| Step | Limit |
|---|---|
| preflight (two sha256 checks) | ~2 |
| idle wait | 30 |
| 0.1.17 answering | 5 |
| stop proof | 3 |
| WAL checkpoint | ~1 |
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

## Install (VP)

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

Undo (abort before 23:00). This re-arms tonight's normal restart:

```sh
systemctl --user disable --now t3shepherd-upgrade-0118.timer && systemctl --user enable --now t3shepherd-planned-t3-restart.timer
systemctl --user list-timers --all | grep -E "planned-t3-restart|upgrade-0118"   # expect t3shepherd-planned-t3-restart at 23:00, no upgrade timer
```

(The units were renamed to `t3shepherd-upgrade-0118.*`; there is no `t3-upgrade-0118.timer`.)

**If the install block is never run** (no GO), there is nothing to do: the normal planned-restart timer stays armed and does its 23:00 restart on 0.1.17. Copying the unit files and running `daemon-reload` arms nothing.

After the run the script itself re-enables the planned-restart timer and disables the one-shot timer. The backup folder stays; the VP decides when to remove it.

## Rehearsal

`sh scripts/t3-upgrade-0118-rehearsal.sh` runs against a throwaway unit `t3-rehearsal-0118.service`: the real binaries, an empty base directory, port 3796.
- With `--rehearsal`, the script takes `T3U_*` overrides. It refuses if any of the unit, link, home, userdata, backup root, desktop or project is live (realpath; a symlinked alias counts), or if the descriptor is any loopback spelling of port 3773. Unset overrides fall back to live values and are therefore refused too.
- Live mode ignores all overrides.
- The Pi turn is not rehearsed, because an empty T3 has no provider; the log says "Pi step NOT rehearsed". It was proven separately against the live 0.1.17 T3 (above).

Results, 2026-12-27 02:31-02:35Z (18:31-18:35 PST), **ALL PASS**:

| Case | Exit | Asserted end state |
|---|---|---|
| (a) success | 0 | link → 0.1.18, 0.1.18 answering, DB migration 164 → 185, originals in the backup folder, working DB in place |
| (r) the manifest's recovery line | – | 0.1.17 answering, link → 0.1.17, the 0.1.18 working set kept as `*.failed-0118` |
| (b) failing health check (expect 0.1.99, 1 min) | 8 | rolled back, link → 0.1.17, 0.1.17 answering, originals moved back |
| (c) failing working copy (unreadable file in `secrets`) | 8 | originals back, link → 0.1.17, 0.1.17 answering |
| (d) unprovable stop (another process holds `statev2.sqlite`) | 8 | nothing renamed, no new backup folder, 0.1.17 answering |
| recovery entrypoint with a process holding the database | 9 | refused ("the stop could not be proven"), nothing renamed; without the holder: exit 0, unit active |
| (b) with a leftover `-wal` injected at rollback | 8 | the `-wal` set aside as `statev2.sqlite-wal.failed-0118`, not left next to the restored DB |
| injected failure in the working-copy verification | 8 | rolled back, 0.1.17 answering |
| injected failure in the link step | 8 | rolled back, 0.1.17 answering |
| (g) non-dumpable `python3` holding `statev2.sqlite` on stdin, **inside** the unit cgroup | 8 | stop not proven ("inside the T3 unit cgroup"), nothing touched |
| (h) the same holder **outside** the unit cgroup | 0 | accepted structurally (the documented residual risk), upgrade done |
| (R2) = (b) with a REAL surviving WAL: original rows 1..17; at rollback a writer commits row 18 into the working DB and is SIGKILLed (no checkpoint) | 8 | the working `-wal`/`-shm` set aside; restored original reads **17 rows, max 17** |
| (R3) SIGKILL of the script at phase `copied` (after the swap, before the link) and at `started` (0.1.18 up), then the manual line from `manifest.json` | – | manual line exit 0, 0.1.17 answering, link 0.1.17, original (17/17) in place, working set aside; a second manual run refuses without stopping anything |

Codex's leftover-WAL fixture, reproduced with the script's rename order: the original has 17 rows and no sidecars; the working copy commits row 18 in its WAL and "dies" without a checkpoint, leaving `-wal` and `-shm`. After the rollback, every present name is set aside and the original is renamed back. The restored database reads **17 rows, max 17**, so row 18 is not replayed.

An earlier run (02:20Z) failed the MCP check once after 0.1.18 had migrated the database. It rolled back to 0.1.17 on the originals correctly, which is how the MCP retry came to be added.
