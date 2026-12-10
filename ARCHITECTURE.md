# Architecture

Baton is an Electron app: a React renderer for the board, and a Node main process that owns the database, git and the agent processes. The renderer calls the main process over IPC.

```
src/shared/types.ts                 types shared by both sides
src/shared/analytics.ts            usage observation & activity attribution contracts (pure; no persistence)
src/main/index.ts                   composition root: builds every module from real dependencies, IPC, window
src/main/api.ts                     createApi(deps): everything the renderer may call (each method = an IPC channel)
src/main/ipc-args.ts                argument checks for every API method, run before it on each IPC call
src/main/db.ts                      createDb(path): schema, versioned upgrades, queries (node:sqlite)
src/main/session.ts                 startSession(): drives one agent CLI session (turns, protocol, artifacts, kill)
src/main/runner.ts                  createRunner(deps): queue, per-task sessions, routing, dependencies, auto-start
src/main/breakdown.ts               createBreakdowns(deps): epic brainstorm + draft task breakdown via read-only sessions
src/main/epic-watch.ts              createEpicWatcher(deps): epic lifecycle transitions → attention + notifications
src/main/finish.ts                  createFinisher(deps): merge, PR, publish, or notify; stacked PRs, worktree cleanup
src/main/git.ts                     createGit(exec): worktrees, merges, diffs, pushes
src/main/proc.ts                    exec without a shell, login-shell PATH, which
src/main/security.ts                isAppUrl(): what counts as the app's own page
src/main/harnesses/                 Harness interface, registry, and adapters (Claude Code, pi, Antigravity)
src/preload/index.ts                window.api.invoke(channel, …args) / on(event)
src/renderer/src/                   App, Board (dnd-kit), dialogs, AnswerBox, Transcript, Settings
src/renderer/src/UsageAnalytics.tsx shared usage filters and ticket/chat/analytics summary UI
test/                               fake harness and captured CLI output used by the tests
e2e/                                tests against the real agent CLIs (Claude Code, pi, Antigravity)
```

**Dependency injection.** Every main-process module is a factory that receives its dependencies (`createRunner({ db, harnesses, git, spawn, … })`). Only `index.ts` wires the real ones. Tests pass fakes: an in-memory database, a scriptable fake harness (`test/fake-harness.ts`, a small Node program driven over stdin) and real git in temporary repositories.

## Data model

SQLite in the app's data folder. `db.ts` creates the base schema and then applies numbered upgrade steps, tracked with `PRAGMA user_version`. Append new steps; never edit old ones.

| Table | Holds |
|---|---|
| `boards` | repository path, base branch, finish mode (`merge` / `pr` / `publish` / `notify`) |
| `columns` | position, done flag, finish-on-enter flag, trigger (JSON: harness, model, permission, prompt, on-success / on-failure column) |
| `tasks` | column, position, epic, branch, worktree, status, finish state, auto-start flag, archived timestamp, unread attention kind, optional harness/model overriding the column trigger's |
| `task_deps` | blocked-by edges (no cycles; checked on write) |
| `epics` | title, description, color, pending breakdown draft, unread attention kind |
| `runs` | one agent session: column, harness, model, harness session id, result, pending question |
| `run_events` | the session transcript, one normalized event per row |
| `artifacts` | documents agents saved, one per task and name |
| `settings` | parallel runs, idle timeout, max turns, binary path overrides, notification toggles |

## Sessions

A harness is driven as a **long-lived session**. Baton spawns the CLI once, writes user turns to its stdin and reads a JSON event stream from stdout. `session.ts` normalizes that stream into `SessionEvent`s (user turn, agent text, tool call with input and output, info, turn end, question, artifact).

The first turn is the column's rendered prompt, plus the harness's permission note, plus a short **protocol**:

- `[DONE]` or `[FAILED] <reason>` at the end of a reply ends the session.
- `[QUESTION] <text>` pauses it. The process exits and the session stays open. The user's answer resumes the same harness session (`--resume <id>` for Claude Code, `--conversation <id>` for Antigravity).
- `<artifact name="…">…</artifact>` blocks are saved to the task.
- If a turn ends without a marker (an early reply, background work, a blocked tool), Baton sends a "continue" turn, up to the max-turns setting.

