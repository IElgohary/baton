/**
 * Pricing & cost coverage.
 *
 * This module is pure: it takes a model identity, token counts, billing basis, observation date and an optional
 * reported charge, and returns a result. It never reads the database, spawns a process or mutates its inputs.
 *
 * ## Rate cards
 * Rates are USD per **million** tokens. A rate card covers a half-open UTC interval:
 * `effectiveFrom <= observedAt < effectiveTo`. Historical prices are appended as new cards; an existing card is
 * never edited. `effectiveTo: null` means "still current". A catalog with an invalid interval or overlapping
 * windows for the same provider/model is rejected rather than priced ambiguously.
 *
 * The built-in catalog is deliberately a small, version-controlled **seed**. It is the starting point for a
 * database-backed catalog: callers can pass a different `PricingCatalog` to `priceUsage`/`resolveCanonicalModel`
 * without changing the calculation rules. Only rates with a documented source and effective date are seeded;
 * known harness models without a verified rate card live in `KNOWN_MODEL_ALIASES` and remain unpriced.
 *
 * ## Reported charges vs. estimates
 * `reportedCharge` is copied from the input unchanged (a reported `0` stays `0`; a missing charge stays `null`).
 * It is never overwritten by a calculation. An `estimate` is only produced for subscription usage, is always
 * labelled `api_equivalent` and sourced from `rate_card`, and is never an incurred provider charge.
 *
 * ## Coverage
 * - `priced`: every reported token category has a rate (after catalog overlap rules).
 * - `partial`: some token detail or some needed rate is missing, so the amount may undercount.
 * - `unpriced`: no applicable rate card, or no priceable token information at all.
 *
 * A reported zero is a real zero. A missing token count is `null` and is never treated as zero.
 */

import {
  TOKEN_CATEGORIES,
  type BillingBasis,
  type Charge,
  type ModelIdentity,
  type TokenCategory,
  type TokenCounts
} from './analytics'

export const PRICING_COVERAGES = ['priced', 'partial', 'unpriced'] as const

export type PricingCoverage = (typeof PRICING_COVERAGES)[number]

export const ESTIMATE_LABELS = ['api_equivalent'] as const

export type EstimateLabel = (typeof ESTIMATE_LABELS)[number]

/** USD per million tokens. A missing category means the rate card does not cover it (partial pricing). */
export type RateCardRates = Readonly<Partial<Record<TokenCategory, number>>>

/**
 * Tokens in `category` are already included in `includedIn`. They must not be charged a second time; the
 * `includedIn` category's rate covers them. For example, Anthropic reports thinking tokens inside output tokens.
 */
export interface CategoryOverlap {
  category: TokenCategory
  includedIn: TokenCategory
}

/** One immutable, date-aware provider/model rate card. */
export interface RateCard {
  provider: string
  /** Canonical model id; aliases are resolved to this before the date lookup. */
  model: string
  aliases: readonly string[]
  /** Inclusive UTC start. */
  effectiveFrom: string
  /** Exclusive UTC end; `null` = still current. */
  effectiveTo: string | null
  rates: RateCardRates
  overlaps?: readonly CategoryOverlap[]
  /** Human-readable provenance for the seeded numbers. */
  source: string
}

/** A known model/alias without a seeded rate card (yet). */
export interface ModelAlias {
  provider: string
  model: string
  aliases: readonly string[]
}

/** The replaceable catalog seam: the seed today, database rows in a later step. */
export interface PricingCatalog {
  rateCards: readonly RateCard[]
  /** Extra aliases for models that do not have a rate card. Rate-card aliases are considered automatically. */
  aliases?: readonly ModelAlias[]
}

export interface CanonicalModel {
  provider: string
  model: string
}

export interface RateCardRef {
  provider: string
  model: string
  effectiveFrom: string
  effectiveTo: string | null
}

export interface PricingEstimate {
  amount: number
  currency: 'USD'
  source: 'rate_card'
  /** `api_equivalent` = what this usage would cost at API rates, not an incurred charge. */
  label: EstimateLabel
  rateCard: RateCardRef
}

export interface PricingBreakdownEntry {
  category: TokenCategory
  /** Reported count, or `null` when the harness did not report it. */
  tokens: number | null
  /** Rate used for this category (or the category that covers it), USD per million tokens. */
  ratePerMillion: number | null
  /** Independently charged amount. `null` when the category is missing, unpriced or covered by another one. */
  amount: number | null
  /** Set when this category is included in another category and is not charged separately. */
  includedIn?: TokenCategory
}

