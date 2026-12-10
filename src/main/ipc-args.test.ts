import { expect, test } from 'vitest'
import { checkArgs } from './ipc-args'

test('valid calls pass', () => {
  expect(() => checkArgs('listBoards', [])).not.toThrow()
  expect(() => checkArgs('moveTask', [3, 7, 0])).not.toThrow()
  expect(() => checkArgs('createTask', [1, 2, 'title'])).not.toThrow()
  expect(() => checkArgs('createTask', [1, 2, 'title', '', null])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { name: 'x', is_done: 1, trigger: null }])).not.toThrow()
  expect(() => checkArgs('approveDraft', [1, [{ title: 'a', description: '', blockedBy: [] }, { title: 'b', description: 'd', blockedBy: [0] }]])).not.toThrow()
  expect(() => checkArgs('setFinishMode', [1, 'pr'])).not.toThrow()
  for (const mode of ['merge', 'pr', 'publish', 'notify']) expect(() => checkArgs('setFinishMode', [1, mode])).not.toThrow()
  expect(() => checkArgs('startBrainstorm', [1, 'fake', ''])).not.toThrow()
  expect(() => checkArgs('answerBreakdown', [1, 'yes'])).not.toThrow()
  expect(() => checkArgs('seenEpic', [1])).not.toThrow()
  expect(() => checkArgs('openExternal', ['https://a'])).not.toThrow()
  expect(() => checkArgs('listPrs', [1])).not.toThrow()
  expect(() => checkArgs('listPrs', [1, {}])).not.toThrow()
  expect(() => checkArgs('listPrs', [1, { includeClosed: true }])).not.toThrow()
  expect(() => checkArgs('updatePrCommentDraft', [1, 'draft-1', { body: 'Updated' }])).not.toThrow()
  expect(() => checkArgs('updatePrCommentDraft', [1, 'draft-1', { status: 'approved' }])).not.toThrow()
  expect(() => checkArgs('updatePrCommentDraft', [1, 'draft-1', { body: 'Updated', status: 'discarded' }])).not.toThrow()
  expect(() => checkArgs('postPrComment', [1, 'draft-1'])).not.toThrow()
  expect(() => checkArgs('postAllPrComments', [1])).not.toThrow()
  expect(() => checkArgs('getChanges', [1])).not.toThrow()
  expect(() => checkArgs('getChanges', [1, true])).not.toThrow()
  expect(() => checkArgs('getChanges', [1, false])).not.toThrow()
  expect(() => checkArgs('addPrCommentDraft', [1, { kind: 'general', body: 'LGTM' }])).not.toThrow()
  expect(() => checkArgs('addPrCommentDraft', [1, { kind: 'inline', path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'Fix', status: 'approved' }])).not.toThrow()
  expect(() => checkArgs('submitPrReview', [1, { event: 'APPROVE' }])).not.toThrow()
  expect(() => checkArgs('submitPrReview', [1, { event: 'REQUEST_CHANGES', body: 'Needs tests' }])).not.toThrow()
  expect(() => checkArgs('getLimits', [])).not.toThrow()
  expect(() => checkArgs('refreshLimits', [])).not.toThrow()
})

