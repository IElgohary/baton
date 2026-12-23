# Captured limit responses

Sanitized, representative responses used by the limit-adapter tests. Credentials, account ids, emails,
organization names, session ids and absolute home paths were replaced with placeholders (`<uuid>`,
`<account>`, `<org>`, `<home>`, `<redacted>`). Allowance values and timestamps are unchanged, because the
tests assert the normalization (percent → contract, epoch/calendar reset → ISO).

Captured on 2026-12-10, with Claude's allowance rows refreshed from the 2026-12-11 CLI output:

| File | Source | Kind |
|---|---|---|
| `claude-usage.json` | `claude -p "/usage" --output-format json --no-session-persistence` (2.1.341) | real |
| `claude-usage-stream.jsonl` | same command with `--output-format stream-json --verbose` | real |
| `claude-usage-noauth.json` | same command with an empty `HOME` (not signed in) | real |
| `claude-auth.json` | `claude auth status` | real, redacted |
| `claude-usage-model.json` | synthetic copy with a `Current week (Sonnet only)` row | synthetic |
| `claude-usage-old.json` | synthetic response from a CLI that sent `/usage` to the model | synthetic |
| `claude-usage-malformed.json` | synthetic response with no allowance rows | synthetic |
| `codex-rate-limits.json` | `codex app-server` → `initialize`, `account/rateLimits/read` (0.175.0) | real |
| `codex-debug-models.json` | `codex debug models`, trimmed to three catalog entries; `default_reasoning_level` and `supported_reasoning_levels` copied into the two listed models from codex-cli 0.179.0 | real, trimmed |
| `codex-rate-limits-apikey.json` | synthetic API-key error for `account/rateLimits/read` | synthetic |
| `codex-rate-limits-old.json` | synthetic "method not found" from an older app-server | synthetic |
| `codex-rate-limits-disabled.json` | synthetic response with a USD `individualLimit` spend cap | synthetic |
| `pi-models.json` | `pi --mode rpc --no-session` → `get_available_models` (1.8.0) | real, trimmed |
| `agy-usage.json` | `agy usage --output-format json` (1.5.28) | real |
| `agy-usage-stream.jsonl` | `agy usage --output-format stream-json` | real |
| `agy-usage-apikey.txt` | synthetic `agy usage` output for API-key sign-in (documented exit code 2) | synthetic |
| `agy-usage-old.json` | synthetic older output with no quota groups | synthetic |

## Observed fields, scope and refresh

### Claude Code

`/usage` is a local command that performs a live allowance refresh; it starts no model turn
(`num_turns: 0`, `duration_api_ms: 0`). The JSON result carries only human-readable rows:

```
Current session: 0% used
Current week (all models): 100% used · day 7 of 7 · resets Dec 12 at 10am (Africa/Cairo)
```

- Scope: the account (organization) behind `auth status`; a labelled row such as `(Sonnet only)` is the
  model family's own allowance and is reported as a model-scoped record.
- Values: percentage used. The absolute token allowance is not exposed, so records use `unit: 'percent'`
  with an implicit cap of 100.
- Reset: the CLI prints a wall-clock time plus an IANA zone (`Africa/Cairo`), with no year. The weekly row
  may include a `day 7 of 7` counter before that clause. The adapter resolves the next occurrence against
  the observation time and keeps the zone's wall clock.
- Not exposed: context capacity, API request rates, spend caps.
- `auth status` is used only for sign-in state and account identity. It never contains allowance values.
- An older CLI without the local command sends `/usage` to the model (`num_turns > 0`); that is reported as
  an unsupported-version failure, not as a limit.

### Codex

`account/rateLimits/read` on a fresh `codex app-server` returns plan windows:

- `rateLimits` / `rateLimitsByLimitId`: `primary` (300 min) and `secondary` (10080 min) windows with
  `usedPercent`, `windowDurationMins` and `resetsAt` (epoch seconds).
- Scope: account. `normalModelSlug` describes the display name of a quota alias, not model-exclusive
  quota, so windows stay account-scoped; the metered `limitId` keeps separate buckets apart.
- `credits`: `hasCredits` / `unlimited` / `balance` → a credit balance, not a plan percentage.
- `individualLimit`: spend-control cap. `unit: 'usd'` → a spend record; `unit: 'credit'` → a credit quota.
- Context: `codex debug models` carries `context_window` per catalog entry (the app-server `model/list`
  does not). Hidden catalog entries are skipped.
- An app-server without the method reports an unsupported version; an API-key session reports that plan
  rate limits are unavailable. Model context data is still returned in both cases.

### pi

`pi --mode rpc --no-session` → `get_available_models` returns `provider`, `id`, `contextWindow` and
`maxTokens` per model. This is a model catalog, not an account quota:

- Context capacity is per model and reported as such (`model: "<provider>/<id>"`).
- `get_session_stats` is deliberately not used: the probe's own process is a new empty session, so its
  `contextUsage` would be a fabricated reading for the user's session.
- ChatGPT/Codex plan allowance, weekly reset, Copilot allowance, API request rates and account spend are
  not exposed by pi and are reported as unsupported. Session cost is not an account spend cap.

### Antigravity

`agy usage --output-format json` is a live account-quota refresh. `command.data.groups[]` holds model
groups; each group has `buckets[]` with `window` (`weekly` / `5h`), `remaining_fraction`, `reset_time`
(absolute ISO) and an optional `disabled` flag.

- Scope: account, one record per group and window. The group's percentage is shared by the models in it,
  so it is never reported as per-model and separate buckets are never summed into one account percentage.
- Values: `remaining_fraction` → `remaining` percent.
- A disabled bucket has no applicable allowance and is reported as unavailable rather than as 100%.
- Not exposed: per-model context capacity (`agy models` prints ids and names only), API request rates,
  credit balance or spend.
- API-key sign-in has no account quota: `agy usage` explains that and exits 2. That is reported as
  inaccessible, not as a zero allowance.
