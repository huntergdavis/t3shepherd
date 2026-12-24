# External T3 memory monitor (#576)

The Desk process reuses its existing 15-second `sampleHost` timer to gate one
external T3 process sample per UTC minute. It adds no timer, modifies no T3
code or unit, and does not inspect the T3 heap. Sampling and journal failures
are isolated from Desk operation; overlapping samples and deliveries are
single-flight.

Process identity comes only from `systemctl --user show
t3shepard-t3.service --property=MainPID --value`. For that PID the monitor reads:

- `VmRSS` and `VmSwap` from the same `/proc/<pid>/status` read. Linux reports
  both in KiB; each is converted to bytes. Alert comparisons use their sum.
- process start ticks from `/proc/<pid>/stat` and host uptime from `/proc/uptime`;
  uptime is stored as whole seconds. `CLK_TCK` defaults to 100 and may be set by
  `T3_MEMORY_MONITOR_CLK_TCK` for the host.
- direct child count from every `/proc/<pid>/task/<tid>/children` file, with
  child PIDs deduplicated. Linux records children per task, so reading only the
  thread-group leader can miss children created by another thread. This is a
  point-in-time direct-only count: it excludes grandchildren, and task churn
  makes the whole sample unavailable rather than knowingly partial.
- sample and delivery-result times as ISO 8601 UTC (`Z`).

It never reads process environments, command lines, payloads, headers, logs, or
credentials. It does not enumerate T3 environments.

## Private append-only journal

The private NDJSON journal is beside the existing provider-alarm state file as
`t3-memory-history.ndjson` (directory mode 0700, file mode 0600). A successful
minute sample appends exactly one `sample` line. A completed send separately
appends one `delivery` result line keyed to that sample's alert ID. Sampling
never scans or rewrites the retained history.

At monitor startup, and then at most once per 24 hours, serialized compaction
removes lines older than 14 days and then oldest lines until the journal is at
most 8 MiB. Compaction atomically replaces the file. A malformed completed line
or a read error moves the original inode, without reading or replacing its
bytes, to the fixed private `t3-memory-history.ndjson.quarantine` path. The move
uses a non-clobbering hard link followed by unlink, so an existing quarantine is
never replaced. After a successful move the monitor creates a fresh journal,
continues, and emits one sanitized recovery line. Restart reads the fresh
journal and does not repeat recovery. A malformed unterminated final line is
treated as a torn append instead: preceding good rows survive startup
compaction and no quarantine is created.

Only `ENOENT` means no prior journal. If quarantine is unsafe or fails, or if
directory/fresh-journal compaction fails, the preserved original or quarantine
is left in place, one sanitized disabled line is emitted, and this optional
monitor disables without rejecting Desk startup. Replay consumes sample and
delivery lines together. A send still in flight when the process exits has no
result line and is eligible to retry after restart.

## Emergency rule

The initial rule is exactly:

- alert after **RSS + swap is strictly greater than 7 GiB**
  (`7 × 1024³` bytes) for three consecutive one-minute samples;
- re-arm only after **RSS + swap is strictly less than 6 GiB**
  (`6 × 1024³` bytes), or after MainPID changes.

Exactly 7 GiB does not count high. Exactly 6 GiB does not re-arm. A gap longer
than 90 seconds or an unavailable sample breaks the consecutive high streak,
so no streak spans a gap, but neither condition re-arms a delivered cycle.
Values from 6 GiB through 7 GiB likewise do not re-arm. Thus repeated
7.1/7.1/7.1/6.99 GiB cycles produce only one alert until a confirmed sample is
below 6 GiB or the PID changes.

Delivery is asynchronous and single-flight, so the sender's 180-second timeout
does not block minute samples. Failed delivery appends a failed result and is
retried on a later eligible sample. A successful result is latched and replayed
across monitor restart. The in-memory latch rechecks PID and re-arm generation
after the result append completes; journal ordering gives replay the same
outcome. If the send succeeds but appending its result fails, the same recheck
still latches delivery in memory and emits one sanitized persistence error, so
that process does not resend the rise after storage recovers. That fallback
latch is memory-only and is lost if the monitor restarts before a result can be
persisted. If a slow result arrives after a below-6-GiB sample or PID turnover,
it belongs to the old cycle and cannot latch the new one.

Delivery reuses the provider alarm's already-authorized
`PROVIDER_PACING_ALARM_THREAD`, `PROVIDER_PACING_T3_CLI`, and optional
`PROVIDER_PACING_T3_HOME` settings and existing `t3 thread send` sender. If
those settings or the state path are unsuitable, monitoring stays disabled;
tests and disabled sandboxes cannot fall through to a live destination. The
monitor never chooses a destination or accesses a credential.

The MainPID helper gives `systemctl --user` only `PATH`, `LC_ALL`, an absolute
`HOME`, and validated user-bus locators (`XDG_RUNTIME_DIR` and, when present,
`DBUS_SESSION_BUS_ADDRESS`), never the rest of the parent environment. The
monitor only alerts; it never restarts T3 or changes heap, unit, core, or
restart policy.

A planned quiet-hour restart is prepared, not armed, in [planned-t3-restart.md](planned-t3-restart.md) (#594).
