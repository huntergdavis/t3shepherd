# Proposal (reviewable, NOT adopted): replace the python3 flock helper

Status: disposable prototype, unwired. No production dependency change, no singleton replacement.

Recommended candidate: `lib/approval-sqlite-lock.mjs`. A per-owner EXCLUSIVE SQLite transaction on a dedicated
lock DB, the primitive `lib/desk-singleton.mjs` already ships. No new dependency, no helper process, no
inherited-fd trick; the lock is process-bound (cannot be dropped by an external helper).
Properties tested (`test/approval-sqlite-lock.test.mjs`): live holder excludes; SIGSTOP holds; SIGKILL releases;
fabricated/closed handles rejected; swapped inode, extra hardlink, wrong expected identity rejected; the shared
reservation prototype runs on it unchanged (injected backend): uncertain survives, no replay, preflight cleared once.
Identity binding (answer): YES on Linux, partially. Node exposes no fd for SQLite's connection, but
`statSync('/proc/self/fd/N')` follows the link to the inode actually open in this process. The backend (a) takes
the owner identity at acquire from the fds whose link names the lock path (must be exactly one inode), then
requires the path still to name that inode and to match any expected identity, and (b) on every assert requires
that this process still holds that dev/ino open AND that the path still names it. This closes the stat-then-open
window for recoverers (an impostor opened at the path yields a different fd inode and is rejected). It does NOT
prove which fd is SQLite's lock fd (process-wide scan; nothing else here opens the file), is Linux-only, and
the narrow window between SQLite open and the fd scan is detected (link mismatch) but not deterministically tested.
Hammer/race evidence (`test/approval-sqlite-hammer.test.mjs`): 5 recoverer processes vs a live owner doing
beforeSend+sendCommitted (only live-or-unavailable, then uncertain; never cleared); a swapper process continuously
renaming the lock away, placing an impostor, and restoring it while 3 recoverers and the owner check: recoverers
never returned unsent/changed, the owner saw both ok and identity rejections, reservation stayed preflight, and
after restore + owner close exactly one recovery cleared it. 3 consecutive green runs.
Known limits: Linux/POSIX fcntl semantics via SQLite; node:sqlite is
experimental; same-UID processes can still kill or tamper (procedural trust). Not tested: NFS/other filesystems, power loss, native T3 positive path.
Native T3 trace (t3-disposable-contract-trace.mjs) is NEGATIVE-ONLY: no success path, no positive dedup claim.
Alternative considered: util-linux `flock(1)` with an inherited fd (same shape as the python helper, system binary,
still an external process). Not implemented.
Trace: `prototypes/t3-disposable-contract-trace.mjs BIN SCRATCH_DIR` runs the installed-release binary on an
isolated base dir/XDG/loopback ephemeral port with synthetic ids only.

Test-stability notes (honest): during snapshot prep, one swap/restore run and later several load-dependent runs failed
or timed out. Causes found: fixed sleeps assuming a recoverer observation window (replaced by child-written observation
markers and bounded waits); a raw ENOENT escaping lstat in the swap window (now reported as identity changed); one
20s test timeout under 4x concurrent suites (raised to 60s). The earlier 'swap' failure was not reproduced in isolation
and its exact message was not captured, so the ENOENT cause is a likely, not confirmed, explanation.
Verification run counts are in the delivery message.

Post-snapshot change (PR #42 review, supported-floor fix): `lib/approval-sqlite-lock.mjs` no longer uses
`DatabaseSync.isTransaction`, which does not exist on the supported floor (Node 22.13.0); it probes with `BEGIN`
(fails while the lock transaction is open) instead. This is the only change to the frozen snapshot f1eaffda1cf8;
the file's hash differs from that manifest. The SQLite lock tests pass on Node 22.13.0 and 22.22.1.
