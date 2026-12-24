import type { Harness, ParsedEvent, SessionOpts } from '../src/main/harnesses/types'

// Test-only: a scriptable session harness (run with `node -e`). Not imported by the app.

/**
 * Fake session CLI (node): reads `{"text"}` turns from stdin and plays the scenario
 * named by the trigger's model. Emits {"t":"session"|"text"|"end"} lines.
 */
const FAKE = `
const [scenario, resume] = process.argv.slice(1)
// Before any output: the runner may signal as soon as it sees the session id.
if (scenario === 'stubborn') process.on('SIGTERM', () => {})
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const tokens = (input, output, over) => Object.assign({ input, output, cache_read: 0, cache_write: 0, reasoning: null }, over || {})
const usage = (id, input, output, o) => out({ t: 'usage', id, tokens: tokens(input, output, o && o.tokens), semantics: (o && o.semantics) || 'incremental', model: (o && o.model) || 'fake-model', charge: o && o.charge, at: o && o.at, ms: o && o.ms })
out({ t: 'session', v: resume || 'sess-' + process.pid })
if (resume) out({ t: 'text', v: 'resumed:' + resume })
let turn = 0, buf = ''
process.stdin.on('data', (c) => {
  buf += c; const ls = buf.split('\\n'); buf = ls.pop()
  for (const l of ls) {
    turn++
    const msg = JSON.parse(l).text
    const first = msg.split('\\n')[0]
    if (scenario === 'usage') {
      usage('usage-' + turn, 10 * turn, 5 * turn, { charge: { amount: 0.01, currency: 'USD', source: 'harness' } })
      out({ t: 'end', v: 'ok\\n[DONE]' })
    }
    if (scenario === 'cumulative') {
      if (resume) usage('cum-resume-' + turn, 160, 70, { semantics: 'cumulative' })
      else {
        usage('cum-1', 100, 50, { semantics: 'cumulative' })
        usage('cum-1-repeat', 100, 50, { semantics: 'cumulative' }) // the same total, a different source event
      }
      out({ t: 'end', v: 'ok\\n[DONE]' })
    }
    if (scenario === 'cumulativefail') {
      usage('cum-fail-1', 100, 50, { semantics: 'cumulative' })
      out({ t: 'end', v: 'boom\\n[FAILED] cannot' })
    }
    if (scenario === 'cumulativehang') {
      usage('cum-hang-1', 100, 50, { semantics: 'cumulative' })
      continue // no turn_end: the session stays running until killed
    }
    if (scenario === 'usagehang') {
      usage('uh-1', 9, 4)
      continue // no turn_end: the session stays running until killed
    }
    if (scenario === 'modelchange') {
      usage('mc-a', 100, 50, { semantics: 'cumulative', model: 'fake-a' })
      usage('mc-b', 40, 20, { semantics: 'cumulative', model: 'fake-b' })
      out({ t: 'end', v: 'ok\\n[DONE]' })
    }
    if (scenario === 'usagefail') {
      usage('uf-1', 7, 3)
      out({ t: 'end', v: 'boom\\n[FAILED] cannot' })
    }
    if (scenario === 'usagequestion') {
      if (resume) usage('uq-2', 160, 70, { semantics: 'cumulative' })
      else usage('uq-1', 100, 50, { semantics: 'cumulative' })
    }
    if (scenario === 'usageerror') usage('ue-1', 9, 4)
    if (scenario === 'multidraft') out({ t: 'end', v: '<artifact name="tasks.json">first</artifact><artifact name="tasks.json">[{"title":"Final"}]</artifact>\\n[DONE]' })
    if (scenario === 'draft') {
      usage('draft-1', 100, 50, { semantics: 'cumulative' })
      out({ t: 'end', v: '<artifact name="tasks.json">\\n' + JSON.stringify([
        { title: 'Schema', description: 'db', blockedBy: [] }, { title: 'API', blockedBy: [0, 5] }, { title: '' }]) + '\\n</artifact>\\n[DONE]' })
    }
    if (scenario === 'epicdocs') out({ t: 'end', v: '<artifact name="ux-audit.md">\\n# Audit\\nThe menu is too deep.\\n</artifact>\\n<artifact name="tasks.json">\\n[{"title":"A","description":"Flatten the menu. See ux-audit.md."}]\\n</artifact>\\n[DONE]' })
    if (scenario === 'baddraft') out({ t: 'end', v: msg.includes('not valid JSON')
      ? '<artifact name="tasks.json">\\n[{"title": "Fixed", "description": "show a \\\\"hint\\\\""}]\\n</artifact>\\n[DONE]'
      : '<artifact name="tasks.json">\\n[{"title": "Broken", "description": "show a "hint""}]\\n</artifact>\\n[DONE]' })
    if (scenario === 'echo') out({ t: 'end', v: first + '\\n[DONE]' })
    if (scenario === 'stock-inconclusive') out({ t: 'end', v: 'Cannot determine whether the reported behavior is safe.\\n[INCONCLUSIVE] The required current-revision check output is unavailable, so this verdict depends on missing evidence.' })
    if (scenario === 'stock-defect') out({ t: 'end', v: 'The change drops writes when the optional field is absent.\\n[FAILED] Preserve existing writes when the field is omitted.' })
    if (scenario === 'epic-chat') {
      if (resume) {
        if (msg.includes('Include archived results')) {
          out({ t: 'text', v: 'The original indexing task is in Backlog.' })
          out({ t: 'end', v: 'The original indexing task is in Backlog.\\n[DONE]' })
        } else out({ t: 'end', v: 'Missing the updated description.\\n[FAILED]' })
      } else {
        const artifacts = '<artifact name="epic.md">Include archived results</artifact>\\n<artifact name="tasks.json">' +
          JSON.stringify([{ title: 'Archive API', blockedByCards: [1] }, { title: 'Archive QA', blockedBy: [0] }]) + '</artifact>'
        out({ t: 'end', v: msg.includes('#1 Index records') && msg.includes('Backlog · idle')
          ? artifacts + '\\n[DONE]' : 'Missing existing card context.\\n[FAILED]' })
      }
    }
    if (scenario === 'ok') out({ t: 'end', v: 'ok\\n[DONE]' })
    if (scenario === 'ask') out({ t: 'end', v: resume
      ? 'Using ' + first + '\\n<artifact name="choice.md">\\ncolor: ' + first + '\\n</artifact>\\n[DONE]'
      : 'Need input.\\n[QUESTION] Which color?' })
    if (scenario === 'usagequestion') out({ t: 'end', v: resume
      ? 'Using ' + first + '\\n[DONE]'
      : 'Need input.\\n[QUESTION] Which color?' })
    if (scenario === 'brainstorm') {
      usage('brainstorm-' + (resume ? 2 : 1), resume ? 160 : 100, resume ? 70 : 50, { semantics: 'cumulative' })
      out({ t: 'end', v: resume
        ? 'Got it.\\n<artifact name="epic.md">\\n# Auth epic\\n\\nGoals: sign in with the providers.\\nScope: web only.\\nAcceptance: tests pass.\\n</artifact>\\n[DONE]'
        : 'I need a detail first.\\n[QUESTION] Which login providers?' })
    }
    if (scenario === 'revisedepic' || scenario === 'revertedepic' || scenario === 'repeatedepic') {
      const older = '<artifact name="epic.md">Older spec</artifact>'
      const newer = '<artifact name="epic.md">Newer spec</artifact>'
      if (scenario !== 'revisedepic') out({ t: 'text', v: older })
      out({ t: 'text', v: newer })
      if (scenario === 'repeatedepic') out({ t: 'text', v: newer })
      const final = scenario === 'revisedepic' ? older + newer : scenario === 'revertedepic' ? older : newer
      out({ t: 'end', v: final + '\\n[DONE]' })
    }
    if (scenario === 'repeatedepicsequence') {
      const a = '<artifact name="epic.md">A</artifact>'
      const b = '<artifact name="epic.md">B</artifact>'
      out({ t: 'text', v: a + b + a })
      out({ t: 'end', v: a + b + '\\n[DONE]' })
    }
    if (scenario === 'guideinvalid') out({ t: 'end', v: '<artifact name="review-guide.json">{"steps":[{"id":"step-1","title":"Read","description":"d","files":["a.ts"],"comments":[]}]}</artifact><artifact name="review-guide.json">invalid</artifact>[DONE]' })
    if (scenario === 'guide') out({ t: 'end', v: '<artifact name="review-guide.json">\\n{\\"summary\\":\\"Adds a flag\\",\\"steps\\":[{\\"id\\":\\"step-1\\",\\"title\\":\\"Read the flag\\",\\"description\\":\\"d\\",\\"files\\":[\\"a.ts\\"],\\"comments\\":[]}]}\\n</artifact>\\n[DONE]' })
    if (scenario === 'guidelate') out({ t: 'end', v: msg.includes('review-guide.json artifact') ? '<artifact name="review-guide.json">\\n{\\"summary\\":\\"Adds a flag\\",\\"steps\\":[{\\"id\\":\\"step-1\\",\\"title\\":\\"Read the flag\\",\\"description\\":\\"d\\",\\"files\\":[\\"a.ts\\"],\\"comments\\":[]}]}\\n</artifact>\\n[DONE]' : 'I looked at the diff.\\n[DONE]' })
    if (scenario === 'chatty') out({ t: 'end', v: 'All set!\\n[DONE]' })
    // A resumed builder keeps working; a fresh builder finishes immediately.
    if (scenario === 'resumehang' && !resume) out({ t: 'end', v: 'builder done\\n[DONE]' })
    // A resumed builder asks a question before doing the correction; the answer finishes the same session.
    if (scenario === 'resumeask') out(resume
      ? msg.includes('Fix the findings listed above')
        ? { t: 'end', v: 'Need a decision.\\n[QUESTION] Keep the old plan?' }
        : { t: 'end', v: 'answered: ' + first + '\\n[DONE]' }
      : { t: 'end', v: 'builder done\\n[DONE]' })
    if (scenario === 'continue') out({ t: 'end', v: turn < 2 ? 'Launched a subagent, waiting.' : 'Finished.\\n[DONE]' })
    if (scenario === 'never') out({ t: 'end', v: 'still going' })
    if (scenario === 'fail') out({ t: 'end', v: 'boom\\n[FAILED] cannot' })
    if (scenario === 'failslow') setTimeout(() => out({ t: 'end', v: 'boom\\n[FAILED] cannot' }), 300)
    if (scenario === 'error') out({ t: 'end', v: '', error: 'model not found' })
    if (scenario === 'usageerror') out({ t: 'end', v: '', error: 'model not found' })
    // A stored session that is gone: resuming fails, a fresh session works. The fallback-only failure also fails
    // once the prompt carries a handoff, i.e. on the fresh builder after a resume failed.
    if (scenario === 'nosession') out(resume
      ? { t: 'end', v: '', error: 'No conversation found' }
      : { t: 'end', v: 'fresh builder\\n[DONE]' })
    if (scenario === 'nosessionfail') out(resume
      ? { t: 'end', v: '', error: 'No conversation found' }
      : msg.includes('Handoff from the previous builder')
        ? { t: 'end', v: '', error: 'fresh builder failed' }
        : { t: 'end', v: 'fresh builder\\n[DONE]' })
    if (scenario === 'nosessionhang' && !resume) out({ t: 'end', v: 'fresh builder\\n[DONE]' })
    if (scenario === 'nosessionfallbackhang') {
      if (resume) out({ t: 'end', v: '', error: 'No conversation found' })
      else if (!msg.includes('Handoff from the previous builder')) out({ t: 'end', v: 'fresh builder\\n[DONE]' })
      // the fallback builder (it carries the handoff) hangs
    }
    if (scenario === 'slow') setTimeout(() => out({ t: 'end', v: 'ok [DONE]' }), 300)
    if (scenario === 'slowfail') setTimeout(() => out({ t: 'end', v: 'slow boom\\n[FAILED] slow cannot' }), 300)
    if (scenario === 'helper') {
      require('child_process').spawn('sleep', ['8'], { stdio: ['ignore', 'inherit', 'ignore'] }) // holds stdout open
      out({ t: 'end', v: 'ok\\n[DONE]' })
    }
    // 'hang': never answers; 'stubborn': never answers and ignores SIGTERM
  }
})
process.stdin.on('end', () => process.exit(0))
`

