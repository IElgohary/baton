import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PrDetails } from '../../../shared/review/types'
import type { PrDetailsState } from './changes'
import { PrDetailsSections } from './PrDetailsSections'

describe('PR details above the Changes diff', () => {
  const prDetails: PrDetails = {
    title: 'Forgot PIN flow',
    body: 'Adds **forgot PIN** flow with OTP reset.',
    comments: [
      { id: 'c1', author: 'octocat', body: 'Looks **good** to me.' },
      { id: 'c2', author: 'hubot', body: '' }
    ],
    reviews: [
      { id: 'r1', author: 'reviewer', state: 'APPROVED', body: 'Ship it.' },
      { id: 'r2', author: 'critic', state: 'CHANGES_REQUESTED', body: '' }
    ],
    inlineComments: []
  }

  const renderPr = (state: PrDetailsState) => renderToStaticMarkup(<PrDetailsSections state={state} />)

  it('renders collapsible Description and Conversation with Markdown, authors, and review states', () => {
    const html = renderPr({ status: 'loaded', details: prDetails })
    expect(html).toContain('>Description</summary>')
    expect(html).toContain('>Conversation</summary>')
    expect(html).toContain('<strong>forgot PIN</strong>')
    expect(html).toContain('@octocat')
    expect(html).toContain('Looks <strong>good</strong> to me.')
    expect(html).toContain('@hubot')
    expect(html).toContain('No comment text.')
    expect(html).toContain('@reviewer')
    expect(html).toContain('APPROVED')
    expect(html).toContain('@critic')
    expect(html).toContain('CHANGES_REQUESTED')
    expect(html).toContain('No review text.')
    expect(html.indexOf('@octocat')).toBeLessThan(html.indexOf('@reviewer')) // comments, then reviews
  })

  it('keeps both section shells with explicit loading and error states', () => {
    const loading = renderPr({ status: 'loading' })
    expect(loading).toContain('>Description</summary>')
    expect(loading).toContain('Loading PR description…')
    expect(loading).toContain('>Conversation</summary>')
    expect(loading).toContain('Loading conversation…')

    const error = renderPr({ status: 'error', message: 'HTTP 502: Bad Gateway' })
    expect(error).toContain('>Description</summary>')
    expect(error).toContain('>Conversation</summary>')
    expect(error.match(/HTTP 502: Bad Gateway/g)).toHaveLength(2)
  })

  it('shows explicit empty states when the PR has no description or conversation', () => {
    const html = renderPr({ status: 'loaded', details: { ...prDetails, body: '', comments: [], reviews: [] } })
    expect(html).toContain('No description provided.')
    expect(html).toContain('No comments or reviews yet.')
  })
})
