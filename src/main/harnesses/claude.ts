import {
  hasReportedTokens,
  normalizeHarnessUsage,
  derivedUsageEventId,
  sumTokenCounts,
  usageTimestamp
} from './usage'
import {
  TOKEN_CATEGORIES,
  emptyTokenCounts,
  normalizeCharge,
  normalizeTokenCounts,
  type Charge,
  type TokenCounts
} from '../../shared/analytics'
import type { Harness, ParsedEvent } from './types'

/**
 * Read-only: only Claude Code's built-in read tools exist in the session (Bash, Edit, Write, Agent… are
 * not loaded, so calls to them fail), no MCP servers, and the repo's own .claude/settings*.json is ignored:
 * print mode skips the workspace-trust prompt, so its hooks would otherwise run shell commands.
 */
const READ_ONLY_ARGS = ['--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--setting-sources', 'user']
const MAX_TOOL_OUTPUT = 20_000
/** Model aliases the CLI resolves to the latest version; any full model id works too. */
const MODELS = ['opus', 'sonnet', 'haiku', 'fable']

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: string | Block[]; is_error?: boolean }
type JsonRecord = Record<string, unknown>

const textOf = (c: string | Block[] | undefined) =>
  typeof c === 'string' ? c : (c ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')

const recordOf = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null

const nonNegative = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/** Claude tags an API-error reply with this synthetic model: it is not a resolved identity. */
const usableModel = (value: unknown): string | null => {
  const model = typeof value === 'string' ? value.trim() : ''
  return model === '' || model === '<synthetic>' ? null : model
}

/** Claude nests reasoning under `output_tokens_details.thinking_tokens` (or the camel-case variant). */
function claudeTokenCounts(raw: unknown): TokenCounts {
  const counts = normalizeTokenCounts(raw)
  if (counts.reasoning !== null) return counts

  const record = recordOf(raw)
  const sources = [
    record,
    recordOf(record?.usage),
    recordOf(record?.tokens),
    recordOf(recordOf(record?.message)?.usage)
  ]
  for (const source of sources) {
    const details = recordOf(source?.output_tokens_details) ?? recordOf(source?.outputTokensDetails)
    const reasoning = nonNegative(details?.thinking_tokens) ?? nonNegative(details?.thinkingTokens)
    if (reasoning !== null) return { ...counts, reasoning }
  }
  return counts
}

interface ModelUsageEntry {
  model: string | null
  tokens: TokenCounts
  /** The provider-reported cost for this model, when present and usable. */
  cost: number | null
}

function modelUsageEntries(raw: unknown): ModelUsageEntry[] {
  const usage = recordOf(recordOf(raw)?.modelUsage)
  if (!usage) return []
  return Object.entries(usage).flatMap(([key, value]) => {
    const entry = recordOf(value)
    if (!entry) return []
    return [{
      model: usableModel(key),
      tokens: claudeTokenCounts(entry),
      cost: nonNegative(entry.costUSD) ?? nonNegative(entry.costUsd) ?? nonNegative(entry.cost_usd)
    }]
  })
}

/** Result usage is authoritative; modelUsage only fills categories the result omitted. */
function fillMissingTokens(primary: TokenCounts, fallback: TokenCounts): TokenCounts {
  const merged = emptyTokenCounts()
  for (const category of TOKEN_CATEGORIES) merged[category] = primary[category] ?? fallback[category]
  return merged
}

/** `total_cost_usd` wins; when only per-model costs exist, their reported values are summed. */
function resultCharge(raw: unknown, modelEntries: ModelUsageEntry[]): Charge {
  const reported = normalizeCharge(raw)
  if (reported !== null) return reported
  const costs = modelEntries.flatMap((entry) => entry.cost === null ? [] : [entry.cost])
  if (costs.length === 0) return null
  return { amount: costs.reduce((sum, cost) => sum + cost, 0), currency: 'USD', source: 'harness' }
}

/**
 * Claude Code (`claude -p --input-format stream-json`): one process, a stream-json user message per turn on
 * stdin, Agent SDK messages on stdout; each turn ends with a `result` message. Closing stdin ends the process.
 * See test/fixtures/claude-*.jsonl.
 */
export const claude: Harness = {
  id: 'claude',
  name: 'Claude Code',
  bin: 'claude',
  loginArgs: ['auth', 'login'],
  // Background subagents and shell commands end the turn (`result`) while they still run, then start a turn of
  // their own when they finish. Baton reads a turn end as "your move", so keep everything in the foreground.
  env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },

  async probe(run) {
    const [v, a] = await Promise.all([run(['--version']), run(['auth', 'status'])])
    let auth: { loggedIn?: boolean; authMethod?: string } = {}
    try { auth = JSON.parse(a.stdout) } catch { /* not signed in, or an old CLI */ }
    const loggedIn = auth.loggedIn === true
    return {
      version: v.code === 0 ? v.stdout.trim() : null,
      loggedIn,
      detail: loggedIn ? `Signed in (${auth.authMethod ?? 'unknown method'})` : 'Not signed in: run `claude auth login`',
      models: loggedIn ? MODELS : []
    }
  },

  sessionArgs({ model, permission, resume }) {
    return [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose', // required for stream-json output in print mode
      '--include-partial-messages', // stream text as it's written
      // Nobody can answer a permission prompt in a headless session: deny instead of waiting forever.
      '--permission-prompts', 'none',
      ...(model ? ['--model', model] : []),
      ...(resume ? ['--resume', resume] : []),
      // Fail closed: anything but an explicit 'full' gets the read-only tool set.
      ...(permission === 'full' ? ['--permission-mode', 'bypassPermissions'] : READ_ONLY_ARGS)
    ]
  },

  encodeTurn: (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }),

  promptNote: (permission) => permission !== 'full'
    ? '\n\n(Read-only session: only the Read, Grep and Glob tools are available. You cannot edit files or run commands.)'
    : '',

  parser() {
    let sessionId: string | undefined
    let initModel: string | undefined
    let latestModel: string | undefined
    let lastTimestamp: string | null = null
    let lastResultCharge: Charge = null // the previous result's cumulative cost, for the incremental fallback
    // Usage arrives mirrored on stream records: one entry per API message, final usage winning over partials.
    const messages = new Map<string, { usage: TokenCounts | null; final: boolean; timestamp: string | null }>()
    const names = new Map<string, string>() // tool_use id → tool name, for its result
    return {
      line(line): ParsedEvent[] {
        let e: any
        try { e = JSON.parse(line) } catch { return [{ kind: 'info', text: line }] }
        switch (e.type) {
          case 'system':
            // `init` repeats at the start of every turn.
            if (e.subtype === 'init') initModel = usableModel(e.model) ?? initModel
            if (e.subtype === 'init' && e.session_id && e.session_id !== sessionId) {
              sessionId = e.session_id
              return [{ kind: 'session', id: e.session_id }]
            }
            return []
          case 'stream_event': {
            const ev = e.event
            if (ev?.type === 'message_start' && ev.message) {
              const id = ev.message.id ?? e.api_message_id
              if (id) {
                // Do not take the initial (partial) usage: `message_delta` carries the final counts.
                if (!messages.has(id)) messages.set(id, { usage: null, final: false, timestamp: null })
                latestModel = usableModel(ev.message.model) ?? latestModel
              }
            }
            if (ev?.type === 'message_delta' && ev.usage) {
              const id = e.api_message_id ?? ev.message?.id ?? e.uuid
              if (id) {
                const record = messages.get(id) ?? { usage: null, final: false, timestamp: null }
                record.usage = claudeTokenCounts(ev)
                record.final = true
                messages.set(id, record)
              }
            }
            const d = ev?.type === 'content_block_delta' ? ev.delta : undefined
            if (d?.type === 'text_delta' && d.text) return [{ kind: 'text', text: d.text }]
            if (d?.type === 'thinking_delta' && d.thinking) return [{ kind: 'thinking', text: d.thinking }]
            return []
          }
          case 'assistant': { // complete messages: text already streamed above, so only tool calls
            latestModel = usableModel(e.message?.model) ?? latestModel
            const timestamp = usageTimestamp(e.timestamp)
            if (timestamp) lastTimestamp = timestamp
            const id = e.message?.id
            if (id) {
              const record = messages.get(id) ?? { usage: null, final: false, timestamp: null }
              if (!record.final && record.usage === null) record.usage = claudeTokenCounts(e.message)
              record.timestamp ??= timestamp
              messages.set(id, record)
            }
            return (e.message?.content as Block[] ?? []).filter((b) => b.type === 'tool_use').map((b): ParsedEvent => {
              names.set(b.id!, b.name!)
              return { kind: 'tool', id: b.id!, name: b.name!, input: b.input, done: false }
            })
          }
          case 'user': {
            const content = e.message?.content
            if (!Array.isArray(content)) return []
            return (content as Block[]).filter((b) => b.type === 'tool_result').map((b): ParsedEvent => ({
              kind: 'tool',
              id: b.tool_use_id!,
              name: names.get(b.tool_use_id!) ?? 'tool',
              output: ((b.is_error ? 'Error: ' : '') + textOf(b.content)).slice(0, MAX_TOOL_OUTPUT),
              done: true
            }))
          }
          case 'result': {
            const ok = e.subtype === 'success' && !e.is_error
            const response = typeof e.result === 'string' ? e.result : ''
            const events: ParsedEvent[] = []
            const resultTokens = claudeTokenCounts(e)
            const modelEntries = modelUsageEntries(e)
            const modelTokens = sumTokenCounts(modelEntries.map((entry) => entry.tokens))
            const resultHasUsage = hasReportedTokens(resultTokens)
            const modelHasUsage = hasReportedTokens(modelTokens)
            // Result totals are cumulative; modelUsage is a complete, equally cumulative source.
            const cumulative = resultHasUsage || modelHasUsage || modelEntries.some((entry) => entry.cost !== null)
            const tokens = resultHasUsage
              ? fillMissingTokens(resultTokens, modelTokens)
              : modelHasUsage
                ? modelTokens
                : sumTokenCounts([...messages.values()].flatMap((m) => (m.usage ? [m.usage] : [])))
            const reported = resultCharge(e, modelEntries)
            // Without a conversation total, the result cost is a per-process running total: count only the step.
            const charge = cumulative || reported === null || lastResultCharge === null
              ? reported
              : reported.currency === lastResultCharge.currency && reported.amount >= lastResultCharge.amount
                ? { ...reported, amount: reported.amount - lastResultCharge.amount }
                : reported
            if (reported !== null) lastResultCharge = reported
            if (hasReportedTokens(tokens) || charge !== null) {
              const observedAt = usageTimestamp(e.timestamp) ?? lastTimestamp
              const resolvedModel = (modelEntries.length === 1 ? modelEntries[0].model : null)
                ?? usableModel(latestModel)
                ?? usableModel(initModel)
              const resultId = usableModel(e.uuid)
              const eventId = resultId
                ? `claude:result:${resultId}`
                : derivedUsageEventId('claude', [
                    e.session_id ?? sessionId ?? null,
                    e.timestamp ?? null,
                    e.num_turns ?? null,
                    e.duration_ms ?? null,
                    e.result ?? null,
                    tokens,
                    reported
                  ])
              events.push({
                kind: 'usage',
                usage: normalizeHarnessUsage(e, {
                  eventId,
                  semantics: cumulative ? 'cumulative' : 'incremental',
                  sessionId: e.session_id ?? sessionId ?? null,
                  observedAt,
                  durationMs: nonNegative(e.duration_ms),
                  model: { resolvedModel },
                  tokens,
                  charge
                })
              })
            }
            messages.clear()
            events.push({ kind: 'turn_end', ok, response, error: ok ? undefined : response || e.errors?.join('\n') || e.subtype })
            return events
          }
          default:
            return []
        }
      }
    }
  }
}
