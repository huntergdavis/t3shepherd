# Codex credit balance and provider settings

The owner desk reads purchased credits from the Codex app-server `account/rateLimits/read` result at `rateLimits.credits.balance`. This is an account-wide reading for the configured local ChatGPT profile. The T3 usage windows and reset-credit count still come from T3’s provider usage snapshot. A reset credit never contributes to the displayed balance.

## Provisioning the balance

The read is opt-in. For this pilot, set the following on the **desk service** in an operator-approved release.

- `DESK_CODEX_CREDITS_T3_DATA` points to the running local T3 data directory that contains `userdata/settings.json` and `userdata/environment-id`.
- `DESK_CODEX_CREDITS_HOME` points to the exact Codex profile used by the enabled `pilot-codex-recall` instance. On the inspected installation, both service processes share the same home directory and inherit neither `CODEX_HOME` nor an API-key override. The pilot instance sets only its absolute Codex wrapper path and uses the default `.codex` profile under that home. Verify these conditions again before deploying. Managed provider overrides and custom per-instance environments, homes or launch arguments require separate qualification.

The desk accepts this account read only with a literal loopback T3 endpoint and verifies the paired environment against the local environment ID and takes the executable path from the native instance settings. Its isolated stdio client checks the account type without requesting a token refresh, then reads the credit snapshot on the same connection. The process receives the chosen profile and a limited environment. Raw protocol data and stderr are discarded. The output contains the balance status, decimal amount when fresh, observation time and expiry. It omits account IDs and credentials. Reads require an existing owner desk session and are only polled while Providers is visible. The server shares a read for at most 60 seconds, and a failed refresh can report a stale observation without displaying its amount. The operator must clear these settings and recycle the desk service when provisioning should be rolled back. Keep the existing T3 configuration and account files.

## Native provider consolidation is blocked

The Nov 26 read-only inventory found 544 open threads whose model selection explicitly points to plain `codex`, one ready plain-Codex session associated with 85 open threads across three projects, and 253 completed plain-Codex runs in the inspected 24-hour interval. The environment default is unset in the installed settings file. One project supplies a Recall default, and three have no stored model default. Removing or disabling plain Codex would affect existing work. Leave both provider settings and bindings as they are.

The installed T3 release corresponds to source tag `0.1.11-nightly.20261117.4851` at `b387e3a`. Its provider picker uses the native enabled flag to hide an instance. The same enabled flag gates new dispatch on a thread already bound to that instance. There is no separate picker-only visibility control in this version. The project override can re-enable the provider but also makes it selectable there. A default selection alone does not hide the extra choice or rebind existing threads.

The disposable T3 instance retained a plain Codex thread’s stored binding after disablement, but native T3 refused a new message on that thread. The same disposable instance of the installed T3 binary accepted a native settings update with all of the following and accepted the reverse update. These are fixture operations and a procedure for future reconsideration when preservation of existing work can be guaranteed.

1. Export settings through native Settings or `server.getSettings` into operator-protected storage. Record the enabled flags, names, environment default and any project overrides. Check model and provider-session bindings across projects before the change.
2. Keep the `pilot-codex-recall` instance ID, driver and entire existing configuration, including its Recall wrapper. Set its display name to `Codex`. Explicitly disable the built-in `codex` instance through native settings. Keep the existing model preference where compatible and set the environment default to that model on `pilot-codex-recall`. Check intentional project defaults separately. Never edit the DB or migrate bindings as part of this settings operation.
3. Verify the native picker, environment and project defaults, and continued operation of existing threads before treating that configuration as accepted.
4. Roll back via native settings by replacing only the two original provider records and restoring the original default. Preserve other settings and all stored thread bindings. The scratch rollback restored the original enabled flag, Recall display name and default. This run made no live settings or deployment changes.
