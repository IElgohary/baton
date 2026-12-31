import { expect, test } from 'vitest'
import { checkArgs } from './ipc-args'

const fanout = { harness: 'fake', model: '', prompt: 'go', permission: 'read', onSuccess: null, onFailure: null,
  runners: [{ harness: 'fake', model: 'a', prompt: 'one' }, { harness: 'fake', model: 'b', prompt: 'two' }] }

test('settings IPC accepts a boolean or omitted browser toggle', () => {
  expect(() => checkArgs('saveSettings', [{}])).not.toThrow()
  expect(() => checkArgs('saveSettings', [{ browserEnabled: false }])).not.toThrow()
  expect(() => checkArgs('saveSettings', [{ browserEnabled: 'false' }])).toThrow(/Invalid arguments/)
})

test('valid calls pass', () => {
  expect(() => checkArgs('listBoards', [])).not.toThrow()
  expect(() => checkArgs('moveTask', [3, 7, 0])).not.toThrow()
  expect(() => checkArgs('createTask', [1, 2, 'title'])).not.toThrow()
  expect(() => checkArgs('createTask', [1, 2, 'title', '', null])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { name: 'x', is_done: 1, trigger: null }])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { trigger: null, verify: { onSuccess: 2, onFailure: null } }])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { verify: null }])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { trigger: fanout }])).not.toThrow()
  expect(() => checkArgs('updateTask', [1, { branch: 'feat/login' }])).not.toThrow()
  expect(() => checkArgs('approveDraft', [1, [{ title: 'a', description: '', blockedBy: [] }, { title: 'b', description: 'd', blockedBy: [0] }]])).not.toThrow()
  expect(() => checkArgs('approveDraft', [1, [{ title: 'a', description: '', blockedBy: [], workflow: 42 }, { title: 'b', description: '', blockedBy: [], workflow: undefined }]])).not.toThrow()
  expect(() => checkArgs('startBrainstorm', [1, 'fake', ''])).not.toThrow()
  expect(() => checkArgs('answerBreakdown', [1, 'yes'])).not.toThrow()
  expect(() => checkArgs('seenEpic', [1])).not.toThrow()
  expect(() => checkArgs('removeUnusedWorktree', [1, '/w/1/x'])).not.toThrow()
  expect(() => checkArgs('dismissTask', [1])).not.toThrow()
  expect(() => checkArgs('dismissEpic', [1])).not.toThrow()
  expect(() => checkArgs('removeWorktree', [1])).not.toThrow()
  expect(() => checkArgs('purgeWorktrees', [1])).not.toThrow()
  expect(() => checkArgs('openEpicWorktree', [1])).not.toThrow()
  expect(() => checkArgs('removeEpicWorktree', [1])).not.toThrow()
  expect(() => checkArgs('openExternal', ['https://a'])).not.toThrow()
  expect(() => checkArgs('listPrs', [1])).not.toThrow()
  expect(() => checkArgs('listPrs', [1, {}])).not.toThrow()
  expect(() => checkArgs('listPrs', [1, { includeClosed: true }])).not.toThrow()
  expect(() => checkArgs('listOverview', [])).not.toThrow()
  expect(() => checkArgs('getPrDetails', [1])).not.toThrow()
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
  expect(() => checkArgs('runTaskVerification', [1])).not.toThrow()
  expect(() => checkArgs('getTaskVerification', [1])).not.toThrow()
  expect(() => checkArgs('getVerificationOutput', ['verify-1'])).not.toThrow()
  expect(() => checkArgs('overrideTaskVerification', [1, 'Manually reviewed the failing check'])).not.toThrow()
  expect(() => checkArgs('clearTaskVerificationOverride', [1])).not.toThrow()
  expect(() => checkArgs('resumeBlockedTask', [1])).not.toThrow()
  expect(() => checkArgs('listTaskAttachments', [1])).not.toThrow()
  expect(() => checkArgs('listEpicAttachments', [1])).not.toThrow()
  expect(() => checkArgs('pickTaskAttachments', [1])).not.toThrow()
  expect(() => checkArgs('pickEpicAttachments', [1])).not.toThrow()
  expect(() => checkArgs('addTaskAttachment', [1, { name: 'a.png', mimeType: 'image/png', dataBase64: 'AA==' }])).not.toThrow()
  expect(() => checkArgs('addEpicAttachment', [1, { name: 'a.pdf', mimeType: 'application/pdf', dataBase64: 'JVBERg==' }])).not.toThrow()
  expect(() => checkArgs('pickStagedAttachments', ['task', 1])).not.toThrow()
  expect(() => checkArgs('stageAttachment', ['epic', 1, { name: 'a.png', mimeType: 'image/png', dataBase64: 'AA==' }])).not.toThrow()
  expect(() => checkArgs('deleteAttachment', [1])).not.toThrow()
  expect(() => checkArgs('getAttachmentPreview', [1])).not.toThrow()
  expect(() => checkArgs('openAttachment', [1])).not.toThrow()
  expect(() => checkArgs('answerQuestion', [1, '', [1, 2]])).not.toThrow()
  expect(() => checkArgs('followUpTask', [1, 'steer', [3]])).not.toThrow()
  expect(() => checkArgs('newTaskSession', [1, 'go', [4]])).not.toThrow()
  expect(() => checkArgs('answerBreakdown', [1, 'yes', [5]])).not.toThrow()
  expect(() => checkArgs('listSearchResults', ['trigram'])).not.toThrow()
  expect(() => checkArgs('listSearchResults', ['trigram', { boardId: 1, includeArchived: true, limit: 25 }])).not.toThrow()
  expect(() => checkArgs('listSearchResults', ['trigram', { boardId: null }])).not.toThrow()
})