export const fake: Harness = {
  id: 'fake', name: 'Fake', bin: 'node', loginArgs: [],
  efforts: ['low', 'high'],
  probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
  sessionArgs: ({ model, resume }) => ['-e', FAKE, model, resume ?? ''],
  encodeTurn: (text) => JSON.stringify({ text }),
  parser: () => ({
    line(l): ParsedEvent[] {
      const e = JSON.parse(l)
      if (e.t === 'session') return [{ kind: 'session', id: e.v }]
      if (e.t === 'text') return [{ kind: 'text', text: e.v }]
      if (e.t === 'usage') {
        const t = e.tokens ?? {}
        return [{
          kind: 'usage',
          usage: {
            eventId: e.id,
            sessionId: e.sessionId ?? null,
            observedAt: e.at ?? null,
            durationMs: typeof e.ms === 'number' ? e.ms : null,
            tokens: {
              input: t.input ?? null,
              output: t.output ?? null,
              cache_read: t.cache_read ?? null,
              cache_write: t.cache_write ?? null,
              reasoning: t.reasoning ?? null
            },
            charge: e.charge ?? null,
            model: { provider: e.provider ?? 'fake', requestedModel: null, resolvedModel: e.model ?? null },
            semantics: e.semantics === 'cumulative' ? 'cumulative' : 'incremental',
            billingBasis: 'unknown'
          }
        }]
      }
      return [{ kind: 'turn_end', ok: !e.error, response: e.v, error: e.error }]
    }
  })
}

