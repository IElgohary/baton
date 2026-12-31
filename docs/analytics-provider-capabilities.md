# Analytics provider capabilities

This document is the canonical capability matrix for usage analytics. It describes what each harness adapter
reports from its captured event stream, what Baton normalizes it to, and which capabilities are genuinely
missing. The deterministic fixtures in `test/fixtures/` and the integrated matrix in
[`src/main/app/analytics-lifecycle.test.ts`](../src/main/app/analytics-lifecycle.test.ts) exercise these rows offline;
live `npm run e2e` runs are only an additional check when the CLIs are installed and signed in.

## Matrix

| Capability | Claude Code | Codex | pi | Antigravity | OpenCode |
|---|---|---|---|---|---|
| Representative stream/fixture | `claude-usage.jsonl`, `claude-resume.jsonl`, `claude-duplicate.jsonl` | `codex-usage.jsonl`, `codex-usage-resume.jsonl`, `codex-usage-missing.jsonl` | `pi-usage-models.jsonl`, `pi-usage-resume.jsonl`, `pi-usage-duplicates.jsonl` | `antigravity-full.jsonl`, `antigravity-resume.jsonl`, `antigravity-repeated.jsonl` | `opencode-read.jsonl`, `opencode-full.jsonl` |
| Authoritative usage record | `result` (`modelUsage` fills missing categories) | `thread/tokenUsage/updated` at `turn/completed` | `message_end` for each assistant message | `result` conversation total; per-step usage is mirrored | Each `session/prompt` response |
| Duplicate suppression | Result IDs dedupe mirrored stream records | One snapshot per completed turn; resume replay with the old turn id is ignored | `message_update.usage` is not an observation; repeated `message_end` IDs dedupe | Step usage is ignored; exact result replays dedupe, later repeated totals count zero | Events keyed by the turn's last message ID |
| Token semantics | `cumulative` when the result has a conversation total; `incremental` fallback for older CLIs | `cumulative` thread total | `incremental` per message | `cumulative` conversation total | `incremental` per turn; subagent tokens are not included |
| Resolved model | `modelUsage`/result/init/assistant model; `<synthetic>` is never used | Thread `model` and `modelProvider` | `responseModel` (or `model`) and `provider` | Result model (or init model); provider defaults to `google` unless the result names another provider | The session's `model` option (`provider/model`) |
| Requested model | Baton session context; never substituted for the resolved model | Baton session context | Baton session context | Baton session context | Baton session context |
| Harness-reported charge | `total_cost_usd`, or the sum of `modelUsage.costUSD`; reported zero preserved | Not reported: `charge: null`, `billingBasis: 'unknown'` | `usage.cost.total`; reported zero preserved; missing stays `null` | `total_cost_usd`; missing stays `null` | Change in the `usage_update` session cost (subagents included); reported zero preserved; `null` for the first turn after a resume |
| Rate-card coverage | Anthropic Opus 4.5, Sonnet 4.5 and Haiku 4.5 are priced; `fable` and the observed Haiku 5.5 are known but unpriced | No verified rate card for the captured `gpt-6.1-terra`; known models remain unpriced, never estimated from a plan percentage | Anthropic models can be priced; `moonshotai/kimi-k2.7-code` is a known alias without a verified rate card, so it stays unpriced | No verified Gemini rate card in the seed catalog; captured Gemini models are unpriced | Depends on the provider and model |
| Account/model limits | `claude -p /usage`: session and weekly percentage quotas, optionally model-scoped | Fresh app-server `account/rateLimits/read`: plan windows, credits/spend controls; `codex debug models` for per-model context | `get_available_models`: per-model context capacity only | `agy usage`: remaining percentage per model-group/window | Not implemented |
| Explicitly unavailable limits | Context capacity, API request rates and spend caps are `unsupported` by `/usage` | API request rates are `unsupported`; an API-key session reports quota/credit/spend as `unauthenticated` | Account quota, remaining allowance, reset, API rate and spend are `unsupported` | Context capacity, API request rates and spend/credit balance are `unsupported` | None listed: the adapter has no `limits` |
| Provider caveat | An older CLI sends `/usage` to the model: reported as an unsupported version, never as a limit | Plan windows are account-scoped; `normalModelSlug` is a display alias, not proof of a model-exclusive quota | Limit discovery uses an isolated, session-less RPC process; a probe's own empty session stats are never used | Only a fraction is exposed, so values are `percent`; group percentages are never summed into one account-wide number | Needs OpenCode 2 or newer |

## How “unavailable” is represented

A missing capability is not a zero, an exhausted quota or an unlimited allowance:

- `LimitReport.unavailable` carries a `kind` and a reason: `unsupported`, `inaccessible`, `unauthenticated`,
  `unsupported_version` or `malformed`.
- A refresh that cannot produce any usable reading leaves that harness `unavailable` with `checkedAt: null` and
  no records. A later failure after a successful read keeps the last good values as `stale`.
- A partially usable response keeps its usable readings and lists only the missing kinds. A disabled Antigravity
  bucket is `inaccessible`, not `0% remaining`.
- Token categories, resolved models and reported charges use `null` for “not reported”. A reported `0` stays a
  real zero. Pricing coverage separately counts `priced`, `partial` and `unpriced` observations; an unpriced
  observation still has its tokens and reported charge, it just gets no rate-card estimate.

“This provider does not expose the capability” is different from “the probe failed this time”: the former is an
explicit unsupported reason in a successful report; the latter makes the snapshot `unavailable`/`stale` with the
provider’s error text. A signed-out or missing CLI is an environmental failure, not evidence that the provider
has no limits.
