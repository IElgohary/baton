// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act as reactAct } from 'react'
import { framePoint, normalizeBrowserUrl } from '../execution/BrowserTab'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArtifactView } from '../execution/ArtifactView'
import { FinishPanel } from '../delivery/FinishPanel'
import { ChangesTab } from '../review/ChangesTab'
import { TaskDialog } from './TaskDialog'
import type { AddPrCommentInput, PrCommentDraft, PrDetails } from '../../../shared/review/types'
import type { Artifact, BrowserState, Run } from '../../../shared/execution/types'
import type { Attachment } from '../../../shared/attachments/types'
import type { Board, Column, Task } from '../../../shared/board/types'
import type { PushEvent } from '../../../shared/app/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { TaskVerification, TaskVerificationOverride, VerificationCheck, VerificationRun } from '../../../shared/verification/types'
import { clickDom, flushDom, mountDom, type MountedDom, typeInto } from '../ui/testDom'

describe('TaskDialog Copy path button', () => {
  const dummyBoard: Board = {
    id: 1,
    name: 'Test Board',
    repo_path: '/path/to/repo',
    base_branch: 'main',
    verification_required: 0,
    verification_checks: [],
  }

  const dummyColumn: Column = {

    id: 2,
    board_id: 1,
    name: 'In Progress',
    position: 1,
    is_done: 0,
    finish_on_enter: 0,
    trigger: null,
    verify: null,
  }

  const taskWithPath: Task = {
    pr_number: null, harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0,
    id: 10,
    board_id: 1,
    number: 10,
    epic_id: null,
    column_id: 2,
    position: 0,
    title: 'Test task',
    description: '',
    branch: 'task-10',
    worktree_path: '/Users/test/repo/.worktrees/10',
    status: 'idle',
    artifacts: 0,
    blocked_by: [],
    blocked: false,
    resolved: false,
    auto_start: 0,
    merge_base: null,
    pr_url: null,
    finished_at: null,
    finish_error: null,
    archived_at: null,
    attention: null,
  }

  const dummyAct = <T,>(p: Promise<T>) => p

  it('renders Open worktree and Copy path when worktree_path is non-null across all finish modes', () => {
    for (const mode of ['merge', 'pr', 'publish', 'notify'] as const) {
      const html = renderToStaticMarkup(
        <TaskDialog
          task={taskWithPath}
          tasks={[taskWithPath]}
          columns={[dummyColumn]}
          board={dummyBoard}
          epics={[]}
          artifacts={[]}
          runs={[]}
          busy={false}
          act={dummyAct}
          onClose={() => {}}
        />
      )
      expect(html).toContain('Open worktree')
      expect(html).toContain('Copy path')
    }
  })

  it('does not render Open worktree or Copy path when worktree_path is null', () => {
    const taskWithoutPath: Task = {
      ...taskWithPath,
      worktree_path: null,
    }

    const html = renderToStaticMarkup(
      <TaskDialog
        task={taskWithoutPath}
        tasks={[taskWithoutPath]}
        columns={[dummyColumn]}
        board={dummyBoard}
        epics={[]}
        artifacts={[]}
        runs={[]}
        busy={false}
        act={dummyAct}
        onClose={() => {}}
      />
    )
    expect(html).not.toContain('Open worktree')
    expect(html).not.toContain('Copy path')
  })

  it("shows the card's own agent, falling back to the column's", () => {
    const harnesses = [
      { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', added: false, loggedIn: true, authDetail: '', models: ['opus'] },
      { id: 'pi', name: 'pi', bin: 'pi', path: null, version: null, added: false, loggedIn: false, authDetail: '', models: [] },
    ]
    const column = { ...dummyColumn, trigger: { harness: 'claude', model: 'sonnet', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null } }
    const render = (task: Task) => renderToStaticMarkup(
      <TaskDialog task={task} tasks={[task]} columns={[column]} board={dummyBoard} epics={[]} harnesses={harnesses} act={dummyAct} onClose={() => {}} />
    )
    const dflt = render({ ...taskWithPath, worktree_path: null, column_id: column.id, harness: null, model: null })
    expect(dflt).toContain('Column default (Claude Code · sonnet)')
    expect(dflt).toContain('pi (not installed)')
    const own = render({ ...taskWithPath, worktree_path: null, column_id: column.id, harness: 'claude', model: 'opus' })
    expect(own).toMatch(/<option value="claude" selected="">Claude Code<\/option>/)
    expect(own).toContain('value="opus"')
  })

  it('renders Review Guide banner and Open in Review Viewer button only for valid review guide artifacts', () => {
    const guideArtifact: Artifact = {
      id: 1,
      task_id: 10,
      run_id: 2,
      column_id: 2,
      name: 'review-guide.json',
      content: JSON.stringify({
        summary: 'Guided review of PIN flow.',
        steps: [
          {
            id: 's1',
            title: 'Check auth',
            description: 'Auth changes',
            files: ['src/auth.ts'],
            hunks: [{ file: 'src/auth.ts', startLine: 1, endLine: 10 }],
            comments: [{ id: 'c1', file: 'src/auth.ts', line: 5, severity: 'warning', body: 'Check null' }]
          }
        ]
      }),
      updated_at: '2026-11-30 12:00:00'
    }

    const tasksArtifact: Artifact = {
      id: 2,
      task_id: 10,
      run_id: 1,
      column_id: 2,
      name: 'tasks.json',
      content: JSON.stringify([{ title: 'Subtask', description: 'Desc', blockedBy: [] }]),
      updated_at: '2026-11-30 12:05:00'
    }

    const htmlWithGuide = renderToStaticMarkup(
      <TaskDialog
        task={{ ...taskWithPath, harness: null, model: null, failure_bounces: 0 }}
        tasks={[{ ...taskWithPath, harness: null, model: null, failure_bounces: 0 }]}
        columns={[dummyColumn]}
        board={dummyBoard}
        epics={[]}
        artifacts={[guideArtifact, tasksArtifact]}
        act={dummyAct}
        onOpenReviewGuide={() => {}}
        onClose={() => {}}
      />
    )
    expect(htmlWithGuide).toContain('Open Review Guide')
    expect(htmlWithGuide).toContain('1 step')
    expect(htmlWithGuide).toContain('⚠ 1 warning')
    expect(htmlWithGuide).toContain('Open in Review Viewer')

    const nonGuideHtml = renderToStaticMarkup(
      <ArtifactView artifact={tasksArtifact} column={dummyColumn} onOpenReviewGuide={() => {}} />
    )
    expect(nonGuideHtml).not.toContain('Open in Review Viewer')
  })
})

describe('TaskDialog side panel', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 0, verification_checks: [] }
  const build: Column = { id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0,
    trigger: { harness: 'claude', model: '', permission: 'full', prompt: 'go', onSuccess: null, onFailure: null }, verify: null }
  const base: Task = {
    pr_number: null, harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0,
    id: 10, board_id: 1, number: 10, epic_id: null, column_id: 2, position: 0, title: 'Panel task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merge_base: null, pr_url: null, finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  /** The header (title, status, primary action), before the tabs. */
  const header = (task: Partial<Task>, runs: Run[] = []) => render(task, runs).split('role="tablist"')[0]
  /** The composer pinned under the conversation. */
  const footer = (task: Partial<Task>, runs: Run[] = []) => render(task, runs).split('<footer')[1]
  const render = (task: Partial<Task>, runs: Run[] = []) => renderToStaticMarkup(
    <TaskDialog task={{ ...base, ...task }} tasks={[base]} columns={[build]} board={board} epics={[]} runs={runs} act={(p) => p} onClose={() => {}} />)
  const run = (o: Partial<Run>): Run => ({ id: 1, task_id: 10, column_id: 2, harness: 'claude', model: '', started_at: 't', ended_at: null, ok: null, summary: null, session_id: null, question: null, fanout_group_id: null, runner_index: null, runner_label: null, ...o } as Run)

  describe('Browser tab', () => {
    const dialog = () => (
      <TaskDialog task={{ ...base, branch: null }} tasks={[base]} columns={[build]} board={board}
        epics={[]} act={(p) => p} onClose={() => {}} />
    )
    let previousApi: Window['api']
    let mounted: Awaited<ReturnType<typeof mountDom>> | undefined
    let state: BrowserState
    const listeners = new Set<(event: PushEvent) => void>()
    const invoke = vi.fn(async (name: string, ..._args: unknown[]) => name === 'getBrowserState' ? state : undefined)
    const bridge = {
      attach: vi.fn(async () => {}),
      setBounds: vi.fn(async () => {}),
      detach: vi.fn(async () => {})
    }
    const on = (listener: (event: PushEvent) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
    const pushBrowser = () => reactAct(async () => {
      for (const listener of listeners) listener({ type: 'browser', taskId: base.id })
    })
    async function open() {
      const result = await mountDom(dialog())
      mounted = result
      const button = [...result.container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === 'Browser')!
      await clickDom(button)
      return result.container
    }

    beforeEach(() => {
      previousApi = window.api
      vi.clearAllMocks()
      const selected = { id: 7, url: 'https://example.com/', title: 'Example', lastActive: true,
        loading: false, agentActive: true, heldBy: 'session', canGoBack: true, canGoForward: false }
      state = { tabs: [selected, { ...selected, id: 8, title: null, url: 'about:blank',
        lastActive: false, agentActive: false, heldBy: null }] }
      window.api = { browserView: bridge, invoke, on }
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 300))
    })

    afterEach(async () => {
      await mounted?.unmount()
      mounted = undefined
      window.api = previousApi
      vi.restoreAllMocks()
    })

    it('renders the tabs, navigation controls and agent activity from card state', async () => {
      const container = await open()
      const strip = container.querySelector('[aria-label="Browser tabs"]')!
      expect(strip.textContent).toContain('Example')
      expect(strip.textContent).toContain('about:blank')
      expect(strip.querySelector('[aria-selected="true"] [aria-label="Agent active"]')).toBeTruthy()
      expect(container.querySelector('[role="status"]')?.textContent).toContain('Agent is using the browser')
      expect(container.querySelector<HTMLInputElement>('[aria-label="Address"]')?.value).toBe('https://example.com/')
      expect(container.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.disabled).toBe(false)
      expect(container.querySelector<HTMLButtonElement>('[aria-label="Forward"]')?.disabled).toBe(true)
      expect(bridge.attach).toHaveBeenCalledWith(7, { x: 10, y: 20, width: 400, height: 300 })

      await clickDom(strip.querySelector('[aria-selected="false"]')!)
      expect(invoke).toHaveBeenCalledWith('browserSelectTab', 8)
      state = { tabs: state.tabs.map((tab) => ({ ...tab, lastActive: tab.id === 8, agentActive: false })) }
      await pushBrowser()
      expect(bridge.detach).toHaveBeenCalledWith(7)
      expect(bridge.attach).toHaveBeenLastCalledWith(8, { x: 10, y: 20, width: 400, height: 300 })
      expect(container.textContent).not.toContain('Agent is using the browser')
      await clickDom([...container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === 'Overview')!)
      expect(bridge.detach).toHaveBeenLastCalledWith(8)
    })

    it.each([
      ['localhost:3000', 'http://localhost:3000'],
      ['example.com', 'https://example.com'],
      ['file:///tmp/example', 'file:///tmp/example']
    ])('submits %s using the normalised address', async (typed, url) => {
      const container = await open()
      const address = container.querySelector<HTMLInputElement>('[aria-label="Address"]')!
      await typeInto(address, typed)
      await reactAct(async () => {
        // The DOM fixture does not implement Enter's default form submission.
        address.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      expect(invoke).toHaveBeenCalledWith('browserNavigate', 7, url)
    })

    it('offers to create a tab when the card has none', async () => {
      state = { tabs: [] }
      const container = await open()
      await clickDom([...container.querySelectorAll('button')].find((button) => button.textContent === 'New tab')!)
      expect(invoke).toHaveBeenCalledWith('browserNewTab', base.id)
      expect(bridge.attach).not.toHaveBeenCalled()
    })

    it('detaches the page while a modal is open and when the card closes', async () => {
      await open()
      const overlay = document.createElement('div')
      overlay.setAttribute('aria-modal', 'true')
      vi.spyOn(overlay, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 800, 600)] as unknown as DOMRectList)
      try {
        document.body.appendChild(overlay)
        await vi.waitFor(() => expect(bridge.detach).toHaveBeenCalledWith(7))
        overlay.remove()
        await vi.waitFor(() => expect(bridge.attach).toHaveBeenCalledTimes(2))
        await mounted!.unmount()
        mounted = undefined
        expect(bridge.detach).toHaveBeenCalledTimes(2)
      } finally {
        overlay.remove()
      }
    })

    it('streams frames, maps taps/touch-scrolls/typing, and isolates tabs in the remote view', async () => {
      expect(framePoint({ left: 10, top: 20, width: 0, height: 300 }, { width: 800, height: 600 }, 50, 50)).toBeNull()
      expect(framePoint({ left: 10, top: 20, width: 400, height: 300 }, { width: 800, height: 600 }, 210, 170))
        .toEqual({ x: 400, y: 300 })

      class FakeEventSource {
        static latest: FakeEventSource | undefined
        onopen: (() => void) | null = null
        onmessage: ((e: { data: string }) => void) | null = null
        onerror: (() => void) | null = null
        closed = false
        constructor(public url: string) { FakeEventSource.latest = this }
        close() { this.closed = true }
      }
      const prevEventSource = globalThis.EventSource
      globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
      try {
        window.api = { invoke, on }
        const container = await open()
        const panel = container.querySelector('[aria-label="Browser"][role="tabpanel"]')!
        expect(panel.querySelector('[aria-label="Address"]')).not.toBeNull()
        expect(panel.textContent).not.toContain('only available in the Baton desktop app')
        expect(panel.textContent).toContain('Connecting to the live page…')
        expect(FakeEventSource.latest?.url).toBe(`/browser/${base.id}/stream`)

        await reactAct(async () => {
          FakeEventSource.latest!.onmessage?.({ data: JSON.stringify({ tabId: 7, width: 800, height: 600, jpeg: 'AAAA' }) })
        })
        const img = panel.querySelector<HTMLImageElement>('img[alt="Live page"]')!
        expect(img).not.toBeNull()

        // Tap maps (210, 170) inside rect (10, 20, 400, 300) onto (400, 300) in the 800x600 frame.
        await reactAct(async () => {
          img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 170, pointerType: 'touch' }))
          img.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 210, clientY: 170, detail: 1 }))
        })
        expect(invoke).toHaveBeenCalledWith('browserClick', 7, 400, 300)

        // Touch drag anchors to pointerdown (400, 300), pans in 2D, and suppresses the drag-end click.
        invoke.mockClear()
        await reactAct(async () => {
          img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 170, pointerType: 'touch' }))
          img.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 190, clientY: 120, pointerType: 'touch' }))
          img.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 190, clientY: 120, detail: 1 }))
        })
        expect(invoke).toHaveBeenCalledWith('browserScroll', 7, 400, 300, 40, 100)
        expect(invoke).not.toHaveBeenCalledWith('browserClick', expect.anything(), expect.anything(), expect.anything())

        // High-rate touch moves while a scroll RPC is in flight coalesce into one follow-up browserScroll call.
        invoke.mockClear()
        let releaseFirstScroll!: () => void
        invoke.mockImplementationOnce(() => new Promise<undefined>((resolve) => { releaseFirstScroll = () => resolve(undefined) }))
        const stage = panel.querySelector<HTMLElement>('[data-testid="remote-stage"]')!
        await reactAct(async () => {
          stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 170, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 210, clientY: 150, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 210, clientY: 130, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 210, clientY: 110, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 210, clientY: 90, pointerType: 'touch' }))
        })
        expect(invoke.mock.calls.filter((c) => c[0] === 'browserScroll')).toEqual([
          ['browserScroll', 7, 400, 300, 0, 40]
        ])
        await reactAct(async () => { releaseFirstScroll() })
        await vi.waitFor(() => {
          expect(invoke.mock.calls.filter((c) => c[0] === 'browserScroll')).toEqual([
            ['browserScroll', 7, 400, 300, 0, 40],
            ['browserScroll', 7, 400, 300, 0, 120]
          ])
        })

        // Dragging in the empty panel space below the image scrolls the page center; tapping empty space does not click.
        invoke.mockClear()
        await reactAct(async () => {
          stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 420, pointerType: 'touch' }))
          stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 210, clientY: 420, detail: 1 }))
        })
        expect(invoke).not.toHaveBeenCalledWith('browserClick', expect.anything(), expect.anything(), expect.anything())
        await reactAct(async () => {
          stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 420, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 210, clientY: 390, pointerType: 'touch' }))
        })
        expect(invoke).toHaveBeenCalledWith('browserScroll', 7, 400, 300, 0, 60)

        // Flicking starts momentum after pointerup; touching down stops momentum without clicking a link.
        invoke.mockClear()
        await reactAct(async () => {
          stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 200, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 210, clientY: 120, pointerType: 'touch' }))
          stage.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 210, clientY: 120, pointerType: 'touch' }))
        })
        await vi.waitFor(() => {
          expect(invoke.mock.calls.filter((c) => c[0] === 'browserScroll').length).toBeGreaterThan(1)
        })
        await reactAct(async () => {
          stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 210, clientY: 170, pointerType: 'touch' }))
          stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 210, clientY: 170, detail: 1 }))
        })
        expect(invoke).not.toHaveBeenCalledWith('browserClick', expect.anything(), expect.anything(), expect.anything())

        // Wheel deltas above 10_000 are clamped before reaching IPC validation.
        invoke.mockClear()
        await reactAct(async () => {
          const wheel = Object.assign(
            new WheelEvent('wheel', { bubbles: true, deltaX: -25_000, deltaY: 25_000 }),
            { clientX: 210, clientY: 170 }
          )
          img.dispatchEvent(wheel)
        })
        expect(invoke).toHaveBeenCalledWith('browserScroll', 7, 400, 300, -10_000, 10_000)

        // Hidden input forwards typed text, Enter keydown, and Android-IME sentinel-deletion Backspace.
        const input = panel.querySelector<HTMLInputElement>('[aria-label="Type into the page"]')!
        await reactAct(async () => {
          input.value = '\u200Bhi'
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }))
          input.value = ''
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await vi.waitFor(() => {
          expect(invoke).toHaveBeenCalledWith('browserType', 7, 'hi')
          expect(invoke).toHaveBeenCalledWith('browserKey', 7, 'Enter')
          expect(invoke).toHaveBeenCalledWith('browserKey', 7, 'Backspace')
        })

        // Switching to Tab 8 hides Tab 7's stale frame and blocks input until Tab 8's frame arrives.
        invoke.mockClear()
        state = { tabs: state.tabs.map((tab) => ({ ...tab, lastActive: tab.id === 8 })) }
        await pushBrowser()
        expect(panel.querySelector('img[alt="Live page"]')).toBeNull()
        expect(panel.textContent).toContain('Connecting to the live page…')
        await reactAct(async () => {
          input.value = '\u200Bx'
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
        expect(invoke).not.toHaveBeenCalledWith('browserType', expect.anything(), expect.anything())

        await reactAct(async () => {
          FakeEventSource.latest!.onmessage?.({ data: JSON.stringify({ tabId: 8, width: 800, height: 600, jpeg: 'BBBB' }) })
        })
        expect(panel.querySelector('img[alt="Live page"]')).not.toBeNull()
      } finally {
        globalThis.EventSource = prevEventSource
      }
    })
  })

  it('shows the buttons that matter: finish or run again when idle, stop when running', () => {
    const idle = header({})
    expect(idle).toContain('✓ Finish<')
    expect(idle).toContain('↻ Run Build again')
    expect(idle).not.toContain('■ Stop')
    const running = header({ status: 'running' })
    expect(running).toContain('■ Stop')
    expect(running).toContain('Working in Build…')
    expect(running).not.toContain('✓ Finish<')
    const waiting = [run({ question: 'Which color?' })]
    expect(header({ status: 'waiting' }, waiting)).toContain('Waiting for your answer below')
    expect(header({ status: 'waiting' }, waiting)).not.toContain('Which color?') // the question sits by the composer
  })

  it('makes Resume primary for a blocked card and suppresses generic run again/finish actions', () => {
    const blocker = {
      check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'abcdef123456',
      exit_code: 7, verification_run_id: 3, output_ref: 'verify-3', evidence: 'connection refused: service is stopped',
      suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 2, notified: true
    }
    const html = render({ status: 'blocked', attention: 'blocked', blocker })
    expect(html).toContain('Environment blocked')
    expect(html).toContain('Docker')
    expect(html).toContain('connection refused: service is stopped')
    expect(html).toContain('Start Docker, then Resume.')
    expect(html).toContain('data-task-blocker="docker"')
    expect(html).toContain('>Resume<')
    expect(html).toContain('Resume reruns preflight')
    expect(html).not.toContain('↻ Run Build again')
    expect(html).not.toContain('✓ Finish<')
  })

  it('does not offer finishing a finished card again', () => {
    const html = renderToStaticMarkup(<TaskDialog task={{ ...base, finished_at: 't', worktree_path: null }} tasks={[base]} columns={[build]} board={board} epics={[]} act={(p) => p} onClose={() => {}} />)
    expect(html).not.toContain('✓ Finish<')
  })

  it('shows its board-local number in the header and edits the branch only before one exists', () => {
    const withBranch = header({})
    expect(withBranch).toContain('#10')
    expect(withBranch).toContain('title="B #10"')
    expect(withBranch).toContain('<code')
    expect(render({})).not.toContain('aria-label="Branch"')

    const noBranch = render({ branch: null })
    expect(noBranch).toContain('aria-label="Branch"')
    expect(noBranch).toContain('Named from the title if empty')
    expect(header({ branch: null })).not.toContain('<code>baton/10-x</code>')
  })

  it('has tabs and no Save button (fields save on blur); a running card opens on Activity', () => {
    const idle = render({})
    for (const t of ['Overview', 'Activity', 'Artifacts', 'Changes']) expect(idle).toContain(`>${t}<`)
    expect(idle).not.toContain('>Save<')
    expect(idle).toMatch(/aria-selected="true"[^>]*>Overview/)
    expect(render({ status: 'running' })).toMatch(/aria-selected="true"[^>]*>Activity/)
  })

  it('shows fan-out runner sessions separately and labels the runner that asks', () => {
    const runs = [
      run({ id: 2, runner_index: 0, runner_label: 'Runner 1 — Claude · opus', question: 'Which color?' }),
      run({ id: 1, runner_index: 1, runner_label: 'Runner 2 — pi · default model', ended_at: 't', ok: 1, summary: 'security ok' })
    ]
    const html = render({ status: 'waiting' }, runs)
    expect(html.match(/data-runner-label/g)).toHaveLength(2)
    expect(html).toContain('Runner 1 — Claude · opus')
    expect(html).toContain('Runner 2 — pi · default model')
    expect(html).toContain('security ok') // each run keeps its own result/transcript
    const foot = footer({ status: 'waiting' }, runs)
    expect(foot).toContain('Runner 1 — Claude · opus asks')
    expect(foot).toContain('Which color?')
  })

  it('puts the question and every message in one composer under the conversation', () => {
    const waiting = footer({ status: 'waiting' }, [run({ question: 'Which color?' })])
    expect(waiting).toContain('The agent asks')
    expect(waiting).toContain('Which color?')
    expect(waiting).toContain('>Answer<')
    const running = footer({ status: 'running' }, [run({})])
    expect(running).toContain('Steer session')
    expect(running).toContain('>Steer<')
    expect(footer({ pr_number: 7 } as Partial<Task>, [run({ ended_at: 't', ok: 1 })])).toContain('Ask a follow-up, request draft comments')
    expect(header({ pr_number: 7 } as Partial<Task>)).toContain('Generate review guide') // also after "Start session"
    expect(header({ pr_number: 7 } as Partial<Task>, [run({ ended_at: 't', ok: 1 })])).toContain('Generate review guide')
    expect(header({})).not.toContain('review guide') // only PR cards
    const never = footer({}) // no session yet: only a new one
    expect(never).toContain('>Start session<')
    expect(never).not.toContain('Continue session')
    expect(never).toContain('Attach file')
  })

  it('renders task attachments in Overview', () => {
    const atts: Attachment[] = [
      { id: 1, task_id: 1, epic_id: null, scope: 'task', name: 'mockup.png', mime_type: 'image/png', size: 2048, created_at: '2026-01-01' },
      { id: 2, task_id: 1, epic_id: null, scope: 'task', name: 'spec.pdf', mime_type: 'application/pdf', size: 4096, created_at: '2026-01-01' }
    ]
    const html = renderToStaticMarkup(
      <TaskDialog task={base} tasks={[base]} columns={[build]} board={board} epics={[]} attachments={atts} act={(p) => p} onClose={() => {}} />
    )
    expect(html).toContain('Attachments (2)')
    expect(html).toContain('mockup.png')
    expect(html).toContain('spec.pdf')
    expect(html).toContain('Attach photo or doc')
  })
})

