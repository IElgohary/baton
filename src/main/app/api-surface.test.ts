import { expect, test } from 'vitest'
import { createApi } from './api'
import { ARGS } from './ipc-args'
import { createDb } from './db'
import { fake } from '../../../test/fake-harness'

/**
 * The renderer, the remote HTTP routes and the IPC channels all name these methods. Renaming, adding or removing one
 * is a breaking change, so this list is written out by hand (sorted) and must match both the API and its argument table.
 */
const METHODS = [
  'addColumn', 'addEpicAttachment', 'addHarness', 'addPrCommentDraft', 'addTaskAttachment',
  'answerBreakdown', 'answerQuestion', 'approveDraft', 'archiveDone', 'browserBack',
  'browserClick', 'browserCloseTab', 'browserForward', 'browserKey', 'browserNavigate',
  'browserNewTab', 'browserReload', 'browserScroll', 'browserSelectTab', 'browserType',
  'clearTaskVerificationOverride', 'createEpic', 'createEpicContextTask', 'createTask', 'createWorkflow',
  'createWorkflowFromTemplate', 'deleteAttachment', 'deleteBoard', 'deleteColumn', 'deleteEpic',
  'deleteEpicArtifact', 'deleteTask', 'deleteWorkflow', 'discardDraft', 'dismissEpic',
  'dismissTask', 'duplicateColumn', 'finishTask', 'followUpTask', 'getAttachmentPreview',
  'getBoard', 'getBoardAnalytics', 'getBoardScripts', 'getBreakdown', 'getBrowserState',
  'getChanges', 'getChatAnalytics', 'getEpicDesignVersion', 'getEpicSession', 'getGlobalAnalytics',
  'getLimits', 'getPrContext', 'getPrDetails', 'getPricingCatalog', 'getProviderBillingStatus',
  'getRemoteAccess', 'getRunEvents', 'getSettings', 'getTaskVerification', 'getTicketAnalytics',
  'getVerificationOutput', 'listArtifacts', 'listBoards', 'listBranches', 'listEpicArtifacts',
  'listEpicAttachments', 'listEpicDesignVersions', 'listEpicSessions', 'listHarnesses', 'listOverview',
  'listPrs', 'listRuns', 'listSearchResults', 'listTaskAttachments', 'listWorktrees',
  'loginHarness', 'moveColumn', 'moveTask', 'newBoard', 'newTaskSession',
  'openAttachment', 'openEpicWorktree', 'openExternal', 'openPr', 'openPrSession',
  'openTaskFile', 'openWorktree', 'overrideTaskVerification', 'pickEpicAttachments', 'pickStagedAttachments',
  'pickTaskAttachments', 'postAllPrComments', 'postPrComment', 'purgeWorktrees', 'refreshLimits',
  'refreshPricingCatalog', 'refreshPricingIfStale', 'refreshProviderBilling', 'removeEpicWorktree', 'removeHarness',
  'removeUnusedWorktree', 'removeWorktree', 'renameBoard', 'renameHarness', 'resumeBlockedTask',
  'retryTask', 'reviewEpicTasksFromCard', 'runTaskVerification', 'saveEpicArtifact', 'saveEpicDesign',
  'saveSettings', 'seenEpic', 'seenTask', 'sendEpicChat', 'setBlockers',
  'stageAttachment', 'startBrainstorm', 'startBreakdown', 'startReviewGuide', 'stopBreakdown',
  'stopTask', 'submitPrReview', 'updateBaseBranch', 'updateBoardScriptConfig', 'updateBoardScripts',
  'updateBoardVerification', 'updateColumn', 'updateEpic', 'updatePrCommentDraft', 'updateTask',
  'updateWorkflow'
]

test('the API has exactly the known method names, and the argument table checks the same names', () => {
  expect(METHODS).toHaveLength(131)
  const api = createApi({
    db: createDb(':memory:'), harnesses: [fake], limits: {} as never, runner: {} as never, breakdowns: {} as never,
    finisher: {} as never, prs: {} as never, git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  expect(Object.keys(api).sort()).toEqual(METHODS)
  expect(Object.keys(ARGS).sort()).toEqual(METHODS)
})
