import { useState } from 'react'
import type { RateCard } from '../../../shared/usage/pricing'
import { modelPriceMatches } from './model-prices'

/** Search published current prices without filling the usage report with the entire model catalog. */
export function ModelPriceLookup({ cards }: { cards: readonly RateCard[] }) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const matches = modelPriceMatches(cards, search)
  return (
    <div className="mt-3 border-t border-neutral-200 pt-3 dark:border-neutral-800">
      <label className="block text-xs font-medium">
        Model pricing
        <input aria-label="Search model prices" className="input mt-1 max-w-sm" value={search}
          placeholder="Search model or provider" onChange={(event) => setSearch(event.target.value)} />
      </label>
      <p className="mt-1 text-xs text-neutral-500">Current API list prices in USD per million tokens. Search to view models; rates are not subscription charges.</p>
      {query && (matches.length === 0 ? <p className="mt-2 text-sm text-neutral-500">No matching model prices available.</p> : <>
        <div className="mt-2 max-h-80 overflow-auto">
          <table className="w-full text-left text-xs">
            <thead><tr><th className="py-1">Provider / model</th><th className="py-1 text-right">Input / 1M tokens</th><th className="py-1 text-right">Output / 1M tokens</th></tr></thead>
            <tbody>{matches.slice(0, 50).map((card) => <tr key={`${card.provider}/${card.model}`} className="border-t border-neutral-200 dark:border-neutral-800">
              <td className="py-1.5" title={card.source}>{card.provider} / {card.model}</td>
              <td className="py-1.5 text-right tabular-nums">{card.rates.input === undefined ? 'Not available' : `$${card.rates.input}`}</td>
              <td className="py-1.5 text-right tabular-nums">{card.rates.output === undefined ? 'Not available' : `$${card.rates.output}`}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {matches.length > 50 && <p className="mt-1 text-xs text-neutral-500">Showing 50 of {matches.length} matches. Refine your search to see more.</p>}
      </>)}
    </div>
  )
}
