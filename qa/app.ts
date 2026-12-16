import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron, expect, test as base, type Page } from '@playwright/test'

export { expect }

const size = { width: 1400, height: 900 }

type SavedTask = {
  title: string
  blockedBy?: number[]
  workflow?: string
}

/**
 * `page` is a hidden Baton window of its own, with a board on a new git repository. Everything it touches (data, home
 * folder, repository) is in a temporary folder. It finds no agent CLI and no `gh`, so no test can start a paid session.
 */
export const test = base.extend<{
  page: Page
  dataDirectory: string
  saveDraft: (epic: string, tasks: SavedTask[]) => Promise<void>
}>({
  // Load the saved-draft state that an agent would leave. All review and approval actions go through the UI.
  saveDraft: async ({ page, dataDirectory }, use) => {
    await use(async (epic, tasks) => {
      const db = new DatabaseSync(join(dataDirectory, 'baton.db'))
      try {
        const workflowForEpic = db.prepare(
          'SELECT workflows.id FROM workflows JOIN epics USING (board_id) WHERE epics.title = ? AND workflows.name = ?'
        )
        const draft = tasks.map((task) => {
          const route = task.workflow && workflowForEpic.get(epic, task.workflow)
          return { description: '', blockedBy: [], ...task, workflow: route ? Number(route.id) : task.workflow }
        })
        const result = db.prepare('UPDATE epics SET draft_json = ? WHERE title = ?').run(JSON.stringify(draft), epic)
        expect(result.changes, 'the epic must already exist through the UI').toBe(1)
      } finally {
        db.close()
      }
      await page.reload()
    })
  },
  dataDirectory: async ({}, use) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-qa-')))
    try {
      await use(join(root, 'data'))
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  },
  // `colorScheme` is Playwright's own option: test.use({ colorScheme: 'dark' }) for a dark check.
  page: async ({ colorScheme, dataDirectory }, use, info) => {
    const root = join(dataDirectory, '..')
    const repo = join(root, 'sample-repo')
    const home = join(root, 'home')
    mkdirSync(repo)
    mkdirSync(home)
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = QA\n\temail = qa@example.invalid\n')
    const { ELECTRON_RENDERER_URL: _url, ELECTRON_RUN_AS_NODE: _node, ...inherited } = process.env
    const env = {
      ...inherited, HOME: home, BATON_USER_DATA: dataDirectory, BATON_HEADLESS: '1',
      PATH: '/usr/bin:/bin', SHELL: '/usr/bin/false' // the login shell would bring the user's PATH, and their CLIs, back
    } as Record<string, string>
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env })
    git('init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), '# Sample\n')
    git('add', '.')
    git('commit', '-qm', 'init')

    const videos = info.outputPath('video')
    const app = await _electron.launch({
      cwd: join(__dirname, '..'), env, colorScheme, recordVideo: { dir: videos, size },
      args: ['.', '--use-mock-keychain', '--lang=en-US', ...(process.env.CI && process.platform === 'linux' ? ['--no-sandbox'] : [])]
    })
    try {
      const page = await app.firstWindow()
      const found = await page.evaluate(async () => {
        const api = (globalThis as unknown as { api: { invoke(name: string): Promise<{ id: string; path: string | null }[]> } }).api
        return (await api.invoke('listHarnesses')).filter((h) => h.path).map((h) => h.id)
      })
      expect(found, 'agent CLIs must not be reachable from a test').toEqual([])
      // The native folder picker can't be driven, so it answers with the sample repository.
      await app.evaluate(({ dialog }, dir) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })
      }, repo)
      await page.getByRole('button', { name: 'Choose a repository' }).click()
      await expect(page.getByText('Backlog', { exact: true }).first()).toBeVisible()

      await use(page)

      const screen = info.outputPath('final-screen.png')
      await page.screenshot({ path: screen })
      await info.attach('final screen', { path: screen, contentType: 'image/png' })
      const video = page.video()
      await app.close() // the video is complete only after this
      if (video) await info.attach('video', { path: await video.path(), contentType: 'video/webm' })
      rmSync(videos, { recursive: true, force: true }) // attach() made its own copy
    } finally {
      await app.close().catch(() => {})
    }
  }
})
