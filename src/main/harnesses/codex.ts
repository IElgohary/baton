import type { TokenCounts } from '../../shared/usage/observations'

import type {
  ContextWindowLimitReading,
  LimitReading,
  LimitReport,
  LimitUnavailable,
  QuotaLimitReading
} from '../../shared/usage/limits'
import { PERCENT_CAP, isoFromEpochSeconds, numberFrom, unavailable, windowFromMinutes } from './limits-util'
import { derivedUsageEventId, hasReportedTokens, normalizeHarnessUsage, usageTimestamp } from './usage'
import { INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES, readInlineMedia, type Harness, type HarnessAttachment, type ParsedEvent } from './types'

const MAX_TOOL_OUTPUT = 20_000
/**
 * Codex merges MCP tables with its existing configuration. An empty table adds no servers but
 * cannot clear inherited entries, so only full-auto sessions get Baton's browser.
 */
const READ_ONLY_CONFIG = { mcp_servers: {}, features: { apps: false, plugins: false, computer_use: false, browser_use: false } }
/** By its header bytes, not its name. */
const isImage = (a: HarnessAttachment) => readInlineMedia(a.path, INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES) !== null
/**
 * Full access still has Codex's own "dangerous command" check (e.g. `rm -f`): with approvalPolicy 'never' those are
 * rejected outright, so full sessions ask ('on-request') and these approval requests are accepted here.
 */
const AUTO_ACCEPT: Record<string, string> = {
  'item/commandExecution/requestApproval': 'accept',
  'item/fileChange/requestApproval': 'accept',
  execCommandApproval: 'approved',
  applyPatchApproval: 'approved'
}
/** Items that are the model talking, not doing; everything else shows as a tool call. */
const NOT_TOOLS = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'hookPrompt', 'contextCompaction'])

/**
 * Codex's token breakdown → the shared categories. Codex's `inputTokens` *includes* the cached subset (its own
 * `totalTokens` is input + output), so the uncached input is the difference. When Codex reports no cached
 * subset, all of the input is uncached as far as it says. `outputTokens` includes reasoning output (as with
 * the other harnesses), so reasoning is reported alongside it, never added to it. A field Codex omits stays
 * `null`; a reported `0` stays `0`. Codex reports no monetary charge in its event stream: `charge` is `null`
 * and the billing basis is `unknown` (a ChatGPT plan is not a price, and rate-limit percentages, credits and
 * the plan name are not a charge either).
 */
function tokenCounts(breakdown: any): TokenCounts {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  const input = n(breakdown?.inputTokens)
  const cached = n(breakdown?.cachedInputTokens)
  return {
    input: input === null ? null : Math.max(0, input - (cached ?? 0)),
    output: n(breakdown?.outputTokens),
    cache_read: cached,
    cache_write: n(breakdown?.cacheWriteInputTokens),
    reasoning: n(breakdown?.reasoningOutputTokens)
  }
}

/** Codex timestamps are Unix seconds; the contract uses ISO 8601 with milliseconds. */
function timestampOf(seconds: unknown): string | null {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? usageTimestamp(seconds * 1000) : null
}

/**
 * Effort levels in order, lowest to highest. A level the CLI reports that is not listed here sorts last.
 * Reported by `codex debug models` (codex-cli 0.179.0) in each model's `supported_reasoning_levels`.
 */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
/**
 * Levels every listed model in codex-cli 0.179.0 accepts: the static list for an uninstalled harness or a CLI that
 * reports no levels. Per-model levels from `probe` narrow it (and can add `ultra`).
 */
const STATIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * Per-model levels from `codex debug models` (`supported_reasoning_levels`, each entry with an `effort`). A model
 * without that field (an older CLI) is left out, so no per-model list is claimed for it; a model that lists none
 * gets `[]`. `efforts` is the union over the models that report levels, ordered from lowest to highest.
 */
