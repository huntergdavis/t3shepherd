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
   - `is-active` is inactive or failed;
   - MainPID is 0;
   - the unit's cgroup is empty;
   - no process of this user holds a state file, compared by **device+inode** over `/proc/*/fd`.

   A probe error means "not proven", with two exceptions the kernel makes unreadable and that cannot be T3: zombies, and `/usr` system programs whose command line names nothing of T3 or Pi (systemd --user, ssh-agent, kwin_wayland, powerdevil). Not proven: start (0.1.17 unchanged) and end, exit 8.
4. **WAL rule.** With T3 stopped and proven, a non-empty `statev2.sqlite-wal` is folded in with one normal connection running `PRAGMA wal_checkpoint(TRUNCATE)`. The WAL must then be empty (or absent); otherwise 0.1.17 is started again and nothing is renamed (exit 8).
5. **Swap.**
   - A new 0700 folder `upgrade-backups/<UTC stamp>/userdata/` is created.
   - The **originals are renamed** into it: the `statev2.sqlite` trio (WAL empty after step 4), `settings.json`, `server-owner.sqlite` (+ journal), `relay-clients`, `secrets`, `keybindings.json` and `model-manifest.json`. They are never touched again.
   - The recovery line is written to `manifest.json` only after every original is verifiably there.
   - A **working copy** is then made back into `userdata` (`cp -a --reflink=auto`, sizes per file, SQLite header magic, a 25-minute shared budget). The binary's sha256 is checked again.
   - Any failure renames the partial working entries aside, renames the originals back, and starts 0.1.17 (exit 8).
6. **Switch** the link (temp symlink + rename), start, then check against **one absolute 15-minute deadline**; a late reply counts as a failure. The checks:
   - version contains 0.1.18 (3 answers in a row);
   - DB migration before → after;
   - thread count ≥ before;
   - one MCP call (`team_directory`, up to 3 tries);
   - one Pi turn with the free model `opencode-go/iceman-contributor-free` via `pilot-pi`, with a 5-minute limit. The CLI JSON must have a non-empty `runId`, `status: "completed"` and a reply containing OK; anything else rolls back.
     - Preflight also checks that the model is zero-cost in `~/.pi/agent/models-store.json`.
     - Smoke against the **live 0.1.17** T3, 2026-12-27T02:58Z, an allowed one-off on the free model: `t3 thread start --base-dir … --provider pilot-pi --model opencode-go/iceman-contributor-free --title "[smoke 0.1.18 prep]" --wait --json /home/hunter/workspace/t3shepard "Reply with the single word OK."`.
     - Result: exit 0 in 10 s, with `{"threadId":"mcp:0303151f-…","runId":"run:thread:…:ordinal:1","status":"completed","reply":"OK","error":null}`. The 0.1.18 CLI's `finishRun` prints the same fields.
7. **Rollback:**
   - stop with proof; if needed, KILL and prove again. Not provable after KILL: **nothing is renamed**, exit 9 with alerts.
   - rename the working set aside (`<name>.failed-0118[.N]`);
   - rename the originals back (instant);
   - relink to the recorded 0.1.17 target, start, and require 0.1.17 to answer.
8. **Alerts**, each independent: a desktop file `~/Desktop/T3-DOWN-run-this-to-restore-0.1.17.txt`, `notify-send`, and `gh issue comment 594`. They fire when T3 is down at the end, when the stop cannot be proven during a rollback, or on any unexpected error after the stop.
9. **Messages:** one VP message once T3 is up. After a success, a non-fatal `quick_check` of the ORIGINAL database follows (immutable, nice 19, ionice idle), run only if its WAL is empty; otherwise it is skipped with a note.
10. **Timers:** the planned-restart timer is re-enabled (`enable --now`) at the end of every path, success or rollback, and this one-shot timer is disabled. The planned-restart unit file is never touched.
11. **Lock:** every `--run`, live or rehearsal, takes one `flock` (`$XDG_RUNTIME_DIR/t3-upgrade-0118.lock`). The recovery line takes the same lock.

**Worst case ≤ 90 min:** preflight 2, idle 30, stop 3, WAL checkpoint about 1, swap + working copy 25, up-check 15 (Pi ≤ 5 inside it), rollback 10 (stop 3 + kill 1, renames, start 5). The quick_check comes after success, outside this budget.

Exit codes: 0 upgraded; 8 not upgraded, 0.1.17 running on the originals; 9 T3 down, stop not provable, or rollback failed; 2 refused, locked or bad usage.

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

Only after the VP's GO, one reversible command pair:

```sh
systemctl --user disable --now t3shepherd-planned-t3-restart.timer && systemctl --user enable --now t3shepherd-upgrade-0118.timer
systemctl --user list-timers --all | grep -E "planned-t3-restart|upgrade-0118"   # expect only t3shepherd-upgrade-0118 at 23:00
journalctl --user -fu t3shepherd-upgrade-0118.service               # watch
```

Undo (abort before 23:00):

```sh
systemctl --user disable --now t3shepherd-upgrade-0118.timer && systemctl --user enable --now t3shepherd-planned-t3-restart.timer
```

Without GO, nothing is changed: the normal planned-restart timer stays armed and does its 23:00 restart on 0.1.17.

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

An earlier run (02:20Z) failed the MCP check once after 0.1.18 had migrated the database. It rolled back to 0.1.17 on the originals correctly, which is how the MCP retry came to be added.
