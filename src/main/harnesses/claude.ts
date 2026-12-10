import {
  hasReportedTokens,
  normalizeHarnessUsage,
  derivedUsageEventId,
  sumTokenCounts,
  usageTimestamp
} from './usage'
import { normalizeCharge, normalizeTokenCounts, type Charge, type TokenCounts } from '../../shared/analytics'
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

const textOf = (c: string | Block[] | undefined) =>
  typeof c === 'string' ? c : (c ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')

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