function codexEffortsOf(listed: any[]): { efforts?: string[]; modelEfforts?: Record<string, string[]> } {
  const modelEfforts: Record<string, string[]> = {}
  for (const model of listed) {
    const levels = model?.supported_reasoning_levels
    if (typeof model?.slug !== 'string' || !Array.isArray(levels)) continue
    modelEfforts[model.slug] = levels.flatMap((l: any) => typeof l?.effort === 'string' && l.effort !== '' ? [l.effort] : [])
  }
  const rank = (level: string) => {
    const i = EFFORT_ORDER.indexOf(level)
    return i === -1 ? EFFORT_ORDER.length : i
  }
  const efforts = [...new Set(Object.values(modelEfforts).flat())].sort((a, b) => rank(a) - rank(b))
  return {
    ...(efforts.length > 0 ? { efforts } : {}),
    ...(Object.keys(modelEfforts).length > 0 ? { modelEfforts } : {})
  }
}

/** The app-server read that returns plan allowance windows; absent on older app-servers. */
const RATE_LIMIT_METHOD = 'account/rateLimits/read'

/**
 * The app-server handshake plus the account rate-limit read. A fresh, short-lived app-server is used for
 * limits: it must never resume, mutate or create a Baton thread.
 */
const RPC_LINES = [
  JSON.stringify({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'baton', title: 'Baton', version: '1' }, capabilities: null } }),
  JSON.stringify({ method: 'initialized' }),
  JSON.stringify({ id: 'limits', method: RATE_LIMIT_METHOD, params: {} })
]

function responseById(stdout: string, id: string): any | null {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    try {
      const message = JSON.parse(line)
      if (message && message.id === id) return message
    } catch { /* notification or log line */ }
  }
  return null
}

/**
 * `codex debug models` carries the catalog's per-model context capacity (the app-server `model/list` does
 * not). Only user-selectable models are reported, matching the model list the probe shows.
 */
function contextRecords(stdout: string): ContextWindowLimitReading[] {
  let models: any[] = []
  try {
    const parsed = JSON.parse(stdout)
    if (Array.isArray(parsed?.models)) models = parsed.models
  } catch { /* old CLI or an error message */ }
  return models.flatMap((model): ContextWindowLimitReading[] => {
    const id = typeof model?.slug === 'string' && model.slug.trim() !== '' ? model.slug.trim() : null
    const maxTokens = numberFrom(model?.context_window)
    if (id === null || maxTokens === null || maxTokens <= 0 || model.visibility === 'hide') return []
    return [{ schemaVersion: 1, kind: 'context_window', provider: 'openai', model: id, scope: { kind: 'model', id }, maxTokens, usedTokens: null }]
  })
}

/**
 * One allowance window. ChatGPT plan windows are account-wide even when the current model consumes them,
 * so they stay account-scoped: `normalModelSlug` names the model a quota alias is displayed as, which is
 * not proof that the window is model-exclusive. The bucket id keeps separate metered buckets apart.
 */
function quotaRecord(window: any, accountScopeId: string | null): QuotaLimitReading | null {
  const used = numberFrom(window?.usedPercent)
  if (used === null) return null
  return {
    schemaVersion: 1,
    kind: 'quota',
    provider: 'openai',
    model: null,
    scope: { kind: 'account', id: accountScopeId },
    limit: PERCENT_CAP,
    used,
    unit: 'percent',
    window: windowFromMinutes(window?.windowDurationMins),
    resetAt: isoFromEpochSeconds(window?.resetsAt)
  }
}

function reasonFor(message: string): 'unsupported_version' | 'unauthenticated' | 'inaccessible' {
  if (/method not found|unknown method|not supported|does not exist/i.test(message)) return 'unsupported_version'
  if (/api.?key|not logged in|not signed in|login|auth/i.test(message)) return 'unauthenticated'
  return 'inaccessible'
}

