import type { Attention, Task } from '../../shared/types'

/**
 * The app's one set of status colors. Every status shows up as one of these tones, so "amber" always means
 * "waiting on you", wherever it appears.
 */
export type Tone = 'neutral' | 'running' | 'attention' | 'danger' | 'success'

export const TONE: Record<Tone, { dot: string; pill: string; text: string }> = {
  neutral: { dot: 'bg-neutral-400', pill: 'bg-neutral-200 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300', text: 'text-neutral-500' },
  running: { dot: 'bg-blue-500 animate-pulse', pill: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300', text: 'text-blue-600 dark:text-blue-400' },
  attention: { dot: 'bg-amber-500', pill: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300', text: 'text-amber-600 dark:text-amber-400' },
  danger: { dot: 'bg-red-500', pill: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300', text: 'text-red-600 dark:text-red-400' },
  success: { dot: 'bg-green-500', pill: 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300', text: 'text-green-600 dark:text-green-400' }
}

/** Task status → label and tone. Idle shows nothing. */
export const TASK_STATUS: Record<Task['status'], { label: string; tone: Tone } | null> = {
  idle: null,
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'running' },
  waiting: { label: 'Needs answer', tone: 'attention' },
  succeeded: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' }
}

/** Why a card or epic wants the user → label and tone. */
export const ATTENTION: Record<Attention, { label: string; tone: Tone }> = {
  question: { label: 'Needs answer', tone: 'attention' },
  failed: { label: 'Failed', tone: 'danger' },
  done: { label: 'Done', tone: 'success' }
}
