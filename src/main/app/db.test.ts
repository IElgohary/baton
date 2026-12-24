import { expect, test } from 'vitest'
import { createDb } from './db'
import { setup, fileDb } from '../../../test/db-helpers'

test('createDb exposes the same methods as before the split', () => {
  const db = createDb(':memory:')
  expect(Object.keys(db).sort()).toEqual([
    'addAddedHarness',
    'addAttachment',
    'addColumn',
    'addEpicSessionArtifact',
    'addEpicSessionEvent',
    'addReviewComment',
    'allocateUsageAttempt',
    'appendEvent',
    'archiveDone',
    'archiveDoneIds',
    'assignTaskWorkflow',
    'browserTaskIds',
    'cancelFanoutGroup',
    'cancelQueued',
    'clearTaskVerificationOverride',
    'clearTaskVerificationOverrides',
    'clearVerificationOverride',
    'close',
    'closeOpenRuns',
    'commitEpicSessionArtifacts',
    'createBoard',
    'createEpic',
    'createEpicSession',
    'createFanoutGroup',
    'createRun',
    'createTask',
    'createTasksFromDraft',
    'createWorkflow',
    'createWorkflowWithStages',
    'deleteAttachment',
    'deleteBoard',
    'deleteBrowserTab',
    'deleteBrowserTabs',
    'deleteColumn',
    'deleteEpic',
    'deleteEpicArtifact',
    'deleteReviewComment',
    'deleteStagedAttachments',
    'deleteTask',
    'deleteWorkflow',
    'duplicateColumn',
    'enqueue',
    'epicSessionArtifacts',
    'epicSessionEvents',
    'finalizeFanoutGroup',
    'findBoardsUsingHarness',
    'findTaskByBranch',
    'findTaskByPr',
    'finishRun',
    'getAnalytics',
    'getAttachment',
    'getBoard',
    'getColumn',
    'getDefaultWorkflow',
    'getEpic',
    'getEpicDesign',
    'getEpicDesignVersion',
    'getEpicSession',
    'getFanoutGroup',
    'getLatestTaskVerificationOverride',
    'getRun',
    'getScriptConfig',
    'getSettings',
    'getTask',
    'getUsageCheckpoint',
    'getUsageCheckpointForSession',
    'getUsageCheckpointForSessionModel',
    'getUsageCollectionState',
    'getVerificationConfig',
    'getVerificationOutput',
    'getVerificationRun',
    'getWorkflow',
    'inbox',
    'insertBrowserTab',
    'invalidateTaskVerificationOverride',
    'isBlocked',
    'isGuidance',
    'isLiveBrowserTask',
    'lastHeadSha',
    'lastRun',
    'lastSummary',
    'listAddedHarnesses',
    'listArtifacts',
    'listAttachmentsByIds',
    'listBoards',
    'listBrowserTabs',
    'listEpicArtifacts',
    'listEpicAttachments',
    'listEpicDesignVersions',
    'listEpicSessions',
    'listFanoutRuns',
    'listReviewComments',
    'listRuns',
    'listTaskAttachments',
    'listTaskVerificationEvidence',
    'listTaskVerificationRuns',
    'listUsageCheckpoints',
    'listUsageObservations',
    'listVerificationOutputs',
    'listVerificationOverrides',
    'listVerificationRuns',
    'listWorkflows',
    'moveColumn',
    'moveTask',
    'nextTriggerColumn',
    'overview',
    'pendingRun',
    'promoteAttachments',
    'queued',
    'readyToAdvance',
    'recordUsageObservation',
    'recover',
    'releaseFailedGuidance',
    'removeAddedHarness',
    'renameAddedHarness',
    'renameBoard',
    'reopenRun',
    'runEvents',
    'saveArtifact',
    'saveEpicArtifact',
    'saveEpicDesign',
    'saveSettings',
    'saveTaskVerificationOverride',
    'saveVerificationOutput',
    'saveVerificationOverride',
    'saveVerificationRun',
    'saveVerifiedOpenRouterCharge',
    'search',
    'sentAttachmentIds',
    'setBlockers',
    'setEpicDraft',
    'setEpicSessionStatus',
    'setEpicState',
    'setFanoutGroup',
    'setGuidance',
    'setPrCommentDrafts',
    'setRunEffort',
    'setRunQuestion',
    'setRunSession',
    'setScriptConfig',
    'setStatus',
    'setTaskState',
    'setVerificationConfig',
    'startUsageCollection',
    'toPublicAttachment',
    'updateBoardBase',
    'updateBrowserTab',
    'updateColumn',
    'updateEpic',
    'updatePrCommentDraft',
    'updateTask',
    'updateVerificationRun',
    'updateWorkflow',
    'upsertArtifact',
    'usageObservationsForBoard',
    'usageObservationsForEpic',
    'usageObservationsForPr',
    'usageObservationsForSession',
    'usageObservationsForTicket',
    'waitForGuidance',
    'workflowEntryColumn'
  ])
  db.close()
})

test('recover closes cut-off runs; the queue survives, first in first out', () => {
  const { db, id, cols } = setup()
  const t1 = db.createTask(id, cols[1].id, 'running')
  const t2 = db.createTask(id, cols[1].id, 'queued')
  const t3 = db.createTask(id, cols[1].id, 'answered')
  db.enqueue(t1, false)
  db.setStatus(t1, 'running')
  db.enqueue(t3, true, 'blue')
  db.enqueue(t2, false)
  const r = db.createRun({ task_id: t1, column_id: cols[1].id, harness: 'h', model: '' })
  db.recover()
  expect(db.getTask(t1).status).toBe('failed')
  expect(db.listRuns(t1)[0]).toMatchObject({ id: r, ok: 0 })
  expect(db.queued()).toEqual([
    { taskId: t3, resume: true, message: 'blue' },
    { taskId: t2, resume: false, message: undefined }
  ])
  db.enqueue(t3, false) // re-queued: goes to the back, old answer dropped
  expect(db.queued()).toEqual([
    { taskId: t2, resume: false, message: undefined },
    { taskId: t3, resume: false, message: undefined }
  ])
})