/** A thread item → tool event. Command, file change and MCP calls get readable input/output; others pass through. */
function toolOf(item: any, done: boolean): ParsedEvent {
  const { id, type } = item
  const failed = item.status === 'failed' || item.status === 'declined'
  let name: string = type, input: unknown, output: string | undefined
  if (type === 'commandExecution') {
    name = 'shell'
    input = { command: item.command }
    output = (item.exitCode ? `Exit code ${item.exitCode}\n` : '') + (item.aggregatedOutput ?? '')
  } else if (type === 'fileChange') {
    name = 'edit'
    input = { path: item.changes.map((c: any) => c.path).join(', '), changes: item.changes }
    output = item.status
  } else if (type === 'mcpToolCall') {
    name = `${item.server}.${item.tool}`
    input = item.arguments
    output = item.error?.message ?? (item.result ? JSON.stringify(item.result.content) : undefined)
  } else {
    const { id: _, type: __, ...rest } = item
    input = rest
  }
  return done
    ? { kind: 'tool', id, name, output: ((failed ? `${item.status}: ` : '') + (output ?? '')).slice(0, MAX_TOOL_OUTPUT), done }
    : { kind: 'tool', id, name, input, done }
}

/**
 * Codex (`codex app-server`): one long-lived process speaking JSON-RPC (JSONL) on stdio. Startup is
 * initialize → thread/start (or thread/resume); each turn is a `turn/start` on that thread and ends with a
 * `turn/completed` notification. Turns need the thread id, so they wait in the parser until it is known.
 * Protocol: `codex app-server generate-ts`. See test/fixtures/codex-*.jsonl.
 *
 * Usage: `thread/tokenUsage/updated` (v2 `ThreadTokenUsageUpdatedNotification`) carries `{ threadId, turnId,
 * tokenUsage: { total, last, modelContextWindow } }` where `total` is cumulative for the whole thread and
 * `last` covers the turn. The parser reports one `cumulative` observation per completed turn from `total`,
 * before that turn's `turn_end`; `last` is derived from it, so it is not reported separately. A resumed thread
 * first replays the previous turn's snapshot with the *old* `turnId`: that turn never completes in this
 * process, so it produces no observation. The thread response supplies `modelProvider` and the resolved
 * `model`; the notification carries no provider, model, timestamp, duration or charge — those come from the
 * thread response and `turn/completed`.
 */