test('malformed calls are rejected before reaching the method', () => {
  const bad: [string, unknown[]][] = [
    ['getBoard', ['1']], ['getBoard', [0]], ['getBoard', [1.5]], ['getBoard', []],
    ['moveTask', [3, 7, -1]], ['getBoard', [1, 'extra']],
    ['updateColumn', [1, { name: 'x', evil: true }]], ['updateColumn', [1, { is_done: 2 }]], ['updateColumn', [1, null]],
    ['updateColumn', [1, { trigger: { ...fanout, runners: 'x' } }]],
    ['updateColumn', [1, { trigger: { ...fanout, runners: [{ harness: 'fake', model: '', prompt: 'x', extra: true }] } }]],
    ['updateColumn', [1, { trigger: { ...fanout, runners: [{ harness: 'fake', model: '', prompt: 1 }] } }]],
    ['updateColumn', [1, { trigger: { ...fanout, runners: [{ harness: 'fake', model: '', prompt: 'x' }], extra: true } }]],
    ['updateColumn', [1, { verify: { onSuccess: 2 } }]], ['updateColumn', [1, { verify: { onSuccess: null, onFailure: null, extra: 1 } }]],
    ['updateColumn', [1, { verify: { onSuccess: 0, onFailure: null } }]], ['updateColumn', [1, { verify: { onSuccess: '2', onFailure: null } }]],
    ['runTaskVerification', [0]], ['runTaskVerification', ['1']], ['runTaskVerification', []],
    ['getTaskVerification', [1.5]], ['getTaskVerification', []],
    ['getVerificationOutput', [1]], ['getVerificationOutput', []], ['getVerificationOutput', ['out', 'extra']],
    ['overrideTaskVerification', [0, 'reason']], ['overrideTaskVerification', [1.5, 'reason']],
    ['overrideTaskVerification', ['1', 'reason']], ['overrideTaskVerification', [1]], ['overrideTaskVerification', [1, '']],
    ['overrideTaskVerification', [1, '   ']], ['overrideTaskVerification', [1, 'x'.repeat(10_001)]],
    ['overrideTaskVerification', [1, 'bad\u0000reason']], ['overrideTaskVerification', [1, 'reason', 'extra']],
    ['clearTaskVerificationOverride', []], ['clearTaskVerificationOverride', [0]],
    ['clearTaskVerificationOverride', ['1']], ['clearTaskVerificationOverride', [1, 'extra']],
    ['resumeBlockedTask', [0]], ['resumeBlockedTask', ['1']], ['resumeBlockedTask', []], ['resumeBlockedTask', [1, 'extra']],
    ['updateTask', [1, { epic_id: 'x' }]], ['updateTask', [1, { __proto__: 1, toString: 'x' }]],
    ['updateTask', [1, { branch: 42 }]], ['updateTask', [1, { branch: null }]],
    ['createEpic', [1, 'E', '', 'red']], ['setBlockers', [1, [2, 'x']]],
    ['approveDraft', [1, [{ title: 'a', description: '' }]]], ['approveDraft', [1, [{ title: 'a', description: '', blockedBy: [], x: 1 }]]],
    ['approveDraft', [1, [{ title: 'a', description: '', blockedBy: [], workflow: 0 }]]], ['approveDraft', [1, [{ title: 'a', description: '', blockedBy: [], workflow: {} }]]],
    ['renameBoard', [1, 'x'.repeat(300_000)]],
    ['startBrainstorm', [0, 'fake', '']], ['startBrainstorm', [1, 42, '']], ['startBrainstorm', [1, 'fake', null]],
    ['startBrainstorm', [1, 'fake']], ['startBrainstorm', [1, 'fake', '', '--foo']], ['startBrainstorm', [1, 'fake', '', 'high', 'extra']],
    ['answerBreakdown', ['1', 'yes']], ['answerBreakdown', [1, null]], ['answerBreakdown', [1, 'x'.repeat(300_000)]],
    ['answerBreakdown', [1]], ['answerBreakdown', [1, 'yes', 'extra']],
    ['seenEpic', []], ['seenEpic', [0]], ['seenEpic', ['1']], ['seenEpic', [1, 'extra']],
    ['removeUnusedWorktree', [0, '/x']], ['removeUnusedWorktree', [1]],
    ['dismissTask', []], ['dismissTask', [0]], ['dismissTask', ['1']], ['dismissTask', [1, 'extra']],
    ['dismissEpic', []], ['dismissEpic', [0]], ['dismissEpic', ['1']], ['dismissEpic', [1, 'extra']],
    ['removeWorktree', []], ['removeWorktree', [0]], ['removeWorktree', ['1']], ['removeWorktree', [1, 'extra']],
    ['purgeWorktrees', []], ['purgeWorktrees', [0]], ['purgeWorktrees', ['1']], ['purgeWorktrees', [1, 'extra']],
    ['openEpicWorktree', []], ['openEpicWorktree', [1, 'extra']],
    ['removeEpicWorktree', [0]], ['removeEpicWorktree', [1, 'extra']],
    ['openExternal', [123]],
    ['listPrs', [0]], ['listPrs', [1, { includeClosed: 'yes' }]],
    ['listPrs', [1, { extra: true }]], ['listPrs', [1, {}, 'extra']],
    ['listOverview', [1]], ['listOverview', ['extra']],
    ['getPrDetails', [0]], ['getPrDetails', [-1]], ['getPrDetails', [1.5]],
    ['getPrDetails', ['1']], ['getPrDetails', []], ['getPrDetails', [1, 'extra']],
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
    ['getLimits', ['extra']], ['refreshLimits', [1]], ['refreshLimits', [null]],
    ['addTaskAttachment', [1, { name: 'a.png', mimeType: 'image/png', dataBase64: 'AA==', extra: 1 }]],
    ['addTaskAttachment', [0, { name: 'a.png', mimeType: 'image/png', dataBase64: 'AA==' }]],
    ['stageAttachment', ['board', 1, { name: 'a.png', mimeType: 'image/png', dataBase64: 'AA==' }]],
    ['pickStagedAttachments', ['other', 1]],
    ['answerQuestion', [1, 'hi', ['bad']]],
    ['followUpTask', [1, 'hi', [0]]],
    ['listSearchResults', [123]],
    ['listSearchResults', ['x'.repeat(1001)]],
    ['listSearchResults', ['ok', { boardId: 0 }]],
    ['listSearchResults', ['ok', { includeArchived: 'yes' }]],
    ['listSearchResults', ['ok', { extra: true }]]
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

const trustedCheck = (patch: Record<string, unknown> = {}) => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: 'src', env: { CI: '1' },
  required: true, timeoutSeconds: 60, ...patch
})
const trustedConfig = (checks: unknown[], required: unknown = 1) =>
  ({ verification_required: required, verification_checks: checks })

test('effort is accepted in triggers, runners and updateTask, and rejected when it could read as a flag', () => {
  const withEffort = { ...fanout, effort: 'high', runners: [{ harness: 'fake', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'fake', model: 'b', prompt: 'two' }] }
  expect(() => checkArgs('updateColumn', [1, { trigger: withEffort }])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { trigger: { ...fanout, effort: '' } }])).not.toThrow()
  for (const effort of [null, '', 'high', 'xhigh']) expect(() => checkArgs('updateTask', [1, { effort }])).not.toThrow()
  const bad: [string, unknown[]][] = []
  for (const effort of ['--foo', 'a b', 42, '-x', 'high\n']) {
    bad.push(['updateColumn', [1, { trigger: { ...fanout, effort } }]])
    bad.push(['updateColumn', [1, { trigger: { ...fanout, runners: [{ harness: 'fake', model: '', prompt: 'x', effort }] } }]])
    bad.push(['updateTask', [1, { effort }]])
  }
  for (const [name, args] of bad) expect(() => checkArgs(name, args), `${name} ${JSON.stringify(args)}`).toThrow(/Invalid arguments/)
})

