import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Transcript } from './Transcript'

it('shows tool paths inside the worktree as relative paths', () => {
  const html = renderToStaticMarkup(<Transcript live={false} cwd="/wt/10"
    events={[{ kind: 'tool', id: 'a', name: 'Read', input: { file_path: '/wt/10/src/app.ts' }, done: true }]} />)
  expect(html).toContain('<b>Read</b> <span class="text-neutral-500">src/app.ts</span>') // the one-line preview
  expect(html).toContain('/wt/10/src/app.ts') // the expanded input stays exact
})

it('renders attached files inside user turn blocks', () => {
  const html = renderToStaticMarkup(<Transcript live={false} events={[{
    kind: 'user',
    text: 'Check these',
    attachments: [
      { id: 1, task_id: 1, epic_id: null, scope: 'message', name: 'bug.png', mime_type: 'image/png', size: 1024, created_at: '2026-01-01' },
      { id: 2, task_id: 1, epic_id: null, scope: 'message', name: 'logs.txt', mime_type: 'text/plain', size: 2048, created_at: '2026-01-01' }
    ]
  }]} />)
  expect(html).toContain('📎 2')
  expect(html).toContain('bug.png')
  expect(html).toContain('logs.txt')
})