export interface PricingMissing {
  /** No canonical model/alias matched the observation. */
  model: boolean
  /** The model is known, but no rate card is effective on the observation date. */
  rateCard: boolean
  /** Token categories whose count is unknown (`null`). */
  tokenCategories: TokenCategory[]
  /** Categories needed for the amount whose rate is missing from the selected card. */
  rateCategories: TokenCategory[]
  /** Overlapping categories that cannot be priced reliably (cycle, missing included-in detail, undercount). */
  overlapCategories: TokenCategory[]
}

export interface PricingResult {
  /** The supplied provider/harness charge, unchanged. Missing = `null`; a reported zero stays zero. */
  reportedCharge: Charge
  /** API-equivalent calculation. `null` unless the billing basis is `subscription` and the usage is priceable. */
  estimate: PricingEstimate | null
  coverage: PricingCoverage
  missing: PricingMissing
  rateCard: RateCardRef | null
  breakdown: PricingBreakdownEntry[]
}

export interface PriceUsageInput {
  model: ModelIdentity
  tokens: TokenCounts
  billingBasis: BillingBasis
  /** ISO 8601 observation timestamp. The rate-card window is evaluated in UTC. */
  observedAt: string
  /** A provider/harness-reported charge, if one exists. */
  reportedCharge?: Charge
}

/* ---------------------------------------------------------------------------------------------------------
 * Seed catalog
 *
 * These are starting values, not a complete price book. Add a new dated card when a provider changes a rate;
 * never rewrite a historical card. Models with no verified rate yet are listed in `KNOWN_MODEL_ALIASES` so the
 * UI can say "known model, unpriced" instead of "unknown model".
 * ------------------------------------------------------------------------------------------------------ */

/** Thinking tokens are billed as output tokens on Anthropic models. */
const ANTHROPIC_OVERLAPS = [{ category: 'reasoning', includedIn: 'output' }] as const

