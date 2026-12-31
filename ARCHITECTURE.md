# Architecture

Baton is an Electron app: a React renderer for the board, and a Node main process that owns the database, git and the agent processes. The renderer calls the main process over IPC. The code is organised by domain, and the import boundaries are enforced by `src/architecture.test.ts`, which runs in `npm test`.

## Module map

There are four source roots. Each domain has the same name in every root that holds code for it.

| Path | What it holds |
|---|---|
| `src/shared/<domain>/` | Types and pure logic used by the main process, the renderer or both. Imports only other `shared` code. |
| `src/main/index.ts` | Electron entry and composition root: builds every module from real dependencies, the IPC handlers and the window. |
| `src/main/platform/` | Infrastructure with no product rules: SQLite connection and migrations (`db/`), git (`git.ts`), process execution (`proc.ts`), IPC argument checks (`ipc-checks.ts`), security helpers, crash log, terminal. |
| `src/main/app/` | Composition shared by all domains: `api.ts` (the flat API the renderer may call), `ipc-args.ts` (the argument table), `db.ts` (opens the database and composes the repositories), operations that span domains (`delete.ts`, `merge.ts`, `open.ts`, `pr-session.ts`, `verify-card.ts`, `workflow-template.ts`), `push-policy.ts`, `remote.ts`. |
| `src/main/harnesses/` | The agent CLI interface (`types.ts`), its registry (`index.ts`), one adapter per CLI, its API and its usage and limit probes. |
| `src/main/<domain>/` | One folder per domain (see below). |
| `src/preload/index.ts` | Electron preload: exposes `window.api.invoke` and `window.api.on`. |
| `src/renderer/src/app/` | App shell (`App.tsx`, `Sidebar.tsx`) and `api.ts`, the typed API client: the renderer's only route to main. |
| `src/renderer/src/ui/` | Domain-free components (Modal, Markdown, Pill, tones, test DOM helper). Imports no domain. |
| `src/renderer/src/<domain>/` | One folder per domain with a UI, using the domain names from `main`. |
| `test/`, `e2e/`, `qa/` | Shared test helpers (`test/fake-harness.ts`), tests against real agent CLIs (`e2e/`, costs money), and black-box browser QA (`qa/`). |

### What each domain owns

File names in this list are relative to the domain's folder (`src/main/<domain>/` unless a path says otherwise).

Each domain has a `repository.ts` for its SQL (if it has tables), an `api.ts` with `create<Domain>Api` and `<domain>Args` (its methods and their argument checks), and an `index.ts` that is the only file other domains may import.

| Domain | Owns |
|---|---|
| `board` | Boards, columns, workflows and tasks: create, edit, move, delete, status transitions, blockers and dependency cycles, workflow assignment, default columns, column modes and trigger routes. Pure rules live beside the repository: `task-status.ts`, `dependencies.ts`, `draft-blockers.ts`, `workflow-assignment.ts`, `default-columns.ts`, `column-modes.ts`, `routes.ts`, `rows.ts`. |
| `execution` | Agent sessions and their queue: `runner.ts` (public methods and wiring), `queue.ts`, `active.ts`, `control.ts`, `agent-step.ts`, `fanout.ts`, `script-step.ts`, `checkout.ts`, `prompt.ts`, `routing.ts`, `session.ts` (one CLI session), `session-callbacks.ts`, and the run, event, artifact and fan-out repository. |
| `verification` | Verification scripts, runs, evidence and overrides, and the evaluation used by the finish gate (`verify.ts`, `script-config.ts`). |
| `attachments` | Files attached to tasks, epics and user turns. |
| `epics` | Epic lifecycle, breakdown of an epic into draft tasks (`breakdown.ts`), and epic attention (`epic-watch.ts`). |
| `review` | Pull requests: list and details, inline comment drafts (`prs.ts`), and review guides (`reviewGuide.ts`). |
| `delivery` | Completion notifications and worktree cleanup (`finish.ts`). |
| `usage` | Usage observations, rollups, limits, the pricing catalog, and provider billing (`accounting.ts`, `rollup.ts`, `limits.ts`, `pricingCatalog.ts`, `providerBilling.ts`). |
| `overview` | The cross-board Overview: cards and epics that need attention (`sections.ts`). |
| `search` | Full-text search over tasks, epics, artifacts and conversations. |
| `settings` | Application settings. |
| `harnesses` | The harness interface, registry and adapters. It stores added accounts in `added_harnesses`. |

The `shared` side uses these domain names where needed, with the types and pure logic that both sides use (for example `shared/board/columns.ts`, `shared/usage/observations.ts`, `shared/verification/script-rules.ts`). The renderer's `<domain>` folders hold its components and view logic.

## Dependency rules

`DOMAIN_IMPORTS` in `src/architecture.test.ts` is the authoritative table. Type-only imports follow the same rules as runtime imports.

| Domain (`src/main`) | May import these domains (plus `platform` and `shared`) |
|---|---|
| `settings`, `board`, `harnesses`, `search` | none |
| `attachments` | `harnesses` |
| `usage` | `harnesses`, `settings` |
| `verification` | `board` |
| `execution` | `board`, `verification`, `attachments`, `harnesses`, `usage`, `settings` |
| `epics` | `board`, `execution`, `attachments`, `harnesses`, `usage`, `settings` |
| `review` | `board`, `execution`, `harnesses`, `usage`, `settings` |
| `delivery` | `board`, `epics`, `verification`, `execution` |
| `overview` | `board`, `epics`, `execution` |
| `platform` | nothing from a domain, `app` or the entry |
| `app` | any domain, through its `index.ts`; not the entry |

The rules the test enforces:

1. `shared` imports only `shared`. It imports no packages, such as Node, Electron or React.
2. `renderer` imports nothing from `main`, except the `Api` type in `renderer/src/app/api.ts`.
3. In `renderer`, `ui` imports no domain, and a domain imports from `app` only `app/api.ts`.
4. A domain imports another domain only through that domain's `index.ts`. Domains never import `app` or `src/main/index.ts`.
5. `platform` imports no domain, no `app` code and not the entry.
6. The root of `src/main` holds only `index.ts`. Every folder under `src/main` is `platform`, `app`, `harnesses` or a listed domain. An unknown folder fails the test.
7. Runtime import cycles are not allowed in any of `shared`, `main`, `preload` or `renderer`. Type-only cycles are allowed.
8. Test files are exempt. The test has no exception list: `EXCEPTIONS` is empty, and a new exception needs a reason and must match a real violation.

## Table ownership

Only the owning domain writes a table. Other domains read it, or call the owner's repository.

| Tables | Owner |
|---|---|
| `boards`, `workflows`, `columns`, `tasks`, `task_deps` | `board` |
| `epics`, `epic_sessions`, `epic_session_events`, `epic_session_artifacts`, `epic_session_artifact_checkpoints`, `epic_design_versions`, `epic_artifacts` | `epics` |
| `added_harnesses` | `harnesses` |
| `runs`, `run_events`, `run_search`, `artifacts`, `fanout_groups`, `browser_tabs` | `execution` |
| `verification_runs`, `verification_outputs`, `verification_overrides`, `task_verification_overrides` | `verification` |
| `attachments` | `attachments` |
| `review_comments` | `review` |
| `usage_observations`, `usage_token_counts`, `usage_charges`, `verified_usage_charges`, `usage_collection_state`, `usage_cumulative_checkpoints`, `usage_session_attempts` | `usage` |
| `settings` | `settings` |
| `search_fts` | Created and kept in step by triggers in `platform/db/migrations.ts`; `search` queries it. |

