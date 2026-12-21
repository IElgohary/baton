import { useEffect, useState, type ReactNode } from 'react'
import type { HarnessInfo, NotifyKind, RemoteAccess, Settings as SettingsT } from '../../shared/types'
import { call, type Act } from './api'
import type { Tone } from './status'
import { Pill } from './StatusBadge'

export const NOTIFY_LABELS: Record<NotifyKind, string> = {
  question: 'An agent asks you a question',
  done: 'A card’s step succeeded',
  failed: 'A card’s step failed',
  finished: 'A card in a finish column was finished, or could not be',
  epic: 'An epic’s planning session asks, finishes or fails',
  blocked: 'A card is paused by an environment problem'
}

/** Whether an agent CLI can be used, and what to do if not. */
export function harnessState(h: Pick<HarnessInfo, 'path' | 'loggedIn'>): { label: string; tone: Tone } {
  if (!h.path) return { label: 'Not installed', tone: 'danger' }
  if (!h.loggedIn) return { label: 'Sign in needed', tone: 'attention' }
  return { label: 'Ready', tone: 'success' }
}

interface Props {
  harnesses: HarnessInfo[]
  reload: (refresh?: boolean) => Promise<void>
  act: Act
}

export function Settings({ harnesses, reload, act }: Props) {
  const [s, setS] = useState<SettingsT | null>(null)
  const [checking, setChecking] = useState(false)
  const [remote, setRemote] = useState<RemoteAccess | null>(null)
  const loadRemote = () => act(call('getRemoteAccess')).then((v) => v && setRemote(v))
  useEffect(() => { act(call('getSettings')).then((v) => v && setS(v)); loadRemote() }, [act]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return null

  async function save(next: SettingsT) {
    setS(next)
    await act(call('saveSettings', next))
  }
  async function recheck() {
    setChecking(true)
    await reload(true)
    setChecking(false)
  }
  const int = (v: string, min: number, max: number) => Math.max(min, Math.min(max, Math.trunc(Number(v)) || min))

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-8 p-6">
        <h1 className="text-lg font-semibold">Settings</h1>

        <section>
          <div className="mb-2 flex items-center">
            <h2 className="flex-1 font-semibold">Agents</h2>
            <button className="btn" disabled={checking} onClick={recheck}>{checking ? 'Checking…' : '↻ Recheck'}</button>
          </div>
          <div className="flex flex-col gap-2">
            {harnesses.map((h) => (
              <HarnessCard key={h.id} h={h} override={s.binPaths[h.id] ?? ''} act={act}
                onOverride={(v) => save({ ...s, binPaths: { ...s.binPaths, [h.id]: v } }).then(recheck)} />
            ))}
          </div>
          <p className="mt-2 text-xs text-neutral-500">“Sign in” opens the CLI in a terminal window. Finish signing in there, then press Recheck.</p>
        </section>

        <section>
          <h2 className="mb-2 font-semibold">Provider billing</h2>
          <p className="mb-2 text-xs text-neutral-500">Select how each provider is paid. This applies to newly recorded usage only; leave unknown when the provider is used with multiple billing methods. A reported harness amount is not necessarily a billed charge.</p>
          <div className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {[...['openai', 'anthropic', 'google', 'openrouter'].map((id) => ({ id, label: id, help: 'Used when this provider is identified in a session.' })), ...harnesses.map((h) => ({ id: `harness-${h.id}`, label: `${h.name}: provider not reported`, help: 'Used only when this agent does not identify the provider.' }))].map(({ id: provider, label, help }) => <Row key={provider} title={label} help={help}>
              <select aria-label={`${provider} billing method`} className="input w-44" value={s.billingModes?.[provider] ?? 'unknown'} onChange={(e) => save({ ...s, billingModes: { ...s.billingModes, [provider]: e.target.value as 'unknown' | 'metered' | 'subscription' } })}>
                <option value="unknown">Unknown / mixed</option><option value="metered">Metered API</option><option value="subscription">Subscription</option>
              </select>
            </Row>)}
          </div>
        </section>

        <section>
          <h2 className="mb-2 font-semibold">Runs</h2>
          <div className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            <Row title="Sessions at once" help="How many agent sessions may run at the same time, across all boards. Others wait in the queue.">
              <input type="number" min={1} max={16} className="input w-20" value={s.maxConcurrency}
                onChange={(e) => save({ ...s, maxConcurrency: int(e.target.value, 1, 16) })} />
            </Row>
            <Row title="Turns per session" help="How often Baton asks an agent to keep going when a reply ends without saying it is done or failed.">
              <input type="number" min={1} max={100} className="input w-20" value={s.maxTurns}
                onChange={(e) => save({ ...s, maxTurns: int(e.target.value, 1, 100) })} />
            </Row>
            <Row title="Idle timeout (minutes)" help="Stop a session that has printed nothing for this long.">
              <input type="number" min={1} max={1440} className="input w-20" value={s.idleTimeoutMin}
                onChange={(e) => save({ ...s, idleTimeoutMin: int(e.target.value, 1, 1440) })} />
            </Row>
            <Row title="Automatic retries after a failure" help="How many times in a row a failed step may send a card back (for example Review → Build) before it stops and waits for you. 0 = never.">
              <input type="number" min={0} max={50} className="input w-20" value={s.maxFailureBounces}
                onChange={(e) => save({ ...s, maxFailureBounces: e.target.value === '' ? 0 : int(e.target.value, 0, 50) })} />
            </Row>
          </div>
        </section>

        <section>
          <h2 className="font-semibold">Desktop notifications</h2>
          <p className="mb-2 text-xs text-neutral-500">The Overview lists these either way.</p>
          <div className="flex flex-col gap-1.5">
            {(Object.keys(NOTIFY_LABELS) as NotifyKind[]).map((k) => (
              <label key={k} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.notifications[k]}
                  onChange={(e) => save({ ...s, notifications: { ...s.notifications, [k]: e.target.checked } })} />
                {NOTIFY_LABELS[k]}
              </label>
            ))}
          </div>
        </section>

        <section>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={s.browserEnabled} aria-describedby="browser-enabled-help"
              onChange={(e) => save({ ...s, browserEnabled: e.target.checked })} />
            Let agents use Baton's browser
          </label>
          <p id="browser-enabled-help" className="mt-1 text-xs text-neutral-500">Applies to new sessions.</p>
        </section>

        <section>
          <h2 className="font-semibold">Remote access</h2>
          <p className="mb-2 text-xs text-neutral-500">
            Open Baton in a browser on your other devices over Tailscale.
            Anyone with the link can run agents on this computer, so open it only on your own devices.
          </p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={s.remoteAccess} onChange={(e) => save({ ...s, remoteAccess: e.target.checked }).then(loadRemote)} />
            Serve Baton on this computer’s Tailscale address
          </label>
          {s.remoteAccess && remote?.error && <p className="mt-2 text-sm text-red-600">{remote.error}</p>}
          {s.remoteAccess && remote?.urls.map((u) => (
            <div key={u} className="mt-2 flex items-center gap-2">
              <code className="input flex-1 select-all break-all text-xs">{u}</code>
              <button className="btn" onClick={() => navigator.clipboard.writeText(u)}>Copy</button>
            </div>
          ))}
        </section>

      </div>
    </div>
  )
}