export const RATE_CARD_CATALOG = [
  {
    provider: 'anthropic',
    model: 'claude-opus-4-5',
    aliases: ['opus', 'claude-opus-4-5', 'claude-opus-4-5-20251101'],
    effectiveFrom: '2025-11-24T00:00:00.000Z',
    effectiveTo: null,
    rates: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
    overlaps: ANTHROPIC_OVERLAPS,
    source: 'Anthropic API pricing, https://www.anthropic.com/pricing#api, Claude Opus 4.5 (effective 2025-11-24)'
  },
  {
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    aliases: ['sonnet', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'],
    effectiveFrom: '2025-09-29T00:00:00.000Z',
    effectiveTo: null,
    rates: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
    overlaps: ANTHROPIC_OVERLAPS,
    source: 'Anthropic API pricing, https://www.anthropic.com/pricing#api, Claude Sonnet 4.5 (effective 2025-09-29)'
  },
  {
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    // `haiku` is intentionally not an alias here: the harness resolves it to the newest Haiku, which has no
    // verified rate card in this seed. It is mapped in KNOWN_MODEL_ALIASES below and stays unpriced.
    aliases: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    effectiveFrom: '2025-10-15T00:00:00.000Z',
    effectiveTo: null,
    rates: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
    overlaps: ANTHROPIC_OVERLAPS,
    source: 'Anthropic API pricing, https://www.anthropic.com/pricing#api, Claude Haiku 4.5 (effective 2025-10-15)'
  }
] as const satisfies readonly RateCard[]

const RATE_CARD_ALIASES: readonly ModelAlias[] = RATE_CARD_CATALOG.map(({ provider, model, aliases }) => ({
  provider,
  model,
  aliases
}))

/**
 * Current harness model aliases without a verified rate card. Keeping them separate from rate cards means a
 * future rate card can be added for the same provider/model without colliding with an alias-only window.
 */
export const KNOWN_MODEL_ALIASES = [
  ...RATE_CARD_ALIASES,
  // Claude Code lists `fable` and `haiku`; the newest Haiku seen in the harness fixtures is 5.5. Neither has a
  // verified public rate in this seed.
  { provider: 'anthropic', model: 'fable', aliases: ['fable'] },
  { provider: 'anthropic', model: 'claude-haiku-5-5', aliases: ['haiku', 'claude-haiku-5-5'] },
  // pi addresses models as provider/model; include the qualified and bare forms.
  {
    provider: 'openrouter',
    model: 'moonshotai/kimi-k2.7-code',
    aliases: ['moonshotai/kimi-k2.7-code', 'openrouter/moonshotai/kimi-k2.7-code']
  },
  {
    provider: 'litellm',
    model: 'moonshotai.kimi-k3',
    aliases: ['moonshotai.kimi-k3', 'litellm/moonshotai.kimi-k3']
  },
  {
    provider: 'openrouter',
    model: 'qwen/qwen3-coder',
    aliases: ['qwen/qwen3-coder', 'openrouter/qwen/qwen3-coder']
  }
] as const satisfies readonly ModelAlias[]

export const SEED_PRICING_CATALOG: PricingCatalog = Object.freeze({
  rateCards: RATE_CARD_CATALOG,
  aliases: KNOWN_MODEL_ALIASES
})

/* ---------------------------------------------------------------------------------------------------------
 * Normalization, validation and lookup
 * ------------------------------------------------------------------------------------------------------ */

const TOKENS_PER_MILLION = 1_000_000
/** USD amounts are rounded to nano-dollars so a one-token cache read does not disappear. */
const USD_SCALE = 1_000_000_000

function normalizeId(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function isTokenCategory(value: string): value is TokenCategory {
  return (TOKEN_CATEGORIES as readonly string[]).includes(value)
}

function parseTimestamp(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function requireNonEmpty(value: string, what: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Pricing catalog: ${what} must be a non-empty string`)
  }
}

function providerModelKey(provider: string, model: string): string {
  return `${normalizeId(provider)}/${normalizeId(model)}`
}

/** Round an amount in USD to nano-dollars (9 decimal places). */
export function roundUsd(amount: number): number {
  const rounded = Math.round(amount * USD_SCALE) / USD_SCALE
  return Object.is(rounded, -0) ? 0 : rounded
}

function rateOf(card: RateCard | null, category: TokenCategory): number | null {
  const rate = card?.rates[category]
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : null
}

function effective(card: RateCard, observedAt: number): boolean {
  const from = parseTimestamp(card.effectiveFrom)
  if (from === null) return false
  const to = card.effectiveTo === null ? Infinity : parseTimestamp(card.effectiveTo)
  if (to === null) return false
  return from <= observedAt && observedAt < to
}

/**
 * Reject a catalog that cannot be priced deterministically: bad dates, negative rates, invalid overlap rules,
 * duplicate aliases that point at different canonical models, or overlapping windows for one provider/model.
 */
export function validatePricingCatalog(catalog: PricingCatalog): void {
  const windows = new Map<string, { from: number; to: number }[]>()
  const aliasTargets = new Map<string, string>()

  const addAlias = (provider: string, alias: string, model: string): void => {
    requireNonEmpty(alias, 'alias')
    const key = `${normalizeId(provider)}/${normalizeId(alias)}`
    const target = providerModelKey(provider, model)
    const existing = aliasTargets.get(key)
    if (existing !== undefined && existing !== target) {
      throw new Error(`Pricing catalog: alias "${alias}" for provider "${provider}" points at both ${existing} and ${target}`)
    }
    aliasTargets.set(key, target)
  }

  for (const card of catalog.rateCards) {
    requireNonEmpty(card.provider, 'provider')
    requireNonEmpty(card.model, 'model')
    requireNonEmpty(card.source, 'source')

    const from = parseTimestamp(card.effectiveFrom)
    if (from === null) throw new Error(`Pricing catalog: invalid effectiveFrom "${card.effectiveFrom}" for ${card.provider}/${card.model}`)
    let to = Infinity
    if (card.effectiveTo !== null) {
      const parsed = parseTimestamp(card.effectiveTo)
      if (parsed === null) throw new Error(`Pricing catalog: invalid effectiveTo "${card.effectiveTo}" for ${card.provider}/${card.model}`)
      if (parsed <= from) {
        throw new Error(`Pricing catalog: effectiveTo must be after effectiveFrom for ${card.provider}/${card.model}`)
      }
      to = parsed
    }

    for (const [category, rate] of Object.entries(card.rates)) {
      if (!isTokenCategory(category)) throw new Error(`Pricing catalog: unknown token category "${category}"`)
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
        throw new Error(`Pricing catalog: invalid ${category} rate for ${card.provider}/${card.model}`)
      }
    }

    const overlaps = card.overlaps ?? []
    const overlapByCategory = new Map<TokenCategory, TokenCategory>()
    for (const overlap of overlaps) {
      if (!isTokenCategory(overlap.category) || !isTokenCategory(overlap.includedIn)) {
        throw new Error(`Pricing catalog: invalid overlap on ${card.provider}/${card.model}`)
      }
      if (overlap.category === overlap.includedIn) {
        throw new Error(`Pricing catalog: ${overlap.category} cannot be included in itself`)
      }
      if (overlapByCategory.has(overlap.category)) {
        throw new Error(`Pricing catalog: duplicate overlap for ${overlap.category} on ${card.provider}/${card.model}`)
      }
      overlapByCategory.set(overlap.category, overlap.includedIn)
    }
    for (const start of overlapByCategory.keys()) {
      const seen = new Set<TokenCategory>()
      let current: TokenCategory | undefined = start
      while (current !== undefined) {
        if (seen.has(current)) throw new Error(`Pricing catalog: overlap cycle on ${card.provider}/${card.model}`)
        seen.add(current)
        current = overlapByCategory.get(current)
      }
    }

    addAlias(card.provider, card.model, card.model)
    for (const alias of card.aliases) addAlias(card.provider, alias, card.model)

    const key = providerModelKey(card.provider, card.model)
    const existingWindows = windows.get(key) ?? []
    for (const existing of existingWindows) {
      if (from < existing.to && existing.from < to) {
        throw new Error(`Pricing catalog: overlapping rate cards for ${card.provider}/${card.model}`)
      }
    }
    existingWindows.push({ from, to })
    windows.set(key, existingWindows)
  }

  for (const alias of catalog.aliases ?? []) {
    requireNonEmpty(alias.provider, 'provider')
    requireNonEmpty(alias.model, 'model')
    addAlias(alias.provider, alias.model, alias.model)
    for (const name of alias.aliases) addAlias(alias.provider, name, alias.model)
  }
}

interface ModelCandidate {
  provider: string | null
  model: string
}

interface ModelDefinition {
  provider: string
  model: string
  aliases: Set<string>
}

function modelDefinitions(catalog: PricingCatalog): ModelDefinition[] {
  const definitions = new Map<string, ModelDefinition>()

  const add = (provider: string, model: string, aliases: readonly string[]): void => {
    const normalizedProvider = normalizeId(provider)
    const normalizedModel = normalizeId(model)
    const key = `${normalizedProvider}/${normalizedModel}`
    let definition = definitions.get(key)
    if (!definition) {
      definition = { provider: normalizedProvider, model: normalizedModel, aliases: new Set([normalizedModel]) }
      definitions.set(key, definition)
    }
    for (const alias of aliases) definition.aliases.add(normalizeId(alias))
  }

  for (const card of catalog.rateCards) add(card.provider, card.model, card.aliases)
  for (const alias of catalog.aliases ?? []) add(alias.provider, alias.model, alias.aliases)
  return [...definitions.values()]
}

function modelCandidates(model: ModelIdentity): ModelCandidate[] {
  const provider = model.provider === null ? null : normalizeId(model.provider)
  const candidates: ModelCandidate[] = []
  const seen = new Set<string>()

  const add = (candidateProvider: string | null, candidateModel: string): void => {
    if (candidateModel === '') return
    const key = `${candidateProvider ?? '*'}/${candidateModel}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ provider: candidateProvider, model: candidateModel })
  }

  for (const raw of [model.resolvedModel, model.requestedModel]) {
    if (raw === null) continue
    const id = normalizeId(raw)
    if (id === '') continue
    add(provider, id)
    if (provider !== null && id.startsWith(`${provider}/`)) {
      add(provider, id.slice(provider.length + 1))
    }
    if (provider === null && id.includes('/')) {
      const slash = id.indexOf('/')
      add(id.slice(0, slash), id.slice(slash + 1))
    }
  }
  return candidates
}

