import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClaude } from '../test/fake-harness'
import { DatabaseSync } from 'node:sqlite'
import { _electron, expect, test as base, type Page } from '@playwright/test'

export { expect }

const size = { width: 1400, height: 900 }

type ClaudeCall = { args: string[]; configDir: string | null; pid: number }
export type ClaudeQA = {
  root: string
  calls: () => ClaudeCall[]
  signIn: (configDir: string) => void
}

type SavedTask = {
  title: string
  blockedBy?: number[]
  workflow?: string
}

/**
 * Each test gets a hidden Baton window, temporary home and data folders, and isolated git repositories.
 * Agent CLI discovery is disabled except for tests that opt in to the fake Claude executable.
 */
export const test = base.extend<{
  page: Page
  claude: ClaudeQA
  useFakeClaude: boolean
  repositoryPicker: { choose: () => Promise<void> }
  dataDirectory: string
  saveDraft: (epic: string, tasks: SavedTask[]) => Promise<void>
}>({
  useFakeClaude: [false, { option: true }],
  repositoryPicker: async ({}, use) => use({ choose: async () => {} }),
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
  claude: async ({ useFakeClaude, dataDirectory }, use, info) => {
    const root = join(dataDirectory, '..')
    const bin = join(root, 'claude')
    const log = join(root, 'claude.jsonl')
    if (useFakeClaude) {
      writeFileSync(bin, fakeClaude(process.execPath, root), { mode: 0o700 })
      writeFileSync(log, '')
    }
    const calls = (): ClaudeCall[] => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line))
    try {
      await use({
        root, calls,
        signIn: (configDir) => {
          if (!configDir.startsWith(join(root, 'data', 'harnesses') + '/')) throw new Error('Unexpected config directory')
          execFileSync(bin, ['auth', 'login'], { env: { CLAUDE_CONFIG_DIR: configDir } })
        }
      })
    } finally {
      if (useFakeClaude) await info.attach('fake Claude invocations', { path: log, contentType: 'application/x-ndjson' })
    }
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
  page: async ({ colorScheme, dataDirectory, claude, repositoryPicker, useFakeClaude }, use, info) => {
    const root = join(dataDirectory, '..')
    const repo = join(root, 'sample-repo')
    const home = join(root, 'home')
    const secondRepo = join(root, 'second-repo')
    mkdirSync(repo)
    mkdirSync(secondRepo)
    mkdirSync(home)
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = QA\n\temail = qa@example.invalid\n')
    const { ELECTRON_RENDERER_URL: _url, ELECTRON_RUN_AS_NODE: _node, CLAUDE_CONFIG_DIR: _claude, ...inherited } = process.env
    const env = {
      ...inherited, HOME: home, BATON_USER_DATA: dataDirectory, BATON_HEADLESS: '1',
      PATH: useFakeClaude ? root + ':/usr/bin:/bin' : '/usr/bin:/bin', SHELL: '/usr/bin/false' // the login shell would bring the user's PATH, and their CLIs, back
    } as Record<string, string>
    for (const directory of [repo, secondRepo]) {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, env })
      git('init', '-q', '-b', 'main')
      writeFileSync(join(directory, 'README.md'), '# Sample\n')
      git('add', '.')
      git('commit', '-qm', 'init')
    }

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
      expect(found, 'only the opted-in fake Claude CLI may be reachable').toEqual(useFakeClaude ? ['claude'] : [])
      // Answer the native folder picker without opening an OS dialog.
      const mockPicker = (path: string) => app.evaluate(({ dialog }, dir) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })
      }, path)
      await mockPicker(repo)
      repositoryPicker.choose = () => mockPicker(secondRepo)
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
