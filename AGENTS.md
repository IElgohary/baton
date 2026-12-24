# Agent instructions

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the code fits together and the Development section of
[README.md](README.md) for the commands.

Follow the module rules in `ARCHITECTURE.md`; `npm test` enforces the import boundaries.

## QA browser testing

Baton is an Electron app, so "the browser" is its own window, kept hidden during tests.

- Black-box tests: drive the app as a user would and assert on what the user sees. Do not read or change application
  code to make a test pass; a failure that shows a real bug is a finding.
- Tests live in `qa/` as `<feature>.qa.ts` and use Playwright. Import `test` and `expect` from `qa/app.ts`: its `page`
  is a Baton window that already shows a board named `sample-repo`. `qa/card-panel.qa.ts` is an example. Find elements
  by role, label or text. Other tests are not browser tests: `npm test` covers `src/`, and `npm run e2e` runs real
  agent CLIs and costs model usage.
- Run every check isolated: `npm run qa` builds the app and runs everything; `npm run qa -- card-panel` runs one file.
  Each test gets its own temporary data folder, home folder and git repository, deleted afterwards, so parallel agents
  never interfere. Run `npm ci` first in a new worktree. Never use `npm run dev`, the user's installed Baton, the real
  data folder or the desktop browser.
- Agent sessions can't be tested yet: the app under test finds no agent CLI and no `gh`, so nothing costs money. A card
  put in a ⚡ column fails for that reason; that is not an application bug. List such scenarios as not covered.
- Leave **Settings → Remote access** off: it always uses port 4747, so parallel runs would collide.
- Headless only (`BATON_HEADLESS=1`, set by `qa/app.ts`). On Linux, run it under `xvfb-run -a`.
- Desktop only, English only, in a 1400x900 window. Do not test phone sizes. Tests run in light mode; when a check is
  about appearance, add a dark one with `test.use({ colorScheme: 'dark' })`.
- Every test records a video and a final screenshot, in `qa-runs/<time>-<branch>-<id>/` in the main checkout (not the
  worktree), which git ignores and which survives the card's worktree being removed. Videos and screenshots are under
  `results/`, the review page is `report/index.html`. The command prints the review page's absolute path at the end:
  link it in your artifacts as a Markdown link with that path, so it opens from the card.
