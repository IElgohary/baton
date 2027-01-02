import { randomUUID } from 'node:crypto'
import { normalizeCharge, type TokenCounts } from '../../shared/usage/observations'
import { isEffort } from '../../shared/harnesses/effort'
import { derivedUsageEventId, hasReportedTokens, normalizeHarnessUsage } from './usage'
import { INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES, readInlineMedia, type Harness, type HarnessAttachment, type ParsedEvent, type RunServer } from './types'
import { namesModel, withOpenCodeTemperature } from './opencode-temperature'

const MAX_TOOL_OUTPUT = 20_000
const READ_TOOLS = ['read', 'glob', 'grep']
/**
 * Read-only: everything but the read tools is denied twice, as permission rules and as policies. Policies hold for
 * every agent and outrank agent rules and saved "always allow" approvals; the rules still hold where the user's own
 * global policies allow more. The repo's opencode config, which could loosen either (or load plugins), is not read.
 * The policies leave `external_directory` to the rules, so the session's `additionalDirectories` stay readable.
 */
const READ_ONLY_ENV = {
  OPENCODE_CONFIG_PROJECT_DISABLE: '1',
  OPENCODE_CONFIG_CONTENT: JSON.stringify({
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      ...READ_TOOLS.map((action) => ({ action, resource: '*', effect: 'allow' }))
    ],
    policies: [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      ...[...READ_TOOLS, 'external_directory'].map((t) => ({ action: 'tool.use', resource: `${t}:*`, effect: 'allow' })),
      { action: 'mcp.use', resource: '*', effect: 'deny' }
    ]
  })
}

const textOf = (content: any[] | undefined) =>
  (content ?? []).filter((c) => c.type === 'content' && c.content?.type === 'text').map((c) => c.content.text).join('\n')

/**
 * A prompt response's usage → the shared categories. OpenCode counts cached input and reasoning separately from
 * input and output; Baton's `output` includes reasoning, as for the other harnesses.
 */
function tokenCounts(usage: any): TokenCounts {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  const output = n(usage?.outputTokens)
  const reasoning = n(usage?.thoughtTokens)
  return {
    input: n(usage?.inputTokens),
    output: output === null ? null : output + (reasoning ?? 0),
    cache_read: n(usage?.cachedReadTokens),
    cache_write: n(usage?.cachedWriteTokens),
    reasoning
  }
}

/**
 * What OpenCode's catalog says per model. `temperature` is false for a model that rejects one; local models say
 * nothing and accept it. `efforts` is empty for a model without effort levels; asking for a level it lacks is an error.
 */
let catalog = new Map<string, { temperature?: boolean; efforts: string[] }>()

/**
 * Read the catalog from a private OpenCode server: `opencode models` prints only names. Best effort: on any
 * failure the last known catalog stands.
 */
