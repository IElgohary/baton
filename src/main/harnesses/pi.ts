import { join, sep } from 'node:path'
import { OBSERVE_TOOLS } from '../../shared/execution/browserTools'
import { randomUUID } from 'node:crypto'
import {
  derivedUsageEventId,
  hasReportedTokens,
  normalizeHarnessUsage,
  usageTimestamp
} from './usage'
import { normalizeCharge, normalizeTokenCounts } from '../../shared/usage/observations'

import type { ContextWindowLimitReading, LimitReport } from '../../shared/usage/limits'
import { numberFrom, unavailable } from './limits-util'
import { INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES, readInlineMedia, type Harness, type HarnessAttachment, type ParsedEvent, type RunRpc } from './types'

const READ_TOOLS = ['read', 'grep', 'find', 'ls']
const READ_ONLY_ARGS = ['--tools', READ_TOOLS.join(','), '--no-mcp', '--no-approve']
// Explicit extensions still load with discovery disabled. Only allow the observer subset.
const READ_BROWSER_ARGS = [
  '--tools', [...READ_TOOLS, ...OBSERVE_TOOLS].join(','), '--no-mcp', '--no-approve', '--no-extensions'
]

function browserExtensionPath() {
  const file = 'pi-browser-extension.mjs'
  // Electron runs the bundled main from out/main. The external CLI needs a real filesystem path.
  return process.versions.electron
    ? join(__dirname, '../../src/main/harnesses', file).replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
    : join(__dirname, file)
}

const MAX_TOOL_OUTPUT = 20_000
/** Extension dialogs block pi until answered; nobody can answer in a headless session. */
const DIALOGS = new Set(['select', 'confirm', 'input', 'editor'])

/** One isolated, session-less RPC process for the model catalog. */
const RPC_LINES = [JSON.stringify({ id: 'models', type: 'get_available_models' })]
const CATALOG_ARGS = ['--mode', 'rpc', '--no-session']

/** Thinking levels in order, lowest to highest: `--thinking` accepts these (`pi --help`, pi 1.8.0). */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The levels a catalog model offers, as pi itself computes them (pi-ai `getSupportedThinkingLevels`): a model
 * that is not a reasoning model offers only `off`, which is no real choice, so it gets `[]`. A `null` in
 * `thinkingLevelMap` hides a level; `xhigh` and `max` are offered only when the map gives them a value.
 */
