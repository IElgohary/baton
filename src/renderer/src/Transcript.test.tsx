import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Transcript } from './Transcript'

it('shows tool paths inside the worktree as relative paths', () => {
  const html = renderToStaticMarkup(<Transcript live={false} cwd="/wt/10"
    events={[{ kind: 'tool', id: 'a', name: 'Read', input: { file_path: '/wt/10/src/app.ts' }, done: true }]} />)
  expect(html).toContain('<b>Read</b> <span class="text-neutral-500">src/app.ts</span>') // the one-line preview
  expect(html).toContain('/wt/10/src/app.ts') // the expanded input stays exact
})
