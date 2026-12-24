# External T3 memory monitor (#576)

The Desk process reuses its existing 15-second `sampleHost` timer to gate one
external T3 process sample per UTC minute. It does not add a timer, modify T3,
or inspect the T3 heap. Sampling failures are isolated from Desk operation and
concurrent samples are refused.

Process identity comes only from `systemctl --user show
t3shepard-t3.service --property=MainPID --value`. For that PID the monitor reads:

- RSS from `/proc/<pid>/status` `VmRSS`, whose kernel unit is KiB; stored as bytes.
- process start ticks from `/proc/<pid>/stat` and host uptime from `/proc/uptime`;
  uptime is stored as whole seconds. `CLK_TCK` defaults to 100 and may be set by
  `T3_MEMORY_MONITOR_CLK_TCK` for the host.
- direct child count from every `/proc/<pid>/task/<tid>/children` file, with
  child PIDs deduplicated. Linux records children per task, so reading only the
  thread-group leader can miss children created by another thread. This is a
  point-in-time count of direct children only: it excludes grandchildren, and
  process/task churn can make a sample unavailable rather than produce a
  knowingly partial count.
- sample time as ISO 8601 UTC (`Z`).

It never reads process environments, command lines, payloads, headers, logs, or
credentials. It does not enumerate T3 environments.

History is private NDJSON beside the existing provider-alarm state file as
`t3-memory-history.ndjson` (directory mode 0700, file mode 0600). Each successful
minute writes one aggregate row. Rows older than 14 days are removed, then the
oldest rows are removed until the file is at most 8 MiB. Writes replace the file
atomically.

The initial emergency rule is exactly: RSS **strictly greater than 7 GiB**
(7 × 1024³ bytes) in three consecutive one-minute samples. Exactly 7 GiB is not
high. A gap longer than 90 seconds or an unavailable sample breaks the consecutive
high run, so no streak spans a gap. It does not clear an already delivered
alert for the same MainPID. MainPID turnover or a confirmed sample at or below
7 GiB re-arms delivery; there is no second or lower threshold. One successful
alert is sent per rise. Delivery is single-flight and does not block later
minute samples even if the sender takes up to 180 seconds. A failed delivery
retries on a later eligible sample. Successful delivery is recorded in history,
stays latched across same-process sampling gaps, and survives monitor restart.

Delivery reuses the provider alarm's already-authorized
`PROVIDER_PACING_ALARM_THREAD`, `PROVIDER_PACING_T3_CLI`, and optional
`PROVIDER_PACING_T3_HOME` settings and the existing `t3 thread send` sender.
If those settings or the existing state path are unsuitable, monitoring stays
disabled; tests and disabled sandboxes therefore cannot fall through to a live
destination. The monitor never chooses a destination or accesses a credential.
The MainPID helper gives `systemctl --user` only `PATH`, `LC_ALL`, an absolute
`HOME`, and validated user-bus locators (`XDG_RUNTIME_DIR` and, when present,
`DBUS_SESSION_BUS_ADDRESS`), never the rest of the parent environment.
It only alerts; it never restarts T3 or changes heap, unit, core, or restart
policy.
