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
- direct child count from `/proc/<pid>/task/<pid>/children`.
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
high. A gap longer than 90 seconds, an unavailable sample, or MainPID turnover
breaks the consecutive run and re-arms it. A non-high sample also re-arms it;
there is no second or lower threshold. One successful alert is sent per rise.
A failed delivery remains pending and retries on a later sample. Successful
delivery is recorded in history and survives monitor restart.

Delivery reuses the provider alarm's already-authorized
`PROVIDER_PACING_ALARM_THREAD`, `PROVIDER_PACING_T3_CLI`, and optional
`PROVIDER_PACING_T3_HOME` settings and the existing `t3 thread send` sender.
If those settings or the existing state path are unsuitable, monitoring stays
disabled. The monitor never chooses a destination or accesses a credential.
It only alerts; it never restarts T3 or changes heap, unit, core, or restart
policy.
