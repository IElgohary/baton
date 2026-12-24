import type { Attention, Task } from '../../../shared/board/types'
import type { Tone } from '../ui/tones'

/** Task status → label and tone. Idle shows nothing. */
export const TASK_STATUS: Record<Task['status'], { label: string; tone: Tone } | null> = {
  idle: null,
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'running' },
  waiting: { label: 'Needs answer', tone: 'attention' },
  succeeded: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  blocked: { label: 'Environment blocked', tone: 'attention' }
}

/** Why a card or epic wants the user → label and tone. */
export const ATTENTION: Record<Attention, { label: string; tone: Tone }> = {
  question: { label: 'Needs answer', tone: 'attention' },
  failed: { label: 'Failed', tone: 'danger' },
  done: { label: 'Done', tone: 'success' },
  blocked: { label: 'Environment blocked', tone: 'attention' }
}
