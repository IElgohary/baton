/** Read-only provider billing endpoints. The caller supplies credentials; no keys are stored or returned. */
export type BillingProvider = 'openai' | 'anthropic'
export interface ProviderBillingReport {
  provider: BillingProvider
  start: string
  end: string
  /** Provider-wide cost, not attributed to Baton sessions. */
  amounts: Array<{ currency: string; amount: number }>
  dataRefreshedAt: string | null
}

const number = (v: unknown): number | null => {
  if (typeof v !== 'number' && (typeof v !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v))) return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Fetch a complete account report; reject incomplete pagination rather than presenting a partial total. */
export async function fetchProviderBilling(provider: BillingProvider, key: string, start: string, end: string, fetcher: typeof fetch = fetch): Promise<ProviderBillingReport> {
  const from = Date.parse(start), until = Date.parse(end)
  if (!Number.isFinite(from) || !Number.isFinite(until) || until <= from || until - from > 31 * 86_400_000) throw new Error('Select a valid period of at most 31 days')
  if (!key.trim()) throw new Error('Provider billing credential is not configured')
  const url = new URL(provider === 'openai' ? 'https://api.openai.com/v1/organization/costs' : 'https://api.anthropic.com/v1/organizations/analytics/cost')
  if (provider === 'openai') {
    url.searchParams.set('start_time', String(Math.floor(from / 1000)))
    url.searchParams.set('end_time', String(Math.floor(until / 1000)))
    url.searchParams.set('limit', '31')
  } else {
    url.searchParams.set('starting_at', new Date(from).toISOString())
    url.searchParams.set('ending_at', new Date(until).toISOString())
    url.searchParams.set('limit', '1000')
  }
  const headers: Record<string, string> = provider === 'openai'
    ? { Authorization: `Bearer ${key}`, Accept: 'application/json' }
    : { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'analytics-usage-cost-2026-08-24', Accept: 'application/json' }
  const totals = new Map<string, number>()
  const cursors = new Set<string>()
  let refreshed: string | null = null
  for (let page = 0; page < 100; page++) {
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(15_000), redirect: 'error' })
    if (!response.ok) throw new Error(`${provider} billing returned HTTP ${response.status}`)
    const body: any = await response.json()
    if (!body || !Array.isArray(body.data) || typeof body.has_more !== 'boolean') throw new Error(`${provider} billing returned an invalid response`)
    if (provider === 'anthropic') {
      if (typeof body.data_refreshed_at === 'string') refreshed = body.data_refreshed_at
      for (const row of body.data) {
        const amount = number(row?.cost?.amount)
        const currency = typeof row?.cost?.currency === 'string' ? row.cost.currency.toUpperCase() : ''
        if (amount === null || !/^[A-Z]{3}$/.test(currency)) throw new Error('Anthropic billing returned an invalid amount')
        totals.set(currency, (totals.get(currency) ?? 0) + amount / 100)
      }
    } else {
      for (const bucket of body.data) {
        if (!Array.isArray(bucket?.results)) throw new Error('OpenAI billing returned an invalid bucket')
        for (const row of bucket.results) {
          const amount = number(row?.amount?.value)
          const currency = typeof row?.amount?.currency === 'string' ? row.amount.currency.toUpperCase() : ''
          if (amount === null || !/^[A-Z]{3}$/.test(currency)) throw new Error('OpenAI billing returned an invalid amount')
          totals.set(currency, (totals.get(currency) ?? 0) + amount)
        }
      }
    }
    if (!body.has_more) return { provider, start: new Date(from).toISOString(), end: new Date(until).toISOString(), amounts: [...totals].map(([currency, amount]) => ({ currency, amount })), dataRefreshedAt: refreshed }
    if (typeof body.next_page !== 'string' || !body.next_page || cursors.has(body.next_page)) throw new Error(`${provider} billing pagination was incomplete`)
    cursors.add(body.next_page)
    url.searchParams.set('page', body.next_page)
  }
  throw new Error(`${provider} billing pagination exceeded the page limit`)
}

/** OpenRouter associates an exact billed amount with a native generation, never with a guessed session. */
export async function fetchOpenRouterGeneration(key: string, id: string, fetcher: typeof fetch = fetch): Promise<{ amount: number; currency: 'USD' }> {
  if (!key.trim()) throw new Error('OpenRouter billing credential is not configured')
  if (!/^gen-[0-9A-Za-z-]{1,124}$/.test(id)) throw new Error('Invalid OpenRouter generation id')
  const url = new URL('https://openrouter.ai/api/v1/generation')
  url.searchParams.set('id', id)
  const response = await fetcher(url, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000), redirect: 'error' })
  if (!response.ok) throw new Error(`OpenRouter billing returned HTTP ${response.status}`)
  const body: any = await response.json()
  const amount = number(body?.data?.total_cost)
  if (body?.data?.id !== id || amount === null) throw new Error('OpenRouter billing returned invalid generation data')
  return { amount, currency: 'USD' }
}
