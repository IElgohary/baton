// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Board } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { PrSummary } from '../../../shared/review/types'
import { PrsView } from './PrsView'
import { clickDom, flushDom, mountDom, type MountedDom, typeInto } from '../ui/testDom'

const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 0, verification_checks: [] }
const pr: PrSummary = {
  number: 42, title: 'Add search', author: 'octocat', headRefName: 'feat/search', headRepositoryOwner: 'octocat',
  isCrossRepository: false, state: 'OPEN', checks: 'passing', reviewDecision: null, updatedAt: '2026-12-01T00:00:00Z',
  url: 'https://example.test/pr/42',
}
const harnesses: HarnessInfo[] = [
  { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '', added: false,
    models: ['opus', 'haiku'], efforts: ['low', 'high'], modelEfforts: { opus: ['low', 'max'] } },
  { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1', loggedIn: true, authDetail: '', added: false,
    models: [], efforts: ['minimal', 'low'] },
]

let mounted: MountedDom | null = null
afterEach(async () => {
  await mounted?.unmount()
  mounted = null
  vi.restoreAllMocks()
})

async function mountPrs() {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'listPrs') return [pr]
    if (channel === 'openPrSession') return { task: { id: 5 } }
    if (channel === 'startReviewGuide') return { taskId: 6, artifactName: 'review-guide.json' }
    return undefined
  })
  window.api = { invoke, on: () => () => {} }
  mounted = await mountDom(<PrsView board={board} harnesses={harnesses} onOpenTask={() => {}} />)
  await flushDom()
  return { c: mounted.container, invoke }
}

const effortSelect = (c: HTMLElement) => {
  const label = [...c.querySelectorAll('label')].find((l) => l.querySelector('span')?.textContent === 'Effort')!
  return c.querySelector<HTMLSelectElement>(`select[id="${label.htmlFor}"]`)!
}
const agentSelect = (c: HTMLElement) => c.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!
const modelInput = (c: HTMLElement) => c.querySelector<HTMLInputElement>('input[aria-label="Model"]')!
const button = (c: HTMLElement, text: string) => [...c.querySelectorAll('button')].find((b) => b.textContent === text)!

/** Type a model and leave the field, which is when the bar commits it. */
async function commitModel(input: HTMLInputElement, value: string) {
  await typeInto(input, value)
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await flushDom()
}
async function choose(select: HTMLSelectElement, value: string) {
  await clickDom(select)
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await flushDom()
}

describe('PrsView effort', () => {
  it('shows a labelled Effort dropdown in the bar, defaulting to the harness default', async () => {
    const { c } = await mountPrs()
    expect(effortSelect(c).value).toBe('')
    expect([...effortSelect(c).options].map((o) => o.textContent)).toEqual(['Harness default', 'low', 'high'])
  })

  it('sends the chosen level with Start session, and none by default', async () => {
    const { c, invoke } = await mountPrs()
    await clickDom(button(c, 'Start session'))
    expect(invoke).toHaveBeenLastCalledWith('openPrSession', 1, 42, 'claude', '', '')
    await choose(effortSelect(c), 'low')
    await clickDom(button(c, 'Start session'))
    expect(invoke).toHaveBeenLastCalledWith('openPrSession', 1, 42, 'claude', '', 'low')
  })

  it('sends the chosen level with Generate review guide', async () => {
    const { c, invoke } = await mountPrs()
    await choose(effortSelect(c), 'high')
    await clickDom(button(c, 'Generate review guide'))
    expect(invoke).toHaveBeenLastCalledWith('startReviewGuide', 1, 42, { harness: 'claude', model: '', effort: 'high' })
  })

  it('keeps the level when a new model is committed', async () => {
    const { c, invoke } = await mountPrs()
    await choose(effortSelect(c), 'low')
    await commitModel(modelInput(c), 'haiku')
    expect(effortSelect(c).value).toBe('low')
    await clickDom(button(c, 'Start session'))
    expect(invoke).toHaveBeenLastCalledWith('openPrSession', 1, 42, 'claude', 'haiku', 'low')
  })

  it('resets the level when the agent changes', async () => {
    const { c, invoke } = await mountPrs()
    await choose(effortSelect(c), 'low')
    await choose(agentSelect(c), 'codex')
    expect(effortSelect(c).value).toBe('')
    await clickDom(button(c, 'Start session'))
    expect(invoke).toHaveBeenLastCalledWith('openPrSession', 1, 42, 'codex', '', '')
  })
})
