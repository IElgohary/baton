import type { Permission } from '../harnesses/types'

/** The stock Plan prompt (new boards and the Default template). */
export const STOCK_PLAN_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nInvestigate the repository and write a concise, step-by-step implementation plan for this task. Save the full plan as an artifact named plan.md. Ask me if a requirement is unclear.'

/** The stock Build prompt, including the latest non-passing script evidence for this card. */
export const STOCK_BUILD_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nLatest non-passing scripts (empty when the last scripts passed):\n{{script.output}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.'

/** The stock Review prompt: inspect Baton evidence and report defects Build can fix separately from evidence gaps. */
export const STOCK_REVIEW_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nReview these changes (branch {{branch}} vs {{base}}). Read the surrounding code as needed. ' +
  'Inspect the evidence Baton supplies below and the diff. For every relevant item, consider its source, revision and freshness. ' +
  'This can include the baseline-scoped local diff, Baton-recorded Script results, agent-reported Build summaries and artifacts, and (when available) PR metadata, checks and diff. ' +
  'Treat agent reports as claims rather than check results; account for unavailable, stale, mismatched, dirty or truncated evidence.\n\n' +
  'Baton-supplied review evidence:\n{{review.evidence}}\n\n' +
  'Save a structured step-by-step review guide as an artifact named review-guide.json with shape: ' +
  '{"summary":"...","steps":[{"id":"step-1","title":"...","description":"...","files":["path/to/file"],"hunks":[{"file":"path/to/file","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path/to/file","line":10,"severity":"info|warning|issue","body":"..."}]}]}. ' +
  'Also save your findings as an artifact named review.md: bugs, risks and missing pieces, concisely (or "No issues found."). ' +
  'Reserve [FAILED] for an actionable defect Build can fix before merging; end with a line starting with [FAILED] and a one-line summary, and the task goes back to Build. ' +
  'If a verdict depends on unavailable or insufficient evidence, end with a line starting with [INCONCLUSIVE] and explain what is missing and why it prevents a verdict; the task stays in Review. ' +
  'Do not use [FAILED] for missing evidence, and do not fail over style nits or optional suggestions.'

/** One agent of a template stage. It runs on the board's harness with that harness's default model: templates never
 * pick a model, so they work on any machine. */
export interface TemplateRunner {
  prompt: string
}

export interface TemplateStage {
  /** Stable id within the template, used by routes. */
  key: string
  name: string
  /** Marks this stage as a Review independently of its editable display name. */
  role?: 'review' | 'pr-review' | 'build'
  /** Absent: a manual stage (cards wait there for you). */
  agent?: {
    permission: Permission
    /** One runner, or several that run in parallel on the same card. */
    runners: TemplateRunner[]
    /** A stage key, 'done' for the board's shared Done column, or absent to stay put. */
    onSuccess?: string
    onFailure?: string
  }
}

export interface WorkflowTemplate {
  id: string
  name: string
  description: string
  /** What a card in this workflow is, for the dialog. */
  cards: string
  /** Stages in board order; the first is the entry column. */
  stages: TemplateStage[]
  /** The section this workflow's agents rely on, merged into the repository's AGENTS.md (adapted by an agent). */
  agentsMd: string
  /**
   * Infrastructure the workflow's prompts need and a repository may lack (e.g. an isolated test runner). When set, the
   * AGENTS.md card first agrees the approach and dependencies with you, then builds it, instead of only documenting it.
   */
  setup?: string
}

const DEFAULT: WorkflowTemplate = {
  id: 'default',
  name: 'Default',
  description: 'Plan, build and review a change. A failed review goes back to Build.',
  cards: 'A change to make: a feature, fix or refactor.',
  stages: [
    { key: 'plan', name: 'Plan', agent: { permission: 'read', runners: [{ prompt: STOCK_PLAN_PROMPT }], onSuccess: 'build' } },
    { key: 'build', name: 'Build', role: 'build', agent: { permission: 'full', runners: [{ prompt: STOCK_BUILD_PROMPT }], onSuccess: 'review' } },
    { key: 'review', name: 'Review', role: 'review', agent: { permission: 'read', runners: [{ prompt: STOCK_REVIEW_PROMPT }], onSuccess: 'done', onFailure: 'build' } }
  ],
  agentsMd: `## Working on a card (Plan → Build → Review)

- Commands: <how to install, build, run the tests, lint and typecheck in this repository>. Run the relevant ones
  before you finish Build and say which you ran.
- Plan: read the code the change touches first. Save the plan as \`plan.md\`; ask instead of guessing a requirement.
- Build: one card, one focused change. Follow the existing patterns in <the main source folders>; do not reformat
  unrelated code. Commit with a message that says why.
- Review: inspect the evidence Baton supplies and check its source, revision and freshness. Treat agent reports
  as claims. Use [FAILED] for an actionable defect. If missing evidence prevents a verdict, use [INCONCLUSIVE]
  and explain what is missing and why.
- Conventions worth knowing: <the non-obvious rules of this codebase: architecture, naming, where things live>.`
}

const REVIEW_SCOPE = 'Task: {{task.title}}\n\n{{task.description}}\n\n' +
  'Inspect the pull request evidence Baton supplies and the relevant surrounding code. Review the PR metadata, checks and diff when available, plus the local diff, Baton-recorded Script results and agent-reported Build summaries/artifacts when supplied. ' +
  'For each item, consider its source, revision and freshness; agent reports are claims rather than check results. If a verdict depends on unavailable, insufficient, stale, mismatched or truncated evidence, end with a line starting with [INCONCLUSIVE] and explain what is missing and why. Defects you find are the result of this review, not a failure: report them and end with [DONE].\n\nBaton-supplied review evidence:\n{{review.evidence}}\n\n'

const PR_REVIEW: WorkflowTemplate = {
  id: 'pr-review',
  name: 'Review PR',
  description: 'Four parallel reviewers (correctness, conventions, structure, explanation), drafted comments, then your manual review.',
  cards: 'A pull request to review: its link or number in the card.',
  stages: [
    {
      key: 'review',
      name: 'Review',
      role: 'pr-review',
      agent: {
        permission: 'read',
        onSuccess: 'draft',
        runners: [
          { prompt: REVIEW_SCOPE + '## Correctness review\n\nCompare the code to what the pull request sets out to do: bugs, unhandled cases, broken behavior, missing tests. Save the findings, ranked by severity, as an artifact named correctness_review.md.' },
          { prompt: REVIEW_SCOPE + '## Conventions review\n\nCheck the pull request against the conventions in AGENTS.md (and CLAUDE.md or other rule files if the repository has them). Save the findings as an artifact named conventions_review.md.' },
          { prompt: REVIEW_SCOPE + '## Structure review\n\nCheck the pull request against the code and file structure the repository documents (AGENTS.md, ARCHITECTURE.md or similar): layering, module boundaries, where code lives. Save the findings as an artifact named design_review.md.' },
          { prompt: REVIEW_SCOPE + '## Explanation\n\nExplain briefly what the pull request does, then draw the flows it implements as Mermaid diagrams. Save it as an artifact named explanation.md.' }
        ]
      }
    },
    {
      key: 'draft',
      name: 'Draft comments',
      role: 'pr-review',
      agent: {
        permission: 'read',
        onSuccess: 'manual',
        runners: [{
          prompt: 'Task: {{task.title}}\n\n{{task.description}}\n\nCorrectness:\n{{artifact.correctness_review.md}}\n\nConventions:\n{{artifact.conventions_review.md}}\n\nStructure:\n{{artifact.design_review.md}}\n\nReviewer results, including anything a reviewer could not check:\n{{prev.summary}}\n\n' +
            'Check each finding against the code and keep only what is actually blocking or buggy. Save Baton\'s review guide as an artifact named review-guide.json ' +
            '(shape: {"summary":"...","steps":[{"id":"step-1","title":"...","description":"...","files":["path"],"hunks":[{"file":"path","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path","line":10,"severity":"info|warning|issue","body":"..."}]}]}), ' +
            'with the kept findings as draft comments on the lines they concern. List in the guide\'s summary every gap the reviewers reported and every finding you could not confirm, with what was missing. ' +
            'Kept findings are a successful review: end with [DONE]. End with [INCONCLUSIVE], and what is missing and why, only if no finding can be judged at all.'
        }]
      }
    },
    { key: 'manual', name: 'Manual review' }
  ],
  agentsMd: `## Reviewing a pull request

- Inspect the PR metadata, checks and diff supplied by Baton, including each source, revision and freshness. Read the
  relevant surrounding code in the worktree; do not assume which branch the worktree represents.
- Conventions and structure: <where this repository documents them: AGENTS.md sections, CLAUDE.md, rule files,
  ARCHITECTURE.md>. Review against those, not personal taste.
- Severity: blocking (bug, data loss, security, broken contract), should fix (missing test, convention break), nit.
  Draft comments only for blocking and should-fix findings, each on the line it concerns, with a concrete suggestion.
- If missing, stale or truncated evidence prevents a verdict, explain what is missing and report [INCONCLUSIVE].
  Defects you find are the review's result, not a failure: report them and end with [DONE].
- Never push, approve or comment on GitHub yourself; the human posts the review.`
}

const QA: WorkflowTemplate = {
  id: 'qa',
  name: 'QA',
  description: 'Write black-box browser tests for a feature, run them isolated with video, and report the findings for you to review.',
  cards: 'A feature to test: what a user can do, with the locales and viewports that matter (or put the spec in the epic).',
  stages: [
    {
      key: 'write',
      name: 'Write tests',
      agent: {
        permission: 'full',
        onSuccess: 'run',
        runners: [{
          prompt: 'Write browser tests for: {{task.title}}\n\n{{task.description}}\n\nEpic (may be empty): {{epic.title}}\n{{epic.description}}\n\n' +
            'Report from the last run (empty on the first pass; if it names test bugs, fix those tests):\n{{artifact.findings.md}}\n\n' +
            'Follow AGENTS.md "QA browser testing". The viewports and locales this card names win over the ones listed there. List the scenarios first, each with its viewport and locale, then write them as black-box tests: ' +
            'what a user can do and every edge case they can reach, without reading the implementation. Reuse tests that already cover this feature. ' +
            'Run the tests the way AGENTS.md says until they execute end to end. A failing assertion that shows a real application bug is fine. Do not change application code. ' +
            'If you start a server, use a free port, never a fixed one: other cards run at the same time. Commit the tests before you finish.\n\n' +
            'Save an artifact named scenarios.md with one line per scenario: name, viewport, locale, what it proves, and its test file.'
        }]
      }
    },
    {
      key: 'run',
      name: 'Run & report',
      agent: {
        permission: 'full',
        onSuccess: 'review',
        onFailure: 'write',
        runners: [{
          prompt: 'Run the browser tests written for this card and report the findings.\n\nScenarios:\n{{artifact.scenarios.md}}\n\n' +
            'Run them as AGENTS.md "QA browser testing" describes: isolated, headless, on a free port, recording video. ' +
            'Write the videos, screenshots and review page to {{card.files}}: that folder outlives the worktree. Do not edit the tests or application code. ' +
            'For each failure, look at its screenshots and the last frames of its video, and classify it: application bug, test bug, or environment problem.\n\n' +
            'Save an artifact named findings.md: first a Markdown link to the run\'s review page with its absolute path ([Review page](</absolute/path/index.html>)), ' +
            'then a table of scenario | pass/fail | classification | video file | one-line evidence, then each application bug with steps to reproduce.\n\n' +
            'Failing scenarios caused by real application bugs are findings: end with [DONE]. End with [FAILED] and a one-line reason only if a test bug or an ' +
            'environment problem stopped the run; the card then goes back to Write tests with this report.'
        }]
      }
    },
    { key: 'review', name: 'QA review' }
  ],
  agentsMd: `## QA browser testing

- Black-box tests: drive the app as a user would and assert on what the user sees. Do not read or change application
  code to make a test pass; a failure that shows a real bug is a finding.
- Tests live in <the browser test folder> and use <the test library and shared helpers, e.g. a harness and fixtures>.
- Run every check isolated, with its own database, port and storage, so parallel agents never interfere:
  <the exact command, e.g. a runner script that seeds data, serves the app on a free port and cleans up>.
  Never use a shared dev server, the shared database, or the desktop browser.
- Headless only, with a fixed viewport per check. Cover <the locales and viewports this product supports>,
  unless the card names its own.
- Commit the tests to the card's branch before finishing Write tests.
- Record a video of every scenario and keep screenshots, in the files folder the card's prompt names (it outlives the
  worktree): <how to point the test runner's output at a folder>. Link the run's review page in your artifacts as a Markdown link with its
  absolute path, so it opens from the card.`,
  setup: `The QA stages need a way to run browser tests isolated, headless and with video. Check whether this repository already has one (a runner script, a test library, a shared fixture, an AGENTS.md section). Reuse what exists.

If something is missing, do not pick and install things on your own. Discuss it with me first, one decision at a time, each as a question with your recommendation and the alternatives:
- the test library and browser (reuse what the repository already uses where possible)
- the review page: use the test library's own built-in HTML reporter (for Playwright, the html reporter, with per-test video, screenshot and error detail) written to the run's report folder, not a hand-written page; propose a custom one only if I ask for it
- how the app boots for a test: which services it needs, how the database is seeded, and how each run gets its own database, port and storage (for example a temporary sqlite file instead of the shared database)
- the locales and viewports that matter for this product
- where runs, videos, screenshots and the review page are written (the files folder a QA card's prompt names outlives the worktree, so point the test runner's output there)
- every new dependency, with its name and why, and anything that must be installed on the machine (browsers, Docker, services)
- what cannot be tested here (third-party sites that need a login, real email delivery) and so is listed as "Not covered"

When I have agreed, save the decisions as an artifact named qa-setup.md. Then build exactly that: install only the agreed dependencies, write one runner command that prints the absolute path of a single review page for the whole run (the library's built-in HTML report), a shared fixture and one sample black-box test, and the AGENTS.md section describing all of it. Prove it: run the sample test end to end, check that the review page shows its video and screenshot, that the temporary data is cleaned up, and that two runs started at the same time do not collide. Run the repository's existing tests too. Commit, and summarize what you added and anything left for a human.`
}

/** Built-in workflow templates, in the order the Add workflow dialog offers them. */
export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [DEFAULT, PR_REVIEW, QA]

export const workflowTemplate = (id: string) => WORKFLOW_TEMPLATES.find((t) => t.id === id)

/** The instruction for the card that merges a template's AGENTS.md section into the repository. */
export function agentsMdTaskDescription(t: WorkflowTemplate, workflowName: string): string {
  return `This board just added the "${workflowName}" workflow (template: ${t.name}). Its agents rely on the AGENTS.md section below.

Merge the section into this repository's AGENTS.md (create the file if it doesn't exist; if the repository keeps agent instructions in CLAUDE.md instead, add it there). Adapt it to this repository: replace every <placeholder> with the real commands, paths and conventions you find by reading the repository, drop lines that don't apply, and keep the heading so the workflow's prompts can refer to it. Keep the existing content; if a section already covers part of this, extend it rather than duplicating it. If something a line describes doesn't exist in this repository yet (for example an isolated test runner), say so in the section instead of inventing it.

Only change that file. Commit it with a clear message, then summarize what you added and anything left for a human.

---

${t.agentsMd}
`
}

/** The card title: a template with setup work says so. */
export function agentsMdTaskTitle(t: WorkflowTemplate, workflowName: string): string {
  return t.setup ? `Set up the ${workflowName} workflow: test runner and AGENTS.md` : `Add the ${workflowName} workflow's guidance to AGENTS.md`
}

/** The card's description: just the AGENTS.md merge, or, for a template with setup, the setup (discussed with you) first. */
export function setupTaskDescription(t: WorkflowTemplate, workflowName: string): string {
  if (!t.setup) return agentsMdTaskDescription(t, workflowName)
  return `This board just added the "${workflowName}" workflow (template: ${t.name}). Its agents rely on tooling and on the AGENTS.md section below.

## Step 1: agree the setup with me

${t.setup}

## Step 2: AGENTS.md

Merge the section below into this repository's AGENTS.md (create the file if it doesn't exist; if the repository keeps agent instructions in CLAUDE.md instead, add it there). Replace every <placeholder> with the real, agreed commands and paths, drop lines that don't apply, and keep the heading so the workflow's prompts can refer to it. Keep the existing content; if a section already covers part of this, extend it rather than duplicating it. Only say something doesn't exist if we agreed not to build it.

---

${t.agentsMd}
`
}
