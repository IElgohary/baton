import { expect, test } from 'vitest'
import { fetchOpenRouterGeneration, fetchProviderBilling } from './providerBilling'

const start = '2026-01-01T00:00:00.000Z', end = '2026-01-02T00:00:00.000Z'
test('retrieves complete OpenAI organization cost pages', async () => {
  const seen: string[] = []
  const fetcher: typeof fetch = async (url, init) => {
    expect(init?.redirect).toBe('error')
    seen.push(String(url))
    return Response.json(seen.length === 1
      ? { data: [{ results: [{ amount: { value: 1.25, currency: 'usd' } }] }], has_more: true, next_page: 'next' }
      : { data: [{ results: [{ amount: { value: 0.5, currency: 'usd' } }] }], has_more: false })
  }
  expect((await fetchProviderBilling('openai', 'secret', start, end, fetcher)).amounts).toEqual([{ currency: 'USD', amount: 1.75 }])
  expect(seen[1]).toContain('page=next')
})

test('converts Anthropic cents and rejects incomplete or invalid responses', async () => {
  const fetcher: typeof fetch = async () => Response.json({ data: [{ cost: { amount: '125.500000', currency: 'USD' } }], has_more: false, data_refreshed_at: end })
  expect(await fetchProviderBilling('anthropic', 'secret', start, end, fetcher)).toMatchObject({ amounts: [{ currency: 'USD', amount: 1.255 }], dataRefreshedAt: end })
  await expect(fetchProviderBilling('anthropic', 'secret', start, end, async () => Response.json({ data: [], has_more: true }))).rejects.toThrow(/pagination/)
})

test('accepts an OpenRouter amount only for the exact generation', async () => {
  expect(await fetchOpenRouterGeneration('secret', 'gen-123', async () => Response.json({ data: { id: 'gen-123', total_cost: 0 } }))).toEqual({ amount: 0, currency: 'USD' })
  await expect(fetchOpenRouterGeneration('secret', 'gen-123', async () => Response.json({ data: { id: 'gen-other', total_cost: 2 } }))).rejects.toThrow(/invalid generation/)
})