test('temperature is accepted in triggers, runners and updateTask, 0 included, and rejected when out of range', () => {
  const withTemp = { ...fanout, temperature: 0, runners: [{ harness: 'fake', model: 'a', prompt: 'one', temperature: 0 }, { harness: 'fake', model: 'b', prompt: 'two', temperature: 2 }] }
  expect(() => checkArgs('updateColumn', [1, { trigger: withTemp }])).not.toThrow()
  expect(() => checkArgs('updateColumn', [1, { trigger: { ...fanout } }])).not.toThrow()
  for (const temperature of [null, 0, 0.1, 2]) expect(() => checkArgs('updateTask', [1, { temperature }])).not.toThrow()
  const bad: [string, unknown[]][] = []
  for (const temperature of [-0.1, 2.01, NaN, '0.1', null]) {
    bad.push(['updateColumn', [1, { trigger: { ...fanout, temperature } }]])
    bad.push(['updateColumn', [1, { trigger: { ...fanout, runners: [{ harness: 'fake', model: '', prompt: 'x', temperature }] } }]])
  }
  for (const temperature of [-1, 2.5, '0.1', NaN, 'x']) bad.push(['updateTask', [1, { temperature }]])
  for (const [name, args] of bad) expect(() => checkArgs(name, args), `${name} ${JSON.stringify(args)}`).toThrow(/Invalid arguments/)
})

