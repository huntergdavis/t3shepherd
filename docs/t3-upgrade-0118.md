# One-time T3 0.1.17 → 0.1.18 upgrade (#594)

**Window: December 28, 2026 at 23:00 PST (December 29 at 07:00 UTC).** December 26 and 27 were NO-GO. December 27 keeps the normal 23:00 restart. The VP's written GO and the owner's no-reauthorization gate are separate requirements. Without both, keep the normal restart armed and leave the upgrade timer disabled.

## What changes on disk

The live base stays `~/.local/share/t3shepard/t3`. Both versions derive the loopback-web cookie name from the configured userdata pathname, so do not change `T3CODE_HOME`, `--base-dir`, or the loopback origin in any unit drop-in. Preflight and both startups verify the effective unit binding before using the same logical `userdata/statev2.sqlite` path. After a proven stop, the script renames the **whole** `userdata` directory to its sibling `userdata.0117` and points `userdata` back to it. It does not checkpoint, rename individual files, or split the original DB from its WAL.

The script builds a private `userdata.0118.partial` on the same filesystem. It copies the stopped directory, including the main DB and original WAL, but not logs or the derived `statev2.sqlite-shm`. It verifies the whole copy, including its SQLite header, and syncs it before publishing it by rename as `userdata.0118`. Source symlinks and mounts in copied data are refused, not followed. The script will not replace an existing candidate or staging directory.

**No directories or credential files are shared.** The fully private trial excludes the audited Connect OAuth/link/relay/mint/replay files before the first 0.1.18 start. Its private settings disable Antigravity instances and project reenablement overrides. Local browser sessions, identity, signing keys, and unrelated secrets are preserved. Do not manually enable Connect or Antigravity or open the server browser to refresh logins during trial. External provider homes, worktrees and the Desk's separate Antigravity quota check are unchanged. Preflight refuses saved T3-managed provider OAuth bindings or enabled managed OAuth instances (including project re-enablement); it never opens those credential files.

The activation clock starts **before changing the first selector**: 15 minutes for both selector changes, start, migrations, descriptor/version, thread count, MCP and the zero-cost Pi smoke (up to 5 minutes inside the deadline). `T3_UPGRADE_UP_MINUTES=15..30` is a service setting if the VP chooses a larger window. The **separate 25-minute copy/verification budget** is additional downtime. Preflight requires enough space for the full configured copy plus 20 GB, with a 40 GB floor; this is not the size of the old file allowlist. An empty rehearsal does not predict full-volume copy or migration time.

T3 is stopped while **both** the data selector and binary link change; they are not one filesystem transaction. The script verifies the pair before starting either version. The same live flock covers the upgrade, manual recovery, and the entire normal planned restart. State lives in `upgrade-backups/userdata-0118/phase.json`: each update writes and verifies a temporary file, fsyncs it, atomically publishes it, fsyncs the directory and verifies the result. A nonterminal or unreadable phase keeps the normal restart from starting; the journal is not authority for where the originals live.

## Trial, COMMIT and rollback

There are four recognized userdata layouts: an untouched real directory, a missing logical path in the original directory rename gap, and a logical link to either complete slot. In the gap, `userdata.0117` is still the whole original. Recovery refuses unexpected paths and never selects a partial candidate. It proves T3 stopped, selects the original directory and 0.1.17 binary, verifies both, then starts 0.1.17. The new or partial copy is retained. A second recovery on the already-running original does not stop it. A signal during manual recovery lets that same flow finish or writes an alert with the exact recovery command; timer errors append to, rather than replace, recovery alerts.

The initial 0.1.17 stop is the ordinary nightly stop: it can release a managed tunnel or refresh CLI OAuth. The script snapshots the quiescent state **after** proven stop, never a pre-shutdown token or endpoint cache.

The trial has an independent systemd user timer with a **45-minute deadline starting before activation**. Before changing either selector, the script enables an absolute UTC deadline (`Persistent=true`, wanted by `timers.target`), with a monotonic countdown as a same-manager backstop. The timer and its callback are saved in the durable upgrade journal and linked into the user manager's persistent configuration. They are removed after successful COMMIT or rollback. Preflight refuses stale units.

On reboot, the guard does not let 0.1.18 resume an old trial. If the deadline is still ahead, T3 stays stopped until it expires; if the deadline passed while the user manager was down, the timer catches up when that manager starts. Either way the callback takes the common lock and restores 0.1.17 automatically unless COMMIT already won. The guard prints the same single recovery command if the timer cannot run. Wait for the VP's explicit decision after observing at least 15 minutes of healthy trial. COMMIT samples the deadline after the durable intent write under the shared lock; the fence rename immediately after that sample may straddle the deadline by milliseconds, but only one side acts.

**Return to 0.1.17 on the originals before COMMIT** (also after SIGKILL or a trial reboot):

```sh
cd ~/workspace/t3shepard-current && node scripts/t3-upgrade-0118.mjs --recover
```

**COMMIT, only on the VP's explicit word and before expiry:**

```sh
cd ~/workspace/t3shepard-current && node scripts/t3-upgrade-0118.mjs --commit
```

COMMIT verifies retention eligibility, proves 0.1.18 stopped, and rechecks identity and signing key before publishing a durable forward-only fence. An intent written before the fence does not prevent recovery. COMMIT then restores the original Connect files and settings byte-for-byte from the current, quiescent 0.1.17 tree. It preserves trial-only files aside and performs a short second 0.1.18 restart at the same pathname. It verifies the existing authorization and Connect link state, confirms settings bytes, cancels the deadline timer, and leaves the originals read-only for at least seven days (no deletion). If interrupted after the fence, **run the same `--commit` command again**; the startup guard refuses a partially restored configuration. Either the intact fence or a valid matching receipt from the durable phase is sufficient for forward continuation. Retrying an already-committed run verifies that 0.1.18 is serving, starting it if stopped; it does not restore settings or credentials again. Never remove or replace these records to bypass the guard. Recovery after that fence refuses to start 0.1.17 because the original token/trust state may be stale. It never points 0.1.17 at the migrated DB.