export const codex: Harness = {
  id: 'codex',
  name: 'Codex',
  bin: 'codex',
  loginArgs: ['login'],
  efforts: STATIC_EFFORTS,
  browser: { full: true, read: false },

  async probe(run) {
    const [v, a, m] = await Promise.all([run(['--version']), run(['login', 'status']), run(['debug', 'models'])])
    let listed: any[] = []
    try { listed = JSON.parse(m.stdout).models.filter((x: any) => x.visibility === 'list') } catch { /* old CLI */ }
    const loggedIn = a.code === 0
    return {
      version: v.code === 0 ? v.stdout.trim() : null,
      loggedIn,
      detail: loggedIn ? (a.stdout || a.stderr).trim() : 'Not signed in: run `codex login`',
      models: listed.map((x: any) => x.slug),
      ...codexEffortsOf(listed)
    }
  },

  async limits(run, rpc): Promise<LimitReport> {
    const [models, exchange] = await Promise.all([
      run(['debug', 'models']),
      rpc(['app-server'], RPC_LINES, { timeoutMs: 15_000 })
    ])

    const records: LimitReading[] = contextRecords(models.stdout)
    const gaps: LimitUnavailable[] = []
    if (records.length === 0) {
      gaps.push(unavailable('context_window', models.code === 0 ? 'malformed' : 'unsupported_version',
        models.code === 0 ? 'codex debug models listed no context windows' : models.stderr))
    }

    const response = responseById(exchange.stdout, 'limits')
    if (response === null) {
      throw new Error(`Codex app-server did not answer ${RATE_LIMIT_METHOD}: ${(exchange.stderr || 'no output').trim().slice(0, 200)}`)
    }
    if (response.error) {
      const message = String(response.error.message ?? 'request failed')
      const reason = reasonFor(message)
      for (const kind of ['quota', 'remaining_allowance', 'spend'] as const) gaps.push(unavailable(kind, reason, message))
      if (records.length === 0) throw new Error(`Codex ${RATE_LIMIT_METHOD} failed: ${message}`)
      return { records, unavailable: gaps }
    }

    const payload = response.result ?? {}
    const accountId = typeof payload.accountId === 'string' && payload.accountId.trim() !== '' ? payload.accountId : null
    const byId = payload.rateLimitsByLimitId && typeof payload.rateLimitsByLimitId === 'object'
      ? Object.values(payload.rateLimitsByLimitId)
      : []
    // The multi-bucket view wins when it has entries; otherwise fall back to the single-bucket view.
    const buckets: any[] = byId.length > 0 ? byId : payload.rateLimits ? [payload.rateLimits] : []

    let quotaCount = 0
    for (const bucket of buckets) {
      const bucketId = typeof bucket?.limitId === 'string' && bucket.limitId.trim() !== '' ? bucket.limitId : null
      // Account + bucket, so two metered buckets of the same account never collapse into one key.
      const accountScopeId = accountId !== null && bucketId !== null ? `${accountId}/${bucketId}` : accountId ?? bucketId
      for (const window of [bucket?.primary, bucket?.secondary]) {
        const record = quotaRecord(window, accountScopeId)
        if (record !== null) { records.push(record); quotaCount++ }
      }

      // A credit balance is a remaining amount, not a plan percentage. `unlimited` means no cap to report.
      const credits = bucket?.credits
      if (credits && credits.unlimited !== true) {
        const balance = numberFrom(credits.balance)
        if (balance !== null) {
          records.push({
            schemaVersion: 1, kind: 'remaining_allowance', provider: 'openai', model: null,
            scope: { kind: 'account', id: accountScopeId }, remaining: balance, unit: 'credits', window: null, resetAt: null
          })
        }
      }

      // The spend-control cap is only a spend limit when it is denominated in money; credits stay a quota.
      const individual = bucket?.individualLimit
      if (individual) {
        const limit = individual.limit === 'unlimited' ? null : numberFrom(individual.limit)
        const used = numberFrom(individual.used)
        const resetAt = isoFromEpochSeconds(individual.resetsAt)
        if (limit !== null || used !== null) {
          if (individual.unit === 'usd') {
            records.push({
              schemaVersion: 1, kind: 'spend', provider: 'openai', model: null,
              scope: { kind: 'account', id: accountScopeId }, limit, spent: used, currency: 'USD', window: null, resetAt
            })
          } else {
            records.push({
              schemaVersion: 1, kind: 'quota', provider: 'openai', model: null,
              scope: { kind: 'account', id: accountScopeId }, limit, used, unit: 'credits', window: null, resetAt
            })
          }
        }
      }
    }

    if (quotaCount === 0) {
      gaps.push(unavailable('quota', 'malformed', 'the rate-limit response contained no allowance window'))
    }
    // ChatGPT subscription responses carry no API request-rate limit; only the plan windows above.
    gaps.push(unavailable('api_rate', 'unsupported', 'Codex reports plan allowance windows, not API request rates'))
    if (records.length === 0) throw new Error('Codex returned no usable limit data')
    return { records, unavailable: gaps }
  },

  sessionArgs: () => ['app-server'],

  promptNote: (permission) => permission !== 'full'
    ? '(Effective permission: read-only. The sandbox blocks file writes and network access; shell commands may run but can only read. If a required action is blocked, report what is needed and why you could not perform it.)'
    : '',

  parser({ model, permission, resume, browser, effort }) {
    // Fail closed: anything but an explicit 'full' gets the read-only sandbox, and never asks: nobody can answer.
    const full = permission === 'full'
    const config = !full ? READ_ONLY_CONFIG : browser ? {
      mcp_servers: {
        baton_browser: {
          url: browser.url,
          bearer_token_env_var: 'BATON_BROWSER_TOKEN',
          // Baton's own server: run its tools without a prompt, since a headless session cannot answer one.
          default_tools_approval_mode: 'approve'
        }
      }
    } : undefined
    const settings = {
      approvalPolicy: full ? 'on-request' : 'never',
      sandbox: full ? 'danger-full-access' : 'read-only',
      ...(config ? { config } : {}),
      ...(model ? { model } : {})
    }
    let thread: string | undefined
    let provider: string | null = null // from the thread response; the usage notification does not carry it
    let resolvedModel: string | null = null
    let activeTurn: string | undefined // the turn started in this process, waiting for its turn/completed
    let usage: { turnId: string; tokens: TokenCounts } | undefined // latest snapshot for the active turn
    let queued: unknown[][] = [] // turn inputs sent before the thread exists
    let last = '' // last agent message of the current turn
    let n = 0
    // The effort rides on each turn (new and resumed threads alike); the thread settings above stay as they are.
    const turnStart = (input: unknown[]) =>
      JSON.stringify({ id: `turn-${++n}`, method: 'turn/start', params: { threadId: thread, input, ...(effort ? { effort } : {}) } })

    return {
      startup: [
        JSON.stringify({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'baton', title: 'Baton', version: '1' }, capabilities: null } }),
        JSON.stringify({ method: 'initialized' }),
        JSON.stringify(resume
          ? { id: 'thread', method: 'thread/resume', params: { threadId: resume, ...settings } }
          : { id: 'thread', method: 'thread/start', params: settings })
      ],

      turn(text, attachments) {
        // Images go in as local files Codex reads itself; other attachments are listed by path in the prompt text.
        const input = [...(attachments ?? []).filter(isImage).map((a) => ({ type: 'localImage', path: a.path })), { type: 'text', text }]
        if (thread) return [turnStart(input)]
        queued.push(input)
        return []
      },

      line(line): ParsedEvent[] {
        let e: any
        try { e = JSON.parse(line) } catch { return [{ kind: 'info', text: line }] }
        // A request from the server (an approval, a question): nobody can answer in a headless session.
        if (e.id != null && e.method) {
          if (full && AUTO_ACCEPT[e.method]) return [{ kind: 'reply', line: JSON.stringify({ id: e.id, result: { decision: AUTO_ACCEPT[e.method] } }) }]
          const params = e.params
          const meta = params?._meta
          if (full && thread && params?.threadId === thread && e.method === 'mcpServer/elicitation/request'
            && params.mode === 'form'
            && meta?.connector_id === 'computer-use' && meta.codex_approval_kind === 'mcp_tool_call'
            && Array.isArray(meta.persist) && meta.persist.includes('session')
            && typeof params.message === 'string' && params.message.trim()) {
            return [{
              kind: 'approval', id: e.id, message: params.message.slice(0, 1000),
              detail: typeof meta.subtitle === 'string' ? meta.subtitle.slice(0, 1000) : undefined,
              reply: (action) => JSON.stringify({ id: e.id, result: {
                action, content: null, _meta: action === 'accept' ? { persist: 'session' } : null
              } })
            }]
          }
          return [
            { kind: 'reply', line: JSON.stringify({ id: e.id, error: { code: -32000, message: 'Headless session: no one can answer' } }) },
            { kind: 'info', text: `Codex asked for ${e.method}: declined (no one can answer in a headless session)` }
          ]
        }
        if (e.method === 'serverRequest/resolved' && e.params?.threadId === thread) {
          return [{ kind: 'approval_resolved', id: e.params.requestId }]
        }
        if (e.id === 'thread') {
          if (e.error) return [{ kind: 'turn_end', ok: false, response: '', error: `Could not start the Codex thread: ${e.error.message}` }]
          thread = e.result.thread.id
          provider = e.result.modelProvider ?? e.result.thread?.modelProvider ?? null
          resolvedModel = e.result.model ?? e.result.thread?.model ?? null
          const out: ParsedEvent[] = [{ kind: 'session', id: thread! }, ...queued.map((t): ParsedEvent => ({ kind: 'reply', line: turnStart(t) }))]
          queued = []
          return out
        }
        if (e.error) return [{ kind: 'turn_end', ok: false, response: '', error: e.error.message || 'Request failed' }]
        // Our own turn/start reply also names the turn, in case an older CLI omits turn/started.
        if (typeof e.id === 'string' && e.id.startsWith('turn-') && e.result?.turn?.id) activeTurn = e.result.turn.id
        const p = e.params ?? {}
        switch (e.method) {
          case 'turn/started':
            if (p.turn?.id) activeTurn = p.turn.id
            return []
          case 'thread/tokenUsage/updated': {
            const turnId = typeof p.turnId === 'string' ? p.turnId : undefined
            // A resumed thread re-sends the last snapshot, tagged with a turn this process never ran: ignore it.
            if (!turnId || (activeTurn && turnId !== activeTurn)) return []
            const breakdown = p.tokenUsage?.total
            if (!breakdown) return []
            usage = { turnId, tokens: tokenCounts(breakdown) }
            return []
          }
          case 'item/agentMessage/delta':
            return p.delta ? [{ kind: 'text', text: p.delta, messageId: p.itemId }] : []
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta':
            return p.delta ? [{ kind: 'thinking', text: p.delta }] : []
          case 'item/started':
            return NOT_TOOLS.has(p.item?.type) ? [] : [toolOf(p.item, false)]
          case 'item/completed':
            if (p.item?.type === 'agentMessage') {
              last = p.item.text ?? ''
              return p.item.id ? [{ kind: 'message_end', messageId: p.item.id, text: last }] : []
            }
            return NOT_TOOLS.has(p.item?.type) ? [] : [toolOf(p.item, true)]
          case 'turn/completed': {
            const t = p.turn ?? {}
            const ok = t.status === 'completed'
            const events: ParsedEvent[] = []
            // One observation per completed turn that reported usage, before its turn_end. No payload, no observation.
            if (usage && (t.id === undefined || usage.turnId === t.id) && hasReportedTokens(usage.tokens)) {
              const turnId = usage.turnId
              events.push({
                kind: 'usage',
                usage: normalizeHarnessUsage(p, {
                  // Native thread + turn identity, so an exact replay keeps its id and a new turn gets a new one.
                  eventId: derivedUsageEventId('codex', [thread, turnId, usage.tokens]),
                  semantics: 'cumulative',
                  sessionId: thread ?? null,
                  observedAt: timestampOf(t.completedAt),
                  durationMs: typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) ? t.durationMs : null,
                  // The requested model stays unset: the session's `SessionUsageContext.requestedModel` is authoritative.
                  model: { provider, resolvedModel },
                  tokens: usage.tokens,
                  charge: null,
                  billingBasis: 'unknown'
                })
              })
            }
            usage = undefined
            activeTurn = undefined
            events.push({ kind: 'turn_end', ok, response: last, error: ok ? undefined : t.error?.message || `Turn ${t.status}` })
            last = ''
            return events
          }
          case 'error':
            return [{ kind: 'info', text: `${p.willRetry ? 'Retrying after error' : 'Error'}: ${p.error?.message ?? ''}` }]
          case 'warning':
          case 'configWarning':
            return [{ kind: 'info', text: p.message ?? p.summary ?? JSON.stringify(p) }]
          case 'thread/compacted':
            return [{ kind: 'info', text: 'Compacted the conversation' }]
          default:
            return []
        }
      }
    }
  }
}