The documented exceptions:

- `review` writes one column of another domain's table: `tasks.pr_comment_drafts_json`, through `review/repository.ts`.
- Deleting an epic clears `tasks.epic_id`. `board/repository.ts` (`clearEpic`) does this, inside the epic's transaction, so cards stay on the board.
- Foreign keys cascade (`ON DELETE CASCADE`). Deleting a board or task removes its runs, events and other dependent rows.
- Read queries may join across domains (for example `board/rows.ts`, the `overview` and `search` repositories, and the `execution` repository). Writes are not allowed across domains.
- Usage rows are not foreign keys to tasks or runs, so usage history survives archiving or deletion.
- Migrations in `platform/db/migrations.ts` may touch any table, because they only upgrade the schema.

## Where to add a feature

- **A new IPC method.** Add it to the owning domain's `api.ts`, with its argument checks in the same file. For a new domain, register its factory in `app/api.ts` and its checks in `app/ipc-args.ts`. The renderer calls it through `call('<method>')` in `renderer/src/app/api.ts`. The method name is the IPC channel name.
- **A business rule.** Write a pure function in the domain folder with a unit test that needs no SQLite. The repository calls it, and does only the SQL.
- **A table or column.** Append a numbered migration step in `platform/db/migrations.ts`. Never edit an old step. Put the queries in the owning domain's `repository.ts`, and add a row to the table ownership table above.
- **An operation that spans domains.** Put it in `app/`, as `delete.ts` and `merge.ts` already are, and inject the domains it needs.
- **A new agent CLI.** Add an adapter to `harnesses/`, implementing `Harness`, and register it in `harnesses/index.ts`.
- **A shared type.** Put it in `src/shared/<domain>/types.ts`. Put a domain's pure logic that both sides use next to it.
- **A screen.** Put its components in `renderer/src/<domain>/`. A component that has no domain knowledge goes in `ui/`. Calls to main go through `renderer/src/app/api.ts` only.

**Dependency injection.** Every main-process module is a factory that receives its dependencies (`createRunner({ db, harnesses, git, spawn, … })`). Only `index.ts` wires the real ones. Tests pass fakes: an in-memory database, a scriptable fake harness (`test/fake-harness.ts`, a small Node program driven over stdin) and real git in temporary repositories.

## Data model

SQLite in the app's data folder. `platform/db/migrations.ts` creates the base schema and then applies numbered upgrade steps, tracked with `PRAGMA user_version`. Append new steps; never edit old ones.

| Table | Holds |
|---|---|
| `boards` | repository path, base branch, next task number |
| `workflows` | one lane per board: name and entry column |
| `columns` | position, done flag, finish-on-enter flag, trigger (JSON: harness, model, optional effort, permission, prompt, on-success / on-failure column, optional read-only runner group), owning workflow, or shared role (`backlog` / `done`) |
| `tasks` | board-local number (the global id stays internal), column, position, workflow, epic, branch, worktree, status, finish state, auto-start flag, archived timestamp, unread attention kind, persisted environment blocker, optional harness/model/effort overriding the column trigger's (`effort` null = inherit) |
| `browser_tabs` | per-card tab order, committed URL, title, and last active time |
| `task_deps` | blocked-by edges (no cycles; checked on write) |
| `epics` | title, description, color, pending breakdown draft, unread attention kind |
| `runs` | one agent session: column, harness, model, effort (`''` = harness default), harness session id, result, pending question, optional fan-out group/index/label |
| `fanout_groups`, `browser_tabs` | one parallel read-only execution: expected runners, status, combined summary, and the single route claim |
| `run_events` | the session transcript, one normalized event per row |
| `run_search` | folded human/agent conversation text per session, updated at turn boundaries |
| `search_fts` | FTS5 `trigram` index over tasks, folded session conversations, artifacts, and epics |
| `artifacts` | documents agents saved, one per task and name |
| `epic_artifacts` | documents an epic's chat sessions saved besides `epic.md`, `tasks.json` and `design.md`, one per epic and name |
| `attachments` | user-attached photos and documents on tasks, epics, and user turns (files live in `userData/attachments`) |
| `settings` | parallel runs, idle timeout, max turns, binary path overrides, notification toggles |

## Browser

`browser.ts` creates detached, sandboxed `WebContentsView` tabs in each card's own
`persist:baton-card-<taskId>` partition. Electron persists cookies and site storage there.
SQLite holds the tab list and committed addresses, which load on first use of that card's browser.
A new agent session takes the most recently selected tab if it is free and opens a fresh tab otherwise.
The host allows HTTP, HTTPS and `about:blank`, denies permissions and downloads, and opens allowed
popups as tabs on the same card. Throttled `browser` pushes identify the card whose state changed.

