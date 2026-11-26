# Gemini card: live key state and recorded usage

The Providers panel's Gemini card shows what the desk can read without a Google sign-in.

- **API key state.** One minimal `generateContent` request (one output token on `gemini-flash-lite-latest`) tells whether the key is working, out of prepaid credit (HTTP 402), rate limited (429) or rejected (401, 403, or a 400 in which Google names the key). Any other answer is a failed check. A working result is reused for 15 minutes and any other for 2 minutes, and the request is only made while the Providers panel is being read. The key is sent in the `x-goog-api-key` header only. The response body is read only for a 400 and only to a fixed size; every other body is discarded unread. It is never logged, returned or put in a URL. The service tier comes from Google's `x-gemini-service-tier` response header and is passed on only when it is one of the documented tiers (`standard`, `flex`, `priority`, `batch`), so no response text can carry anything else out. The key file is opened without blocking, must be a regular owner-only file, and is read to a fixed size limit.
- **Recorded usage.** Token counts from the Gemini CLI's own session logs under `<home>/tmp/<project>/chats/**/*.jsonl`: last 24 hours, last 7 days and per model. Records are de-duplicated by id, since the CLI writes sub-session copies. The scan is bounded at run time (directory entries, depth, file count, bytes per file and in total; reads stop at the limit even if a log grows). When a bound, a special file or an unreadable log cuts it short, the card says the figures are partial minimums. A configured home that is not a readable directory shows as unavailable, never as zero. This is usage from this host's Gemini CLI only. T3 Antigravity sessions and any other use of the key are not included.
- **Prepaid balance.** Google publishes no API for it: the Gemini API has no usage, quota or billing method, and the Cloud Billing, Monitoring and Resource Manager APIs refuse API keys. The card says so and links to AI Studio. It never shows a guessed or computed balance.
- **T3 Antigravity.** When T3 reports Gemini quota windows for an Antigravity instance they are listed. For an instance that is authenticated with a Gemini API key and whose quota T3 reports as `unsupported`, the card says T3 reports no quota for that sign-in. It makes no billing claim.

## Settings (both optional, absolute paths)

| Setting | Value |
| --- | --- |
| `DESK_GEMINI_ENV_FILE` | Env file holding `GEMINI_API_KEY=…` (an `export` prefix is accepted). It must be a regular file owned by the desk user with no group or other permissions, or the key check reports that it could not read the file. |
| `DESK_GEMINI_CLI_HOME` | The Gemini CLI home, usually `~/.gemini`. |

Unset settings show "not configured" on the card. The route is `GET /desk/api/gemini-status`. Like the Codex balance read, it binds the T3 environment before authenticating and re-verifies the same owner in the same environment after the read.

## Codex entry

Codex instances that T3 reports as the same signed-in account (same continuation group, sign-in type, account email and workspace, all present) report one account's usage. The Codex card shows that usage once, but only when nothing reported would be lost: one of the entries carries no windows, reset credits or spend cap, or both carry the same usage (ignoring the check time). A snapshot marked unavailable can still carry such data and is treated like any other. Among mergeable entries it keeps the one that carries data, preferring the built-in `codex` among equals. Matched entries whose usage differs, instances without that evidence, and all other providers keep their own rows.

This groups the Providers card only. Which Codex instances the model picker offers is T3 configuration: retiring a duplicate instance is a separate operator migration (move its live threads, then disable it in T3 settings).
