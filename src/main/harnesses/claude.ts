import {
  hasReportedTokens,
  normalizeHarnessUsage,
  derivedUsageEventId,
  sumTokenCounts,
  usageTimestamp
} from './usage'
import { normalizeCharge, normalizeTokenCounts, type Charge, type TokenCounts } from '../../shared/analytics'
import type { LimitReport, QuotaLimitReading } from '../../shared/limits'
import { PERCENT_CAP, resetFromText, slug, unavailable } from './limits-util'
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
/** `/usage` is a local command: it refreshes the account allowance without starting a model turn. */
const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence']
/** One allowance row, e.g. `Current week (all models): 100% used · resets Dec 12 at 10am (Africa/Cairo)`. */
const USAGE_ROW = /^Current (session|week)(?:\s+\(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(?:\s*[·•]\s*resets?\s+(.+))?$/i

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: string | Block[]; is_error?: boolean }

const textOf = (c: string | Block[] | undefined) =>
  typeof c === 'string' ? c : (c ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')

/**
 * `/usage` prints human-readable allowance rows, not JSON limits. Each row becomes its own quota so an
 * account with a weekly all-model row and a weekly model-specific row keeps both, instead of one being
 * folded into the other. `percent` is what the CLI reports; the absolute token allowance is not exposed.
 */
function usageRecords(text: string, now: Date, accountId: string | null): QuotaLimitReading[] {
  const records: QuotaLimitReading[] = []
  for (const raw of text.split('\n')) {
    const match = USAGE_ROW.exec(raw.trim())
    if (!match) continue
    const used = Number(match[3])
    if (!Number.isFinite(used)) continue
    const label = match[2]?.trim() ?? null
    // "all models" is the account row; any other label ("Sonnet only") is that model family's row.
    const model = label !== null && !/^all models$/i.test(label) ? (slug(label.replace(/\s+only$/i, '')) ?? slug(label)) : null
    records.push({
      schemaVersion: 1,
      kind: 'quota',
      provider: 'anthropic',
      model,
      scope: model !== null ? { kind: 'model', id: model } : { kind: 'account', id: accountId },
      limit: PERCENT_CAP,
      used,
      unit: 'percent',
      window: match[1].toLowerCase() === 'session' ? 'session' : 'week',
      resetAt: resetFromText(match[4], now)
    })
  }
  return records
}

function authOf(stdout: string): { loggedIn?: boolean; orgId?: string; storedLoginOrganizationUuid?: string } {
  try { return JSON.parse(stdout) } catch { return {} }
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

  async limits(run): Promise<LimitReport> {
    const now = new Date()
    const authResult = await run(['auth', 'status'])
    const auth = authOf(authResult.stdout)
    if (auth.loggedIn !== true) {
      // A CLI that cannot answer `auth status` at all is different from one that says "signed out".
      if (!authResult.stdout.trim()) {
        const detail = (authResult.stderr || 'no output').trim().slice(0, 200)
        throw new Error(`Could not read Claude Code sign-in state: ${detail}`)
      }
      throw new Error('Not signed in: run `claude auth login`')
    }
    const accountId = auth.orgId ?? auth.storedLoginOrganizationUuid ?? null

    // JSON first: one result object. stream-json is only a fallback for a CLI whose JSON mode is unusable.
    let result: any
    const json = await run(USAGE_ARGS)
    try {
      result = JSON.parse(json.stdout)
    } catch {
      const stream = await run(['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'])
      const lines = stream.stdout.split('\n').filter(Boolean)
      for (const line of lines.reverse()) {
        try {
          const parsed = JSON.parse(line)
          if (parsed?.type === 'result') { result = parsed; break }
        } catch { /* not a JSON line */ }
      }
      if (result === undefined) {
        throw new Error(`Could not read Claude Code usage: ${(json.stderr || stream.stderr || 'unexpected output').trim().slice(0, 200)}`)
      }
    }

    if (result.is_error === true) {
      const detail = typeof result.result === 'string' ? result.result : 'the CLI reported an error'
      throw new Error(`Claude Code usage failed: ${detail.trim().slice(0, 200)}`)
    }
    // A model turn (`num_turns > 0`) means `/usage` was not handled locally: an older CLI sent it to the model.
    if (typeof result.num_turns === 'number' && result.num_turns > 0) {
      throw new Error('This Claude Code version does not implement /usage: it was sent to the model')
    }
    const text = typeof result.result === 'string' ? result.result : ''
    const records = usageRecords(text, now, accountId)
    if (records.length === 0) throw new Error('Claude Code /usage returned no allowance rows')

    return {
      records,
      // Context capacity, API request rate limits and spend caps are not in the /usage payload.
      unavailable: [
        unavailable('context_window', 'unsupported', 'Claude Code /usage does not report context capacity'),
        unavailable('api_rate', 'unsupported', 'Claude Code /usage does not report API request rate limits'),
        unavailable('spend', 'unsupported', 'Claude Code /usage does not report a spend cap')
      ]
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
    let model: string | undefined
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
            if (e.subtype === 'init' && e.model) model = e.model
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
                if (ev.message.model) model = ev.message.model
              }
            }
            if (ev?.type === 'message_delta' && ev.usage) {
              const id = e.api_message_id ?? ev.message?.id ?? e.uuid
              if (id) {
                const record = messages.get(id) ?? { usage: null, final: false, timestamp: null }
                record.usage = normalizeTokenCounts(ev)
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
            if (e.message?.model) model = e.message.model
            const timestamp = usageTimestamp(e.timestamp)
            if (timestamp) lastTimestamp = timestamp
            const id = e.message?.id
            if (id) {
              const record = messages.get(id) ?? { usage: null, final: false, timestamp: null }
              if (!record.final && record.usage === null) record.usage = normalizeTokenCounts(e.message)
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
            const resultHasUsage = e.usage !== undefined && hasReportedTokens(normalizeTokenCounts(e))
            const tokens = resultHasUsage
              ? normalizeTokenCounts(e)
              : sumTokenCounts([...messages.values()].flatMap((m) => (m.usage ? [m.usage] : [])))
            const reported = normalizeCharge(e)
            // Without a conversation total, the result cost is a per-process running total: count only the step.
            const charge = resultHasUsage || reported === null || lastResultCharge === null
              ? reported
              : reported.currency === lastResultCharge.currency && reported.amount >= lastResultCharge.amount
                ? { ...reported, amount: reported.amount - lastResultCharge.amount }
                : reported
            if (reported !== null) lastResultCharge = reported
            if (hasReportedTokens(tokens) || charge !== null) {
              const observedAt = usageTimestamp(e.timestamp) ?? lastTimestamp
              const resolvedModel = model ?? (e.modelUsage ? Object.keys(e.modelUsage)[0] : undefined)
              const eventId = typeof e.uuid === 'string' && e.uuid
                ? `claude:result:${e.uuid}`
                : derivedUsageEventId('claude', [e.session_id ?? sessionId, resolvedModel, observedAt, tokens, reported])
              events.push({
                kind: 'usage',
                usage: normalizeHarnessUsage(e, {
                  eventId,
                  semantics: resultHasUsage ? 'cumulative' : 'incremental',
                  sessionId: e.session_id ?? sessionId ?? null,
                  observedAt,
                  durationMs: typeof e.duration_ms === 'number' ? e.duration_ms : null,
                  model: { resolvedModel: resolvedModel ?? null },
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