The card dialog attaches one live `WebContentsView` to the desktop window's content view.
`BrowserTab.tsx` reports its page placeholder bounds after layout, resize and scroll. The view
detaches when the browser tab or card changes, when an overlay opens, or when the window or renderer
hides or closes. Menus that paint over the card can use `data-overlay` so the native page stays
below them. Headless runs (`BATON_HEADLESS=1`) never attach a view. Selecting a browser tab updates
the card's last-active tab without changing a running session's binding. The window-local attachment
channels use dedicated `ipcMain` handlers and check the app frame. The remote server refuses the window-attached view channels. Remote clients instead watch
`GET /browser/<cardId>/stream` (JPEG frames of the card's selected tab, captured only while someone watches, at most
4 viewers per card, closed when the card's browser closes) and send input through `browserClick`, `browserType`,
`browserKey` and `browserScroll`, which `browser-stream.ts` accepts only for the tab currently streamed. The stream never
resizes the shared page. The MCP server stays loopback-only and unreachable remotely.

Archiving or deleting a card, including deleting its board, closes the views and removes the
saved tabs and partition data. Chromium keeps storage files open for any partition used during
the current launch. For an archived card with an open partition, Baton clears the data immediately
and sweeps the directory on the next launch if the card is still archived. This lets a card restored
in the same launch save new logins. Startup also sweeps leftover rows and partitions for deleted cards. Finishing a card, removing its worktree, and quitting the app preserve its browser data.

The `baton_browser` MCP server dispatches tools to `browser-tools.ts`. Each tool operates
on the calling session's card through Chrome DevTools Protocol (CDP) 1.3, attached to
the tab's `webContents.debugger`. Calls mark the tab as in use and have a 30-second deadline.

- **Observe** — `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`,
  `browser_snapshot`, `browser_screenshot`, `browser_scroll`, `browser_wait_for`,
  `browser_console_messages`, `browser_network_errors`, `browser_tabs`, `browser_resize`.
- **Interact (full permission)** — `browser_click`, `browser_type`, `browser_press_key`,
  `browser_select_option`, `browser_hover`, `browser_evaluate`, `browser_tab_new`,
  `browser_tab_select`, `browser_tab_close`.

Snapshots cap the accessibility tree output at 40,000 characters. Element refs are local to
the tab and expire on the next snapshot or main-frame navigation. The dispatcher retains the
last 200 console entries and 200 network errors per tab and resets both buffers on a new
top-level document load. Evaluation output is capped at 20,000 characters. A new or selected
tab becomes the session's tab. A tab already held by another session is unavailable for
selection. Closing the session's tab rebinds it to the card's most recently active available
tab or opens a blank tab if all remaining tabs are held.

Run the [browser tools smoke script](scripts/browser-tools-smoke.ts) against a temporary Electron
profile and a loopback page to exercise the dispatcher with real CDP input and PNG capture.

## Sessions

A harness is driven as a **long-lived session**. Baton spawns the CLI once, writes user turns to its stdin and reads a JSON event stream from stdout. `execution/session.ts` normalizes that stream into `SessionEvent`s (user turn, agent text, tool call with input and output, info, turn end, question, artifact).

The first turn is the column's rendered prompt, plus the harness's permission note, plus a short **protocol**:

- `[DONE]` or `[FAILED] <reason>` at the end of a reply ends the session.
- `[INCONCLUSIVE] <what is missing and why>` ends a Review that cannot reach a verdict. The card stays in Review, marked failed so it can be rerun; it counts no failure bounce and does not resolve dependents. A bare marker is asked for its explanation, within the turn limit.
- The first `[FAILED]`, `[QUESTION]` or `[INCONCLUSIVE]` that starts a line is the outcome and owns the rest of the reply. Otherwise a marker counts only as the very last thing in the reply. Any other mention is text.
- `[QUESTION] <text>` pauses it. The process exits and the session stays open. The user's answer resumes the same harness session (`--resume <id>` for Claude Code, `--session <id>` for pi, `thread/resume` with that id for Codex, `--conversation <id>` for Antigravity).
- `<artifact name="…">…</artifact>` blocks are saved to the task.
- If a turn ends without a marker (an early reply, background work, a blocked tool), Baton sends a "continue" turn, up to the max-turns setting.

A card session gets browser access when **Let agents use Baton's browser** is enabled, the local MCP server is available, and its harness supports the session's permission. Fan-out children and review guides use read access. Epic brainstorm and breakdown sessions have no card. For every eligible process, Baton assigns a tab to a unique session key and issues a token bound to that card, session key and permission. The child receives `BATON_BROWSER_URL` and `BATON_BROWSER_TOKEN` in its environment. The token must stay out of process arguments. Baton revokes it and releases the tab binding when the process result settles, including on a question pause, stop or card deletion. A resumed process gets a fresh token and reuses the card's last tab when available. Turning the setting off applies to new processes.

Each session runs in its own process group. Stop, card moves and idle timeouts send SIGTERM. Quitting the app sends SIGTERM, then SIGKILL to anything still running.

## Runner

`execution/active.ts` holds the active work (one entry per task: a session, a script column, a preflight, or a fan-out group). `execution/queue.ts` admits queued work in order and moves ready cards on. The queue is the database: tasks with status `queued`, first in first out, each with what to send when it starts (a fresh run, "Run again", or the user's answer). Which status may follow which is one table, `NEXT_STATUS` in `src/main/board/rows.ts`; `db.setStatus` throws on anything else, so a wrong transition fails a test instead of leaving a card stuck.

1. **A card enters a ⚡ column.** It is queued. The queue starts tasks up to the parallel-runs limit, skipping blocked ones.
2. **A session starts.**
   - The task's worktree is created on first use at `<worktreeRoot>/<boardId>/<board-local number>`. A new branch is the title's bare slug (`fix-login-bug`); if that local branch exists, it is tried once more as `<slug>-<board number>`. If both are taken, the card stops with an error naming them instead of inventing a third name. Existing branches are kept verbatim. Old worktree folders keep working because their path is recorded on the card.
   - The blockers' branches are merged into the worktree.
   - On the first run, the worktree `HEAD` straight after those merges is recorded as the card's diff baseline (`tasks.merge_base`). The Changes tab and `{{diff}}` always compare from that immutable commit, so inherited blocker work, newer base commits and untracked scratch files never appear as the card's own changes. Later sessions and finishing leave the baseline alone.
   - Direct blockers' summaries and artifacts are copied to a private folder under `<worktreeRoot>/.handoffs`, passed to the harness as a readable directory, and excerpted in the prompt (at most 8,000 characters, naming every blocker). The session's copy is deleted when it ends; a resumed session gets a new one, and leftovers from a crash are removed at startup.
   - The prompt is rendered.
   - The effort is resolved the same way as the model. The card's own effort wins. The column's effort carries over only when the session runs the column's harness. A session that doesn't use the column's trigger (a New session, a PR card, a follow-up in a plain column) takes the last run's effort if its harness matches, else the column's if its harness matches. The result goes through `supportedEffort`, so a harness without effort levels records and sends `''`. It is stored on the run, and a reused run is updated with it, because effort applies when a process starts or resumes. `Harness default` (`''`) sends nothing, and the start line shows the effort only when it is not the default.
3. **The session ends.**
   - The card moves to the column's on-success or on-failure column, if one is set. That move goes through step 1 again, which is how a pipeline chains.
   - An automatic failure bouncing into a full-auto Build column resumes the builder only when it is still safe: harness, model, session id, worktree, branch and HEAD all match the task's current state. HEAD is checked before blocker branches are merged, and a reviewer is read-only, so any HEAD movement means someone else changed the checkout. A changed card harness/model, a New session, or any other mismatch starts a fresh builder with the normal Build prompt plus a compact handoff (previous summary, commit log, diff stat), never the old transcript. The run records why it started fresh. An effort change is not one of these mismatches: unlike a model change, it does not start a fresh builder. The builder resumes at the new level.
   - If the stored builder session is gone, the resumed correction can fail before completing a turn. That run is finished with a `Could not resume builder session` summary, then exactly one fresh builder starts with the same Build prompt and handoff. This fallback neither routes through `onFailure` nor counts a failure bounce; if the fresh builder also fails, it follows the normal failure path. Stop, card move/delete, or app shutdown during the resume prevents the fallback.
   - A question pauses the card instead (status `waiting`).
4. **Dependencies resolve.** A blocker is resolved once its latest session succeeded or it sits in a done column.
   - Queued dependents start.
   - Dependents flagged *auto-start* (they were given blockers) move from a column without a trigger to the next runnable stage in their own workflow. A card parked in shared Backlog starts at its workflow's entry column, never at another lane's first stage.
5. **Messages from the user.** The queue entry's message says what to send: an answer (resume, after a question), a follow-up (resume the card's latest session; a running one is interrupted first, which is how steering works), or a new session (`runner.newSession`: no resume, the message is the instruction, full-auto, and the card stays in its column). These run in any column, ⚡ or not.
6. **After a restart,** interrupted sessions are marked failed. Queued tasks (including answers not yet sent) start again, and sessions paused on a question stay paused.

**Deleting a card or a board.** `api.deleteTask` / `api.deleteBoard` tear a session down before any row disappears: `runner.forget` **detaches** it (late `record` / `onSessionId` / `onArtifact` calls become no-ops), drops a follow-up queued behind it (so the exit doesn't start a fresh session), the process is killed, and the caller waits (bounded by `stopWaitMs`) for it to actually exit. Only then is the worktree removed and the task (or board) row deleted, cascading to `runs` and `run_events`. A running review guide on the card is killed too (`reviewGuides.forget`). `deleteBoard` also pauses the queue first, so a queued task on the board cannot start mid-teardown. `db.appendEvent` is the last line of defence: it drops an event whose run is already gone (returns `false` and warns) instead of letting a racing stdout line trip the `run_events → runs` foreign key.

### Read-only fan-out

A column with `permission: read` may define several runners in its trigger (`runners: [{ harness, model, prompt, effort? }]`). One runner is the ordinary single-session path; several runners form one **fan-out group**:

- The worktree, blocker merges and `{{diff}}` are prepared once. Each runner's prompt is rendered against that shared context and every child session starts with `permission: read` (the harness enforces it), all under the global parallel-session limit. A group is admitted only when all of its child slots fit, so it never starts partially.
- Child runs carry `fanout_group_id`, `runner_index` and a `runner_label`, so the card's Activity tab lists and opens each session separately.
- Each runner uses its own effort, as it does its own model. A card's effort never applies to a runner. When a paused group resumes and a runner has been removed from the column, that runner resumes with the effort saved on its run, as with its harness and model.
- Completion does not route. After every child is terminal, the group builds one labelled combined summary and claims a single route with `fanout_groups.routed_at IS NULL`; only that winner may move the card. All done routes to on-success; any failed routes to on-failure once. An inconclusive reviewer stops the card, except in a PR review another reviewer finished. A question pauses the card and the group waits until it is answered, then fan-in continues. Failure bounces are incremented once per group.
- Stop, move and delete cancel every child and mark the group cancelled, so a late completion cannot route. On restart, an interrupted running group becomes `interrupted`/failed and is never routed; a waiting question group stays waiting and resumes only that runner from its pending run.
- `lastSummary()` returns a completed group's combined summary (success or failure) so `{{prev.summary}}` carries every reviewer's notes into the next column. Full-auto columns are rejected if they define more than one runner, both on save and when persisted triggers are loaded.

## Attention

Cards and epics carry an **attention** mark: `question` (an agent is waiting for an answer), `failed`, `blocked` (the environment is not ready) or `done`. The Overview lists them, grouped into Needs you, Failed and Finished.

A card that needs an answer, that failed, or that is blocked stays in the Overview until the user deals with it:

- **Answer it.** The answer is queued, the session resumes and the mark is cleared.
- **Run it again.** A failed card is re-queued and the mark is cleared.
- **Dismiss it.** An explicit dismissal clears the mark, whatever it was.

Opening a card is not one of those: `api.seenTask` and `api.seenEpic` only mark a *finished* card or epic as seen, so a question, a failure or a block keeps asking until it is answered, run again, or dismissed (`api.dismissTask` and `api.dismissEpic`).

## Workflows (lanes)

A board can hold several workflows. A workflow is only a **name + entry column**; there is no graph editor and no per-workflow route table. Routing stays column-level: `trigger.onSuccess` / `trigger.onFailure` and `verify.onSuccess` / `verify.onFailure`.

- **Backlog** and **Done** are shared columns (`shared_role`), used by every lane.
- Every other column belongs to exactly one workflow (`workflow_id`) and is an exclusive stage.
- A workflow's entry column must be one of its exclusive stages.
- A route from an exclusive stage may target another stage in the same lane or a shared column. A route that jumps directly into another lane's exclusive column is rejected, so a misconfigured Quick-fix stage cannot leak into Feature's Review.
- A card stores its `workflow_id`. Creating without a workflow puts it in shared Backlog with the default workflow; creating with one puts it in that workflow's entry column. Dragging from Backlog onto an exclusive stage assigns the destination's workflow atomically. Moving to shared Done (or shared Backlog) preserves the workflow.
- The renderer groups columns by lane when a board has more than one workflow, offers an all-lanes view plus a filter per lane, and shows a workflow badge on cards. A single-workflow board keeps the original column order and presentation.
- Auto-start is workflow-aware: a blocked card in Backlog advances to its own workflow's entry column, not whichever trigger happens to be first by board position.

The workflows migration creates one `Default` workflow per existing board, marks its Backlog and Done as shared, assigns every other column and every task to `Default`, and preserves all column positions, triggers, routes, task positions and statuses. Existing boards therefore behave exactly as before until a second workflow is added.

## Epic documents

The epic dialog has tabs: Overview, Chat (the session list), Design, Proposed tasks (only with a draft) and Artifacts. Artifacts holds every other document an epic session saved, such as an audit, and lets the user add, edit and delete documents. Cards don't get these in their prompt. Before a card of the epic starts, `attachments.writeEpicDocs` writes the documents and the latest `design.md` to `<attachments>/epics/<id>/artifacts/`, inside the folder the agent can already read, and the prompt gets only a list of names and paths (`{{epic.artifacts}}`, appended when the prompt doesn't use it). The agent opens one when it needs it. Breakdown and epic chat are told to copy what each card needs into its description (`SELF_CONTAINED_CARDS`) and name the document for the rest.

## Epic chat and combined cards

**Epic chat** runs from the epic dialog and includes the current specification, attachments, board workflows, pending draft, and epic cards with their descriptions, statuses, dependencies, branches, PRs, and latest handoffs. It resumes the conversation in the current app session and refreshes the epic context on each message. A completed turn can update the description via `epic.md` and append proposed follow-up cards via `tasks.json`. The user reviews and approves the proposals, including dependencies on existing cards and earlier proposals.

**Create combined card** queues a card in Backlog behind all existing epic cards. Once the dependencies resolve, the runner prepares a private checkout and merges the independent branch tips. If a merge conflicts, the full-auto agent gets the untouched merge in progress and any remaining commits. Questions and answers stay on that card. The runner accepts completion when the source commits are ancestors of a clean checkout. The card keeps the finished checkout for QA or Review and its Changes tab shows the diff from the original base of the combined checkout. A card session can propose follow-ups by saving a `tasks.json` artifact for the epic draft.

Breakdown tasks start at the entry column of the workflow chosen at approval (by default the board's default workflow), or wait in Backlog if the user chose that. A task with its own workflow starts at that workflow's entry.

## Card context

Cards are isolated first and given context second.

1. **Cards stand alone.** Breakdown and epic chat must write descriptions that work without the epic or the conversation, and list a blocker for anything a card needs from another (`SELF_CONTAINED_CARDS`).
2. **Background.** An ordinary epic card's session also gets the current epic description and the titles of the epic's other cards, marked as not its work. Both are bounded (`renderEpicBackground`). Content from other cards comes only from direct blockers.
3. **Check first.** Automatic steps are told to look for missing context in the code, background and blocker references, and to ask with `[QUESTION]` when a gap would change the result. Reviews judge the card's own scope.

The runner appends 2 and 3 when a session starts, so saved prompts stay untouched. PR review steps and combined cards skip the scope check; combined cards get the full epic context instead.

## Review guides

`review/reviewGuide.ts` writes a `review-guide.json` walkthrough for a PR card. It fetches the PR head into `refs/baton/pr/<n>` (not a branch, so it works while the card's worktree has the PR branch checked out), checks that out detached in `worktrees/<board>/guide-<card>`, and runs a read-only session there, recorded as a run on the card so it streams in Activity. A missing or invalid guide is asked for again in the same session. The card's worktree and session are never touched, and the checkout is removed afterwards. One guide per card at a time; deleting the card kills its guide.

The PRs view's **Start session** (`api.openPrSession` → `runner.startAdhoc`) queues the new card's first session like any other, so it waits for a free concurrency slot and for a board teardown. It runs with the card's harness/model, full-auto, on the PR seed prompt (the card's description), in the PR worktree.

## Scripts, script columns and preflight

A PR review (`review_role = 'pr-review'`) without a failure route treats defects as its result: the protocol tells every reviewer to end with `[DONE]`, whatever the saved prompt says. If some reviewers are inconclusive and at least one finished, the card moves on and the combined summary carries the gaps. A card that names no PR (and has no Build or Script results of its own) asks for one before any reviewer starts.

Review prompts may include `{{review.evidence}}` for a task-scoped evidence snapshot. It lists latest Baton-recorded Script outcomes (including configured checks that have not run), output references, revisions and freshness using the same rules as `evaluateVerification`. Missing output is shown as unavailable without changing the recorded outcome. Earlier Build summaries and report-like artifacts are labelled agent-reported; a session's success never implies a check passed. Build HEAD is only the session's finish revision, and cleanliness is unknown, so reports are not certified as current. Unknown revisions, dirty or mismatched Script evidence are labelled. Stock Review prompts place it with the variable; for any other Review prompt it is appended. No setup is needed: a read-only step whose failure route is a full-auto step is treated as a Review, and every full-auto step outside Review supplies Build evidence. The column's Stage purpose only overrides this (e.g. PR review). `{{script.output}}` and its compatibility alias `{{verification.output}}` remain failure-only.

A board owns trusted, user-supplied **scripts** (the generalized verification checks): executable + argument array, relative cwd, env, timeout, `required` and `preflight` flags. Scripts run deterministically in the card's own linked worktree, never in the board's main checkout and never through a shell. Every run is bound to the HEAD and worktree state before execution, and its command, cwd, exit code and bounded stdout/stderr are persisted as evidence. The evidence tables keep their verification-era names; a script is the same command/evidence model.

- **Script columns** are deterministic stages: they run the board's preflights, then their selected scripts in board-configured order. `scriptIds` omitted means every non-preflight script (legacy verify behaviour); an explicit subset only judges those scripts. Every selected script runs, so all failing output is available. All exit 0 → `onSuccess`; any non-zero exit → `onFailure` and the normal bounce count.
- **Preflight scripts** (`preflight: true`) are environment gates, e.g. `docker info` or a database ping. They run first in a script column and before a write-enabled agent column, after the card checkout exists and blocker work is merged. A failed preflight is `environment_blocked` with its command, exit code and output as evidence, and the step stops before any selected script runs or any agent run/session is created. Read-only agent columns do not run preflights. A script may carry a display-only `suggestedAction`; Baton shows it and never executes or repairs anything from it.
- A spawn/executable-start failure is `environment_blocked` too. Only an explicit `environment_blocked` outcome becomes the paused `blocked` state; a regular `failed` script keeps the existing failure routing and bounce behavior.
- The command's exit code decides its outcome. A zero-exit script that dirties the worktree or moves HEAD still follows `onSuccess`, but the run records `worktree_dirty` and its evidence is stale for the current clean revision, so it cannot satisfy the finish gate.
- A preflight never counts as a required regular script, so it can neither satisfy nor weaken the finish gate. The board-wide gate requires every `required` non-preflight script to have current, clean, non-stale passing evidence on the card's current commit, regardless of which lane or script column produced it. A lane without that column cannot bypass it.
- Existing databases migrate additively: `scripts_json` is seeded from `verification_checks_json`, `script_json` from `verify_json` without `scriptIds`, and the old columns remain for rollback/debugging while runtime reads and writes use the script fields.
- The stock Build prompt uses `{{script.output}}`; `{{verification.output}}` remains an exact compatibility alias with identical rendered content.

### Environment-blocked cards

An environment block is a pause, not a failure:

- The card stays in its column with status and attention `blocked`; it is not resolved, so dependents stay blocked, and it never follows `onSuccess`/`onFailure`.
- `failure_bounces` is neither incremented nor reset by blocking, by a Resume attempt, or by cancelling one.
- The blocker is persisted on the task (`blocker_json`) as a small snapshot: failing check id/name, outcome, checked revision, exit code, verification run id and output reference, a bounded evidence excerpt, the suggested action, detection time, occurrence count, and whether it has notified. The full stdout/stderr remains in `verification_outputs`.
- A blocker's equivalence key is `(check id, outcome, revision)`. Re-detecting the same key updates the evidence/count but emits no second notification and starts no automatic attempt. A different check, outcome or revision is a new blocker and may notify once.
- **Resume** is the only automatic way out. It validates the card is blocked, queues it through the normal database queue (so dependencies and the concurrency limit still apply), and preserves the blocker and bounce count. The normal start path reruns the board's current preflights from scratch; only a clean pass clears the blocker and continues the column's step (the existing session in an agent column, or the regular checks in a verification column). A repeated failure leaves the card blocked in place.
- Generic Run again, follow-up, new-session and finish paths refuse a blocked card. An explicit move to another column clears the stale blocker and follows the normal move semantics.
- Checkout/preflight work is registered as an active runner operation, so it holds a concurrency slot and Stop/quit can cancel the verifier process group. Stopping a queued or running Resume returns the card to its previous blocked state and evidence without routing or notifying again.
- A restart keeps blocked cards untouched (`recover` does not start them). If the app closes during a Resume preflight, the persisted blocker makes `recover` restore `blocked` rather than turning the interrupted run into a generic failure. Baton never auto-repairs the environment: no database resets, dependency upgrades or configuration rewrites.

## Finishing

`delivery/finish.ts` runs when a card enters a column with *finish on enter*, or from the card dialog.

Baton never merges into the base branch, pushes, or opens a pull request: getting a finished branch into the base branch is up to the user. Finishing:

1. **Commits** leftover changes in the worktree to the card's branch.
2. **Removes** the worktree, keeping the branch (unless a new session grabbed it meanwhile).
3. Records `finished_at`, moves the card to Done and, when the card finished automatically, sends a desktop notification.

If any step fails, the reason is kept in `finish_error`. Such a card isn't done even when it sits in Done: it doesn't count towards its epic and its dependents keep waiting. Dependents also wait while a finish is running, and start once it succeeds.

Users often merge and then delete a finished branch. Dependents and combined cards then use the last commit recorded for the card's sessions (`runs.head_sha`).

**Epics.** Approving a draft starts its cards in their workflows (or parks them in Backlog) and, for an epic with several cards, creates a **combined card** blocked by all of them. Once they are resolved it merges their branches on its own branch, with an agent resolving conflicts and running the checks, and it only succeeds if every source commit is included and the checkout is clean. Baton then notifies "Epic ready" with the branch. Cards added to the epic later join the combined card until it is in Done, and it combines again. The epic is done when the combined card is finished too.

Finishes are serialized per repository.

## Worktrees

Every card works in its own checkout of the repository (`<worktreeRoot>/<boardId>/<board-local number>`, a git worktree of the card's branch).

**A card keeps its worktree while it may still need it.** Finished and archived cards lose theirs (archiving a done column removes them, and a sweep at startup and every hour removes a Done card's worktree once its branch has landed), as do epics whose cards are all archived and folders nothing points to. Every removal goes through `finisher.cleanup`: leftover work is committed to the branch, the branch is kept, and processes running from the folder are stopped first.

The **Worktrees** view of a board's settings lists what is left: every card's and epic's folder and whose each is, plus folders nothing uses. Each row has a **Remove** button, and **Purge finished** deletes the worktrees of that board's finished and archived cards and epics at once (`api.purgeWorktrees` → `finisher.removeDone(boardId)`, the same rules as the automatic sweep).

## Harnesses

`Harness` (`src/main/harnesses/types.ts`) is the extension point:

- `probe`: version, sign-in state and model list.
- `sessionArgs`: model, permission (`read` / `full`) and resume id.
- `env`: optional; extra environment variables for session processes, fixed or computed per session (OpenCode takes its read-only config that way).
- `encodeTurn`: how a user turn is written to stdin, for protocols that need no session state.
- `promptNote`: harness-specific guidance.
- `parser`: one per session process; `startup` lines sent once at start (pi asks `get_state` for its session id; Codex sends `initialize` then `thread/start`), and stdout line → events. It can also emit a `reply` line for the CLI's stdin, e.g. pi extension dialogs, which block until answered and are cancelled because nobody can answer in a headless session.
- `parser.turn`: optional; how a user turn is written when that depends on state learned from the CLI (Codex needs the thread id before it can send `turn/start`). A parser that does not know the state yet returns `[]` and emits the real line as a `reply` once it does.

- `limits`: optional; returns normalized readings (and the kinds it cannot report) from an isolated, short-lived probe. It never touches a Baton session.
- `cliEnv`: optional; extra environment variables passed to every CLI call (probe, limits, sign-in), used by added Claude Code accounts (`added_harnesses` table, `claudeAccount` factory, and in-place registry helpers in `harnesses/index.ts`) to isolate `CLAUDE_CONFIG_DIR` per account while keeping the built-in `claude` harness on `~/.claude`.

**Effort.** `SessionOpts.effort` is the user's chosen reasoning level. Empty or absent means "Harness default": the adapter sends nothing, so the CLI arguments and protocol messages are exactly what they were before effort existed. Otherwise each adapter passes the level to its CLI as-is (values are not validated; an unsupported level shows up as the CLI's own error), in read-only and full-auto sessions alike, for new and resumed sessions. Effort applies when the process starts (or, for Codex, on each `turn/start`); it is not changed during a running turn.

- `efforts`: static levels the harness accepts, lowest to highest. Absent: the harness has no effort setting, and `effortNote` says why (shown in place of the dropdown).
- `probe(run, rpc?)`: may report `efforts` (what the installed CLI reports) and `modelEfforts` (per model id, keyed like `models`; `[]` means that model has no effort setting, and a model left out means the CLI does not say). `rpc` is the same short-lived request/response runner as `limits`; the probe must still answer without it.
- `supportedEffort(harness, effort)` returns the level only when the harness has `efforts`, else `''`. Session code uses it so a run never records an effort that was not sent.
- `listHarnesses` (`src/main/harnesses/api.ts`) reports the probe's levels when it has any, else the adapter's, and reports the adapter's static levels even when the CLI is not installed.

How each CLI receives the level (verified against the installed CLI's `--help`, `codex debug models` and `codex app-server generate-ts`, and pi's package docs and source):

| Harness | Argument or message | Levels | Per-model levels |
|---|---|---|---|
| Claude Code (2.1.355) | `--effort <level>` after `--model` | `low`, `medium`, `high`, `xhigh`, `max` | none reported |
| Codex (0.179.0) | `effort` on each `turn/start` (thread settings unchanged) | static `low`–`max`; the union over listed models adds `ultra` | `supported_reasoning_levels[].effort` from `codex debug models`; hidden models left out; a model without the field is not claimed |
| pi (1.8.0) | `--thinking <level>` after `--model` (an explicit level overrides a `model:level` suffix; it is not written to the user's settings) | `off` … `max` | `get_available_models` over RPC: `reasoning`, and `thinkingLevelMap` (`null` hides a level; `xhigh`/`max` need a value); `reasoning` false gives `[]` |
| Antigravity (1.6.3) | `--effort <level>` after `--model` | `none`, `low`, `medium`, `high`, `xhigh`, `max` | none reported; model ids such as `claude-opus-5-5-high` also carry a level, which Baton does not use |
| OpenCode (2.5.1) | `session/set_config_option` `effort`, after the model | the variants its catalog uses: `none` … `max` | none reported: models differ, but the CLI lists them only over its HTTP API |

A resumed pi session keeps the level it recorded when no `--thinking` is passed, so "Harness default" on resume means "whatever the session had". Codex stores the effort in thread settings, so a resumed thread probably keeps its level too; this was not checked by running a turn (that costs model usage).

So a card set back to "Harness default" on a resumed session still sends nothing: a CLI that remembers a level inside its own session may keep using it. This is accepted, because the default must send nothing.

The read-only permission must be **enforced by the harness**, not just requested in the prompt, and must fail closed.

| Harness | Session | Turn ends on | Read-only |
|---|---|---|---|
| Claude Code | `claude -p --input-format stream-json --output-format stream-json`; resume with `--resume <id>`; `--permission-prompts none` so nothing waits on a prompt; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` so background subagents can't end a turn early | `result` | `--tools Read,Grep,Glob --strict-mcp-config --setting-sources user`. With browser access, `--mcp-config` supplies only `baton_browser` and `--allowedTools mcp__baton_browser` approves its observe tools. Full-auto keeps `--permission-mode bypassPermissions` and the user’s other MCP servers when adding Baton. Claude Code expands `${BATON_BROWSER_TOKEN}` from the child environment into the HTTP Authorization header. |
| Codex | `codex app-server`: one JSON-RPC process on stdio; `initialize` → `thread/start` (resume: `thread/resume <id>`); a turn is `turn/start` on that thread, queued in the parser until the thread id is known | `turn/completed` | `sandbox: 'read-only'`, `approvalPolicy: 'never'`, apps, plugins, computer use and native browser use off, and `mcp_servers: {}`, which does not remove the user's own servers (see below). No Baton browser: full-auto only. |
| pi | `pi --mode rpc`; `{"type":"prompt"}` per turn; resume with `--session <id>` | `agent_settled` | `--tools read,grep,find,ls --no-mcp --no-approve`. With Baton browser (read-only): `--tools read,grep,find,ls,<observe browser_* names> --no-mcp --no-approve --no-extensions --extension <baton extension>`. Full-auto with browser adds `--extension <baton extension>`. |
| Antigravity | `agy --print= --input-format stream-json`; resume with `--conversation <id>` | `result` | session settings denying `command(*)`, `write_file(*)`, `mcp(*)`; **no browser** (`browser.read: false`). Verified on agy 1.6.1: a `mcp(*)` deny overrides the allows tested, `mcp(baton_browser/browser_navigate)` and `mcp(baton_browser/*)`, so `baton_browser` can't be allowed while other MCP servers stay denied. Dropping the blanket deny leaves other servers to headless auto-denial, which ends the turn with no output and depends on the user's global settings. Full-auto (`browser.full: true`): `--dangerously-skip-permissions --no-server --add-dir <scratch>`. agy reads MCP servers only from `.agents/mcp_config.json` in a workspace root, not from `--settings` (it rejects `mcpServers`), and it sends configured headers literally (`${VAR}` and `bearer_token_env_var` are not read). So `<scratch>/.agents/mcp_config.json` (0600) holds `baton_browser` with `Authorization: Bearer <token>`. The per-session scratch directory is removed when the session ends (`session-browser.ts`) |
| OpenCode | `opencode acp`: one process speaking the Agent Client Protocol (JSON-RPC) on stdio; `initialize` → `session/new` (resume: `session/resume`) → model and effort; a turn is a `session/prompt`, queued in the parser until the session is ready. Needs OpenCode 2 or newer | the `session/prompt` response | `OPENCODE_CONFIG_CONTENT` with permission rules and policies denying all but `read`, `glob` and `grep`, and `OPENCODE_CONFIG_PROJECT_DISABLE=1` so the repository's config can't loosen them. Files outside the worktree are readable only in the session's extra directories. Permission requests are rejected (full-auto: accepted). No Baton browser. |

Codex full-auto uses `sandbox: 'danger-full-access'` and `approvalPolicy: 'on-request'`, and Baton accepts
its command and file approvals. When the session has a browser binding (see [Sessions](#sessions)), the
thread config adds `mcp_servers.baton_browser` next to the user's own servers. `url` is the session's loopback
endpoint. `bearer_token_env_var` names `BATON_BROWSER_TOKEN`, so the token itself never enters the config or
argv. `default_tools_approval_mode: 'approve'` stops Codex from asking before each Baton tool call, because a
headless session cannot answer that prompt. Codex 0.179.0 accepts all three keys.

Read-only Codex sessions get no browser. Codex 0.179.0 merges a thread's `mcp_servers` into the servers from
the user's `config.toml`; `mcp_servers: {}` removes none of them (checked with `mcpServerStatus/list`). A
read-only session could therefore reach `baton_browser` only alongside the user's own MCP servers, which
the card does not allow, so `browser: { full: true, read: false }` is set and the read-only config is unchanged.
The user's own MCP servers still load into read-only Codex threads. That predates the browser and needs its
own decision; this change does not widen it.

Pi gets Baton's browser through `src/main/harnesses/pi-browser-extension.mjs`, loaded per session with `--extension`. The extension reads `BATON_BROWSER_URL` and `BATON_BROWSER_TOKEN` from its environment, lists Baton's tools with MCP `tools/list`, registers each `browser_*` tool and forwards calls to Baton's endpoint with the bearer token. The token is never in argv. The file is packaged unpacked (`asarUnpack`) because pi runs as an external process and needs a real path.

Pi's native MCP was rejected. It reads one global `~/.pi/agent/mcp.json` (plus a trusted project's `.pi/mcp.json`) and has no per-session server selection, so Baton's server could only be added by starting the user's other servers too. Read-only browser sessions keep `--no-mcp` and drop repository and user extensions with `--no-extensions`. Pi's `--tools` filters extension tools by name, so the read-only allowlist can name the observe tools. Full-auto sessions add only `--extension`. These facts were checked against pi 1.8.0.

## Usage observations

`src/shared/usage/observations.ts` is the contract for usage observations, and `src/shared/usage/analytics.ts` holds the analytics query and result shapes. Both are pure types plus helpers; harness parsing and
persistence live in `src/main`, and renderer surfacing is a later step. One `UsageObservation` records token
counts (input, output, cache read, cache write, reasoning), provider and requested/resolved model identity, an
optional reported charge, the billing basis (subscription / metered / unknown), and the activity it belongs to.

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
The cumulative baseline is keyed by `sessionId` and model, and survives the resume; incremental observations
are summed across attempts. `attempt` never identifies an observation on its own. The last allocated attempt
per harness session is durable (`usage_session_attempts`), so a resume after an application restart does not
start over at 1.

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

## Usage capture and persistence

Collection starts once during application startup (`db.startUsageCollection()` in `src/main/index.ts`); the
start timestamp is stored in `usage_collection_state` and later calls keep it. The persisted state, not an
observation's snapshot, decides `collected`, `partial` or `pre_collection`.

**Harness → session.** A parser emits `{ kind: 'usage' }` events (`HarnessUsageEvent`) alongside transcript
events. Usage is deliberately not a `SessionEvent`: it never reaches the transcript. Each adapter picks one
authoritative usage-bearing record and suppresses mirrored duplicates:

| Harness | Authoritative usage | Semantics |
|---|---|---|
| Claude Code | `result` (native result `uuid`), or an accumulation of per-message final usage when an older CLI omits the result total | `cumulative` when the result reports a conversation total, otherwise `incremental` |
| Codex | `thread/tokenUsage/updated`, reported once per completed turn from `tokenUsage.total` (`last` is its per-turn derivative); a resumed thread's replayed snapshot of the previous turn is ignored | `cumulative` |
| pi | `message_end` for each assistant message (native `responseId`), before `agent_settled` | `incremental` |
| Antigravity | `result` conversation total (`conversation_id`); per-step usage is mirrored and ignored | `cumulative` |
| OpenCode | each `session/prompt` response; the charge is the change in the session cost from `usage_update`, unknown for the first turn after a resume | `incremental` |

Codex's breakdown maps to the shared categories as uncached `input` (`inputTokens` minus the cached subset),
`cache_read` (`cachedInputTokens`), `cache_write` (`cacheWriteInputTokens`), `output` and `reasoning`
(`reasoningOutputTokens`, included in output as for the other harnesses). Its event stream reports no charge, so
Codex observations carry `charge: null` and `billingBasis: 'unknown'`: rate-limit percentages, credits and the
plan type are not a price. Provider and resolved model come from the thread response (`modelProvider`, `model`).

Event ids prefer native message/response/conversation ids; without one they are derived deterministically from
the session, model, timestamp and normalized payload. A missing timestamp falls back to a stable value, so a
replayed stream dedupes instead of creating new rows.

**Session enrichment.** `startSession` receives a `usage` context from the entry point: the activity attribution,
optional Baton `runId`, the requested model, optional harness version, an attempt allocator and a synchronous
`onObservation` sink. It adds the harness session id (learned from the `session` event, falling back to the id on
the usage payload), the process `sessionStartedAt`, `collectedAt`, the harness identity and the requested model
when the harness resolved a different one. The sink is called immediately for every usage event, before a turn
ends and before the process exits, so failed, stopped and question-paused sessions keep what they already
reported.

**Attribution entry points.** The ticket runner uses `ticket_chat` with `column_trigger`, `run_again`, `answer`,
`follow_up` or `new_session`; the trigger is stored on the queued task (`tasks.queued_trigger`) so it survives a
restart before the session starts. A card with a PR number uses `pr_review` instead, including runner follow-ups
and `startAdhoc`. Epic brainstorm/breakdown sessions use `epic_session` with `runId: null`. Generated review
guide sessions also use `pr_review` with `runId: null`. Internal routing to another ⚡ column is attributed as
`column_trigger`.

**Accounting and durability.** `db.recordUsageObservation` writes the observation, its reported/counted token
rows, its charge row and any cumulative checkpoint in one transaction. Exact source-event replays are no-ops.
Repeated cumulative totals are kept for their timestamp but count zero tokens and zero charge. A resume counts
only the counter increment. Cumulative checkpoints include the model, so a model change starts a separate
baseline and the first observation under the new model counts in full; a lower counter rebuilds the baseline and
is marked `partial`. All of this survives closing and reopening the database. Usage rows are intentionally not
foreign keys to tasks/runs, so history survives archiving, deletion or a removed run.

## Pricing and cost coverage

`src/shared/usage/pricing.ts` is the pure pricing layer. It takes a model identity, token counts, billing basis,
observation timestamp and an optional reported charge, and returns a result without reading the database or
mutating its inputs. `src/main/usage/rollup.ts` applies it when building analytics rollups; the renderer only formats the returned
coverage and estimates.

**Rate catalog.** A rate card is immutable and date-aware. Rates are USD per **million** tokens for `input`,
`output`, `cache_read`, `cache_write` and `reasoning`. A card covers a half-open UTC interval:
`effectiveFrom <= observedAt < effectiveTo`; `effectiveTo: null` means still current. A price change appends a
new card and sets the old card's `effectiveTo`; historical cards are never edited. `validatePricingCatalog`
rejects bad windows, negative rates, duplicate aliases that point at different models, overlap cycles, and
overlapping windows for the same provider/model.

The built-in `RATE_CARD_CATALOG` seeds the catalog. `src/main/usage/pricingCatalog.ts` refreshes flat text-token
rates from the public Models.dev API for OpenAI, Anthropic, Google and OpenRouter when Analytics opens (at most
once per day) or on explicit refresh. Requests contain no usage data or credentials. The last valid catalog and
its refresh timestamp are saved under the application's user-data directory and remain available offline. A failed
refresh preserves the previous catalog and displays the error. The source supplies current list prices, not
historical price-change dates, so fetched cards begin at the time Baton observed them; they do not backdate
prices to cover earlier usage. Changed rates close the previous window at the new observation time; removed or
tiered entries stop being applied. Models with unsupported tiered prices remain unpriced. The renderer displays
current rates from the same catalog used by database rollups. Refreshes never rewrite the recorded usage or a
harness-reported charge.

**Actual API billing.** `src/main/usage/providerBilling.ts` checks the process environment at startup for
`OPENAI_ADMIN_KEY`, `ANTHROPIC_ADMIN_API_KEY` (or `ANTHROPIC_ADMIN_KEY`) and `OPENROUTER_API_KEY` and exposes
only availability flags to the renderer. It also checks whether pi's local auth file exists; it reads a literal
OpenRouter API key from that file only during an explicit refresh, without executing credential commands or reading
subscription tokens. Baton does not save or display credentials. The provider APIs are called only when the user
chooses **Refresh actual costs**. OpenAI and Anthropic return organization-wide reports for
the past 30 days; those reports may include activity outside Baton and are never attributed to individual cards.
For OpenRouter, only a collected incremental observation with an exact native generation ID is eligible for a
provider lookup. Verified amounts are stored separately in `verified_usage_charges`, keyed uniquely by generation,
and included in the relevant rollups without changing the harness-reported amount. Each refresh checks at most 50
generations and reports failures and remaining work. Other charges, including Google billing, remain unavailable
unless a trustworthy provider source is added. Pi's own reported cost remains available separately as a Pi-reported amount; it is also
included in harness-reported totals and must not be added to them or assumed to be an invoice charge. Google usage
with metered or unknown billing can instead show a
separate API-rate estimate when a matching dated rate is available; this is not a verified bill and is never added
to subscription comparisons or verified charges. Users may set billing methods by provider (or by harness when the
provider is unknown) in Settings; these declarations apply to new observations, not historical usage. A subscription
API-equivalent figure is a rate-card comparison and not a charge.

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

`src/renderer/src/usage/usage-query.ts` owns the common filter shape (UTC `startDate`/`endDate`, exact `harness`,
exact `resolvedModel`) and builds the IPC query with `groupBy: ['resolved_model']`. `src/renderer/src/usage/format.ts` holds the
token and money formatters. `src/renderer/src/usage/UsageAnalytics.tsx` renders `AnalyticsResult`/`AnalyticsRollup`
values without recomputing them, along with model rows, pricing badges, and the pre-collection notice.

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

### Limits

`src/shared/usage/limits.ts` defines the normalized contract: a reading has a kind (`quota`, `remaining_allowance`, `reset`, `context_window`, `api_rate`, `spend`), a real scope (`session` / `account` / `organization` / `project` / `model`), identity (provider, model), values with a unit (`tokens`, `requests`, `credits`, `percent`), and a reset instant. `createLimits` refreshes each harness independently, owns availability (`available` / `stale` / `unavailable`) and `checkedAt`, keeps the last good snapshot when a later refresh fails, ignores a late result that would roll data back, and only merges records whose provider/scope/model/window/unit prove they are the same limit.

A missing field is `null`, never `0` and never "unlimited". A provider that reports only a percentage gets `unit: 'percent'` with an implicit cap of 100; its absolute allowance stays unknown. A kind the source does not expose is listed in `LimitReport.unavailable` with a reason (`unsupported`, `inaccessible`, `unauthenticated`, `unsupported_version`, `malformed`), and a wholly unusable source fails the refresh with a short, credential-free error.

Refresh is isolated: one-shot commands use `exec`; request/response CLIs use `runRpc` (a separate process with staged JSONL writes, a timeout and a hard kill). Nothing reads, resumes or writes a session, so a refresh cannot disturb a running agent.

`getLimits()` returns the current snapshot without running anything, and `refreshLimits()` refreshes every harness and resolves with the complete new snapshot; both are typed IPC methods. A refresh never emits the renderer-wide `changed` event (`src/main/app/push-policy.ts`), because the snapshot it returns is the only state that changed. Analytics renders it in `src/renderer/src/usage/LimitsSection.tsx` (components only; the grouping lives in `usage/limit-rows.ts` and the labels and formatters in `usage/limit-format.ts`) independently of the usage drill-down: context capacity is presented as capacity (not a timed quota), a timed quota is grouped with its remaining allowance and reset when provider/model/scope/window identify the same limit, and every harness stays listed with its status, last successful check in UTC and why a kind is missing. Unknown values are omitted, never shown as zero.

| Harness | Source | Scope | Refresh |
|---|---|---|---|
| Claude Code | `claude -p "/usage" --output-format json --no-session-persistence` (stream-json fallback) | account (`auth status` organization); a labelled row such as `(Sonnet only)` is model-scoped | live allowance read, no model turn; an older CLI sends `/usage` to the model and is reported as an unsupported version |
| Codex | fresh `codex app-server`: `initialize` → `account/rateLimits/read`; `codex debug models` for context | plan windows are account-scoped (`normalModelSlug` is a display alias, not model-exclusive quota); context is per model | live account read in a short-lived app-server; an older app-server or an API-key session keeps the model context and reports the quota as unavailable |
| pi | `pi --mode rpc --no-session` → `get_available_models` | context capacity is per model; nothing account-scoped | isolated session-less process; account quota, reset, API rate and spend are reported unsupported; a probe's own empty session stats are never used |
| Antigravity | `agy usage --output-format json` (stream-json fallback) | account, one bucket per model group and window; a group percentage is never split per model or summed across groups | live account-quota refresh; a disabled bucket is unavailable, and API-key sign-in has no account quota |

## Security model

- `src/shared/execution/browserTools.ts` defines the browser tool catalog; `src/main/app/browser-mcp.ts` serves it over MCP.
- The `baton_browser` endpoint binds only to loopback on a random port, rejects non-loopback peers and unexpected Host headers, and is separate from the remote server.
- Each request requires an in-memory, randomly generated per-session bearer token, compared in constant time. Tokens can be revoked and never survive restart. Session issuance and revocation are wired in a later card.
- The server enforces the read/full split: only full tokens can list or call interact tools; all other permissions are read-only. It validates tool arguments before dispatch, and the dispatcher checks interact permissions and card ownership again.
- The server uses a small hand-rolled JSON-RPC HTTP implementation rather than adding the MCP SDK; it supports protocol versions 2024-11-05 through 2025-11-25 and rejects batch requests.


- The renderer only shows agent output as text. HTML artifacts render in a sandboxed `iframe` with no scripts, under the page's CSP.
- The window uses `contextIsolation` and `sandbox`, refuses to navigate away from the app's page or open new windows, and IPC calls from any other page are rejected.
- Every IPC call's arguments are checked against the argument table in `src/main/app/ipc-args.ts` before the method runs: ids, types, allowed fields and enums. The table is typed against the API, so a new method can't be added without an entry. Inputs that reach git or the agents (triggers, settings, base branch) get deeper checks in the methods themselves, in each domain's `api.ts`.
- All processes are started with `execFile` / `spawn` and argument arrays, never a shell string.
- Only one app instance can use a given data folder.