Each session runs in its own process group. Stop, card moves and idle timeouts send SIGTERM. Quitting the app sends SIGTERM, then SIGKILL to anything still running.

## Runner

`runner.ts` holds the active sessions (one per task). The queue is the database: tasks with status `queued`, first in first out, each with what to send when it starts (a fresh run, "Run again", or the user's answer). Which status may follow which is one table, `NEXT_STATUS` in `db.ts`; `db.setStatus` throws on anything else, so a wrong transition fails a test instead of leaving a card stuck.

1. **A card enters a ⚡ column.** It is queued. The queue starts tasks up to the parallel-runs limit, skipping blocked ones.
2. **A session starts.**
   - The task's worktree is created on first use. The branch and folder names are picked so they never collide with leftovers.
   - The blockers' branches are merged into the worktree.
   - The prompt is rendered.
3. **The session ends.**
   - The card moves to the column's on-success or on-failure column, if one is set. That move goes through step 1 again, which is how a pipeline chains.
   - A question pauses the card instead (status `waiting`).
4. **Dependencies resolve.** A blocker is resolved once its latest session succeeded or it sits in a done column.
   - Queued dependents start.
   - Dependents flagged *auto-start* (they were given blockers) move from a column without a trigger to the next ⚡ column.
5. **Messages from the user.** The queue entry's message says what to send: an answer (resume, after a question), a follow-up (resume the card's latest session; a running one is interrupted first, which is how steering works), or a new session (`runner.newSession`: no resume, the message is the instruction, full-auto, and the card stays in its column). These run in any column, ⚡ or not.
6. **After a restart,** interrupted sessions are marked failed. Queued tasks (including answers not yet sent) start again, and sessions paused on a question stay paused.

## Verify cards

Approving a breakdown can add a **Verify: <epic>** card (`api.addVerifyTask`, also a button on the epic), blocked by every task in the epic. It waits in a ⚡ column named Verify or Ad-hoc (`shared/columns.ts`) and runs once the whole epic is done, in a worktree with all of the epic's branches merged. Its description asks the agent to build, test, fix, ask the user for a manual check, and list the PRs in merge order. Breakdown tasks themselves go to the first column *without* a trigger. New boards get an Ad-hoc column at the end (last, so auto-start from Backlog still goes to Plan). Without one, verify cards are refused, and the epic dialog offers to add it (`api.addAdhocColumn`) first.

## Finishing

`finish.ts` runs when a card enters a column with *finish on enter*, or from the card dialog.

In `notify` mode, it performs no git actions: the worktree and uncommitted work are left untouched, completion is recorded (`finished_at`), and auto-finishes send a desktop notification.

In `merge`, `pr`, and `publish` modes:

1. **Commit** leftover changes in the worktree.
2. **Execute the finish action**, depending on the board's finish mode:
   - `merge`: a `--no-ff` merge into the base branch in the user's main checkout, refused unless clean and on the base branch.
   - `pr`: push the branch, then reuse an open PR or run `gh pr create`. Epic tasks with unmerged blockers get **stacked PRs**: the PR targets the branch that holds the blockers' work, until that work reaches base.
   - `publish`: push the branch to `origin` without opening a pull request.
   - In `pr` and `publish` modes, a branch with no work of its own beyond base and its blockers' branches (the agent changed nothing, worked on another branch, or only holds its blockers' clean merges) is only recorded as finished: nothing is pushed and no PR is opened. A merge that resolved conflicts counts as its own work.
3. **Remove** the worktree, keeping the branch (unless a new session grabbed it meanwhile).

Finishes are serialized per repository.

## Harnesses

`Harness` (`src/main/harnesses/types.ts`) is the extension point:

- `probe`: version, sign-in state and model list.
- `sessionArgs`: model, permission (`read` / `full`) and resume id.
- `startup`: optional stdin lines sent once at start (pi asks `get_state` for its session id).
- `encodeTurn`: how a user turn is written to stdin.
- `promptNote`: harness-specific guidance.
- `parser`: stdout line → events. It can also emit a `reply` line for the CLI's stdin, e.g. pi extension dialogs, which block until answered and are cancelled because nobody can answer in a headless session.

The read-only permission must be **enforced by the harness**, not just requested in the prompt, and must fail closed.