/** A setting: what it is and what it does on the left, the control on the right. */
function Row({ title, help, children }: { title: string; help: string; children: ReactNode }) {
  return (
    <label className="flex items-center gap-4 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-neutral-500">{help}</span>
      </span>
      {children}
    </label>
  )
}

/** One agent CLI: whether it's usable, and the rarely needed binary override folded away. */
export function HarnessCard({ h, override, act, onOverride }: {
  h: HarnessInfo; override: string; act: Act; onOverride: (path: string) => void
}) {
  const state = harnessState(h)
  return (
    <div className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex items-center gap-2">
        <b>{h.name}</b>
        <span className="text-xs text-neutral-500">{h.version ?? ''}</span>
        <div className="flex-1" />
        <Pill tone={state.tone} label={state.label} />
        {h.path && !h.loggedIn && <button className="btn" onClick={() => act(call('loginHarness', h.id))}>Sign in</button>}
      </div>
      <div className="mt-1 truncate text-xs text-neutral-500" title={h.path ?? undefined}>
        {h.path ?? `“${h.bin}” was not found on your PATH.`}{h.authDetail ? ` · ${h.authDetail}` : ''}
      </div>
      <details className="mt-2" open={override !== '' || !h.path}>
        <summary className="cursor-pointer text-xs text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200">Use a different binary</summary>
        <input aria-label={`${h.name} binary path`} className="input mt-1.5 font-mono" placeholder={h.bin} defaultValue={override}
          onBlur={(e) => { const v = e.target.value.trim(); if (v !== override) onOverride(v) }} />
      </details>
    </div>
  )
}
