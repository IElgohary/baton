import { expect, test } from 'vitest'
import { fetchOpenRouterGeneration, fetchProviderBilling } from './providerBilling'

const noFiles = { exists: () => false, read: () => { throw new Error('missing') } }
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

test('local detection returns only availability and refresh uses injected credentials only', async () => {
  const { createProviderBillingService } = await import('./providerBilling')
  const db = { listUsageObservations: () => [], saveVerifiedOpenRouterCharge: () => false } as never
  const calls: string[] = []
  const fetcher: typeof fetch = async (url) => {
    calls.push(String(url))
    return Response.json({ data: [], has_more: false, data_refreshed_at: null })
  }
  const service = createProviderBillingService(db, () => ({ OPENAI_ADMIN_KEY: 'openai-secret', ANTHROPIC_ADMIN_KEY: 'anthropic-secret' }), fetcher, noFiles)
  expect(service.status()).toEqual({ openai: true, anthropic: true, openrouter: false, piCredentialsFile: false })
  expect(calls).toHaveLength(0)
  const report = await service.refresh()
  expect(calls).toHaveLength(2)
  expect(report.accounts.every((a) => a.error === null)).toBe(true)
  expect(JSON.stringify(report)).not.toContain('secret')
})

test('OpenRouter refresh verifies only exact, collected, unverified native generation IDs', async () => {
  const { createProviderBillingService } = await import('./providerBilling')
  const saved: unknown[] = []
  const eligible = { id: 7, model: { provider: 'openrouter' }, semantics: 'incremental', billingBasis: 'metered', collection: { coverage: 'collected' }, identity: { eventId: 'pi:gen-123' }, verifiedCharge: null }
  const subscription = { ...eligible, id: 8, billingBasis: 'subscription', identity: { eventId: 'pi:gen-456' } }
  const db = { listUsageObservations: () => [eligible, subscription], saveVerifiedOpenRouterCharge: (...args: unknown[]) => { saved.push(args); return true } } as never
  let calls = 0
  const fetcher: typeof fetch = async (input) => {
    calls++
    expect(String(input)).toContain('id=gen-123')
    return Response.json({ data: { id: 'gen-123', total_cost: 0.02 } })
  }
  const service = createProviderBillingService(db, () => ({ OPENROUTER_API_KEY: 'local-secret' }), fetcher, noFiles)
  expect(service.status()).toEqual({ openai: false, anthropic: false, openrouter: true, piCredentialsFile: false })
  expect(calls).toBe(0)
  const refreshed = await service.refresh()
  expect(calls).toBe(1)
  expect(refreshed.openrouter).toEqual({ verified: 1, failed: 0, remaining: 0, error: null })
  expect(saved).toEqual([[7, 'gen-123', 0.02]])
})

test('pi credentials are not read on startup and only a literal OpenRouter key is used on refresh', async () => {
  const { createProviderBillingService } = await import('./providerBilling')
  let reads = 0, fetches = 0
  const eligible = { id: 7, model: { provider: 'openrouter' }, semantics: 'incremental', billingBasis: 'metered', collection: { coverage: 'collected' }, identity: { eventId: 'pi:gen-123' }, verifiedCharge: null }
  const db = { listUsageObservations: () => [eligible], saveVerifiedOpenRouterCharge: () => true } as never
  const files = { exists: () => true, read: () => { reads++; return JSON.stringify({ openrouter: { type: 'api_key', key: 'synthetic-test-key' } }) } }
  const fetcher: typeof fetch = async (_input, init) => { fetches++; expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer synthetic-test-key'); return Response.json({ data: { id: 'gen-123', total_cost: 0.02 } }) }
  const service = createProviderBillingService(db, () => ({ PI_CODING_AGENT_DIR: '/fake' }), fetcher, files)
  expect(service.status().piCredentialsFile).toBe(true)
  expect(reads).toBe(0)
  expect(fetches).toBe(0)
  expect((await service.refresh()).openrouter.verified).toBe(1)
  expect(reads).toBe(1)
  expect(fetches).toBe(1)
})