test('updateBoardVerification accepts a complete trusted config', () => {
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([trustedCheck()])])).not.toThrow()
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([
    trustedCheck({ id: 'types', name: 'Types', cmd: 'npm', args: ['run', 'typecheck'], cwd: '', env: {}, required: false, timeoutSeconds: 3600 })
  ])])).not.toThrow()
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([], 0)])).not.toThrow()
})

test('updateBoardVerification accepts an optional boolean preflight flag and bounded suggested action', () => {
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([trustedCheck({ preflight: true })])])).not.toThrow()
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([trustedCheck({ preflight: false })])])).not.toThrow()
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([trustedCheck()])])).not.toThrow()
  expect(() => checkArgs('updateBoardVerification', [1, trustedConfig([trustedCheck({ suggestedAction: 'Start Docker, then Resume.' })])])).not.toThrow()
})

test('updateBoardVerification rejects malformed checks, unsafe paths, GIT_* env and bad timeouts', () => {
  const bad: [string, unknown[]][] = [
    ['missing config', [1]],
    ['extra argument', [1, trustedConfig([trustedCheck()]), 'extra']],
    ['bad board id', [0, trustedConfig([trustedCheck()])]],
    ['null config', [1, null]],
    ['wrong required flag', [1, trustedConfig([], 2)]],
    ['checks not an array', [1, { verification_required: 1, verification_checks: {} }]],
    ['unknown top-level field', [1, { ...trustedConfig([trustedCheck()]), extra: true }]],
    ['empty id', [1, trustedConfig([trustedCheck({ id: '  ' })])]],
    ['empty name', [1, trustedConfig([trustedCheck({ name: ' ' })])]],
    ['empty cmd', [1, trustedConfig([trustedCheck({ cmd: ' ' })])]],
    ['shell command line', [1, trustedConfig([trustedCheck({ cmd: 'npm test' })])]],
    ['args not an array', [1, trustedConfig([trustedCheck({ args: 'test' })])]],
    ['non-string arg', [1, trustedConfig([trustedCheck({ args: ['test', 1] })])]],
    ['absolute cwd', [1, trustedConfig([trustedCheck({ cwd: '/tmp' })])]],
    ['windows absolute cwd', [1, trustedConfig([trustedCheck({ cwd: 'C:\\tmp' })])]],
    ['parent cwd', [1, trustedConfig([trustedCheck({ cwd: '../out' })])]],
    ['parent cwd segment', [1, trustedConfig([trustedCheck({ cwd: 'src/../../out' })])]],
    ['null byte cwd', [1, trustedConfig([trustedCheck({ cwd: 'src\u0000x' })])]],
    ['invalid env name', [1, trustedConfig([trustedCheck({ env: { 'BAD-NAME': '1' } })])]],
    ['non-string env value', [1, trustedConfig([trustedCheck({ env: { CI: 1 } })])]],
    ['GIT_DIR', [1, trustedConfig([trustedCheck({ env: { GIT_DIR: '/tmp/g' } })])]],
    ['GIT_WORK_TREE', [1, trustedConfig([trustedCheck({ env: { GIT_WORK_TREE: '/tmp/w' } })])]],
    ['GIT_COMMON_DIR', [1, trustedConfig([trustedCheck({ env: { GIT_COMMON_DIR: '/tmp/c' } })])]],
    ['GIT_INDEX_FILE', [1, trustedConfig([trustedCheck({ env: { GIT_INDEX_FILE: '/tmp/i' } })])]],
    ['git env lowercase', [1, trustedConfig([trustedCheck({ env: { git_dir: '/tmp/g' } })])]],
    ['non-boolean required', [1, trustedConfig([trustedCheck({ required: 'yes' })])]],
    ['non-boolean preflight', [1, trustedConfig([trustedCheck({ preflight: 'yes' })])]],
    ['non-string suggested action', [1, trustedConfig([trustedCheck({ suggestedAction: 1 })])]],
    ['oversized suggested action', [1, trustedConfig([trustedCheck({ suggestedAction: 'x'.repeat(2_001) })])]],
    ['null byte suggested action', [1, trustedConfig([trustedCheck({ suggestedAction: 'bad\u0000action' })])]],
    ['missing timeout', [1, trustedConfig([{ ...trustedCheck(), timeoutSeconds: undefined }])]],
    ['fractional timeout', [1, trustedConfig([trustedCheck({ timeoutSeconds: 1.5 })])]],
    ['zero timeout', [1, trustedConfig([trustedCheck({ timeoutSeconds: 0 })])]],
    ['negative timeout', [1, trustedConfig([trustedCheck({ timeoutSeconds: -1 })])]],
    ['unbounded timeout', [1, trustedConfig([trustedCheck({ timeoutSeconds: 3601 })])]],
    ['string timeout', [1, trustedConfig([trustedCheck({ timeoutSeconds: '60' })])]],
    ['unknown check field', [1, trustedConfig([{ ...trustedCheck(), extra: true }])]],
    ['missing check field', [1, trustedConfig([{ ...trustedCheck(), name: undefined }])]],
    ['duplicate ids', [1, trustedConfig([trustedCheck(), trustedCheck({ name: 'Again' })])]]
  ]
  for (const [label, args] of bad) expect(() => checkArgs('updateBoardVerification', args), label).toThrow(/Invalid arguments/)
})

