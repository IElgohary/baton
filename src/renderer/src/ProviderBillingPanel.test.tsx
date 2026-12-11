import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { ProviderBillingPanel } from './ProviderBillingPanel'

test('billing UI explains the scope and requires an explicit refresh', () => {
  const html = renderToStaticMarkup(createElement(ProviderBillingPanel, { onRefreshed: () => {} }))
  expect(html).toContain('Actual provider billing')
  expect(html).toContain('Refresh actual costs')
  expect(html).toContain('whole organization')
  expect(html).toContain('Google billing is not available')
  expect(html).toContain('only when you refresh')
})
