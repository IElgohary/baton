# Agent instructions

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the code fits together and the Development section of
[README.md](README.md) for the commands.

## QA browser testing

Baton is an Electron app, so test it in its own window. Newer versions (those with **Settings → Remote access**) also
serve the interface to a normal browser, but the Electron app still has to be running, and always on port 4747. Parallel
runs would collide there, so leave remote access off in test runs unless the card is about it.

**Not in this repository yet:** a browser test folder, a UI test library with shared helpers, an isolated test runner,
a headless mode, video recording, and a folder for run output with a review page. Do not assume any of them exist or
report a run as if they did. If a card needs one, ask the user how to set it up.

- Black-box tests: drive the app as a user would and assert on what the user sees. Do not read or change application
  code to make a test pass; a failure that shows a real bug is a finding.
- Existing tests are not browser tests: `npm test` runs the unit and integration tests in `src/`, and `npm run e2e`
  runs `e2e/` against the real agent CLIs, which costs model usage. Do not put browser tests in `e2e/`: that command
  would run them too.
- The closest starting point is `scripts/smoke.mjs` (`npm run build`, then `npm run smoke`). It launches the built app
  with a throwaway data folder, drives it through the Chrome DevTools protocol, and deletes the folder afterwards.
  `SMOKE_SCREENSHOT=<file.png>` saves one screenshot. It only checks that the app starts: it runs no scenarios, seeds
  no data and records no video.
- Run every check isolated, so parallel agents never interfere:
  - Set `BATON_USER_DATA` to a new temporary folder per run. It holds the database (`baton.db`), the browser storage
    and the card worktrees. Never use the user's own data folder (`~/Library/Application Support/Baton` on macOS,
    `~/.config/Baton` on Linux).
  - Give each run its own free `--remote-debugging-port`. The smoke script picks one at random from 9400-9899 without
    checking that it is free.
  - Test boards must point at a temporary git repository, never at this checkout or another real one: cards create
    branches and worktrees in it.
  - The app finds the agent CLIs installed on the machine, and a card entering a ⚡ column starts a real session that
    costs model usage. Keep test cards out of ⚡ columns. The fake harness (`test/fake-harness.ts`) is only for the
    Vitest tests; the app does not register it.
  - Never use a running `npm run dev`, the user's installed Baton, or the desktop browser.
- Headless only. Today only Linux can do this, with a virtual display, as CI does:
  `xvfb-run -a -s "-screen 0 1400x900x24" npm run smoke` (CI also sets `SMOKE_NO_SANDBOX=1`). On macOS the app always
  opens a visible window, so ask the user before launching it there.
- Use a fixed window size per check. The app opens at 1400x900; use that by default. No other supported sizes are
  written down. Remote access is meant for phones too, so ask the user which phone size to use when a card covers it.
  The interface is English only, so there are no other locales to cover. It follows the system's light or dark setting:
  cover both when a check is about appearance.
- Record a video of every scenario and keep screenshots, in a folder that survives the card's worktree being removed.
  That folder is not chosen yet: ask the user for one outside the worktree, and not in the temporary data folder.
  Link the run's review page in your artifacts as a Markdown link with its absolute path, so it opens from the card.