test('effort is optional on the session-starting calls, and must be a plain word', () => {
  const withEffort: Array<[string, (e: unknown) => unknown[]]> = [
    ['startBreakdown', (e) => [1, 'fake', 'm', e]],
    ['startBrainstorm', (e) => [1, 'fake', 'm', e]],
    ['sendEpicChat', (e) => [1, 'fake', 'm', 'hello', e]],
    ['openPrSession', (e) => [1, 7, 'fake', 'm', e]],
    ['startReviewGuide', (e) => [1, 7, { harness: 'fake', model: 'm', effort: e }]],
    ['createWorkflowFromTemplate', (e) => [1, 'qa', 'QA', { harness: 'fake', model: 'm', effort: e }]]
  ]
  for (const [name, args] of withEffort) {
    expect(() => checkArgs(name, args(undefined)), name).not.toThrow()
    for (const e of ['', 'high']) expect(() => checkArgs(name, args(e)), `${name} ${e}`).not.toThrow()
    for (const e of ['--foo', 'a b', 42]) expect(() => checkArgs(name, args(e)), `${name} ${String(e)}`).toThrow(/Invalid arguments/)
  }
  expect(() => checkArgs('startBreakdown', [1, 'fake', 'm'])).not.toThrow()
  expect(() => checkArgs('openPrSession', [1, 7, 'fake', 'm'])).not.toThrow()
  expect(() => checkArgs('createWorkflowFromTemplate', [1, 'qa', 'QA', null])).not.toThrow()
})


test('browser IPC checks tab IDs and URL arguments', () => {
  expect(() => checkArgs('getBrowserState', [3])).not.toThrow()
  expect(() => checkArgs('browserNewTab', [3])).not.toThrow()
  expect(() => checkArgs('browserNewTab', [3, 'about:blank'])).not.toThrow()
  expect(() => checkArgs('browserNavigate', [2, 'https://example.com'])).not.toThrow()
  expect(() => checkArgs('browserNavigate', [2])).toThrow()
  expect(() => checkArgs('browserNewTab', [3, 7])).toThrow()
  expect(() => checkArgs('browserSelectTab', [0])).toThrow()
  expect(() => checkArgs('browserNavigate', [2, 'https://example.com/' + 'a'.repeat(2100)])).toThrow()
})
