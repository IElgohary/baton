import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  derivedUsageEventId,
  durationMsFromSeconds,
  hasReportedTokens,
  normalizeHarnessUsage,
  usageTimestamp
} from './usage'
import { normalizeCharge, normalizeModelIdentity, normalizeTokenCounts } from '../../shared/usage/observations'

import type { LimitReading, LimitReport, LimitUnavailable, RemainingAllowanceReading } from '../../shared/usage/limits'
import { isoFromTimestamp, percentFromFraction, slug, unavailable, windowFromLabel } from './limits-util'
import type { Harness, ParsedEvent } from './types'

/**
 * Read-only = session settings that replace the user's global allow-list and deny
 * every shell command, file write and MCP tool. Denied calls are reported back to the
 * model, which keeps going with its file-reading tools. (Plain "needs approval" would
 * instead end the turn with no output in headless mode.)
 */
const READ_ONLY_SETTINGS = JSON.stringify({
  permissions: { allow: [], deny: ['command(*)', 'write_file(*)', 'mcp(*)'] }
})

/**
 * Full-auto browser access. agy 1.6.1 reads MCP servers from `.agents/mcp_config.json` in a workspace root
 * (`--add-dir`), not from `--settings`, which rejects `mcpServers`. It sends configured headers literally
 * (`${VAR}` is not expanded), so the token is written into that file. The file lives in the session's own
 * 0700 scratch directory, which the session removes when it ends. `--no-server` keeps this process's MCP
 * connection, and the token it holds, out of any shared agy server.
 */
function browserArgs(url: string, scratchDir: string, token: string | undefined): string[] {
  if (!token) throw new Error('Antigravity browser access needs BATON_BROWSER_TOKEN in the session environment')
  const config = join(scratchDir, '.agents')
  mkdirSync(config, { mode: 0o700 })
  writeFileSync(join(config, 'mcp_config.json'), JSON.stringify({
    mcpServers: { baton_browser: { url, headers: { Authorization: `Bearer ${token}` } } }
  }), { mode: 0o600, flag: 'wx' })
  return ['--add-dir', scratchDir, '--no-server']
}

const MAX_TOOL_OUTPUT = 20_000

/** `agy usage` is a live account-quota refresh; it starts no conversation. */
const USAGE_ARGS = ['usage', '--output-format', 'json']

/**
 * `agy usage` returns one bucket per model group and window (weekly / 5-hour). Buckets are reported
 * separately: a group's percentage is shared by the models in it, so it is account-scoped, never
 * per-model, and it is never summed into one account-wide percentage. Only a fraction is exposed, so the
 * reading is a percentage, not a token count.
 */
function usageRecords(data: any): { records: LimitReading[]; gaps: LimitUnavailable[] } {
  const records: LimitReading[] = []
  const gaps: LimitUnavailable[] = []
  const groups: any[] = Array.isArray(data?.groups) ? data.groups : []
  for (const group of groups) {
    const groupId = slug(group?.name)
    const groupName = typeof group?.name === 'string' && group.name.trim() !== '' ? group.name.trim() : 'this model group'
    if (groupId === null) continue
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const label = typeof bucket?.name === 'string' && bucket.name.trim() !== '' ? bucket.name.trim() : 'quota'
      if (bucket?.disabled === true) {
        // A disabled window does not apply, so its `remaining_fraction` is not a reading.
        gaps.push(unavailable('remaining_allowance', 'inaccessible', `${groupName}: ${label} is disabled for this account`))
        continue
      }
      const remaining = percentFromFraction(bucket?.remaining_fraction)
      if (remaining === null) continue
      const record: RemainingAllowanceReading = {
        schemaVersion: 1,
        kind: 'remaining_allowance',
        provider: 'antigravity',
        model: null,
        scope: { kind: 'account', id: `group:${groupId}` },
        remaining,
        unit: 'percent',
        window: windowFromLabel(bucket?.window),
        resetAt: isoFromTimestamp(bucket?.reset_time)
      }
      records.push(record)
    }
  }
  return { records, gaps }
}

function usageData(stdout: string): any | null {
  try {
    const parsed = JSON.parse(stdout)
    return parsed?.command?.data ?? null
  } catch { return null }
}

/**
 * Antigravity CLI (`agy`) in stream mode: `--print= --input-format stream-json` keeps one
 * conversation open and runs a turn per stdin line. See test/fixtures/antigravity-session.jsonl.
 */
