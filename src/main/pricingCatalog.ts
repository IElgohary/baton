import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { SEED_PRICING_CATALOG, validatePricingCatalog, type PricingCatalog, type RateCard } from '../shared/pricing'

const SOURCE = 'https://models.dev/api.json'
const PROVIDERS = ['openai', 'anthropic', 'google', 'openrouter'] as const
const MAX_AGE = 24 * 60 * 60 * 1000
export interface PricingSnapshot { catalog: PricingCatalog; checkedAt: string | null; error: string | null }

type Stored = { catalog: PricingCatalog; checkedAt: string }

/** Current public list prices are timestamped when observed, never backdated to a model's release date. */
export function parseModelsCatalog(data: unknown, at: string): RateCard[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid pricing catalog response')
  const root = data as Record<string, any>
  const cards: RateCard[] = []
  for (const provider of PROVIDERS) {
    const models = root[provider]?.models
    if (!models || typeof models !== 'object' || Array.isArray(models)) throw new Error(`Pricing source is missing the ${provider} model list`)
    for (const [id, entry] of Object.entries(models) as [string, any][]) {
      const cost = entry?.cost
      if (!cost || typeof cost !== 'object' || cost.tiers || Object.keys(cost).some((key) => key.startsWith('context_over_'))) continue
      if (!id.trim() || typeof cost.input !== 'number' || typeof cost.output !== 'number') continue
      // A dated provider model may already be a seed alias; do not create a conflicting canonical model.
      if (SEED_PRICING_CATALOG.aliases?.some((a) => a.provider === provider && a.model !== id && a.aliases.includes(id))) continue
      const rates: Record<string, number> = {}
      for (const key of ['input', 'output', 'cache_read', 'cache_write'] as const) {
        const n = cost[key]
        if (typeof n === 'number' && Number.isFinite(n) && n >= 0) rates[key] = n
      }
      if (rates.input === undefined || rates.output === undefined) continue
      cards.push({ provider, model: id, aliases: [], effectiveFrom: at, effectiveTo: null, rates,
        overlaps: provider === 'openai' || provider === 'anthropic' || provider === 'google' ? [{ category: 'reasoning', includedIn: 'output' }] : [],
        source: `Models.dev public API list prices, observed ${at}: ${SOURCE}` })
    }
  }
  if (cards.length === 0) throw new Error('Pricing catalog contained no usable flat-rate models')
  return cards
}

export function createPricingCatalog(file: string, deps: { fetcher?: typeof fetch; now?: () => Date } = {}) {
  let state: PricingSnapshot = { catalog: SEED_PRICING_CATALOG, checkedAt: null, error: null }
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Stored
    if (!saved.checkedAt || !Number.isFinite(Date.parse(saved.checkedAt))) throw new Error('Invalid timestamp')
    validatePricingCatalog(saved.catalog)
    state = { ...saved, error: null }
  } catch { /* A missing or invalid cache falls back to the bundled seed. */ }
  let pending: Promise<PricingSnapshot> | null = null
  const snapshot = () => state
  const refresh = (): Promise<PricingSnapshot> => {
    if (pending) return pending
    pending = (async () => {
      try {
        const response = await (deps.fetcher ?? fetch)(SOURCE, { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } })
        if (!response.ok) throw new Error(`Pricing source returned HTTP ${response.status}`)
        const at = (deps.now ?? (() => new Date()))().toISOString()
        if (state.checkedAt && at <= state.checkedAt) throw new Error('Pricing refresh timestamp did not advance')
        const next = parseModelsCatalog(await response.json(), at)
        const keys = new Set(next.map((card) => `${card.provider}/${card.model}`))
        const cards = state.catalog.rateCards.map((card) =>
          card.effectiveTo === null && card.source.startsWith('Models.dev public API') && !keys.has(`${card.provider}/${card.model}`)
            ? { ...card, effectiveTo: at } : card)
        for (const card of next) {
          const index = cards.findIndex((old) => old.provider === card.provider && old.model === card.model && old.effectiveTo === null)
          if (index >= 0) {
            const old = cards[index]
            if (JSON.stringify(old.rates) === JSON.stringify(card.rates) && JSON.stringify(old.overlaps ?? []) === JSON.stringify(card.overlaps ?? [])) continue
            cards[index] = { ...old, effectiveTo: at }
          }
          cards.push(card)
        }
        const catalog: PricingCatalog = { rateCards: cards, aliases: SEED_PRICING_CATALOG.aliases }
        validatePricingCatalog(catalog)
        const saved: Stored = { catalog, checkedAt: at }
        writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 })
        renameSync(`${file}.tmp`, file)
        state = { ...saved, error: null }
      } catch (error) {
        state = { ...state, error: error instanceof Error ? error.message : String(error) }
      }
      return snapshot()
    })().finally(() => { pending = null })
    return pending
  }
  const refreshIfStale = () => !state.checkedAt || Date.now() - Date.parse(state.checkedAt) > MAX_AGE ? refresh() : Promise.resolve(snapshot())
  return { snapshot, refresh, refreshIfStale }
}
export type PricingCatalogService = ReturnType<typeof createPricingCatalog>