test('recover keeps a queued correction queued while closing the interrupted run', () => {
  const { db, id, cols } = setup()
  const correction = db.createTask(id, cols[1].id, 'correction')
  db.enqueue(correction, false, null, [], true)
  const running = db.createTask(id, cols[1].id, 'running')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  const run = db.createRun({ task_id: running, column_id: cols[1].id, harness: 'h', model: '' })

  db.recover()

  expect(db.getTask(correction).status).toBe('queued')
  expect(db.queued()).toEqual([{ taskId: correction, resume: false, message: undefined, correction: true }])
  expect(db.getTask(running).status).toBe('failed')
  expect(db.listRuns(running)[0]).toMatchObject({ id: run, ok: 0, ended_at: expect.any(String) })
})

test('recover closes an interrupted run but keeps its session id for a later resume', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[1].id, 't')
  db.enqueue(task, false)
  db.setStatus(task, 'running')
  const run = db.createRun({ task_id: task, column_id: cols[1].id, harness: 'h', model: '' })
  db.setRunSession(run, 'builder-session-1')

  db.recover()

  const recovered = db.listRuns(task)[0]
  expect(recovered).toMatchObject({ id: run, ok: 0, session_id: 'builder-session-1' })
  expect(recovered.ended_at).toEqual(expect.any(String))
})

test('recover closes an interrupted verification run as not_run while keeping its evidence', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'task')
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'abc123', cmd: 'npm', args: ['test'], cwd: '/repo/wt',
    worktree_dirty: 0, outcome: 'environment_blocked', exit_code: 2, ended_at: null, output_ref: 'out-9'
  })
  db.close()

  db = createDb(file)
  expect(db.listVerificationRuns(boardId)[0]).toMatchObject({ id: runId, ended_at: null, outcome: 'environment_blocked' })
  db.recover()
  expect(db.listVerificationRuns(boardId)[0]).toMatchObject({
    id: runId, commit_sha: 'abc123', cmd: 'npm', args: ['test'], cwd: '/repo/wt', worktree_dirty: 0,
    outcome: 'not_run', exit_code: null, output_ref: 'out-9'
  })
  expect(db.listVerificationRuns(boardId)[0].ended_at).not.toBeNull()
  db.close()
})

test('deleting a board cascades its verification runs, outputs and overrides', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'task')
  db.saveVerificationOutput({ output_ref: 'out', board_id: boardId, content: 'log' })
  db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'abc', cmd: 'npm', args: [], cwd: '/repo',
    worktree_dirty: 0, outcome: 'passed', exit_code: 0, ended_at: '2024-01-01 10:00:00', output_ref: 'out'
  })
  db.saveVerificationOverride({ board_id: boardId, check_id: 'unit', actor: 'a', reason: 'r', commit_sha: 'abc' })
  db.deleteBoard(boardId)
  expect(db.listVerificationRuns(boardId)).toEqual([])
  expect(db.listVerificationOutputs(boardId)).toEqual([])
  expect(db.listVerificationOverrides(boardId)).toEqual([])
  expect(db.getVerificationOutput('out')).toBeUndefined()
  db.close()
})

test('blocked state, blocker snapshot, evidence and bounce counter persist; recover leaves it paused', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'blocked card')
  db.enqueue(taskId, false)
  db.setStatus(taskId, 'running')
  db.setStatus(taskId, 'blocked')
  const outputRef = 'verify-blocked-output'
  db.saveVerificationOutput({ output_ref: outputRef, board_id: boardId, content: '--- stderr ---\nconnection refused\n' })
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'docker', commit_sha: 'rev-1', cmd: 'docker', args: ['info'], cwd: '/repo/wt',
    worktree_dirty: 0, outcome: 'environment_blocked', exit_code: 7,
    started_at: '2024-01-01 10:00:00', ended_at: '2024-01-01 10:00:01', output_ref: outputRef
  })
  const blocker = {
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'rev-1', exit_code: 7,
    verification_run_id: runId, output_ref: outputRef, evidence: 'connection refused',
    suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 2, notified: true
  }
  db.setTaskState(taskId, { attention: 'blocked', failure_bounces: 2, blocker })
  expect(db.overview().items).toEqual([expect.objectContaining({ id: taskId, section: 'needs', detail: expect.stringContaining('Docker') })])
  db.close()

  db = createDb(file)
  db.recover()
  expect(db.getTask(taskId)).toMatchObject({ status: 'blocked', attention: 'blocked', failure_bounces: 2, blocker })
  expect(db.queued()).toEqual([])
  expect(db.listTaskVerificationRuns(taskId)[0]).toMatchObject({
    id: runId, check_id: 'docker', outcome: 'environment_blocked', output_ref: outputRef
  })
  expect(db.getVerificationOutput(outputRef)?.content).toContain('connection refused')
  db.close()
})

test('recover restores a running Resume preflight to blocked, never failed', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'resume interrupted')
  const blocker = {
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'rev-1', exit_code: 7,
    verification_run_id: null, output_ref: null, evidence: 'connection refused',
    suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 1, notified: true
  }
  db.enqueue(taskId, true)
  db.setStatus(taskId, 'running')
  db.setTaskState(taskId, { blocker, failure_bounces: 2 })
  db.close()

  db = createDb(file)
  db.recover()
  expect(db.getTask(taskId)).toMatchObject({ status: 'blocked', attention: 'blocked', failure_bounces: 2, blocker })
  db.close()
})