describe('TaskDialog verification', () => {
  const check: VerificationCheck = {
    id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: {}, required: true, timeoutSeconds: 60
  }
  const board: Board = {
    id: 1, name: 'B', repo_path: '/r', base_branch: 'main',
    verification_required: 1, verification_checks: [check]
  }
  const build: Column = {
    id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0,
    trigger: { harness: 'claude', model: '', permission: 'full', prompt: 'go', onSuccess: null, onFailure: null }, verify: null
  }
  const task: Task = {
    pr_number: null, harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0, number: 10,
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Verified task', description: '',
    branch: 'baton/10-verified', worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [],
    blocked: false, resolved: false, auto_start: 0, merge_base: null, pr_url: null,
    finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  const run = (patch: Partial<VerificationRun> = {}): VerificationRun => ({
    id: 1, board_id: 1, task_id: 10, check_id: 'unit', commit_sha: 'sha-a', cmd: 'npm', args: ['test', '--run'], cwd: '/wt/10/src',
    worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '2026-01-01T00:00:00.000Z',
    ended_at: '2026-01-01T00:00:01.000Z', output_ref: 'verify-1', ...patch
  })
  const snapshot = (patch: Partial<TaskVerification> = {}): TaskVerification => ({
    taskId: 10, boardId: 1, currentSha: 'sha-a', isDirty: false,
    checks: [{ check, run: run(), outcome: 'passed', stale: false, override: null, override_applies: false }],
    override: null, override_applies: false, ...patch
  })
  const override: TaskVerificationOverride = {
    id: 3, task_id: 10, actor: 'Islam', reason: 'Reviewed manually', commit_sha: 'sha-a',
    created_at: '2026-01-01T00:05:00.000Z', invalidated_at: null
  }
  const act = <T,>(p: Promise<T>) => p

  it('shows verification in both the Overview and the Changes/Finish areas', () => {
    const html = renderToStaticMarkup(
      <TaskDialog task={task} tasks={[task]} columns={[build]} board={board} epics={[]} runs={[]} act={act} onClose={() => {}} />
    )
    expect(html.match(/data-verification-panel="10"/g)).toHaveLength(2)
    expect(html).toContain('Verification before finishing')
    expect(html).toContain('Run verification')
  })

  it('blocks finishing for failed, environment-blocked, not-run and stale required checks', () => {
    const cases: [Partial<TaskVerification>, string][] = [
      [{ checks: [{ check, run: run({ outcome: 'failed', exit_code: 1 }), outcome: 'failed', stale: false, override: null, override_applies: false }] }, 'Failed'],
      [{ checks: [{ check, run: run({ outcome: 'environment_blocked', exit_code: null }), outcome: 'environment_blocked', stale: false, override: null, override_applies: false }] }, 'Environment-blocked'],
      [{ checks: [{ check, run: null, outcome: 'not_run', stale: false, override: null, override_applies: false }] }, 'Not run'],
      [{ currentSha: 'sha-b', checks: [{ check, run: run({ commit_sha: 'sha-a' }), outcome: 'passed', stale: true, override: null, override_applies: false }] }, 'Stale']
    ]
    for (const [patch, reason] of cases) {
      const html = renderToStaticMarkup(
        <FinishPanel task={task} board={board} busy={false} act={act} verification={snapshot(patch)} />
      )
      expect(html).toContain('Required verification has not passed')
      expect(html).toContain(reason)
      expect(html).toMatch(/<button class="btn-primary" disabled=""/)
    }
  })

  it('allows a manual finish with current passing checks or a current override, but not with a stale override', () => {
    const passing = renderToStaticMarkup(<FinishPanel task={task} board={board} busy={false} act={act} verification={snapshot()} />)
    expect(passing).toContain('✓ Finish<')
    expect(passing).not.toMatch(/<button class="btn-primary" disabled=""/)
    expect(passing).not.toContain('Required verification has not passed')

    const failed = { check, run: run({ outcome: 'failed', exit_code: 1 }), outcome: 'failed' as const, stale: false, override: { ...override, board_id: 1, check_id: check.id }, override_applies: true }
    const overridden = renderToStaticMarkup(
      <FinishPanel task={task} board={board} busy={false} act={act} verification={snapshot({ checks: [failed], override, override_applies: true })} />
    )
    expect(overridden).not.toMatch(/<button class="btn-primary" disabled=""/)
    expect(overridden).not.toContain('Required verification has not passed')

    const stale = renderToStaticMarkup(
      <FinishPanel task={task} board={board} busy={false} act={act}
        verification={snapshot({ currentSha: 'sha-b', checks: [{ ...failed, stale: true }], override, override_applies: false })} />
    )
    expect(stale).toContain('override is stale')
    expect(stale).toMatch(/<button class="btn-primary" disabled=""/)
  })

  it('leaves finish controls unchanged on a board without an active verification gate', () => {
    const html = renderToStaticMarkup(
      <FinishPanel task={task} board={{ ...board, verification_required: 0 }} busy={false} act={act} verification={null} />
    )
    expect(html).not.toMatch(/<button class="btn-primary" disabled=""/)
    expect(html).not.toContain('Required verification')
  })
})

describe('TaskDialog inline PR comment composer and go-to-file navigation', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 0, verification_checks: [] }
  const column: Column = {
    verify: null,  id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger: null }
  const task: Task = {
    harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0, number: 10,
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Inline PR task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merge_base: null, pr_number: 42, pr_url: 'https://github.com/o/r/pull/42',
    finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  const sampleDiff = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
+const c = 4
 export { a, b }`
  const details: PrDetails = { title: 'PR', body: '', comments: [], reviews: [], inlineComments: [] }

  type InvokeHandler = (channel: string, ...args: unknown[]) => Promise<unknown>
  let mounted: Awaited<ReturnType<typeof mountDom>> | null = null
  let scrollIntoView: ReturnType<typeof vi.fn>

  const installApi = (handler: InvokeHandler) => {
    window.api = { invoke: vi.fn(handler), on: () => () => {} }
  }

  const dialog = (overrides: Partial<Task> = {}) => (
    <TaskDialog
      task={{ ...task, ...overrides }}
      tasks={[task]}
      columns={[column]}
      board={board}
      epics={[]}
      initialDiff={sampleDiff}
      initialDiffLayout="unified"
      act={(p) => p}
      onClose={() => {}}
    />
  )

  const changesTab = (taskOverrides: Partial<Task>) => renderToStaticMarkup(
    <ChangesTab
      task={{ ...task, ...taskOverrides }}
      board={board}
      busy={false}
      act={(p) => p}
      diff={{ status: 'loaded', rawDiff: sampleDiff }}
      layout="unified"
      onLayoutChange={() => {}}
      viewedFiles={new Set()}
      onToggleViewed={() => {}}
      onRetry={() => {}}
    />
  )

  beforeEach(() => {
    scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true
    })
  })

  afterEach(async () => {
    if (mounted) await mounted.unmount()
    mounted = null
    delete (window as { api?: unknown }).api
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('offers the per-line + composer on PR-linked cards only', () => {
    const prHtml = changesTab({})
    expect(prHtml).toContain('aria-label="Add PR comment on src/app.ts line 3"')

    const plainHtml = changesTab({ pr_number: null, pr_url: null })
    expect(plainHtml).not.toContain('aria-label="Add PR comment')
  })

  it('submits an approved inline draft with the selected file, line, side and body, then anchors it inline', async () => {
    let captured: AddPrCommentInput | null = null
    installApi(async (channel, ...args) => {
      if (channel === 'addPrCommentDraft') {
        captured = args[1] as AddPrCommentInput
        return { id: 'draft-new', ...captured }
      }
      if (channel === 'getChanges') return sampleDiff
      if (channel === 'getPrDetails') return details
      return []
    })

    mounted = await mountDom(dialog())
    const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
    await clickDom(tabs.find((t) => t.textContent?.startsWith('Changes'))!)
    await flushDom()

    const addButton = mounted.container.querySelector('[aria-label="Add PR comment on src/app.ts line 3"]')
    expect(addButton).not.toBeNull()
    await clickDom(addButton!)

    const textarea = mounted.container.querySelector('textarea[placeholder="Write an inline PR review comment…"]')
    expect(textarea).not.toBeNull()
    await typeInto(textarea as HTMLTextAreaElement, 'Needs a guard.')

    const submit = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent === 'Add comment')
    expect(submit).toBeDefined()
    await clickDom(submit!)
    await flushDom()

    expect(window.api.invoke).toHaveBeenCalledWith('addPrCommentDraft', task.id, {
      kind: 'inline',
      path: 'src/app.ts',
      line: 3,
      side: 'RIGHT',
      body: 'Needs a guard.',
      status: 'approved'
    })
    expect(captured).toEqual({
      kind: 'inline',
      path: 'src/app.ts',
      line: 3,
      side: 'RIGHT',
      body: 'Needs a guard.',
      status: 'approved'
    })

    // The refreshed card data carries the saved draft; it should render on the line that was composed on.
    const newDraft: PrCommentDraft = {
      id: 'draft-new', kind: 'inline', path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'Needs a guard.', status: 'approved'
    }
    await mounted.rerender(dialog({ pr_comment_drafts: [newDraft] }))
    await flushDom()

    const callout = mounted.container.querySelector('[data-draft-id="draft-new"]')
    expect(callout).not.toBeNull()
    expect(callout!.textContent).toContain('Needs a guard.')
    expect(callout!.closest('[data-diff-anchor="file"]')).toBeNull()
    const anchorRow = callout!.closest('tr')
    expect(anchorRow?.previousElementSibling?.getAttribute('data-diff-new-line')).toBe('3')
  })

  it('goes to file from the Changes drafts panel: expands, scrolls to and highlights the line', async () => {
    installApi(async (channel) => {
      if (channel === 'getChanges') return sampleDiff
      if (channel === 'getPrDetails') return details
      return []
    })
    const existing: PrCommentDraft = {
      id: 'nav-1', kind: 'inline', path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'Look here.', status: 'approved'
    }

    mounted = await mountDom(dialog({ pr_comment_drafts: [existing] }))
    const { container } = mounted

    // Drafts panel lives in the Changes tab, not Overview.
    const panels = [...container.querySelectorAll('[role="tabpanel"]')]
    const overviewPanel = panels[0]
    const changesPanel = panels[panels.length - 1]
    expect(overviewPanel.querySelector('[data-pr-comment-drafts-panel]')).toBeNull()
    expect(changesPanel.querySelector('[data-pr-comment-drafts-panel]')).not.toBeNull()

    const panelButton = changesPanel.querySelector('[data-pr-comment-drafts-panel] [data-go-to-file]')
    expect(panelButton).not.toBeNull()

    // Collapse the card first so navigation has to expand it again.
    await clickDom(container.querySelector('[aria-label="Collapse src/app.ts"]')!)
    expect(container.querySelector('[aria-label="Expand src/app.ts"]')).not.toBeNull()

    await clickDom(panelButton!)
    await flushDom()
    await flushDom()

    const changes = [...container.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.startsWith('Changes'))
    expect(changes?.getAttribute('aria-selected')).toBe('true')

    const card = container.querySelector('#diff-file-src_app_ts')
    expect(card?.querySelector('[aria-label="Expand src/app.ts"]')).toBeNull() // expanded
    const target = card?.querySelector('[data-diff-new-line="3"]')
    expect(target?.getAttribute('data-nav-highlight')).toBe('true')
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('places the Review Guide banner and PR Comment Drafts / Finalize review section in Changes, not Overview', async () => {
    const guideArtifact: Artifact = {
      id: 1,
      task_id: task.id,
      run_id: 2,
      column_id: column.id,
      name: 'review-guide.json',
      content: JSON.stringify({
        summary: 'Guided review.',
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            description: 'Check it',
            files: ['src/app.ts'],
            hunks: [{ file: 'src/app.ts', startLine: 1, endLine: 4 }],
            comments: []
          }
        ]
      }),
      updated_at: '2026-12-03 12:00:00'
    }
    installApi(async (channel) => (channel === 'listArtifacts' ? [guideArtifact] : []))

    mounted = await mountDom(
      <TaskDialog
        task={task}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        artifacts={[guideArtifact]}
        initialDiff={sampleDiff}
        initialDiffLayout="unified"
        act={(p) => p}
        onOpenReviewGuide={() => {}}
        onClose={() => {}}
      />
    )
    const panels = [...mounted.container.querySelectorAll('[role="tabpanel"]')]
    const overviewPanel = panels[0]
    const changesPanel = panels[panels.length - 1]

    expect(overviewPanel.textContent).not.toContain('Finalize review')
    expect(overviewPanel.textContent).not.toContain('Open Review Guide')
    expect(changesPanel.textContent).toContain('Finalize review')
    expect(changesPanel.textContent).toContain('Open Review Guide')
  })

  it('generates a review guide from the Changes tab and switches to an Open Review Guide button', async () => {
    const generatedArtifact: Artifact = {
      id: 2,
      task_id: task.id,
      run_id: 3,
      column_id: column.id,
      name: 'review-guide.json',
      content: JSON.stringify({
        summary: 'Generated walkthrough.',
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            description: 'Check it',
            files: ['src/app.ts'],
            hunks: [{ file: 'src/app.ts', startLine: 1, endLine: 4 }],
            comments: []
          }
        ]
      }),
      updated_at: '2026-12-03 12:10:00'
    }
    let artifactsState: Artifact[] = []
    installApi(async (channel) => {
      if (channel === 'startReviewGuide') {
        artifactsState = [generatedArtifact]
        return { taskId: task.id, artifactName: generatedArtifact.name }
      }
      if (channel === 'listArtifacts') return artifactsState
      if (channel === 'getChanges') return sampleDiff
      if (channel === 'getPrDetails') return details
      return []
    })

    const onOpenReviewGuide = vi.fn()
    const harnesses = [
      { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', added: false, loggedIn: true, authDetail: '', models: [] }
    ]

    mounted = await mountDom(
      <TaskDialog
        task={task}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        harnesses={harnesses}
        initialDiff={sampleDiff}
        initialDiffLayout="unified"
        act={(p) => p}
        onOpenReviewGuide={onOpenReviewGuide}
        onClose={() => {}}
      />
    )
    const { container } = mounted
    const changesTabBtn = [...container.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.startsWith('Changes'))!
    await clickDom(changesTabBtn)
    await flushDom()

    const generateBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Generate review guide')
    expect(generateBtn).toBeDefined()
    await clickDom(generateBtn!)
    await flushDom()
    await flushDom()

    expect(window.api.invoke).toHaveBeenCalledWith('startReviewGuide', board.id, task.pr_number, { harness: 'claude', model: '', effort: '' })

    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Open Review Guide')
    expect(openBtn).toBeDefined()
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Regenerate')).toBe(true)

    await clickDom(openBtn!)
    expect(onOpenReviewGuide).toHaveBeenCalledWith('review-guide.json')
  })
})

describe('card agent effort', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 0, verification_checks: [] }
  const harnesses: HarnessInfo[] = [
    { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', added: false, loggedIn: true, authDetail: '',
      models: ['opus', 'haiku'], efforts: ['low', 'medium', 'high'], modelEfforts: { opus: ['low', 'max'] },
      temperature: { min: 0, max: 2 }, noTemperatureModels: ['haiku'] },
    { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1', added: false, loggedIn: true, authDetail: '', models: [], efforts: ['low', 'high'] },
    { id: 'antigravity', name: 'Antigravity', bin: 'agy', path: null, version: null, added: false, loggedIn: false, authDetail: '', models: [],
      efforts: [], effortNote: 'Antigravity has no effort flag.' }
  ]
  const build = (trigger: Column['trigger']): Column => ({ id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger, verify: null })
  const columnAgent = { harness: 'claude', model: 'opus', effort: 'high', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null }
  const card: Task = {
    pr_number: null, harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0,
    id: 10, board_id: 1, number: 10, epic_id: null, column_id: 2, position: 0, title: 'Effort task', description: 'd', branch: 'baton/10-x',
    worktree_path: null, status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merge_base: null, pr_url: null, finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  const run = (o: Partial<Run>): Run => ({ id: 1, task_id: 10, column_id: 2, harness: 'claude', model: '', started_at: 't', ended_at: null, ok: null, summary: null, session_id: null, question: null, fanout_group_id: null, runner_index: null, runner_label: null, ...o } as Run)
  const cardProps = (task: Partial<Task>, column: Column) => ({
    task: { ...card, ...task }, tasks: [card], columns: [column], board, epics: [], harnesses, act: <T,>(p: Promise<T>) => p, onClose: () => {}
  })
  const html = (task: Partial<Task>, column = build(columnAgent), runs: Run[] = []) =>
    renderToStaticMarkup(<TaskDialog {...cardProps(task, column)} runs={runs} />)

  it('labels the default by who supplies it: the column, or the card\'s own agent', () => {
    expect(html({})).toContain('>Column default</option>')
    expect(html({ harness: 'claude' })).toContain('>Column default</option>') // the column's own agent: its effort carries over
    expect(html({ harness: 'codex' })).toContain('>Harness default</option>')
  })

  it('shows the column\'s effort in the Column default agent text', () => {
    expect(html({})).toContain('Column default (Claude Code · opus · high effort)')
  })

  it('narrows the levels to the column\'s model when the card uses the column\'s agent', () => {
    const page = html({ harness: 'claude', model: null })
    expect(page).toContain('<option value="max">max</option>')
    expect(page).not.toContain('<option value="medium">medium</option>')
  })

  it('explains why a card with no agent of its own, in a column without one, has no effort', () => {
    expect(html({}, build(null))).toContain('Choose an agent to set the effort.')
  })

  it('shows the harness reason for an agent without effort levels', () => {
    expect(html({ harness: 'antigravity' })).toContain('Antigravity has no effort flag.')
  })

  it('shows the effort used in the run details, and only the model when there is none', () => {
    expect(html({ status: 'running' }, build(columnAgent), [run({ model: 'opus', effort: 'high' })])).toContain('Claude Code · opus · high effort')
    expect(html({ status: 'running' }, build(columnAgent), [run({ model: 'opus' })])).toContain('Claude Code · opus</span>')
  })

  it('shows the temperature used in the run details, including 0, and nothing for the default', () => {
    expect(html({ status: 'running' }, build(columnAgent), [run({ model: 'opus', temperature: 0 })])).toContain('temp 0.0')
    expect(html({ status: 'running' }, build(columnAgent), [run({ model: 'opus', temperature: null })])).not.toContain('· temp ')
  })

  it('shows the temperature the card inherits, including 0', () => {
    expect(html({}, build({ ...columnAgent, temperature: 0 }))).toContain('Inherit (0.0)')
  })

  it('shows the temperature control without a value when the column sets none', () => {
    const page = html({})
    expect(page).toContain('data-temperature')
    expect(page).not.toContain('Inherit (')
  })

  it('hides the temperature control when the card picks a model that takes none', () => {
    expect(html({ model: 'haiku' })).not.toContain('data-temperature')
  })

  it('hides the temperature control for an agent without temperature support', () => {
    expect(html({ harness: 'codex' })).not.toContain('data-temperature')
  })

  describe('saving on the card', () => {
    let mounted: MountedDom | null = null
    let invoke: ReturnType<typeof vi.fn>
    beforeEach(() => {
      invoke = vi.fn(async () => [])
      window.api = { invoke, on: () => () => {} } as unknown as typeof window.api
    })
    afterEach(async () => {
      await mounted?.unmount()
      mounted = null
    })
    const mountCard = async (task: Partial<Task>, column = build(columnAgent)) => {
      mounted = await mountDom(<TaskDialog {...cardProps(task, column)} />)
      return mounted.container
    }
    const labelled = (c: HTMLElement, text: string) => [...c.querySelectorAll('label')].find((l) => l.querySelector('span')?.textContent === text)!
    const effortSelect = (c: HTMLElement) => c.querySelector<HTMLSelectElement>(`select[id="${labelled(c, 'Effort').htmlFor}"]`)!
    const agentSelect = (c: HTMLElement) => labelled(c, 'Agent').querySelector('select')!
    const modelInput = (c: HTMLElement) => c.querySelector<HTMLInputElement>('input[list^="task-models-"]')!
    const choose = async (select: HTMLSelectElement, value: string) => {
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await flushDom()
    }
    const temperatureButton = (c: HTMLElement, text: string) =>
      [...c.querySelectorAll('[data-temperature] button')].find((b) => b.textContent === text)!

    it('saves a chosen level at once', async () => {
      const c = await mountCard({ harness: 'codex', model: null, effort: null })
      await choose(effortSelect(c)!, 'high')
      expect(invoke).toHaveBeenCalledWith('updateTask', 10, { effort: 'high' })
    })

    it('saves null when the default is chosen', async () => {
      const c = await mountCard({ harness: 'codex', effort: 'low' })
      await choose(effortSelect(c)!, '')
      expect(invoke).toHaveBeenCalledWith('updateTask', 10, { effort: null })
    })

    it('clears the effort with the agent, and keeps the model cleared too', async () => {
      const c = await mountCard({ harness: 'claude', model: 'haiku', effort: 'low' })
      await choose(agentSelect(c), 'codex')
      expect(invoke).toHaveBeenCalledWith('updateTask', 10, { harness: 'codex', model: null, effort: null, temperature: null })
    })

    it('keeps the effort when only the model changes', async () => {
      const c = await mountCard({ harness: 'claude', model: 'opus', effort: 'max' })
      await typeInto(modelInput(c), 'haiku')
      modelInput(c).dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await flushDom()
      expect(invoke).toHaveBeenCalledWith('updateTask', 10, { model: 'haiku' })
      expect(invoke.mock.calls.some((args) => args[0] === 'updateTask' && !!args[2] && 'effort' in (args[2] as object))).toBe(false)
    })

    it('disables the dropdown in a card with no agent, unless a level is already saved', async () => {
      const bare = build(null)
      const c = await mountCard({ harness: null, model: null, effort: null }, bare)
      expect(effortSelect(c).disabled).toBe(true)
      await mounted!.unmount()
      mounted = null
      const saved = await mountCard({ harness: null, model: null, effort: 'high' }, bare)
      expect(effortSelect(saved).disabled).toBe(false)
    })

    it('saves a temperature of 0', async () => {
      const c = await mountCard({})
      await clickDom(temperatureButton(c, '0.0 Deterministic'))
      expect(invoke).toHaveBeenCalledWith('updateTask', 10, { temperature: 0 })
    })

    it('clears the temperature with Inherit', async () => {
      const c = await mountCard({ temperature: 0.3 })
      await clickDom(temperatureButton(c, 'Inherit'))
      expect(invoke).toHaveBeenCalledWith('updateTask', 10, { temperature: null })
    })
  })
})

describe('review guide effort', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 0, verification_checks: [] }
  const harnesses: HarnessInfo[] = [
    { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', added: false, loggedIn: true, authDetail: '', models: ['opus'], efforts: ['low', 'high'] },
    { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1', added: false, loggedIn: true, authDetail: '', models: [], efforts: ['low', 'high'] },
  ]
  const column = (trigger: Column['trigger']): Column => ({ id: 2, board_id: 1, name: 'Review', position: 1, is_done: 0, finish_on_enter: 0, trigger, verify: null })
  const columnAgent = { harness: 'claude', model: 'opus', effort: 'high', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null }
  const prCard: Task = {
    harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0,
    id: 10, board_id: 1, number: 10, epic_id: null, column_id: 2, position: 0, title: 'PR card', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merge_base: null, pr_url: null, finished_at: null, finish_error: null, archived_at: null, attention: null,
    pr_number: 42,
  }

  let mounted: MountedDom | null = null
  let invoke: ReturnType<typeof vi.fn>
  afterEach(async () => {
    await mounted?.unmount()
    mounted = null
  })

  /** Mount a PR card whose column runs `trigger`; `task` overrides the card's own agent. */
  const mountCard = async (task: Partial<Task>, trigger: Column['trigger'] = columnAgent) => {
    invoke = vi.fn(async (channel: string) => {
      if (channel === 'getPrDetails') return { title: 'PR', body: '', comments: [], reviews: [], inlineComments: [] }
      if (channel === 'startReviewGuide') return { taskId: 10, artifactName: 'review-guide.json' }
      if (channel === 'getChanges') return ''
      return []
    })
    window.api = { invoke, on: () => () => {} } as unknown as typeof window.api
    mounted = await mountDom(
      <TaskDialog task={{ ...prCard, ...task }} tasks={[prCard]} columns={[column(trigger)]} board={board} epics={[]} harnesses={harnesses}
        act={(p) => p} onClose={() => {}} />
    )
    await flushDom()
    return mounted.container
  }

  /** Press the guide button at the given starting point: the card header, or the Changes tab. */
  const generateFrom = async (c: HTMLElement, where: 'header' | 'changes') => {
    if (where === 'changes') {
      await clickDom([...c.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.startsWith('Changes'))!)
      await flushDom()
    }
    const label = where === 'header' ? '🧭 Generate review guide' : 'Generate review guide'
    await clickDom([...c.querySelectorAll('button')].find((b) => b.textContent === label)!)
    await flushDom()
    await flushDom()
  }
  const sentGuideArgs = () => invoke.mock.calls.find((call) => call[0] === 'startReviewGuide')?.[3]

  it.each(['header', 'changes'] as const)('%s: sends the card\'s own effort over the column\'s', async (where) => {
    const c = await mountCard({ harness: 'claude', model: 'opus', effort: 'low' })
    await generateFrom(c, where)
    expect(sentGuideArgs()).toEqual({ harness: 'claude', model: 'opus', effort: 'low' })
  })

  it.each(['header', 'changes'] as const)('%s: inherits the column\'s effort on the same harness', async (where) => {
    const c = await mountCard({ harness: null, model: null, effort: null })
    await generateFrom(c, where)
    expect(sentGuideArgs()).toMatchObject({ harness: 'claude', effort: 'high' })
  })

  it.each(['header', 'changes'] as const)('%s: sends no effort when the card uses another harness', async (where) => {
    const c = await mountCard({ harness: 'codex', model: null, effort: null })
    await generateFrom(c, where)
    expect(sentGuideArgs()).toMatchObject({ harness: 'codex', effort: '' })
  })
})


describe('normalizeBrowserUrl', () => {
  it.each([
    ['  localhost:3000/path  ', 'http://localhost:3000/path'],
    ['preview.localhost:4200', 'http://preview.localhost:4200'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['[::1]:8080', 'http://[::1]:8080'],
    ['example.com:8080/a', 'https://example.com:8080/a'],
    ['https://example.com', 'https://example.com'],
    ['about:blank', 'about:blank'],
    ['javascript:void(0)', 'javascript:void(0)']
  ])('normalises %s', (address, expected) => {
    expect(normalizeBrowserUrl(address)).toBe(expected)
  })
})