export const antigravity: Harness = {
  id: 'antigravity',
  name: 'Antigravity',
  bin: 'agy',
  // Read-only gets no browser: in agy 1.6.1 a `mcp(*)` deny overrides the allows tested, so `baton_browser`
  // can't be allowed while other MCP servers stay denied. See ARCHITECTURE.md (Harnesses, Antigravity).
  browser: { full: true, read: false },
  loginArgs: [], // first interactive launch signs in
  // `agy --help` (1.6.3): `--effort` (none|low|medium|high|xhigh|max). Model ids such as `claude-opus-5-5-high`
  // also carry a level, but `agy models` reports no per-model effort list, so none is claimed.
  efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],

  async probe(run) {
    const [v, m] = await Promise.all([run(['--version']), run(['models'])])
    // `agy models` prints "id<TAB>name" per model; it only succeeds when signed in.
    const models = m.stdout.split('\n').filter((l) => l.includes('\t')).map((l) => l.split('\t')[0].trim())
    const loggedIn = m.code === 0 && models.length > 0
    return {
      version: v.code === 0 ? v.stdout.trim() : null,
      loggedIn,
      detail: loggedIn ? `${models.length} models` : (m.stderr || m.stdout).trim().slice(0, 300) || 'Not signed in',
      models
    }
  },

  async limits(run): Promise<LimitReport> {
    const usage = await run(USAGE_ARGS)
    const output = `${usage.stdout}\n${usage.stderr}`.trim()
    // Documented API-key behavior: a key has no account quota, and `agy usage` explains that and exits 2.
    if (usage.code === 2 || (/api.?key/i.test(output) && /no account quota|has no account quota/i.test(output))) {
      throw new Error('Antigravity API-key sign-in has no account quota; sign in with Google to read plan limits')
    }
    if (usage.code !== 0 && usageData(usage.stdout) === null) {
      if (/sign in|not logged in|not authenticated|no stored credentials/i.test(output)) {
        throw new Error('Not signed in to Antigravity: launch `agy` once to sign in')
      }
      throw new Error(`Antigravity usage failed: ${(output || 'no output').slice(0, 200)}`)
    }

    let data = usageData(usage.stdout)
    if (data === null) {
      // stream-json is the documented fallback; its last `result` line carries the same command payload.
      const stream = await run(['usage', '--output-format', 'stream-json'])
      for (const line of stream.stdout.split('\n').reverse()) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed?.event === 'result' && parsed.result?.command?.data) { data = parsed.result.command.data; break }
        } catch { /* not a JSON line */ }
      }
    }
    if (data === null) throw new Error('Antigravity usage returned no readable quota payload')

    const { records, gaps } = usageRecords(data)
    if (records.length === 0) throw new Error('Antigravity usage returned no enabled quota buckets')
    return {
      records,
      unavailable: [
        ...gaps,
        // `agy models` prints ids and names only, and usage carries no credits or request rates.
        unavailable('context_window', 'unsupported', 'Antigravity does not report per-model context capacity'),
        unavailable('api_rate', 'unsupported', 'Antigravity usage does not report API request rate limits'),
        unavailable('spend', 'unsupported', 'Antigravity usage does not report a credit balance or spend cap')
      ]
    }
  },

  sessionArgs({ model, permission, resume, addDirs, browser, effort }, env) {
    return [
      '--print=', // stream mode: the prompt comes from stdin
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(resume ? ['--conversation', resume] : []),
      ...(addDirs?.flatMap((d) => ['--add-dir', d]) ?? []),
      // Fail closed: anything but an explicit 'full' gets the read-only rules, and never a browser.
      ...(permission === 'full' ? ['--dangerously-skip-permissions'] : ['--settings', READ_ONLY_SETTINGS]),
      ...(permission === 'full' && browser ? browserArgs(browser.url, browser.scratchDir, env?.BATON_BROWSER_TOKEN) : [])
    ]
  },

  encodeTurn: (text) => JSON.stringify({ event: 'user', message: { role: 'user', content: text } }),

  promptNote: (permission) => permission !== 'full'
    // Under these deny rules only read_file works: list_dir / find_by_name / grep_search are blocked too.
    ? '(Effective permission: read-only. File writes and shell commands are blocked; list_dir, find_by_name and grep_search are also blocked. Use read_file to inspect files, and navigate from known files. No network restriction is configured here. If a required action is blocked, report what is needed and why you could not perform it.)'
    : '',

  parser() {
    let sessionId: string | undefined
    let model: string | undefined
    return {
      line(line): ParsedEvent[] {
        let e: any
        try { e = JSON.parse(line) } catch { return [{ kind: 'info', text: line }] }
        if (e.event === 'init') {
          if (e.conversation_id) sessionId = e.conversation_id
          const initModel = normalizeModelIdentity(e.init).resolvedModel
          if (initModel) model = initModel
          return e.conversation_id ? [{ kind: 'session', id: e.conversation_id }] : []
        }
        if (e.event === 'result') {
          const r = e.result ?? {}
          const events: ParsedEvent[] = []
          // The result carries the conversation total (steps mirror parts of it): cumulative semantics.
          const tokens = normalizeTokenCounts(r)
          const charge = normalizeCharge(r)
          if (hasReportedTokens(tokens) || charge !== null) {
            const conversationId = r.conversation_id ?? sessionId ?? null
            const payloadModel = normalizeModelIdentity(r)
            const resolvedModel = payloadModel.resolvedModel ?? model ?? null
            const observedAt = usageTimestamp(r.timestamp)
            const durationMs = durationMsFromSeconds(r.duration_seconds)
            const nativeId = [r.id, r.uuid].find((id): id is string => typeof id === 'string' && id.trim() !== '')
            const eventId = nativeId
              ? `antigravity:result:${nativeId.trim()}`
              : derivedUsageEventId('antigravity', [
                  conversationId,
                  resolvedModel,
                  observedAt,
                  durationMs,
                  r.num_turns ?? null,
                  tokens,
                  charge,
                  r.status,
                  r.response
                ])
            events.push({
              kind: 'usage',
              usage: normalizeHarnessUsage(r, {
                eventId,
                semantics: 'cumulative',
                sessionId: conversationId,
                observedAt,
                durationMs,
                // Antigravity runs Google models unless the result itself identifies another provider.
                model: { provider: 'google', resolvedModel },
                charge
              })
            })
          }
          events.push({ kind: 'turn_end', ok: r.status === 'SUCCESS', response: r.response ?? '', error: r.error || undefined })
          return events
        }
        const s = e.step_update
        if (!s) return []
        if (s.text_delta) return [{ kind: 'text', text: s.text_delta }]
        if (s.step_type === 'tool') {
          const output = s.tool_info?.output
          return [{
            kind: 'tool',
            id: `${s.conversation_id}:${s.step_index}`,
            name: s.tool_name,
            input: s.tool_info?.parameters,
            output: typeof output === 'string' ? output.slice(0, MAX_TOOL_OUTPUT) : undefined,
            done: s.state === 'DONE'
          }]
        }
        return []
      }
    }
  }
}
