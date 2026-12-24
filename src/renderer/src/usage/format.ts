import type { AnalyticsMoneyTotal } from '../../../shared/usage/analytics'
import type { TokenCategory } from '../../../shared/usage/observations'

/** Token category labels, as every usage table shows them. */
export const TOKEN_LABELS: Record<TokenCategory, string> = {
  input: 'Input',
  output: 'Output',
  cache_read: 'Cache read',
  cache_write: 'Cache write',
  reasoning: 'Reasoning'
}

const numberFormat = new Intl.NumberFormat('en-US')

/** A count with thousands separators, e.g. `1,234,567`. */
export function formatTokens(value: number): string {
  return numberFormat.format(value)
}

/** Money with thousands separators and 2 to 9 decimals, e.g. `USD 1,234.50`. Used by the ticket, chat and card usage views. */
export function formatGroupedMoney(money: AnalyticsMoneyTotal): string {
  return `${money.currency} ${money.amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 9
  })}`
}

/** Money without separators and 2 to 6 decimals, e.g. `USD 1234.50`. Used by the Analytics report. */
export function formatPlainMoney(money: AnalyticsMoneyTotal): string {
  return `${money.currency} ${plainAmount(money.amount)}`
}

function plainAmount(value: number): string {
  const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
  const [whole, fraction = ''] = fixed.split('.')
  return `${whole}.${(fraction + '00').slice(0, Math.max(2, fraction.length))}`
}
