import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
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

import type { Db } from './db'

export interface LocalBillingStatus { openai: boolean; anthropic: boolean; openrouter: boolean; piCredentialsFile: boolean }
export interface BillingRefreshResult {
  start: string
  end: string
  accounts: Array<{ provider: BillingProvider; report: ProviderBillingReport | null; error: string | null }>
  openrouter: { verified: number; failed: number; remaining: number; error: string | null }
}

/** Credentials are checked in-process and never included in the returned status or stored by Baton. */
export function createProviderBillingService(db: Db, environment: () => NodeJS.ProcessEnv = () => process.env, fetcher: typeof fetch = fetch, files: { exists: (path: string) => boolean; read: (path: string) => string } = {
  exists: existsSync,
  read: (path) => { if (statSync(path).size > 1_000_000) throw new Error('Credential file too large'); return readFileSync(path, 'utf8') }
}) {
  const credentials = () => {
    const env = environment()
    return { openai: env.OPENAI_ADMIN_KEY ?? '', anthropic: env.ANTHROPIC_ADMIN_API_KEY ?? env.ANTHROPIC_ADMIN_KEY ?? '', openrouter: env.OPENROUTER_API_KEY ?? '' }
  }
  const piPath = () => {
    const dir = environment().PI_CODING_AGENT_DIR
    const root = dir?.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir || join(homedir(), '.pi', 'agent')
    return join(root, 'auth.json')
  }
  // Detect only the file's existence at startup; read the OpenRouter entry only after explicit refresh.
  const readPiKey = (): string => {
    try {
      const entry = JSON.parse(files.read(piPath()))?.openrouter
      const key = entry?.type === 'api_key' && typeof entry.key === 'string' ? entry.key.trim() : ''
      // Pi also supports command and environment expansion: never execute or interpret those here.
      return key && !key.startsWith('!') && !key.startsWith('$') ? key : ''
    } catch { return '' }
  }
  // Detect local availability at service startup; retain only booleans, never credential values.
  const available = (() => {
    const keys = credentials()
    return { openai: !!keys.openai.trim(), anthropic: !!keys.anthropic.trim(), openrouter: !!keys.openrouter.trim(), piCredentialsFile: files.exists(piPath()) }
  })()
  const status = (): LocalBillingStatus => ({ ...available })
  let active: Promise<BillingRefreshResult> | null = null
  const refresh = (): Promise<BillingRefreshResult> => {
    if (active) return active
    active = (async () => {
      const keys = credentials()
      if (!keys.openrouter) keys.openrouter = readPiKey()
      const end = new Date()
      const start = new Date(end.getTime() - 30 * 86_400_000)
      const startIso = start.toISOString(), endIso = end.toISOString()
      const accounts = await Promise.all((['openai', 'anthropic'] as const).map(async (provider) => {
        if (!keys[provider]) return { provider, report: null, error: 'No local admin credential detected.' }
        try { return { provider, report: await fetchProviderBilling(provider, keys[provider], startIso, endIso, fetcher), error: null } }
        catch { return { provider, report: null, error: 'Could not retrieve the provider billing report. Check the local admin credential and network.' } }
      }))
      const openrouter = { verified: 0, failed: 0, remaining: 0, error: null as string | null }
      if (!keys.openrouter) openrouter.error = 'No local OpenRouter API credential detected.'
      else {
        const seen = new Set<string>()
        const eligible = db.listUsageObservations().filter((row) => {
          if (row.model.provider !== 'openrouter' || row.semantics !== 'incremental' || row.billingBasis === 'subscription' || row.collection.coverage !== 'collected' || !/^pi:gen-[0-9A-Za-z-]{1,124}$/.test(row.identity.eventId)) return false
          if (seen.has(row.identity.eventId)) return false
          seen.add(row.identity.eventId)
          return row.verifiedCharge === null
        })
        const batch = eligible.slice(0, 50)
        openrouter.remaining = Math.max(0, eligible.length - batch.length)
        let next = 0
        await Promise.all(Array.from({ length: Math.min(5, batch.length) }, async () => {
          while (next < batch.length) {
            const row = batch[next++]
            try {
              const id = row.identity.eventId.slice(3)
              const charge = await fetchOpenRouterGeneration(keys.openrouter, id, fetcher)
              if (db.saveVerifiedOpenRouterCharge(row.id, id, charge.amount)) openrouter.verified++
            } catch { openrouter.failed++ }
          }
        }))
      }
      return { start: startIso, end: endIso, accounts, openrouter }
    })().finally(() => { active = null })
    return active
  }
  return { status, refresh }
}
export type ProviderBillingService = ReturnType<typeof createProviderBillingService>