| Harness | Session | Turn ends on | Read-only |
|---|---|---|---|
| Claude Code | `claude -p --input-format stream-json --output-format stream-json`; resume with `--resume <id>`; `--permission-prompts none` so nothing waits on a prompt; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` so background subagents can't end a turn early | `result` | `--tools Read,Grep,Glob --strict-mcp-config --setting-sources user` (full-auto: `--permission-mode bypassPermissions`) |
| pi | `pi --mode rpc`; `{"type":"prompt"}` per turn; resume with `--session <id>` | `agent_settled` | `--tools read,grep,find,ls --no-mcp --no-approve` |
| Antigravity | `agy --print= --input-format stream-json`; resume with `--conversation <id>` | `result` | session settings denying `command(*)`, `write_file(*)`, `mcp(*)` |

## Usage observations

`src/shared/analytics.ts` is the contract for usage data. It is pure types plus helpers; persistence, harness
parsing and renderer surfacing are later steps. One `UsageObservation` records token counts (input, output,
cache read, cache write, reasoning), provider and requested/resolved model identity, an optional reported charge,
the billing basis (subscription / metered / unknown), and the activity it belongs to.

**Unknown values.** `null` means the harness did not report the value; a reported `0` stays `0`. Empty strings
normalize to `null`. Unrecognized payload fields are ignored, never surfaced or treated as errors.

**Attribution.** A discriminated union: `ticket_chat` (column trigger, run again, answer, follow-up, new
session), `epic_session` (brainstorm or breakdown) and `pr_review` (a card with a PR number and its URL).
`pr_review` wins over `ticket_chat` for a PR card. Factories throw on missing ids; stored rows are parsed with
`normalizeActivityAttribution`, which rejects an unknown kind instead of guessing. The `ticket` analytics scope
includes `ticket_chat` and `pr_review` for a card; the `chat` scope includes `ticket_chat` only.

**Cumulative vs incremental.** The observation, not the harness, states its semantics. `cumulative` counts are
the total since the session baseline, so an observation contributes `current − previous` (`deltaTokens`).
`incremental` counts cover only that step and are summed. A decrease means the harness restarted its counter
(`countersReset`): rebuild the baseline and mark the observation `coverage: 'partial'`.

**Resume.** A resumed session keeps the same `sessionId` and the same Baton `runId`, but increments `attempt`.
The cumulative baseline is keyed by `sessionId` and survives the resume; incremental observations are summed
across attempts. `attempt` never identifies an observation on its own.

**Duplicates.** The dedupe key is `observationDedupeKey` (`sessionId`, `attempt`, semantics, `eventId`). An exact
replay (same key) is dropped. A repeated cumulative total for the same session contributes a zero delta and no
second charge, although it may still be stored for its timestamp. `isDuplicateObservation` answers "must this
add usage again?" for both cases.

**Collection start.** `startedAt` is when collection began. An observation observed before it is
`pre_collection` (context only). A cumulative observation whose baseline was observed before `startedAt` is
`partial`: the earlier part of the session was never collected. Once a new baseline is observed after the
start, coverage is `collected`. A non-active status (not started, disabled, or usage not reported by the
harness) also classifies as `pre_collection`; disabled collection records nothing at all. `classifyCoverage`
applies these rules.

## Pricing and cost coverage

`src/shared/pricing.ts` is the pure pricing layer. It takes a model identity, token counts, billing basis,
observation timestamp and an optional reported charge, and returns a result without reading the database or
mutating its inputs. `db.ts` applies it when building analytics rollups; the renderer only formats the returned
coverage and estimates.

**Rate catalog.** A rate card is immutable and date-aware. Rates are USD per **million** tokens for `input`,
`output`, `cache_read`, `cache_write` and `reasoning`. A card covers a half-open UTC interval:
`effectiveFrom <= observedAt < effectiveTo`; `effectiveTo: null` means still current. A price change appends a
new card and sets the old card's `effectiveTo`; historical cards are never edited. `validatePricingCatalog`
rejects bad windows, negative rates, duplicate aliases that point at different models, overlap cycles, and
overlapping windows for the same provider/model.

The built-in `RATE_CARD_CATALOG` is a version-controlled **seed**, not a complete price book. It contains only
Claude rates with a documented source and effective date. Known harness models without a verified rate (for
example `fable`, newer Haiku, and pi's provider-qualified models) live in `KNOWN_MODEL_ALIASES`, so they are
reported as known-but-unpriced rather than unknown. `priceUsage` accepts a `PricingCatalog`, which is the seam
for a later database-backed catalog; no SQLite schema changes are needed in this step.

**Aliases.** Matching normalizes provider/model case and whitespace, resolves provider-qualified ids such as
`openrouter/qwen/qwen3-coder`, and prefers an exact canonical model before aliases. Ambiguous aliases are
unpriced rather than guessed.

**Overlaps.** A rate card can declare `{ category, includedIn }`. The included category's rate covers the
overlapping tokens and the calculator never adds a second charge. Anthropic cards declare that `reasoning` is
included in `output`. If an overlap chain is cyclic, the included count is missing, or the charged count is
smaller than the included total, coverage becomes `partial` instead of silently undercounting.

**Coverage and missing data.** `priced` means every reported category has a rate after overlap rules.
`partial` means some token detail or needed rate is missing, so the amount may undercount. `unpriced` means no
applicable card or no priceable token information. A reported `0` is a real zero and prices as zero; a `null`
token count is never coerced to zero. An unknown model, an observation outside every card window, or an
unparseable observation date is unpriced.

**Reported charge vs. estimate.** `reportedCharge` is copied from the input unchanged: a harness amount is
preserved exactly, a reported zero stays zero, and a missing charge stays `null`. A rate-card calculation is
returned separately as `estimate`, only for `subscription` usage, and is always labelled
`label: 'api_equivalent'`, `source: 'rate_card'`, USD. It is an API-equivalent comparison, never an incurred
provider charge. Metered usage keeps its reported amount as the actual charge and produces no estimate. The
current `usage_charges` table still stores only reported/counted amounts; estimates are not persisted there.

**Rounding.** USD estimates are rounded to nano-dollars (9 decimal places) after summing the unrounded
per-category amounts, so one-token cache reads remain visible.

## Usage summaries

`src/renderer/src/UsageAnalytics.tsx` is the shared renderer surface for usage. It owns the common filter shape
(UTC `startDate`/`endDate`, exact `harness`, exact `resolvedModel`), builds the IPC query with
`groupBy: ['resolved_model']`, and renders `AnalyticsResult`/`AnalyticsRollup` values without recomputing them.
The same module holds the token/currency formatters, model rows, pricing badges, and the pre-collection notice.

- **Ticket usage** sits in the task dialog's Overview. It calls `getTicketAnalytics(taskId, query)`, so its
  totals include the ticket chat plus any PR-review usage attributed to that card.
- **Chat usage** sits in the task dialog's Activity tab. It calls `getChatAnalytics(taskId, query)`, so it
  includes `ticket_chat` observations only and excludes PR-review usage.
- Both scopes share one filter state and refresh on the task's `changed` push (when sessions finish or resume).
  Requests are sequenced so a late reply from an older task or filter cannot overwrite the current summary.
- Each model row shows its counted contribution and share, every token category, reported charges per currency,
  API-equivalent estimates (explicitly not incurred charges), and priced/partial/unpriced coverage. Absent token
  categories and missing charges stay distinct from reported zeros.
- Observations from before collection began are excluded from tracked totals and shown separately as
  **not tracked**, using `AnalyticsResult.preCollection` as context only.

The ticket and chat summaries use the same database rollups as the board and global analytics scopes: the board
total is the sum of ticket-chat, epic-session and PR-review activity, and a ticket total is its chat plus PR-review
activity.

## Security model

- The renderer only shows agent output as text. HTML artifacts render in a sandboxed `iframe` with no scripts, under the page's CSP.
- The window uses `contextIsolation` and `sandbox`, refuses to navigate away from the app's page or open new windows, and IPC calls from any other page are rejected.
- Every IPC call's arguments are checked against `ipc-args.ts` before the method runs: ids, types, allowed fields and enums. The table is typed against the API, so a new method can't be added without an entry. Inputs that reach git or the agents (triggers, settings, base branch) get deeper checks in `api.ts`.
- All processes are started with `execFile` / `spawn` and argument arrays, never a shell string.
- Only one app instance can use a given data folder.
