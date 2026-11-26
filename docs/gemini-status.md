# Gemini card: live key state and recorded usage

The Providers panel's Gemini card shows what the desk can read without a Google sign-in.

- **API key state.** One minimal `generateContent` request (one output token on `gemini-flash-lite-latest`) tells whether the key is working, out of prepaid credit (HTTP 402), rate limited (429) or rejected. A working result is reused for 15 minutes and any other for 2 minutes, and the request is only made while the Providers panel is being read. The key is sent in the `x-goog-api-key` header only. It is never logged, returned or put in a URL. The service tier comes from Google's `x-gemini-service-tier` response header.
- **Recorded usage.** Token counts from the Gemini CLI's own session logs under `<home>/tmp/<project>/chats/**/*.jsonl`: last 24 hours, last 7 days and per model. Records are de-duplicated by id, since the CLI writes sub-session copies. This is usage from this host's Gemini CLI only. T3 Antigravity sessions and any other use of the key are not included.
- **Prepaid balance.** Google publishes no API for it: the Gemini API has no usage, quota or billing method, and the Cloud Billing, Monitoring and Resource Manager APIs refuse API keys. The card says so and links to AI Studio. It never shows a guessed or computed balance.
- **T3 Antigravity.** When T3 reports Gemini quota windows for an Antigravity instance they are listed. An instance signed in with a Gemini API key has no quota window (T3 reports `unsupported`), and the card says it is billed per token.

## Settings (both optional, absolute paths)

| Setting | Value |
| --- | --- |
| `DESK_GEMINI_ENV_FILE` | Env file holding `GEMINI_API_KEY=…` (an `export` prefix is accepted). It must be a regular file owned by the desk user with no group or other permissions, or the key check reports that it could not read the file. |
| `DESK_GEMINI_CLI_HOME` | The Gemini CLI home, usually `~/.gemini`. |

Unset settings show "not configured" on the card. The route is `GET /desk/api/gemini-status`, behind the owner desk session like the other provider reads.

## Codex entry

Codex instances that share a continuation group and the same signed-in account report the same account usage. The card shows them once, preferring the built-in `codex` instance.
