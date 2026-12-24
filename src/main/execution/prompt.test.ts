import { describe, expect, it } from 'vitest'
import { PR_RULES_REMINDER } from '../../shared/review/comment-drafts'
import { protocol } from '../../shared/execution/protocol'
import {
  agentFirstTurn, fanoutFirstTurn, freshBuilderTurn, isPlanNewer, promptVariables, render, renderHandoff,
  resumedCorrectionTurn, rulesText
} from './prompt'

const input = {
  task: { title: 'Fix login', description: 'The form breaks.' },
  epic: { title: 'Auth', description: 'Sign-in work' },
  prevSummary: 'Last summary',
  scriptOutput: 'script failed',
  column: { name: 'Review' },
  boardName: 'Main',
  branch: 'fix-login',
  base: 'main',
  worktree: '/tmp/wt',
  diff: 'diff text',
  artifacts: [{ name: 'plan.md', content: 'the plan' }]
}

describe('render', () => {
  it('fills known placeholders, tolerating spaces, and blanks unknown ones', () => {
    expect(render('{{task.title}} / {{ branch }} / {{nope}}|', { 'task.title': 'T', branch: 'b' })).toBe('T / b / |')
  })

  it('accepts dots and dashes in names', () => {
    expect(render('{{artifact.plan-v2.md}}', { 'artifact.plan-v2.md': 'x' })).toBe('x')
  })
})

describe('renderHandoff', () => {
  it('lists the previous builder work, with placeholders for empty parts', () => {
    expect(renderHandoff(' Did it ', 'abc commit', 'stat')).toBe([
      '## Handoff from the previous builder',
      '### Previous builder summary\n\nDid it',
      '### Commits since the base branch\n\nabc commit',
      '### Changes since the base branch\n\nstat'
    ].join('\n\n'))
    expect(renderHandoff('', ' ', '')).toContain('(no summary)\n\n')
    expect(renderHandoff('', '', '')).toContain('(no commits)')
    expect(renderHandoff('', '', '')).toContain('(no changes)')
  })
})

describe('promptVariables', () => {
  it('builds the common variables, the artifact keys and the script-output alias', () => {
    const vars = promptVariables(input)
    expect(vars).toMatchObject({
      'task.title': 'Fix login', 'task.description': 'The form breaks.', 'epic.title': 'Auth', 'epic.description': 'Sign-in work',
      'prev.summary': 'Last summary', 'script.output': 'script failed', 'verification.output': 'script failed',
      'column.name': 'Review', 'board.name': 'Main', branch: 'fix-login', base: 'main', worktree: '/tmp/wt', diff: 'diff text',
      artifacts: '### plan.md\n\nthe plan', 'artifact.plan.md': 'the plan'
    })
  })

  it('leaves attachment placeholders out, so a fan-out prompt renders them empty', () => {
    expect(render('a{{task.attachments}}b{{epic.attachments}}c', promptVariables(input))).toBe('abc')
  })
})

describe('rulesText', () => {
  it('puts the notes first, then the harness note, then the question protocol', () => {
    const out = rulesText(['Note one', 'Note two'], 'Harness note')
    expect(out).toBe(`\n\nNote one\nNote two` + `Harness note` + protocol({ questions: true }))
  })

  it('adds no notes prefix for an empty list, and nothing for a missing harness note', () => {
    expect(rulesText([], undefined)).toBe(protocol({ questions: true }))
    expect(rulesText([], '')).toBe(rulesText([], undefined))
  })
})

describe('isPlanNewer', () => {
  const builder = { id: 5, ended_at: '2026-01-01T10:00:00Z' }

  it('is newer when the builder has not ended, or the plan was written after it', () => {
    expect(isPlanNewer({ updated_at: '2020-01-01', run_id: 1 }, { id: 5, ended_at: null })).toBe(true)
    expect(isPlanNewer({ updated_at: '2026-01-01T11:00:00Z', run_id: 1 }, builder)).toBe(true)
    expect(isPlanNewer({ updated_at: '2026-01-01T09:00:00Z', run_id: 9 }, builder)).toBe(false)
  })

  it('breaks an equal timestamp by run order: a later run wins, the builder keeps its own plan', () => {
    expect(isPlanNewer({ updated_at: builder.ended_at, run_id: 6 }, builder)).toBe(true)
    expect(isPlanNewer({ updated_at: builder.ended_at, run_id: 5 }, builder)).toBe(false)
    expect(isPlanNewer({ updated_at: builder.ended_at, run_id: 4 }, builder)).toBe(false)
  })
})