async function readCatalog(serve: RunServer | undefined, listed: Promise<string[]>): Promise<void> {
  const password = randomUUID()
  try {
    await serve?.(['serve', '--stdio', '--port', '0'], { OPENCODE_SERVER_PASSWORD: password }, async (line) => {
      const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` }
      const url = new URL('/api/model', JSON.parse(line).url)
      const expected = await listed
      // The server loads its providers one by one: wait until it knows every model the CLI listed.
      for (const end = Date.now() + 6_000; Date.now() < end;) {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) })
        if (!response.ok) return
        const { data } = await response.json() as { data: { providerID: string; id: string; capabilities?: { temperature?: boolean }; variants?: { id: string }[] }[] }
        if (data.length > 0) {
          catalog = new Map(data.map((m) => [`${m.providerID}/${m.id}`, {
            temperature: m.capabilities?.temperature, efforts: (m.variants ?? []).map((v) => v.id).filter(isEffort)
          }]))
          if (expected.every((id) => catalog.has(id))) return
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    })
  } catch { /* an older CLI, or the server did not start */ }
}

/**
 * OpenCode (`opencode acp`): one long-lived process speaking the Agent Client Protocol (JSON-RPC, JSONL) on stdio.
 * Startup is initialize → session/new (or session/resume) → optionally the model and effort; each turn is a `session/prompt`
 * request and ends with its response. Turns wait in the parser until the session is ready.
 * Protocol: https://opencode.ai/docs/cli/acp. See test/fixtures/opencode-*.jsonl.
 */
export const opencode: Harness = {
  id: 'opencode',
  name: 'OpenCode',
  bin: 'opencode',
  loginArgs: ['auth', 'login'],
  // The variants OpenCode's model catalog uses. `probe` reads which ones each model has.
  efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  temperature: { min: 0, max: 2 },
  effortsOf: (model) => catalog.get(model)?.efforts,
  acceptsTemperature: (model) => namesModel(model) && catalog.get(model)?.temperature !== false,
  // Fail closed: anything but an explicit 'full' gets the read-only config.
  env: ({ permission, model, temperature }) => {
    const env: Record<string, string> = permission === 'full' ? {} : READ_ONLY_ENV
    if (temperature === undefined || !namesModel(model)) return env
    // What the child would otherwise get: the read-only config, else the one Baton itself was started with.
    const base = env.OPENCODE_CONFIG_CONTENT ?? process.env.OPENCODE_CONFIG_CONTENT
    return { ...env, OPENCODE_CONFIG_CONTENT: withOpenCodeTemperature({ base, model, temperature }) }
  },

  async probe(run, _rpc, serve) {
    // --standalone: don't leave OpenCode's background service running just to list models.
    const list = run(['models', '--standalone'])
    const listed = list.then((m) => m.stdout.split('\n').map((l) => l.trim()).filter((l) => /^[^\s/]+\/\S+$/.test(l)))
    const [v, m, models] = await Promise.all([run(['--version']), list, listed, readCatalog(serve, listed)])
    const loggedIn = m.code === 0 && models.length > 0
    return {
      version: v.code === 0 ? v.stdout.trim() : null,
      loggedIn,
      detail: loggedIn ? `${models.length} models` : (m.stderr || m.stdout).trim().slice(0, 300) || 'No models available: run `opencode auth login`',
      models,
      modelEfforts: catalog.size > 0 ? Object.fromEntries(models.flatMap((id) => catalog.has(id) ? [[id, catalog.get(id)!.efforts]] : [])) : undefined
    }
  },

  sessionArgs: () => ['acp'],

  promptNote: (permission) => permission !== 'full'
    ? '(Effective permission: read-only. File writes are unavailable and no shell or network tool is available; the read, glob and grep tools can inspect files. If a required action is blocked, report what is needed and why you could not perform it.)'
    : '',

  parser({ model, permission, resume, cwd, addDirs, effort, temperature }) {
    const full = permission === 'full'
    let session: string | undefined
    let ready = false
    let queued: object[][] = [] // turns sent before the session is ready
    // Applied one by one before the first turn, the model first: the efforts depend on it.
    const settings = [{ configId: 'model', value: model }, { configId: 'effort', value: effort }].filter((s) => s.value)
    let currentModel = '' // provider/model, as the session reports it
    let cost: number | null = resume ? null : 0 // session total at the start of the turn; unknown after a resume
    let newCost: number | null = null
    let last = { id: '', text: '' } // last agent message of the current turn
    const tools = new Map<string, { name: string; started: boolean }>()
    let n = 0
    const request = (id: string, method: string, params: object) => JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const prompt = (content: object[]) => request(`turn-${++n}`, 'session/prompt', { sessionId: session, prompt: content })
    const failed = (error: string): ParsedEvent[] => [{ kind: 'turn_end', ok: false, response: '', error }]
    /** Apply the next setting, or send the waiting turns once there are none left. */
    const next = (): ParsedEvent[] => {
      const setting = settings.shift()
      if (setting) return [{ kind: 'reply', line: request('setting', 'session/set_config_option', { sessionId: session, ...setting }) }]
      ready = true
      const out = queued.map((t): ParsedEvent => ({ kind: 'reply', line: prompt(t) }))
      queued = []
      return out
    }

    const messageEnd = (): ParsedEvent[] => last.text ? [{ kind: 'message_end', messageId: last.id, text: last.text }] : []
    const readModel = (options: any) => {
      currentModel = (Array.isArray(options) ? options : []).find((o) => o.id === 'model')?.currentValue ?? currentModel
    }
    /** One observation per prompt that reported usage; the reported cost is the session's total so far. */
    function usageOf(usage: any): ParsedEvent[] {
      const tokens = tokenCounts(usage)
      const amount = cost !== null && newCost !== null && newCost >= cost ? newCost - cost : null
      cost = newCost ?? cost
      newCost = null
      if (!hasReportedTokens(tokens)) return []
      const slash = currentModel.indexOf('/')
      return [{
        kind: 'usage',
        usage: normalizeHarnessUsage(usage, {
          eventId: last.id ? `opencode:${last.id}` : derivedUsageEventId('opencode', [session, n, tokens]),
          semantics: 'incremental',
          sessionId: session ?? null,
          tokens,
          charge: amount === null ? null : normalizeCharge({ total_cost_usd: amount }),
          model: slash > 0 ? { provider: currentModel.slice(0, slash), resolvedModel: currentModel.slice(slash + 1) } : null
        })
      }]
    }

    /** A `session/update` notification → events. */
    function update(u: any): ParsedEvent[] {
      const child = u._meta?.['opencode/child-session'] // a subagent: show its tools, but its text isn't the reply
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          if (child || !u.content?.text) return []
          const ended = u.messageId === last.id ? [] : messageEnd()
          if (u.messageId !== last.id) last = { id: u.messageId, text: '' }
          last.text += u.content.text
          return [...ended, { kind: 'text', text: u.content.text, messageId: u.messageId }]
        }
        case 'agent_thought_chunk':
          return child || !u.content?.text ? [] : [{ kind: 'thinking', text: u.content.text }]
        case 'tool_call': // pending: the input is still streaming
          tools.set(u.toolCallId, { name: u.name ?? u.title, started: false })
          return []
        case 'tool_call_update': {
          const id = u.toolCallId
          const tool = tools.get(id) ?? { name: u.title ?? 'tool', started: false }
          const out: ParsedEvent[] = tool.started ? [] : [{ kind: 'tool', id, name: tool.name, input: u.rawInput, done: false }]
          tools.set(id, { ...tool, started: true })
          if (u.status === 'completed' || u.status === 'failed') {
            tools.delete(id)
            out.push({ kind: 'tool', id, name: tool.name, output: ((u.status === 'failed' ? 'Error: ' : '') + textOf(u.content)).slice(0, MAX_TOOL_OUTPUT), done: true })
          }
          return out
        }
        case 'config_option_update':
          readModel(u.configOptions)
          return []
        case 'usage_update':
          if (!child && typeof u.cost?.amount === 'number') newCost = u.cost.amount
          return []
        case 'session_info_update': {
          const retry = u._meta?.['opencode/retry']
          if (retry) return [{ kind: 'info', text: `Retrying (attempt ${retry.attempt}): ${retry.error?.message ?? ''}` }]
          if (u._meta?.['opencode/compaction']?.status === 'started') return [{ kind: 'info', text: 'Compacting the conversation' }]
          return []
        }
        default:
          return []
      }
    }

    return {
      startup: [request('init', 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'baton', title: 'Baton', version: '1' } })],

      turn(text, attachments) {
        // Images go in the message; other attachments are listed by path in the prompt text.
        const images = (attachments ?? []).flatMap((a: HarnessAttachment) => {
          const img = readInlineMedia(a.path, INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES)
          return img ? [{ type: 'image', data: img.data, mimeType: img.mediaType }] : []
        })
        const content = [...images, { type: 'text', text }]
        if (ready) return [prompt(content)]
        queued.push(content)
        return []
      },

      line(line): ParsedEvent[] {
        let e: any
        try { e = JSON.parse(line) } catch { return [{ kind: 'info', text: line }] }
        if (e.method === 'session/update') return update(e.params?.update ?? {})
        if (e.id != null && e.method) {
          // Full access still asks for some things (.env files, the user's own 'ask' rules); 'deny' rules never get here.
          if (e.method === 'session/request_permission') {
            return [{ kind: 'reply', line: JSON.stringify({ jsonrpc: '2.0', id: e.id, result: { outcome: { outcome: 'selected', optionId: full ? 'once' : 'reject' } } }) }]
          }
          return [
            { kind: 'reply', line: JSON.stringify({ jsonrpc: '2.0', id: e.id, error: { code: -32601, message: 'Headless session: no one can answer' } }) },
            { kind: 'info', text: `OpenCode asked for ${e.method}: declined (no one can answer in a headless session)` }
          ]
        }
        if (e.error) {
          const reason = e.error.message || 'Request failed'
          return failed(String(e.id).startsWith('turn-') ? reason : `Could not start the OpenCode session: ${reason}`)
        }
        if (e.id === 'init') {
          // OpenCode 1 also speaks ACP but ignores the read-only config above.
          const version = String(e.result?.agentInfo?.version ?? 'unknown')
          if (!(parseInt(version) >= 2)) return failed(`OpenCode 2 or newer is required (found ${version}): run \`opencode upgrade\``)
          const params = { cwd, mcpServers: [], ...(addDirs?.length ? { additionalDirectories: addDirs } : {}) }
          return [{ kind: 'reply', line: resume
            ? request('session', 'session/resume', { sessionId: resume, ...params })
            : request('session', 'session/new', params) }]
        }
        if (e.id === 'session') {
          session = resume ?? e.result.sessionId
          readModel(e.result?.configOptions)
          const ignored: ParsedEvent[] = temperature !== undefined && !namesModel(model)
            ? [{ kind: 'info', text: `Temperature ${temperature} was not applied: choose a model to set a temperature` }]
            : []
          return [{ kind: 'session', id: session! }, ...ignored, ...next()]
        }
        if (e.id === 'setting') {
          readModel(e.result?.configOptions)
          return next()
        }
        if (String(e.id).startsWith('turn-')) {
          const reason = e.result?.stopReason
          const ok = reason === 'end_turn' || reason === 'max_tokens' // cut off: the session is asked to continue
          const ended: ParsedEvent = { kind: 'turn_end', ok, response: last.text, error: ok ? undefined : `Turn ended: ${reason}` }
          const out = [...messageEnd(), ...usageOf(e.result?.usage), ended]
          last = { id: '', text: '' }
          return out
        }
        return []
      }
    }
  }
}
