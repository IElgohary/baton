export type ComposerMode = 'answer' | 'continue' | 'new'

/** What a message to this card can do: answer its question, continue (steer, while running) its session, or start a new one. */
export function composerModes(question: string | null, hasSession: boolean): ComposerMode[] {
  if (question) return ['answer', 'new']
  return hasSession ? ['continue', 'new'] : ['new']
}

export const MODE_LABEL: Record<ComposerMode, string> = { answer: 'Answer', continue: 'Continue session', new: 'New session' }

/** The existing API call each mode sends through: a waiting question is answered, a session is steered or started. */
export function composerCall(mode: ComposerMode): 'answerQuestion' | 'newTaskSession' | 'followUpTask' {
  return mode === 'answer' ? 'answerQuestion' : mode === 'new' ? 'newTaskSession' : 'followUpTask'
}
