import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defineConfig } from '@playwright/test'

// Runs go to qa-runs/ in the main checkout, so they survive a card's worktree being removed. Workers load this file
// too: the environment variable makes them use the same folder as the parent process.
if (!process.env.BATON_QA_RUN) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: __dirname, encoding: 'utf8' }).trim()
  const runs = join(dirname(git('rev-parse', '--path-format=absolute', '--git-common-dir')), 'qa-runs')
  mkdirSync(runs, { recursive: true })
  writeFileSync(join(runs, '.gitignore'), '*\n') // ignored on every branch: merging needs a clean main checkout
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-')
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').replace(/[^\w.-]+/g, '-')
  process.env.BATON_QA_RUN = join(runs, `${stamp}-${branch}-${process.pid}`)
}
const run = process.env.BATON_QA_RUN

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.qa.ts',
  outputDir: join(run, 'results'),
  reporter: [['list'], ['html', { outputFolder: join(run, 'report'), open: 'never' }], ['./review-link.ts']],
  forbidOnly: !!process.env.CI,
  fullyParallel: true,
  workers: 2,
  timeout: 60_000
})
