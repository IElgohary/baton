<p align="center"><img src="build/icon.png" width="128" alt="Baton icon"></p>

<h1 align="center">Baton</h1>

<p align="center">A kanban board that hands each card from coding agent to coding agent, column by column.</p>

<p align="center"><img src="docs/media/demo.gif" width="900" alt="A card is dragged into Plan; the agent asks a question; after the answer the card moves through Build and Review on its own and lands merged in Done"></p>

---

Baton is a desktop app for running local coding agents through a workflow you design. Each board points at a git repository. Each column can carry a **trigger**: when a card enters it, Baton starts an agent session (with the harness, model, permissions and prompt you configured for that column) in the card's own **git worktree**. When the agent finishes, the card moves on to the next column, so a typical card goes Plan → Build → Review → Done without you touching it. If the review finds something that must be fixed, the card goes back to Build with the findings.

> **Status: early.** Runs on macOS. Linux support is **experimental**: it builds, passes the tests and starts in CI, but hasn't seen real-world use yet. Windows isn't supported yet. Supported agent harnesses: [Claude Code](https://code.claude.com) (`claude`), [Codex](https://developers.openai.com/codex) (`codex`), [OpenCode](https://opencode.ai) (`opencode`), [pi](https://pi.dev) and the [Antigravity CLI](https://antigravity.google) (`agy`). To add another, see [Adding a harness](#adding-a-harness).

## Features

- **Configurable columns.** Add, rename, reorder and delete columns. Any column can run an agent when a card enters it, read-only or full-auto, and send the card onward on success or failure. Each column picks a model and an effort level (the reasoning depth, such as low or high) for its agent, and a card can override both with its own. A read-only column can run several reviewers in parallel on the same card.
- **Parallel reviewers.** A read-only column can define multiple runners (harness, model, prompt) that share the card's worktree and start together. The card moves on only after every runner finishes: all done → on-success, any failure → on-failure with all reviewers' labelled notes in `{{prev.summary}}`, and a question pauses the card. In a PR review, bugs are the result rather than a failure, and one reviewer without enough evidence doesn't hold up the others. Full-auto columns run exactly one agent.
- **Workflow templates.** **+ Add workflow** starts a lane blank or from a template: **Default** (Plan → Build → Review), **Review PR** (four parallel read-only reviewers, drafted comments, manual review) or **QA** (write black-box browser tests, run them isolated with video, report the findings for your review). Templates use the board's agent with its default model, and can add the AGENTS.md section their prompts rely on: pick an agent and model, and a card adapts the section to your repository and commits it. The workflow's new cards wait for that card and start with its guidance; if it fails, they start without it. For **QA**, that card also checks whether the repository can run isolated browser tests; if not, the agent discusses the options with you (test library, database, locales, new dependencies) and builds what you agree.
- **Multiple workflows per board.** Keep a Feature lane (Plan → Build → Review → Done), a Quick-fix lane (Build → Verify → Done), a Docs lane, and more on one board. A workflow is a name plus an entry column; every stage except the shared **Backlog** and **Done** belongs to exactly one lane. Pick a workflow when creating a card or approving an epic breakdown (the agent can suggest a different one per task, e.g. QA for browser tests), or drag a Backlog card onto a lane's entry stage to put it there. The header can show all lanes or filter to one, and existing boards start with a single Default workflow, so nothing changes until you add another.
- **Live agent sessions.** One session per card per column, with the full transcript streamed live: prompts, agent text, and every tool call with its input and output. If the agent stops early, Baton tells it to continue in the same session. When Review sends a card back, Build resumes its earlier session with the findings instead of starting over.
- **Questions, artifacts and notifications.** Agents can pause and ask you something; your reply continues the same session. Agents can also save documents (plans, review findings) that later columns use as prompt variables. Artifacts render as Markdown, including Mermaid diagrams, and a link to a local report, image or video opens with a click. Desktop notifications and unread rings/counts mark cards and boards when an agent asks a question, finishes, or fails.
- **Overview.** One page across all boards: what needs you (questions, failures, blocked cards, which stay until you answer, retry or dismiss them), what's running, and active epics.
- **Search.** Press **⌘K** to search card titles and descriptions, session conversations, artifacts and epics across boards.
- **Usage analytics.** Tokens and cost per card, board and harness, a daily activity graph, subscription limits, and API-rate estimates labelled as such.
- **Attachments.** Attach screenshots and documents to cards, epics, answers and follow-up messages; agents get them with the prompt.
- **Epics and brainstorming.** Describe a larger piece of work—or click **💬 Brainstorm** to let a read-only agent explore the repo, ask clarifying questions, and write the scope and acceptance criteria—then break it down into tasks with dependencies and edit the draft before creating the cards. Approving it starts them (or leaves them in Backlog); when they are done, a combined card merges their branches, resolves conflicts, runs the checks and tells you which branch holds the whole epic.
- **Dependencies.** A blocked card waits, then moves to the next ⚡ column and starts once all its blockers have succeeded. Its worktree merges in the blockers' branches first.
- **Finishing and archiving.** Finishing (the card's button, or the card entering Done) commits leftover work, removes the card's worktree, keeps its branch and notifies you. Baton never merges into your base branch, pushes or opens a pull request: you decide what happens to the branch. Archive completed cards in **Done** in one click while keeping their history and resolved dependencies. Worktrees nobody needs any more (archived cards, work already merged) are cleaned up, and the board settings list every worktree, with the card or epic it belongs to, so leftovers can be removed.
- **Isolation.** Every card works on its own branch in its own worktree, so several agents can run in parallel (the limit is configurable). Cards are numbered per board (`#12`) and branches are named after the card's title.
- **Talk to any card's agent.** A composer under each card's conversation answers the agent's question, steers a running session (the current turn stops and it continues with your message), follows up on a finished one, or starts a new session with your instruction, in any column.
- **Pull request viewer.** Browse open/closed PRs via `gh`, open or reuse a PR-linked card with its context and diff in an isolated worktree, and send follow-up messages in the same session. Cross-repository (fork) PRs are not supported yet.
- **Browser.** Open a card's **Browser** tab to watch the live page an agent is using. You can click and type into the same page to sign in, then tell the agent to continue. Each card keeps its tabs and site logins across restarts. Over Remote access (phone), the tab shows the page as a live image of the card's current tab (the page keeps its desktop size): tap to click, drag to scroll, and type with the on-screen keyboard. Anyone with the remote link can see and drive the pages the card is logged in to.
- **Remote access over Tailscale.** Turn on **Settings → Remote access** and open the link it shows on your phone or another computer in your tailnet: the whole app runs in the browser, with live updates. Needs the built app (`npm start` or a release), not `npm run dev`.

## Screenshots

**The board.** Cards run through Plan → Build → Review → Done. One is building, one is waiting for an answer, epic tasks start automatically once their blockers are done, and finished work waits on its own branch.

<img src="docs/media/board.png" alt="Board with running, waiting, blocked and finished cards">

**Workflow templates.** Add a lane from a template, and optionally have an agent add the guidance its prompts rely on to your AGENTS.md.

<img src="docs/media/workflow-templates.png" alt="Add workflow dialog with Blank, Default, Review PR and QA templates and the AGENTS.md option">

**A live session.** Everything the agent does, as it happens: its thinking, every tool call with input and output, and its replies. The composer underneath steers the running session.

<img src="docs/media/live-session.png" alt="Card dialog showing a live Build session with thinking, file reads, edits, npm test and git commit">

**Agents can ask.** The session pauses, the card shows *needs answer*, and your reply continues the same session.

<img src="docs/media/question.png" alt="A plan agent's open questions and an answer box">

**Epics.** Describe the work, let an agent break it into tasks with dependencies, edit the draft, then approve it. The cards run on their own, a combined card merges their branches into one, and Baton tells you when the epic is ready.

<img src="docs/media/epic-breakdown.png" alt="Epic dialog with an agent-proposed task list and dependencies">

**Columns are configurable.** Pick a harness, model, effort level, permissions and prompt for each column, and choose where a card goes on success or failure. A card's own agent, model and effort override its column's; the effort list shows only the levels the chosen agent supports.

<img src="docs/media/column-trigger.png" alt="Column settings: harness, model, read-only or full-auto, prompt template, success and failure routing">

**Finishing.** Review the diff (or the review agent's step-by-step guide), then finish, automatically when a card reaches Done. Finishing commits leftover work and removes the card's worktree; the branch stays for you to merge or push.

<img src="docs/media/finish-diff.png" alt="A finished card's Changes tab: review guide, the diff">

**Search.** ⌘K finds cards, session conversations, artifacts and epics.

<img src="docs/media/search.png" alt="Search results for 'export' across an epic, cards, artifacts and sessions">

**Usage analytics.** Tokens and cost per model, card and board, with subscription limits on a second tab.

<img src="docs/media/analytics.png" alt="Analytics page with daily usage by model and usage per card">

## Install (macOS)

1. Download the DMG from [Releases](https://github.com/IslamElgohary/baton/releases): `arm64` for Apple Silicon, `x64` for Intel Macs.
2. Open it and drag **Baton** to **Applications**.
3. The first time you open Baton, macOS blocks it: Baton isn't notarized by Apple yet. Open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to the Baton message. You only need to do this once.

   Or, in Terminal: `xattr -dr com.apple.quarantine /Applications/Baton.app`

## Install (Linux, experimental)

1. Download `Baton-<version>-x86_64.AppImage` from [Releases](https://github.com/IslamElgohary/baton/releases).
2. Make it executable and run it: `chmod +x Baton-*.AppImage && ./Baton-*.AppImage`

Where unprivileged user namespaces are blocked (e.g. Ubuntu 23.10 and later), the AppImage starts without Chromium's sandbox.

You still need an agent harness installed and signed in (see below). Baton finds it through your login shell's `PATH`, even when opened from the Dock or a desktop launcher.

## Requirements

- macOS, or Linux with a desktop session (experimental)
- git
- At least one agent harness, signed in: [Claude Code](https://code.claude.com) (`claude`), [Codex](https://developers.openai.com/codex) (`codex`), [OpenCode](https://opencode.ai) (`opencode`) 2 or newer, [pi](https://pi.dev) (`pi`) or the [Antigravity CLI](https://antigravity.google) (`agy`)
- To review pull requests: the [GitHub CLI](https://cli.github.com) (`gh`), signed in

## Getting started

Installed the DMG or AppImage? Open Baton and start at step 1. To run from source instead (needs Node.js 22.5 or newer):

```bash
git clone https://github.com/IslamElgohary/baton.git
cd baton
npm install
npm run dev
```

1. Click **Choose a repository** and pick a local git repository. New boards start with Backlog → Plan → Build → Review → Done, plus an Ad-hoc ⚡ column at the end for one-off tasks. **Backlog** and **Done** are shared by every workflow; Plan, Build, Review and Ad-hoc belong to the default workflow. Use **+ Add workflow** in the header to create another lane: start blank (one entry column, then add or duplicate columns inside it) or from a template: **Default** (Plan → Build → Review), **Review PR** (four parallel read-only reviewers, drafted comments, manual review) or **QA** (write black-box browser tests, run them isolated with video, report the findings for your review). Template stages use the board's agent with its default model. A template can also add the AGENTS.md section its prompts rely on: pick the agent and model, and a card adapts the section to your repository and commits it. The workflow's new cards wait for that card and start with its guidance; if it fails, they start without it.
2. Open **⚙ Settings** to check that Baton found your harness (`claude`, `codex`, `opencode`, `pi` or `agy`) and that it is signed in. New boards use the first one listed (Claude Code); change it per column.
3. Add a card to **Backlog** and drag it into **Plan**. Click the card to watch the session. With several workflows, choose a workflow when adding the card to start it at that lane's entry, or drag it from Backlog onto any lane stage.
4. Click **⚙** on a column to change its harness, model, permissions, prompt, or where cards go on success or failure.

To run the production build instead of dev mode: `npm run build && npm start`. To build the DMGs yourself: `npm run dist:mac`, or the AppImage: `npm run dist:linux` (output in `dist/`).

### Column prompts

Prompts are templates. Available variables:

| Variable | Value |
|---|---|
| `{{task.title}}`, `{{task.description}}` | The card |
| `{{epic.title}}`, `{{epic.description}}` | Its epic, if any |
| `{{prev.summary}}` | Result of the card's last successful session, or the combined labelled result of a read-only fan-out (including a failed review) |
| `{{script.output}}` | Latest non-passing script output for the card (empty when the scripts pass) |
| `{{verification.output}}` | Exact compatibility alias of `{{script.output}}` for older custom prompts |
| `{{artifact.<name>}}`, `{{artifacts}}` | One saved artifact, or all of them |
| `{{diff}}` | The card's changes vs the base branch |
| `{{branch}}`, `{{base}}`, `{{worktree}}` | Git details |
| `{{card.files}}` | A folder for the card's reports, videos and screenshots. It outlives the worktree and is deleted with the card |
| `{{column.name}}`, `{{board.name}}` | Where it runs |

In a read-only fan-out column, every runner gets its own prompt rendered against the same card, worktree and `{{diff}}`. Each runner is a separate session in the card's Activity tab. The column's success/failure routes run once, after every runner has a terminal result.

Baton appends a short protocol to every session's first message. The agent ends its reply with `[DONE]`, `[FAILED] <reason>` or `[QUESTION] <question>`, and saves documents as `<artifact name="…">…</artifact>` blocks. A link to a local file in an artifact or result (`[Report](/abs/path/index.html)` or a `file://` URL) opens with a click, if it is a report, image, video, PDF or text file inside the board's repository, the card's worktree or its files folder.

## Scripts, script columns and preflight

A board owns a list of trusted **scripts** (formerly verification checks): one executable plus a literal argument array, a relative working directory, environment overrides and a timeout. Scripts run deterministically in the card's own linked worktree, never in the board's main checkout and never through a shell. They may have side effects (a formatter, code generation, `gh pr create`). Every run is stored with the commit SHA, exit code and bounded stdout/stderr; if a script leaves the worktree dirty or moves HEAD, the run is recorded as dirty and its evidence is stale for the current revision.

A **script column** runs board scripts instead of an agent. It can select a subset by id, or omit the selection to run every non-preflight script (exactly what a legacy verify column did). All selected scripts exit 0 → the column follows `onSuccess`; any non-zero exit → `onFailure`, with the usual failure-bounce count. A spawn failure or a failed preflight is `environment_blocked`: the card pauses in the column and never bounces. Script output reaches the next agent through `{{script.output}}` (and its alias `{{verification.output}}`).

The finish gate is unchanged: when **Require scripts for this board** is on, every `required` non-preflight script must have a current, clean, non-stale passing run on the card's current commit, wherever it ran. A lane cannot bypass a required script by omitting the column. Existing boards migrate automatically: checks become scripts and verify columns become all-scripts columns with their routes intact.

**Preflight scripts** (`preflight: true`) are environment gates, e.g. `docker info` or a database ping. They run first in a script column and before a write-enabled agent column, after the card checkout exists and blocker work is merged. A failed preflight is `environment_blocked` with its command, exit code and output as evidence, and the step stops before any selected script runs or any agent run/session is created. Read-only agent columns do not run preflights. A script may carry a display-only `suggestedAction`; Baton shows it and never executes or repairs anything from it.

## Safety

- **Full-auto columns run agents without permission prompts.** They can edit files and run any command. The worktree isolates git state, not your machine. Use full-auto only for repositories and prompts you trust.
- **Read-only columns are enforced by the harness.** For Claude Code, the built-in file tools are limited to `Read`, `Grep` and `Glob`. When Baton's browser is enabled, the `baton_browser` MCP server adds observe tools. Claude Code ignores other MCP configurations and the repository's `.claude/` settings and hooks. For Codex, sessions run in its read-only sandbox (shell commands can read but cannot write or reach the network) with apps, plugins, computer use and native browser use turned off. Baton adds no MCP servers to them, and Codex still loads MCP servers from your own `config.toml`, which Baton cannot remove. For OpenCode, only the `read`, `glob` and `grep` tools are allowed, by permission rules and policies, with no MCP servers and no OpenCode config from the repository; Baton's browser is not available in its sessions yet. For pi, the file tools are limited to `read`, `grep`, `find` and `ls`, with native MCP and project extensions disabled. When Baton’s browser is enabled, pi also gets its observe tools through Baton’s bundled extension. For Antigravity, every shell command, file write and MCP tool is denied, overriding your global allow-list. Anything other than an explicit full-auto setting falls back to read-only.
- **Finishing never touches your base branch, main checkout or remote.** A finished card's work stays on its own branch.
- **PR sessions are comment-only and gated.** Agents in PR sessions never push or post directly to GitHub; proposed comments are saved as drafts and require explicit user approval before posting.
- **Remote access is off by default.** When on, Baton listens on port 4747 but only answers Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) and loopback addresses. Every request also needs the secret from the Settings link (kept as a cookie after the first visit). Anyone with that link can run agents on your machine, so open it only on your own devices. To revoke it, delete `remote-token` from the data folder and restart.
- **Quitting** stops all agent sessions. Anything still running after a short grace period is killed.

## Linux notes (experimental)

Linux support is new. If something doesn't work, please [open an issue](https://github.com/IslamElgohary/baton/issues).

- **Signing in to a harness** opens a terminal window. Baton uses `$TERMINAL` if set, otherwise the first one it finds of GNOME Terminal, Konsole, Xfce Terminal, kitty, Alacritty, WezTerm, foot, `x-terminal-emulator` or xterm. If none is found, it shows the command to run yourself.
- **"The SUID sandbox helper binary was found, but is not configured correctly"** when starting `npm run dev`: some distributions (e.g. Ubuntu 23.10 and later) restrict what Chromium's sandbox needs. Fix it once for this checkout:
  ```bash
  sudo chown root node_modules/electron/dist/chrome-sandbox
  sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
  ```
- Baton reads `PATH` from your login shell (bash, zsh or fish), so CLIs installed with npm or in `~/.local/bin` are found even when it's started from a desktop launcher.

## Data

Boards live in a SQLite database in the app's data folder: `~/Library/Application Support/Baton` on macOS, `~/.config/Baton` on Linux. Worktrees are created under the same folder. `BATON_USER_DATA=/some/dir npm run dev` uses a separate folder, which is handy for experiments.

Usage analytics are captured from all four harnesses. The [provider capability matrix](docs/analytics-provider-capabilities.md) documents what each one reports, which models have verified rate cards, and which limits or prices are explicitly unavailable rather than shown as zero.

## Releasing

Bump `version` in `package.json` (through a PR), then push a matching tag: `git tag v0.2.0 && git push origin v0.2.0`. The Release workflow builds both DMGs and the AppImage, smoke-tests the packaged apps and creates a **draft** release with them attached. Review it and publish.

## Development

```bash
npm test           # unit + integration tests (real git, fake agent harness)
npm run typecheck
npm run e2e        # real Claude Code, Codex, OpenCode, pi and Antigravity sessions in temp repos: needs `claude`, `codex`, `opencode`, `pi` and `agy`, costs model usage
npx vitest run e2e/autonomy   # before a release: an epic and a PR review run hands-off on Claude Code (a few minutes)
npm run qa         # browser tests in a hidden window, with video; results go to qa-runs/ in the main checkout
npm run smoke      # launch the built app and check it starts (run `npm run build` first; on Linux CI use xvfb-run;
                   # SMOKE_APP=<path to executable> checks a packaged app)
npm run dist:mac   # package dist/Baton-<version>-{arm64,x64}.dmg
npm run dist:linux # package dist/Baton-<version>-x86_64.AppImage
npm run icon       # regenerate build/icon.png and build/icon.icns from build/icon.svg
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit together and the
[analytics provider capability matrix](docs/analytics-provider-capabilities.md) for usage, pricing and limit
coverage per harness.

### Adding a harness

A harness is one file implementing the `Harness` interface in [`src/main/harnesses/types.ts`](src/main/harnesses/types.ts): how to start a long-lived session process, encode a user turn on stdin, parse its JSON event stream, list models, and check sign-in. Add it to the list in [`src/main/harnesses/index.ts`](src/main/harnesses/index.ts), capture a sample session into `test/fixtures/`, and add a parser test like [`pi.test.ts`](src/main/harnesses/pi.test.ts) or [`codex.test.ts`](src/main/harnesses/codex.test.ts). [`pi.ts`](src/main/harnesses/pi.ts) is a compact example of an RPC-style harness; [`codex.ts`](src/main/harnesses/codex.ts) shows a JSON-RPC one where a turn needs state from an earlier reply. Settings, the column dialog and the runner all pick it up from the registry. A harness can also implement the optional `limits` capability to report per-model or account allowances (and to say which limit kinds it cannot report); see [`src/shared/usage/limits.ts`](src/shared/usage/limits.ts) and `createLimits` in [`src/main/usage/limits.ts`](src/main/usage/limits.ts).

For reasoning effort, pass `SessionOpts.effort` to the CLI when it is set (send nothing when it is empty, so the default stays the CLI's own) and declare the levels the CLI accepts in `efforts`, lowest to highest. A harness with no such setting sets `effortNote` instead, explaining why. If the CLI reports levels per model, have `probe` return them in `modelEfforts`, keyed by the ids in `models`; a probe may also take an optional `rpc` runner for catalogs that need one. See "Harnesses" in [`ARCHITECTURE.md`](ARCHITECTURE.md) for the fields and how the five built-in CLIs receive the level.

## License

[MIT](LICENSE)
