import type { TokenCounts } from '../../shared/analytics'
import type { Harness, ParsedEvent } from './types'
import { derivedUsageEventId, hasReportedTokens, normalizeHarnessUsage, usageTimestamp } from './usage'

const MAX_TOOL_OUTPUT = 20_000
/**
 * Read-only: Codex's read-only sandbox (shell commands run but cannot write or reach the network), plus no
 * MCP servers, apps, plugins, computer or browser use, which act outside that sandbox.
 */
const READ_ONLY_CONFIG = { mcp_servers: {}, features: { apps: false, plugins: false, computer_use: false, browser_use: false } }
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

  async probe(run) {
    const [v, a, m] = await Promise.all([run(['--version']), run(['login', 'status']), run(['debug', 'models'])])
    let models: string[] = []
    try { models = JSON.parse(m.stdout).models.filter((x: any) => x.visibility === 'list').map((x: any) => x.slug) } catch { /* old CLI */ }
    const loggedIn = a.code === 0
    return {
      version: v.code === 0 ? v.stdout.trim() : null,
      loggedIn,
      detail: loggedIn ? (a.stdout || a.stderr).trim() : 'Not signed in: run `codex login`',
      models
    }
  },

  sessionArgs: () => ['app-server'],

  promptNote: (permission) => permission !== 'full'
    ? '\n\n(Read-only session: the sandbox blocks file edits, writes and network access. Shell commands can only read. Don\'t work around it: describe the changes needed instead of making them.)'
    : '',

  parser({ model, permission, resume }) {
    // Fail closed: anything but an explicit 'full' gets the read-only sandbox, and never asks: nobody can answer.
    const full = permission === 'full'
    const settings = {
      approvalPolicy: full ? 'on-request' : 'never',
      sandbox: full ? 'danger-full-access' : 'read-only',
      ...(full ? {} : { config: READ_ONLY_CONFIG }),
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
    const turnStart = (input: unknown[]) =>
      JSON.stringify({ id: `turn-${++n}`, method: 'turn/start', params: { threadId: thread, input } })

    return {
      startup: [
        JSON.stringify({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'baton', title: 'Baton', version: '1' }, capabilities: null } }),
        JSON.stringify({ method: 'initialized' }),
        JSON.stringify(resume
          ? { id: 'thread', method: 'thread/resume', params: { threadId: resume, ...settings } }
          : { id: 'thread', method: 'thread/start', params: settings })
      ],

      turn(text) {
        const input = [{ type: 'text', text }]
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
          return [
            { kind: 'reply', line: JSON.stringify({ id: e.id, error: { code: -32000, message: 'Headless session: no one can answer' } }) },
            { kind: 'info', text: `Codex asked for ${e.method}: declined (no one can answer in a headless session)` }
          ]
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
            return p.delta ? [{ kind: 'text', text: p.delta }] : []
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta':
            return p.delta ? [{ kind: 'thinking', text: p.delta }] : []
          case 'item/started':
            return NOT_TOOLS.has(p.item?.type) ? [] : [toolOf(p.item, false)]
          case 'item/completed':
            if (p.item?.type === 'agentMessage') last = p.item.text ?? ''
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
