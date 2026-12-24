import type { RateCard } from '../../../shared/usage/pricing'

export function modelPriceMatches(cards: readonly RateCard[], search: string): RateCard[] {
  const query = search.trim().toLowerCase()
  return query ? cards.filter((card) => card.effectiveTo === null &&
    [card.provider, card.model, ...card.aliases].some((value) => value.toLowerCase().includes(query)))
    .sort((a, b) => `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`)) : []
}

/** The one current rate card whose model or alias matches, or null when none or several match. */
export function currentRateCardFor(cards: readonly RateCard[], model: string): RateCard | null {
  const matches = cards.filter((card) => card.effectiveTo === null && [card.model, ...card.aliases].some((alias) => alias.toLowerCase() === model.toLowerCase()))
  return matches.length === 1 ? matches[0] : null
}
