import { INLINE_IMAGE_MIMES, MAX_INLINE_IMAGE_BYTES, readInlineMedia, type Harness, type HarnessAttachment, type ParsedEvent } from './types'

const MAX_TOOL_OUTPUT = 20_000
/**
 * Read-only: Codex's read-only sandbox (shell commands run but cannot write or reach the network), plus no
 * MCP servers, apps, plugins, computer or browser use, which act outside that sandbox.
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
          return [
            { kind: 'reply', line: JSON.stringify({ id: e.id, error: { code: -32000, message: 'Headless session: no one can answer' } }) },
            { kind: 'info', text: `Codex asked for ${e.method}: declined (no one can answer in a headless session)` }
          ]
        }
        if (e.id === 'thread') {
          if (e.error) return [{ kind: 'turn_end', ok: false, response: '', error: `Could not start the Codex thread: ${e.error.message}` }]
          thread = e.result.thread.id
          const out: ParsedEvent[] = [{ kind: 'session', id: thread! }, ...queued.map((t): ParsedEvent => ({ kind: 'reply', line: turnStart(t) }))]
          queued = []
          return out
        }
        if (e.error) return [{ kind: 'turn_end', ok: false, response: '', error: e.error.message || 'Request failed' }]
        const p = e.params ?? {}
        switch (e.method) {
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
            const ended: ParsedEvent = { kind: 'turn_end', ok, response: last, error: ok ? undefined : t.error?.message || `Turn ${t.status}` }
            last = ''
            return [ended]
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
