import { randomBytes } from 'node:crypto'
import {
  hasReportedTokens,
  normalizeHarnessUsage,
  derivedUsageEventId,
  sumTokenCounts,
  usageTimestamp
} from './usage'
import { TOKEN_CATEGORIES, emptyTokenCounts, normalizeCharge, normalizeTokenCounts, type Charge, type TokenCounts } from '../../shared/usage/observations'

import type { LimitReport, QuotaLimitReading } from '../../shared/usage/limits'
import { PERCENT_CAP, resetFromText, slug, unavailable } from './limits-util'
import { INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES, MAX_INLINE_PDF_BYTES, readInlineMedia, type Harness, type HarnessAttachment, type ParsedEvent } from './types'

const INLINE_PDF_MIMES = new Set(['application/pdf'])

/**
 * Read-only: only Claude Code's built-in read tools exist in the session (Bash, Edit, Write, Agent… are
 * not loaded, so calls to them fail). Strict MCP config limits the session to the supplied Baton
 * server, if any. The repo's own .claude/settings*.json is ignored:
 * print mode skips the workspace-trust prompt, so its hooks would otherwise run shell commands.
 */
const READ_ONLY_ARGS = ['--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--setting-sources', 'user']
const MAX_TOOL_OUTPUT = 20_000
/** Model aliases the CLI resolves to the latest version; any full model id works too. */
const MODELS = ['opus', 'sonnet', 'haiku', 'fable']

/** `/usage` is a local command: it refreshes the account allowance without starting a model turn. */
const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence']
/** One allowance row, e.g. `Current week (all models): 100% used · day 7 of 7 · resets Dec 12 at 10am (Africa/Cairo)`. */
const USAGE_ROW = /^Current (session|week)(?:\s+\(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used\b(.*)$/i
/** The reset clause may follow other details, such as `day 7 of 7`. */
const RESET_CLAUSE = /(?:^|[·•])\s*resets?\s+(.+?)\s*$/i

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
      resetAt: resetFromText(RESET_CLAUSE.exec(match[4] ?? '')?.[1] ?? null, now)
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
  browser: { full: true, read: true },
  loginArgs: ['auth', 'login'],
  // `claude --help` (2.1.355): `--effort <level>` (low, medium, high, xhigh, max). No per-model levels are reported.
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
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

  sessionArgs({ model, permission, resume, addDirs, browser, effort }) {
    const full = permission === 'full'
    const mcpArgs = browser ? ['--mcp-config', JSON.stringify({
      mcpServers: {
        baton_browser: {
          type: 'http',
          url: browser.url,
          headers: { Authorization: 'Bearer ${BATON_BROWSER_TOKEN}' }
        }
      }
    })] : []
    return [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose', // required for stream-json output in print mode
      '--include-partial-messages', // stream text as it's written
      // Nobody can answer a permission prompt in a headless session: deny instead of waiting forever.
      '--permission-prompts', 'none',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(resume ? ['--resume', resume] : []),
      ...(addDirs?.flatMap((d) => ['--add-dir', d]) ?? []),
      // Fail closed: anything but an explicit 'full' gets the read-only tool set.
      ...(full ? ['--permission-mode', 'bypassPermissions'] : READ_ONLY_ARGS),
      ...mcpArgs,
      ...(browser && !full ? ['--allowedTools', 'mcp__baton_browser'] : [])
    ]
  },

  encodeTurn(text: string, attachments?: HarnessAttachment[]) {
    const blocks: unknown[] = []
    for (const a of attachments ?? []) {
      const img = readInlineMedia(a.path, INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES)
      if (img) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })
        continue
      }
      const pdf = readInlineMedia(a.path, INLINE_PDF_MIMES, MAX_INLINE_PDF_BYTES)
      if (pdf) {
        blocks.push({ type: 'document', source: { type: 'base64', media_type: pdf.mediaType, data: pdf.data } })
      }
    }
    const content = blocks.length > 0 ? [...blocks, { type: 'text', text }] : text
    return JSON.stringify({ type: 'user', message: { role: 'user', content } })
  },

  promptNote: (permission) => permission !== 'full'
    ? '(Effective permission: read-only. File writes are unavailable; no command or network tool is available. If a required action is blocked, report what is needed and why you could not perform it.)'
    : '',

  parser() {
    let sessionId: string | undefined
    let initModel: string | undefined
    let latestModel: string | undefined
    let lastTimestamp: string | null = null
    let lastResultCharge: Charge = null // the previous result's cumulative cost, for the incremental fallback
    // Usage arrives mirrored on stream records: one entry per API message, final usage winning over partials.
    const messages = new Map<string, { usage: TokenCounts | null; final: boolean; timestamp: string | null }>()
    const streamingMessages = new Map<string | null, string>()
    const assistantText = new Map<string, string>()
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
            const parent = e.parent_tool_use_id ?? null
            if (ev?.type === 'message_start' && ev.message) {
              const id = ev.message.id ?? e.api_message_id
              if (id) {
                streamingMessages.set(parent, id)
                // Do not take the initial (partial) usage: `message_delta` carries the final counts.
                if (!messages.has(id)) messages.set(id, { usage: null, final: false, timestamp: null })
                latestModel = usableModel(ev.message.model) ?? latestModel
              }
            }
            if (ev?.type === 'message_stop') streamingMessages.delete(parent)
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
            if (d?.type === 'text_delta' && d.text) {
              const messageId = e.api_message_id ?? streamingMessages.get(parent)
              return [{ kind: 'text', text: d.text, ...(messageId ? { messageId } : {}) }]
            }
            if (d?.type === 'thinking_delta' && d.thinking) return [{ kind: 'thinking', text: d.thinking }]
            return []
          }
          case 'assistant': {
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
            const content = e.message?.content as Block[] | undefined
            const events: ParsedEvent[] = []
            const text = textOf(content)
            if (id && text) {
              // Claude can publish individual completed content blocks under the same API message ID.
              const complete = (assistantText.get(id) ?? '') + text
              assistantText.set(id, complete)
              events.push({ kind: 'message_end', messageId: id, text: complete })
            }
            for (const b of content ?? []) {
              if (b.type !== 'tool_use') continue
              names.set(b.id!, b.name!)
              events.push({ kind: 'tool', id: b.id!, name: b.name!, input: b.input, done: false })
            }
            return events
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
            streamingMessages.clear()
            assistantText.clear()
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

export function generateClaudeHarnessId(): string {
  return `claude-${randomBytes(4).toString('hex')}`
}

export function claudeAccount({ id, name, configDir }: { id: string; name: string; configDir: string }): Harness {
  return {
    ...claude,
    id,
    name,
    env: { ...claude.env, CLAUDE_CONFIG_DIR: configDir },
    cliEnv: { CLAUDE_CONFIG_DIR: configDir },
    async probe(run) {
      const [v, a] = await Promise.all([run(['--version']), run(['auth', 'status'])])
      let auth: { loggedIn?: boolean; authMethod?: string; orgName?: string } = {}
      try { auth = JSON.parse(a.stdout) } catch { /* not signed in, or an old CLI */ }
      const loggedIn = auth.loggedIn === true
      const orgName = typeof auth.orgName === 'string' ? auth.orgName.trim() : ''
      const detail = !loggedIn
        ? 'Not signed in'
        : orgName
          ? `Signed in to ${orgName}`
          : `Signed in (${auth.authMethod ?? 'unknown method'})`
      return {
        version: v.code === 0 ? v.stdout.trim() : null,
        loggedIn,
        detail,
        models: loggedIn ? MODELS : []
      }
    }
  }
}