describe('resumedCorrectionTurn', () => {
  const base = { context: 'Task: Fix login', reviewSummary: undefined, plan: undefined, planIsNewer: false, notes: [] }

  it('sends the review findings and the closing instruction', () => {
    const out = resumedCorrectionTurn({ ...base, review: '  Null check missing  ', reviewSummary: 'Fails' })
    expect(out).toContain('Latest review findings:\n\n### review.md\n\nNull check missing')
    expect(out).toContain('### Failed review summary\n\nFails')
    expect(out.startsWith('Task: Fix login')).toBe(true)
    expect(out.endsWith('Fix the findings listed above. Commit your changes with a clear message, then summarize what you changed.')).toBe(true)
  })

  it('says when no findings were recorded', () => {
    expect(resumedCorrectionTurn({ ...base, review: '   ' })).toContain('No findings were recorded.')
  })

  it('includes the plan only when it is newer, plus the notes', () => {
    const newer = resumedCorrectionTurn({ ...base, review: 'x', plan: 'New plan', planIsNewer: true, notes: ['Merge note'] })
    expect(newer).toContain('Plan (updated since the previous build):\n\nNew plan')
    expect(newer).toContain('Notes:\n\nMerge note')
    const older = resumedCorrectionTurn({ ...base, review: 'x', plan: 'Old plan', planIsNewer: false })
    expect(older).not.toContain('Old plan')
    expect(older).not.toContain('Notes:')
  })
})

describe('freshBuilderTurn', () => {
  it('puts the prompt, the rules, then the handoff', () => {
    expect(freshBuilderTurn('P', 'R', 'H')).toBe('PR\n\nH')
  })
})

describe('agentFirstTurn', () => {
  const turn = {
    fresh: false, hasMessage: false, isPrSession: false, reuse: false, lastQuestion: null,
    context: 'CTX', prompt: 'PROMPT', userTurnText: 'USER', rules: ' RULES'
  }

  it('starts a new session with the instruction and the user text', () => {
    expect(agentFirstTurn({ ...turn, fresh: true, hasMessage: true })).toBe('CTX\n\nInstruction from the user:\nUSER RULES')
  })

  it('adds the PR reminder to a PR session that starts fresh', () => {
    expect(agentFirstTurn({ ...turn, fresh: true, hasMessage: true, isPrSession: true }))
      .toBe(`CTX\n\nInstruction from the user:\nUSER\n\n${PR_RULES_REMINDER} RULES`)
  })

  it('sends the bare follow-up when a resumed PR session gets a message', () => {
    expect(agentFirstTurn({ ...turn, hasMessage: true, isPrSession: true, reuse: true }))
      .toBe(`USER\n\n${PR_RULES_REMINDER}`)
  })

  it('sends the prompt, reminder, rules and follow-up for a new PR message', () => {
    expect(agentFirstTurn({ ...turn, hasMessage: true, isPrSession: true }))
      .toBe(`PROMPT\n\n${PR_RULES_REMINDER} RULES\n\nFollow-up from user:\nUSER`)
  })

  it('sends only the message when a resumed session gets one', () => {
    expect(agentFirstTurn({ ...turn, hasMessage: true, reuse: true })).toBe('USER')
  })

  it('quotes the question when a message answers one', () => {
    expect(agentFirstTurn({ ...turn, hasMessage: true, lastQuestion: 'Which db?' }))
      .toBe('PROMPT\n\nYou asked the user: Which db?\nTheir answer: USER RULES')
  })

  it('sends a plain message to a session that asked nothing', () => {
    expect(agentFirstTurn({ ...turn, hasMessage: true })).toBe('PROMPT\n\nMessage from the user:\nUSER RULES')
  })

  it('reruns a resumed step on the current worktree, or sends the prompt with its rules', () => {
    expect(agentFirstTurn({ ...turn, reuse: true })).toBe('Run this step again on the current state of the worktree.\n\nPROMPT')
    expect(agentFirstTurn(turn)).toBe('PROMPT RULES')
  })
})

describe('fanoutFirstTurn', () => {
  const turn = { prompt: 'PROMPT', rules: ' RULES', answer: undefined, asked: null, reuse: false, resuming: false }

  it('sends a plain answer to a resumed runner', () => {
    expect(fanoutFirstTurn({ ...turn, answer: 'yes', asked: 'Ok?', reuse: true })).toBe('yes')
  })

  it('restates the question and answer when the runner has no session to resume', () => {
    expect(fanoutFirstTurn({ ...turn, answer: 'yes', asked: 'Ok?' }))
      .toBe('PROMPT\n\nYou asked the user: Ok?\nTheir answer: yes RULES')
  })

  it('reruns a resumed runner without an answer', () => {
    expect(fanoutFirstTurn({ ...turn, reuse: true, resuming: true }))
      .toBe('Run this step again on the current state of the worktree.\n\nPROMPT')
  })

  it('sends the prompt and rules for a new runner', () => {
    expect(fanoutFirstTurn(turn)).toBe('PROMPT RULES')
  })
})