function providerMatches(candidateProvider: string | null, definitionProvider: string): boolean {
  return candidateProvider === null || candidateProvider === definitionProvider
}

function canonicalOf(definition: ModelDefinition): CanonicalModel {
  return { provider: definition.provider, model: definition.model }
}

function resolveCanonicalModelUnchecked(model: ModelIdentity, catalog: PricingCatalog): CanonicalModel | null {
  const definitions = modelDefinitions(catalog)
  const candidates = modelCandidates(model)

  const exact = new Set<ModelDefinition>()
  for (const candidate of candidates) {
    for (const definition of definitions) {
      if (providerMatches(candidate.provider, definition.provider) && candidate.model === definition.model) {
        exact.add(definition)
      }
    }
  }
  if (exact.size === 1) return canonicalOf([...exact][0])
  if (exact.size > 1) return null

  const aliased = new Set<ModelDefinition>()
  for (const candidate of candidates) {
    for (const definition of definitions) {
      if (providerMatches(candidate.provider, definition.provider) && definition.aliases.has(candidate.model)) {
        aliased.add(definition)
      }
    }
  }
  return aliased.size === 1 ? canonicalOf([...aliased][0]) : null
}

/** Resolve a harness model id/alias to a canonical provider/model, using the supplied catalog. */
export function resolveCanonicalModel(
  model: ModelIdentity,
  catalog: PricingCatalog = SEED_PRICING_CATALOG
): CanonicalModel | null {
  validatePricingCatalog(catalog)
  return resolveCanonicalModelUnchecked(model, catalog)
}