/** The fake harness (with `overrides`), recording the options of every session it starts: what reaches the CLI. */
export function recordingFake(overrides: Partial<Harness> = {}) {
  const seen: SessionOpts[] = []
  const harness: Harness = { ...fake, ...overrides, sessionArgs: (o) => { seen.push(o); return fake.sessionArgs(o) } }
  return { seen, harness }
}

// Claude's CLI wire format, for the real Electron app in browser QA. All state is under its temporary data folder.
export function fakeClaude(node: string, root: string): string {
  return `#!${node}
const { appendFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs')
const { join, basename } = require('node:path')
const { createInterface } = require('node:readline')
const args = process.argv.slice(2)
const root = ${JSON.stringify(root)}
const configDir = process.env.CLAUDE_CONFIG_DIR ?? null
const config = configDir ?? join(root, 'home', '.claude')
const login = join(config, 'fake-login')
const out = (value) => console.log(JSON.stringify(value))
appendFileSync(join(root, 'claude.jsonl'), JSON.stringify({ args, configDir, pid: process.pid }) + '\\n')

if (args.includes('--version')) {
  console.log('2.1.100 (Claude Code)')
} else if (args[0] === 'auth' && args[1] === 'login') {
  mkdirSync(config, { recursive: true })
  writeFileSync(login, '')
} else if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = configDir === null || existsSync(login)
  out({ loggedIn, ...(loggedIn && {
    email: 'qa@example.invalid',
    orgName: configDir === null ? 'Built-in Organization' : 'QA Organization ' + basename(configDir)
  }) })
} else if (args.includes('stream-json') && args.includes('--input-format')) {
  const session_id = '00000000-0000-4000-8000-' + String(process.pid).padStart(12, '0')
  const model = 'claude-sonnet-4-5-20250929'
  const usage = { input_tokens: 100, output_tokens: 20 }
  const send = (result, type) => {
    if (type === 'assistant') {
      out({ type, session_id, message: { model, usage, content: [{ type: 'text', text: result }] } })
    } else {
      out({ type, subtype: 'success', session_id, result, usage, total_cost_usd: 0.01, duration_ms: 100 })
    }
  }
  out({ type: 'system', subtype: 'init', session_id, model })
  const input = createInterface({ input: process.stdin })
  input.on('close', () => process.exit(0))
  input.on('line', (line) => {
    const prompt = JSON.stringify(JSON.parse(line))
    send('Fake Claude is running', 'assistant')
    if (prompt.includes('Hold for concurrent QA')) {
      const timer = setInterval(() => {
        if (!existsSync(join(root, 'release-sessions'))) return
        clearInterval(timer)
        send('Fake Claude finished [DONE]', 'result')
      }, 50)
    } else {
      send('Fake Claude finished [DONE]', 'result')
    }
  })
} else {
  process.exitCode = 1
}
`
}
