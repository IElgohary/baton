import type { Check } from '../platform/ipc-checks'
import { id, opt, patch, str } from '../platform/ipc-checks'
import { attachmentIds } from '../attachments'
import type { Breakdowns } from './breakdown'
import type { EpicsRepository } from './repository'

const color: Check = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)

export interface EpicsApiDeps {
  db: Pick<EpicsRepository, 'createEpic' | 'updateEpic' | 'getEpic' | 'setEpicState' | 'setEpicDraft'>
  breakdowns: Breakdowns
}

/** Epics: the grouping of cards, their planning sessions (breakdown and brainstorm), and their draft. */
export function createEpicsApi(d: EpicsApiDeps) {
  return {
    createEpic: (boardId: number, title: string, description = '', color = '#6366f1') =>
      d.db.createEpic(boardId, title.trim() || 'Untitled epic', description, color),
    updateEpic: (id: number, patch: { title?: string; description?: string; color?: string }) => d.db.updateEpic(id, patch),
    /**
     * The user opened or viewed the epic: only a finished epic stops asking for attention. An epic that needs an
     * answer or that failed keeps its mark until it is answered, run again, or dismissed.
     */
    seenEpic(id: number) {
      if (d.db.getEpic(id)?.attention === 'done') d.db.setEpicState(id, { attention: null })
    },
    /** The user dismissed the epic from the Overview: it stops asking for attention, whatever it needs. */
    dismissEpic(id: number) {
      if (d.db.getEpic(id)?.attention) d.db.setEpicState(id, { attention: null })
    },
    getBreakdown: (epicId: number) => d.breakdowns.get(epicId),
    startBreakdown: (epicId: number, harness: string, model: string) => d.breakdowns.start(epicId, harness, model),
    startBrainstorm: (epicId: number, harness: string, model: string) => d.breakdowns.startBrainstorm(epicId, harness, model),
    answerBreakdown(epicId: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Answer is empty')
      d.breakdowns.answer(epicId, text.trim(), attachmentIds)
    },
    stopBreakdown: (epicId: number) => d.breakdowns.stop(epicId),
    discardDraft(epicId: number) {
      d.db.setEpicDraft(epicId, null)
      d.db.setEpicState(epicId, { attention: null })
    }
  }
}

export type EpicsApi = ReturnType<typeof createEpicsApi>

export const epicsArgs: { [K in keyof EpicsApi]: Check[] } = {
  createEpic: [id, str, opt(str), opt(color)],
  updateEpic: [id, patch({ title: str, description: str, color })],
  seenEpic: [id],
  dismissEpic: [id],
  getBreakdown: [id],
  startBreakdown: [id, str, str],
  startBrainstorm: [id, str, str],
  answerBreakdown: [id, str, attachmentIds],
  stopBreakdown: [id],
  discardDraft: [id]
}