**Disarm the upgrade and restore the normal nightly timer:**

```sh
cd ~/workspace/t3shepard-current && sh scripts/t3-upgrade-0118-arm.sh --undo
```

Recovery also re-arms the normal timer and verifies its future elapse, and the upgrade unit's independent `ExecStopPost` does so after termination, including SIGKILL. The cleanup waits up to 60 seconds for the lock, then reports the exact `--rearm` retry command. A duplicate upgrade refused by the flock does not change timers. Under that lock, the planned restart refuses before any stop if the upgrade timer is enabled, active, or due within 24 hours, or the upgrade journal is not terminal. Both timers use `Persistent=false`. If a controller reports a failure, use the printed state and instructions; do not manually start T3 on an unverified selector pair.

## Install (VP) — December 28, 2026 (PST)

Confirm the integrated SHA is running from `~/workspace/t3shepard-current`, including the normal restart's new interlock, and that the authorization inventory and private-copy session-continuity test passed. The deployed helpers must open the logical path afresh, use RPC, or bind the base/parent directory; a mount pinned directly to `userdata` or the database inode would keep seeing the old copy. Verify helper reconnection afterward. No one should print credential or environment values.

Before the written GO, the approved operator can copy the units without arming anything:

```sh
cd ~/workspace/t3shepard-current
cp packaging/t3shepherd-upgrade-0118.service packaging/t3shepherd-upgrade-0118.timer ~/.config/systemd/user/
mkdir -p ~/.config/systemd/user/t3shepard-t3.service.d
cp packaging/t3shepherd-upgrade-0118.guard.conf ~/.config/systemd/user/t3shepard-t3.service.d/70-upgrade-0118-guard.conf
systemctl --user daemon-reload
```

At the 21:30 review, confirm the private cookie file is supplied through `T3_UPGRADE_COOKIE_FILE` to the upgrade service and the operator's commands. Keep the file on persistent private storage so expiry can verify recovery after reboot. Configure only its pathname in a private service drop-in; never place the cookie value in configuration or logs. The expiry service inherits only that path when it verifies the old instance. The guard drop-in must not change the effective base path or origin.

**Only after the VP's written GO at 22:15 PST on December 28:**

```sh
cd ~/workspace/t3shepard-current
sh scripts/t3-upgrade-0118-arm.sh --arm
node scripts/t3-upgrade-0118.mjs --preflight
```

The arm helper enables the one-shot **first** and verifies that its next elapse is exactly December 28 at 23:00 PST, then disables the normal timer and verifies it has no elapse and its service is neither running nor queued. Undo enables the normal timer **first**. On an error either direction it attempts to restore the normal timer, disables the one-shot, and prints both states; failure to verify that safe state is urgent. `--preflight` is read-only and prints both timers; it rejects an active/activating or queued normal restart, or its enabled timer due within 24 hours. That is why preflight is done **after** the authorized swap, not while tonight's normal timer is still armed. If either command fails, abort and run the `--undo` command above immediately. **Undo before December 28 at 23:00 PST** is the no-upgrade path; during the trial use `--recover` for the selected data/binary pair as well.

The script runs `scripts/auth-check.sh` read-only in preflight, verifies environment identity and signing-key bytes against the original before activation, and checks again within the startup deadline. If the operator supplies `T3_UPGRADE_COOKIE_FILE`, point it to a private owner-owned 0600 file with one cookie of the form `name=value`; never print or send its contents. The checker sends it only to the unchanged loopback origin. Live preflight and COMMIT require the file; a standalone metadata check without it explicitly reports the browser check as skipped.

During TRIAL, recheck the same owner authorization inventory, helper access and timer states. If an authorization is lost and cannot be explained within 15 minutes, recover to 0.1.17 **before COMMIT**. Link/relay and actual provider credential continuity require the operator's gate; neither a green synthetic rehearsal nor an active process clears it. `auth-check.sh` reports account link, managed tunnel configuration and reported reachability separately. In the first minutes after COMMIT, the VP verifies actual remote Connect reachability; `linked=true` alone does not prove the tunnel is up. Never roll back ordinary operation after the forward-only fence. The post-COMMIT check of the original DB is immutable and skipped when its preserved WAL is nonempty.

Exit codes: `0` upgraded/recovered or preflight passed; `2` refused by lock or bad usage; `8` preflight refused, no upgrade, or safely rolled back; `9` unverified recovery/state/timers (read the alert); `10` upgraded, original quick-check did not pass.

## Full isolated rehearsal

```sh
sh scripts/t3-upgrade-0118-rehearsal.sh
```

The harness uses copied releases, synthetic auth and SQLite/WAL data, a scratch Desk registry, a disposable user unit/deadline timer and loopback port 3796. It never operates on live units/timers or sends a Pi turn. It verifies 164 → 185 and isolated team-directory MCP, a 17-row original whose main file alone contains only one row, and unchanged old bytes and inodes during trial. The crash matrix covers directory rename/link, partial copy, both selectors, start, and automatic/manual recovery with SIGKILL, SIGTERM and injected failures. It checks the same synthetic browser cookie in both versions and after rollback. Additional cases exercise real expiry without COMMIT, main SIGKILL, simulated late boot (boot-ID change and automatic calendar catch-up), both expiry/COMMIT outcomes, and COMMIT interrupted before and after its forward-only fence. The timer and COMMIT tests scale only rehearsal deadlines. They do not exercise real Connect credentials or a live reboot. Logs identify the scratch path.