function thinkingEfforts(model: any): string[] {
  if (!model?.reasoning) return []
  const map: Record<string, unknown> = model.thinkingLevelMap && typeof model.thinkingLevelMap === 'object' ? model.thinkingLevelMap : {}
  return THINKING_LEVELS.filter((level) => {
    const mapped = map[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/** The provider and `provider/id` name (the id `pi --list-models` prints); null when either part is missing. */
function catalogId(model: any): { provider: string; name: string } | null {
  const provider = typeof model?.provider === 'string' && model.provider.trim() !== '' ? model.provider.trim() : null
  const id = typeof model?.id === 'string' && model.id.trim() !== '' ? model.id.trim() : null
  return provider === null || id === null ? null : { provider, name: `${provider}/${id}` }
}

/** The `get_available_models` response in an RPC stdout, or null when there is none. */
function catalogResponse(stdout: string): any | null {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    try {
      const message = JSON.parse(line)
      if (message?.id === 'models' && message.type === 'response') return message
    } catch { /* a log line or an extension request */ }
  }
  return null
}

/**
 * Per-model levels from the catalog RPC. Best effort: any failure leaves them out, and the rest of the probe
 * (version, sign-in, models) stands without them.
 */
async function catalogEfforts(rpc: RunRpc | undefined): Promise<Record<string, string[]> | undefined> {
  if (!rpc) return undefined
  try {
    const response = catalogResponse((await rpc(CATALOG_ARGS, RPC_LINES, { timeoutMs: 15_000 })).stdout)
    if (response?.success !== true || !Array.isArray(response.data?.models)) return undefined
    const modelEfforts: Record<string, string[]> = {}
    for (const model of response.data.models) {
      const key = catalogId(model)
      if (key !== null) modelEfforts[key.name] = thinkingEfforts(model)
    }
    return Object.keys(modelEfforts).length > 0 ? modelEfforts : undefined
  } catch {
    return undefined
  }
}

type Content = { type: string; text?: string }
type AssistantUsage = {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  cost?: { total?: number }
}
type AssistantMessage = {
  role: string
  content?: Content[] | string
  stopReason?: string
  errorMessage?: string
  provider?: string
  model?: string
  responseModel?: string
  responseId?: string
  id?: string
  sessionId?: string
  timestamp?: number | string
  durationMs?: number
  usage?: AssistantUsage
}

const textOf = (content: Content[] | string | undefined) =>
  typeof content === 'string' ? content : (content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('')

/**
 * pi (`pi --mode rpc`): one long-lived process, JSONL commands on stdin, session events on stdout.
 * A turn is a `prompt` command and ends with `agent_settled`. See docs/rpc.md and docs/json.md in the pi
 * package, and test/fixtures/pi-*.jsonl.
 */
export const pi: Harness = {
  id: 'pi',
  name: 'pi',
  bin: 'pi',
  browser: { full: true, read: true },
  loginArgs: [], // interactive pi; sign in with /login
  // `pi --help` (1.8.0): `--thinking <level>`. Per-model levels come from the catalog RPC in `probe`.
  efforts: THINKING_LEVELS,

  async probe(run, rpc) {
    const [v, m, modelEfforts] = await Promise.all([run(['--version']), run(['--list-models']), catalogEfforts(rpc)])
    // `pi --list-models` prints a table: "provider  model  context …"; models are addressed as provider/model.
    const models = m.stdout.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 2 && c[0]).map((c) => `${c[0]}/${c[1]}`)
    const loggedIn = m.code === 0 && models.length > 0
    return {
      version: v.code === 0 ? v.stdout.trim() : null,
      loggedIn,
      detail: loggedIn ? `${models.length} models` : (m.stderr || m.stdout).trim().slice(0, 300) || 'No models available: sign in with /login in pi',
      models,
      ...(modelEfforts ? { modelEfforts } : {})
    }
  },

  async limits(_run, rpc): Promise<LimitReport> {
    const exchange = await rpc(CATALOG_ARGS, RPC_LINES, { timeoutMs: 15_000 })
    const response = catalogResponse(exchange.stdout)
    if (response === null) {
      throw new Error(`pi did not answer get_available_models: ${(exchange.stderr || 'no output').trim().slice(0, 200)}`)
    }
    if (response.success !== true) {
      throw new Error(`pi could not list models: ${String(response.error ?? 'request failed').slice(0, 200)}`)
    }

    const models: any[] = Array.isArray(response.data?.models) ? response.data.models : []
    const records = models.flatMap((model): ContextWindowLimitReading[] => {
      const found = catalogId(model)
      const maxTokens = numberFrom(model?.contextWindow)
      if (found === null || maxTokens === null || maxTokens <= 0) return []
      const { provider, name } = found
      return [{ schemaVersion: 1, kind: 'context_window', provider, model: name, scope: { kind: 'model', id: name }, maxTokens, usedTokens: null }]
    })
    if (records.length === 0) throw new Error('pi reported no models with a context window')

    return {
      records,
      // pi's catalog is the only limit source: it has no account-quota read, and a probe's own session
      // stats would be a fresh empty session, not the user's running one, so nothing session-scoped is claimed.
      unavailable: [
        unavailable('quota', 'unsupported', 'pi does not expose an account quota or remaining allowance'),
        unavailable('remaining_allowance', 'unsupported', 'pi does not expose a remaining allowance or its reset'),
        unavailable('reset', 'unsupported', 'pi does not expose a quota reset time'),
        unavailable('api_rate', 'unsupported', 'pi does not expose API request rate limits'),
        unavailable('spend', 'unsupported', 'pi reports per-session cost, which is not an account spend cap')
      ]
    }
  },

  sessionArgs({ model, permission, resume, browser, effort }) {
    return [
      '--mode', 'rpc',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--thinking', effort] : []),
      ...(resume ? ['--session', resume] : []),
      // Fail closed: anything but an explicit 'full' gets the read-only tool set. pi never asks before tool calls.
      ...(permission === 'full' ? [] : browser ? READ_BROWSER_ARGS : READ_ONLY_ARGS),
      ...(browser ? ['--extension', browserExtensionPath()] : [])
    ]
  },

  encodeTurn(text: string, attachments?: HarnessAttachment[]) {
    const images: { type: 'image'; data: string; mimeType: string }[] = []
    for (const a of attachments ?? []) {
      const img = readInlineMedia(a.path, INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES)
      if (img) images.push({ type: 'image', data: img.data, mimeType: img.mediaType })
    }
    return JSON.stringify(images.length > 0 ? { type: 'prompt', message: text, images } : { type: 'prompt', message: text })
  },

  promptNote(permission, browser) {
    if (browser) {
      return permission === 'full'
        ? '\n\n(Use the browser_* tools, such as browser_navigate, browser_snapshot, browser_click and browser_screenshot, to observe and interact with your Baton browser tab.)'
        : '\n\n(Read-only browser access: use browser_navigate, browser_snapshot, browser_screenshot and the other observe tools. Filesystem access is limited to read, grep, find and ls.)'
    }
    return permission !== 'full'
      ? '(Effective permission: read-only. File writes are unavailable and no shell or network tool is available; the read, grep, find and ls tools can inspect files. If a required action is blocked, report what is needed and why you could not perform it.)'
      : ''
  },

  parser() {
    let last: AssistantMessage | undefined // final assistant message of the current turn
    let messageId = randomUUID()
    let sessionId: string | undefined
    return {
      startup: [JSON.stringify({ id: 'baton-state', type: 'get_state' })], // its response carries the session id
      line(line): ParsedEvent[] {
        let e: any
        try { e = JSON.parse(line) } catch { return [{ kind: 'info', text: line }] }
        switch (e.type) {
          case 'response':
            if (e.command === 'get_state' && e.success && e.data?.sessionId) {
              sessionId = e.data.sessionId
              return [{ kind: 'session', id: e.data.sessionId }]
            }
            if (e.command === 'prompt' && !e.success) return [{ kind: 'turn_end', ok: false, response: '', error: e.error || 'Prompt rejected' }]
            return []
          case 'message_update': {
            const u = e.assistantMessageEvent
            if (u?.type === 'text_delta' && u.delta) return [{ kind: 'text', text: u.delta, messageId }]
            if (u?.type === 'thinking_delta' && u.delta) return [{ kind: 'thinking', text: u.delta }]
            return []
          }
          case 'message_end':
            if (e.message?.role === 'assistant') {
              const message: AssistantMessage = e.message
              last = message
              const text = textOf(message.content)
              const events: ParsedEvent[] = text ? [{ kind: 'message_end', text, messageId }] : []
              messageId = randomUUID()
              // pi reports one usage block per assistant message; message_update.usage is a cumulative snapshot of
              // the same response, so only the completed message is an observation (incremental semantics).
              const tokens = normalizeTokenCounts(message)
              const charge = normalizeCharge(message)
              if (!hasReportedTokens(tokens) && charge === null) return events
              const responseId = message.responseId ?? message.id
              const eventId = responseId
                ? `pi:${responseId}`
                : derivedUsageEventId('pi', [sessionId, message.provider, message.model, message.timestamp, tokens, message.usage?.cost])
              return [...events, {
                kind: 'usage',
                usage: normalizeHarnessUsage(message, {
                  eventId,
                  semantics: 'incremental',
                  sessionId: message.sessionId ?? sessionId ?? null,
                  observedAt: usageTimestamp(message.timestamp),
                  durationMs: typeof message.durationMs === 'number' ? message.durationMs : null,
                  tokens,
                  charge,
                  // Prefer the provider's concrete model: a routing provider may answer with a different build.
                  model: {
                    provider: message.provider ?? null,
                    resolvedModel: message.responseModel ?? message.model ?? null
                  }
                })
              }]
            }
            return []
          case 'tool_execution_start':
            return [{ kind: 'tool', id: e.toolCallId, name: e.toolName, input: e.args, done: false }]
          case 'tool_execution_end': {
            const out = textOf(e.result?.content)
            return [{ kind: 'tool', id: e.toolCallId, name: e.toolName, output: ((e.isError ? 'Error: ' : '') + out).slice(0, MAX_TOOL_OUTPUT), done: true }]
          }
          case 'agent_settled': {
            // A turn is over only once pi has no automatic work left (retries, compaction, queued messages).
            const failed = e.aborted || last?.stopReason === 'error' || last?.stopReason === 'aborted'
            const ended: ParsedEvent = {
              kind: 'turn_end',
              ok: !failed,
              response: textOf(last?.content),
              error: failed ? last?.errorMessage || (e.aborted ? 'Aborted' : 'The model returned an error') : undefined
            }
            last = undefined
            messageId = randomUUID()
            return [ended]
          }
          case 'auto_retry_start':
            return [{ kind: 'info', text: `Retrying (attempt ${e.attempt}/${e.maxAttempts}): ${e.errorMessage ?? ''}` }]
          case 'compaction_start':
            return [{ kind: 'info', text: `Compacting the conversation (${e.reason})` }]
          case 'extension_error':
            return [{ kind: 'info', text: `Extension error (${e.extensionPath}): ${e.error}` }]
          case 'extension_ui_request':
            if (DIALOGS.has(e.method)) {
              return [
                { kind: 'reply', line: JSON.stringify({ type: 'extension_ui_response', id: e.id, cancelled: true }) },
                { kind: 'info', text: `An extension asked "${e.title ?? e.method}": cancelled (no one can answer in a headless session)` }
              ]
            }
            if (e.method === 'notify' && e.message) return [{ kind: 'info', text: String(e.message) }]
            return [] // setStatus, setWidget, setTitle…: display-only
          default:
            return []
        }
      }
    }
  }
}
