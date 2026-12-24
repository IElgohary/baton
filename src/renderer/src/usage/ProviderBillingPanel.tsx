import { useEffect, useState } from 'react'
import type { BillingRefreshResult, LocalBillingStatus } from '../../../shared/usage/types'
import { call } from '../app/api'

const usd = (amount: number, currency: string) => `${currency} ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`

/** Reads only credential availability on mount; billing endpoints are called only after an explicit refresh. */
export function ProviderBillingPanel({ onRefreshed }: { onRefreshed: () => void }) {
  const [status, setStatus] = useState<LocalBillingStatus | null>(null)
  const [result, setResult] = useState<BillingRefreshResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void call('getProviderBillingStatus').then((next) => { if (active) setStatus(next) }).catch(() => { if (active) setError('Could not check local billing availability.') })
    return () => { active = false }
  }, [])
  const refresh = async () => {
    setLoading(true); setError(null)
    try { const next = await call('refreshProviderBilling'); setResult(next); onRefreshed() }
    catch { setError('Could not refresh provider billing.') }
    finally { setLoading(false) }
  }
  return <section aria-label="Actual provider billing" className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
    <div className="flex flex-wrap items-center gap-2"><h2 className="font-semibold">Actual provider billing</h2><button type="button" className="btn ml-auto" disabled={loading} onClick={refresh}>{loading ? 'Refreshing billing…' : 'Refresh actual costs'}</button></div>
    <p className="mt-1 text-xs text-neutral-500">Baton checks locally for API credentials on load. Billing services are contacted only when you refresh; credentials are never displayed or saved by Baton.</p>
    {status && <p className="mt-1 text-xs text-neutral-500">Local credentials: OpenAI admin {status.openai ? 'detected' : 'not detected'} · Anthropic admin {status.anthropic ? 'detected' : 'not detected'} · OpenRouter environment key {status.openrouter ? 'detected' : 'not detected'} · pi credential file {status.piCredentialsFile ? 'found' : 'not found'}.</p>}
    <p className="mt-1 text-xs text-neutral-500">Baton looks for OPENAI_ADMIN_KEY, ANTHROPIC_ADMIN_API_KEY (or ANTHROPIC_ADMIN_KEY), and OPENROUTER_API_KEY in its environment. On refresh, a literal OpenRouter API key can also be read from pi's local auth file. CLI subscription sign-in is not an API billing credential.</p>
    <p className="mt-1 text-xs text-neutral-500">OpenAI and Anthropic totals cover the whole organization, including usage outside Baton; they cannot be assigned to a card. Anthropic reports cost after discounts and before credits. Google billing is not available through this integration.</p>
    {error && <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">{error}</p>}
    {result && <div className="mt-3 space-y-2 text-sm">
      <p className="text-xs text-neutral-500">Organization report: {result.start.slice(0, 10)} to {result.end.slice(0, 10)} UTC (last 30 days; provider data may be delayed).</p>
      {result.accounts.map(({ provider, report, error: failure }) => <p key={provider}><b>{provider === 'openai' ? 'OpenAI' : 'Anthropic'} organization:</b> {failure ?? (report?.amounts.length ? report.amounts.map((x) => usd(x.amount, x.currency)).join(' · ') : 'No billing data reported')}{report?.dataRefreshedAt && <span className="text-xs text-neutral-500"> · data refreshed {report.dataRefreshedAt}</span>}</p>)}
      <p><b>OpenRouter per-generation:</b> {result.openrouter.error ?? `${result.openrouter.verified} verified, ${result.openrouter.failed} unavailable, ${result.openrouter.remaining} waiting for another refresh`}</p>
      <p className="text-xs text-neutral-500">Only exact OpenRouter generation IDs are matched to Baton usage. Other session charges remain unverified.</p>
    </div>}
  </section>
}