test('malformed calls are rejected before reaching the method', () => {
  const bad: [string, unknown[]][] = [
    ['getBoard', ['1']], ['getBoard', [0]], ['getBoard', [1.5]], ['getBoard', []],
    ['moveTask', [3, 7, -1]], ['getBoard', [1, 'extra']],
    ['setFinishMode', [1, 'yolo']], ['setFinishMode', [1, '']], ['setFinishMode', [1, null]],
    ['setFinishMode', [1, 'Merge']], ['setFinishMode', [1, 'pr', 'extra']],
    ['updateColumn', [1, { name: 'x', evil: true }]], ['updateColumn', [1, { is_done: 2 }]], ['updateColumn', [1, null]],
    ['updateTask', [1, { epic_id: 'x' }]], ['updateTask', [1, { __proto__: 1, toString: 'x' }]],
    ['createEpic', [1, 'E', '', 'red']], ['setBlockers', [1, [2, 'x']]],
    ['approveDraft', [1, [{ title: 'a', description: '' }]]], ['approveDraft', [1, [{ title: 'a', description: '', blockedBy: [], x: 1 }]]],
    ['renameBoard', [1, 'x'.repeat(300_000)]],
    ['startBrainstorm', [0, 'fake', '']], ['startBrainstorm', [1, 42, '']], ['startBrainstorm', [1, 'fake', null]],
    ['startBrainstorm', [1, 'fake']], ['startBrainstorm', [1, 'fake', '', 'extra']],
    ['answerBreakdown', ['1', 'yes']], ['answerBreakdown', [1, null]], ['answerBreakdown', [1, 'x'.repeat(300_000)]],
    ['answerBreakdown', [1]], ['answerBreakdown', [1, 'yes', 'extra']],
    ['seenEpic', []], ['seenEpic', [0]], ['seenEpic', ['1']], ['seenEpic', [1, 'extra']],
    ['openExternal', [123]],
    ['listPrs', [0]], ['listPrs', [1, { includeClosed: 'yes' }]],
    ['listPrs', [1, { extra: true }]], ['listPrs', [1, {}, 'extra']],
    ['updatePrCommentDraft', [0, 'd1', { body: 'x' }]],
    ['updatePrCommentDraft', [1, 123, { body: 'x' }]],
    ['updatePrCommentDraft', [1, 'd1', { status: 'invalid' }]],
    ['updatePrCommentDraft', [1, 'd1', { extra: true }]],
    ['updatePrCommentDraft', [1, 'd1']],
    ['postPrComment', [0, 'd1']],
    ['postPrComment', [1, 123]],
    ['postPrComment', [1]],
    ['postAllPrComments', [0]],
    ['postAllPrComments', ['1']],
    ['getChanges', [1, 'yes']], ['getChanges', [1, 1]], ['getChanges', [1, true, 'extra']],
    ['addPrCommentDraft', [0, { kind: 'general', body: 'x' }]],
    ['addPrCommentDraft', [1, { kind: 'nope', body: 'x' }]],
    ['addPrCommentDraft', [1, { kind: 'general' }]],
    ['addPrCommentDraft', [1, { kind: 'inline', path: 'a.ts', line: 0, body: 'x' }]],
    ['submitPrReview', [0, { event: 'APPROVE' }]],
    ['submitPrReview', [1, { event: 'MERGE' }]],
    ['submitPrReview', [1, {}]],
    // limit reads/refreshes take no renderer-supplied arguments at all
    ['getLimits', ['extra']], ['refreshLimits', [1]], ['refreshLimits', [null]]
  ]
  for (const [name, args] of bad) expect(() => checkArgs(name, args), `${name} ${JSON.stringify(args).slice(0, 60)}`).toThrow(/Invalid arguments/)
  expect(() => checkArgs('toString', [])).toThrow(/Unknown method/)
  expect(() => checkArgs('nope', [])).toThrow(/Unknown method/)
})

test('analytics IPC checks accept canonical filters and groupings', () => {
  expect(() => checkArgs('getGlobalAnalytics', [])).not.toThrow()
  expect(() => checkArgs('getGlobalAnalytics', [{}])).not.toThrow()
  expect(() => checkArgs('getGlobalAnalytics', [{
    startDate: '2026-01-01', endDate: '2026-01-31', harness: 'claude', resolvedModel: 'claude-opus-4-5',
    groupBy: ['day', 'harness', 'resolved_model', 'activity_type', 'ticket', 'epic', 'pr_review']
  }])).not.toThrow()
  expect(() => checkArgs('getGlobalAnalytics', [{ groupBy: 'model' }])).not.toThrow()
  expect(() => checkArgs('getBoardAnalytics', [1])).not.toThrow()
  expect(() => checkArgs('getBoardAnalytics', [1, { groupBy: ['day', 'ticket'] }])).not.toThrow()
  expect(() => checkArgs('getTicketAnalytics', [2, { resolvedModel: 'claude-sonnet-4-5' }])).not.toThrow()
  expect(() => checkArgs('getChatAnalytics', [3, { harness: 'pi' }])).not.toThrow()
})

test('analytics IPC checks reject malformed ids, dates, filters, groupings and extra arguments', () => {
  const bad: [string, unknown[]][] = [
    ['getBoardAnalytics', [0]], ['getBoardAnalytics', ['1']], ['getBoardAnalytics', [1.5]], ['getBoardAnalytics', [-1]],
    ['getTicketAnalytics', [0, {}]], ['getChatAnalytics', [null]], ['getChatAnalytics', []],
    ['getGlobalAnalytics', [{ startDate: '2026-02-30' }]],
    ['getGlobalAnalytics', [{ startDate: '2026-01-02', endDate: '2026-01-01' }]],
    ['getGlobalAnalytics', [{ startDate: '01/02/2026' }]],
    ['getGlobalAnalytics', [{ harness: '' }]], ['getGlobalAnalytics', [{ resolvedModel: '  ' }]],
    ['getGlobalAnalytics', [{ harness: 42 }]], ['getGlobalAnalytics', [{ unknown: true }]],
    ['getGlobalAnalytics', [{ groupBy: 'bogus' }]], ['getGlobalAnalytics', [{ groupBy: [] }]],
    ['getGlobalAnalytics', [{ groupBy: ['day', 'nope'] }]], ['getGlobalAnalytics', [{ groupBy: [1] }]],
    ['getGlobalAnalytics', ['not-an-object']], ['getGlobalAnalytics', [null]],
    ['getGlobalAnalytics', [{}, 'extra']], ['getBoardAnalytics', [1, {}, 'extra']],
    ['getTicketAnalytics', [1, {}, 'extra']], ['getChatAnalytics', [1, {}, 'extra']]
  ]
  for (const [name, args] of bad) {
    expect(() => checkArgs(name, args), `${name} ${JSON.stringify(args).slice(0, 80)}`).toThrow(/Invalid arguments/)
  }
})
