// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import type { Artifact } from '../../../shared/execution/types'
import { ArtifactView } from './ArtifactView'

describe('ArtifactView local file links', () => {
  it('passes a linked local file to openFile on click', async () => {
    const { createRoot } = await import('react-dom/client')
    const { act } = await import('react')
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const opened: string[] = []
    const artifact: Artifact = { id: 3, task_id: 10, run_id: 1, column_id: 2, name: 'findings.md', updated_at: '2026-12-14 10:00:00',
      content: 'Videos: [review page](/repo/storage/verification/runs/b/1/index.html)' }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(<ArtifactView artifact={artifact} openFile={(p) => opened.push(p)} />) })
    const link = [...host.querySelectorAll('a')].find((a) => a.textContent === 'review page')!
    expect(link.getAttribute('href')).toBe('file:///repo/storage/verification/runs/b/1/index.html')
    await act(async () => { link.click() })
    expect(opened).toEqual(['/repo/storage/verification/runs/b/1/index.html'])
    await act(async () => { root.unmount() })
    host.remove()
  })
})