function findRateCard(canonical: CanonicalModel, observedAt: string, catalog: PricingCatalog): RateCard | null {
  const observed = parseTimestamp(observedAt)
  if (observed === null) return null
  const matches = catalog.rateCards.filter(
    (card) =>
      normalizeId(card.provider) === canonical.provider &&
      normalizeId(card.model) === canonical.model &&
      effective(card, observed)
  )
  if (matches.length === 0) return null
  // Validation rejects overlapping windows for one provider/model. Keep this deterministic if a caller
  // bypasses validation: the newest effectiveFrom wins.
  return matches.reduce((latest, card) => {
    const latestFrom = parseTimestamp(latest.effectiveFrom) ?? -Infinity
    const cardFrom = parseTimestamp(card.effectiveFrom) ?? -Infinity
    return cardFrom > latestFrom ? card : latest
  })
}

function toRateCardRef(card: RateCard): RateCardRef {
  return {
    provider: card.provider,
    model: card.model,
    effectiveFrom: card.effectiveFrom,
    effectiveTo: card.effectiveTo
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Calculation
 * ------------------------------------------------------------------------------------------------------ */

interface Calculation {
  breakdown: PricingBreakdownEntry[]
  missing: Omit<PricingMissing, 'model' | 'rateCard'>
  coverage: PricingCoverage
  amount: number
}

function uniqueCategories(categories: TokenCategory[]): TokenCategory[] {
  return [...new Set(categories)]
}

function resolveChargedCategory(
  category: TokenCategory,
  overlapByCategory: ReadonlyMap<TokenCategory, TokenCategory>
): TokenCategory | null {
  const seen = new Set<TokenCategory>()
  let current = category
  while (overlapByCategory.has(current)) {
    if (seen.has(current)) return null
    seen.add(current)
    current = overlapByCategory.get(current)!
  }
  return current
}

function calculate(card: RateCard | null, tokens: TokenCounts): Calculation {
  const breakdown: PricingBreakdownEntry[] = []
  const missing: Omit<PricingMissing, 'model' | 'rateCard'> = {
    tokenCategories: [],
    rateCategories: [],
    overlapCategories: []
  }
  const overlapByCategory = new Map<TokenCategory, TokenCategory>()
  for (const overlap of card?.overlaps ?? []) overlapByCategory.set(overlap.category, overlap.includedIn)

  const includedTotals = new Map<TokenCategory, { total: number; categories: TokenCategory[] }>()
  let amount = 0
  let hasTokenInformation = false

  for (const category of TOKEN_CATEGORIES) {
    const count = tokens[category]
    if (count !== null) hasTokenInformation = true

    const includedIn = overlapByCategory.get(category)
    if (includedIn !== undefined) {
      const chargedCategory = resolveChargedCategory(category, overlapByCategory)
      if (chargedCategory === null) {
        missing.overlapCategories.push(category)
        breakdown.push({ category, tokens: count, ratePerMillion: null, amount: null, includedIn })
        continue
      }

      if (count === null) {
        missing.tokenCategories.push(category)
      } else {
        const group = includedTotals.get(chargedCategory) ?? { total: 0, categories: [] }
        group.total += count
        group.categories.push(category)
        includedTotals.set(chargedCategory, group)
      }

      const chargedCount = tokens[chargedCategory]
      const chargedRate = rateOf(card, chargedCategory)
      if (chargedCount === null) missing.overlapCategories.push(category)
      if (chargedRate === null) missing.rateCategories.push(chargedCategory)

      // The amount belongs to `chargedCategory`; adding one here would double-count overlapping tokens.
      breakdown.push({
        category,
        tokens: count,
        ratePerMillion: chargedRate,
        amount: null,
        includedIn: chargedCategory
      })
      continue
    }

    if (count === null) {
      missing.tokenCategories.push(category)
      breakdown.push({ category, tokens: null, ratePerMillion: rateOf(card, category), amount: null })
      continue
    }

    const rate = rateOf(card, category)
    if (rate === null) {
      missing.rateCategories.push(category)
      breakdown.push({ category, tokens: count, ratePerMillion: null, amount: null })
      continue
    }

    const categoryAmount = (count / TOKENS_PER_MILLION) * rate
    amount += categoryAmount
    breakdown.push({
      category,
      tokens: count,
      ratePerMillion: rate,
      amount: roundUsd(categoryAmount)
    })
  }

  // An overlap promises that the charged category contains the included categories. If the reported charged
  // count is smaller, the calculation would silently undercount: report partial instead.
  for (const [chargedCategory, group] of includedTotals) {
    const chargedCount = tokens[chargedCategory]
    if (chargedCount === null || chargedCount >= group.total) continue
    for (const category of group.categories) {
      if (!missing.overlapCategories.includes(category)) missing.overlapCategories.push(category)
    }
  }

  missing.tokenCategories = uniqueCategories(missing.tokenCategories)
  missing.rateCategories = uniqueCategories(missing.rateCategories)
  missing.overlapCategories = uniqueCategories(missing.overlapCategories)

  const hasMissingDetail =
    missing.tokenCategories.length > 0 ||
    missing.rateCategories.length > 0 ||
    missing.overlapCategories.length > 0
  const coverage: PricingCoverage =
    card === null || !hasTokenInformation ? 'unpriced' : hasMissingDetail ? 'partial' : 'priced'

  return { breakdown, missing, coverage, amount: roundUsd(amount) }
}

function estimateFor(
  input: PriceUsageInput,
  card: RateCard | null,
  calculation: Calculation
): PricingEstimate | null {
  // A metered reported charge is the actual amount. We deliberately do not offer a rate-card number there.
  if (input.billingBasis !== 'subscription' || card === null || calculation.coverage === 'unpriced') return null
  return {
    amount: calculation.amount,
    currency: 'USD',
    source: 'rate_card',
    label: 'api_equivalent',
    rateCard: toRateCardRef(card)
  }
}

/**
 * Price one usage observation. Pure: the inputs are not modified, and `reportedCharge` is returned unchanged.
 * An invalid catalog throws (see `validatePricingCatalog`); missing prices/details never throw and are reported
 * through `coverage` and `missing`.
 */
export function priceUsage(
  input: PriceUsageInput,
  catalog: PricingCatalog = SEED_PRICING_CATALOG
): PricingResult {
  validatePricingCatalog(catalog)

  const reportedCharge = input.reportedCharge ?? null
  const canonical = resolveCanonicalModelUnchecked(input.model, catalog)
  if (canonical === null) {
    const calculation = calculate(null, input.tokens)
    return {
      reportedCharge,
      estimate: null,
      coverage: 'unpriced',
      missing: { ...calculation.missing, model: true, rateCard: true },
      rateCard: null,
      breakdown: calculation.breakdown
    }
  }

  const card = findRateCard(canonical, input.observedAt, catalog)
  const calculation = calculate(card, input.tokens)
  return {
    reportedCharge,
    estimate: estimateFor(input, card, calculation),
    coverage: calculation.coverage,
    missing: { ...calculation.missing, model: false, rateCard: card === null },
    rateCard: card === null ? null : toRateCardRef(card),
    breakdown: calculation.breakdown
  }
}
