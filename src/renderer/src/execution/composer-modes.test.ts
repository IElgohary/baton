import { describe, expect, it } from 'vitest'
import { composerCall, composerModes } from './composer-modes'

describe('composerModes', () => {
  it('answers a question first, continues an existing session, and can always start a new one', () => {
    expect(composerModes('Which?', true)).toEqual(['answer', 'new'])
    expect(composerModes(null, true)).toEqual(['continue', 'new'])
    expect(composerModes(null, false)).toEqual(['new'])
  })
})

describe('composerCall', () => {
  it('maps every Composer mode to its existing API call', () => {
    expect(composerCall('answer')).toBe('answerQuestion')
    expect(composerCall('continue')).toBe('followUpTask') // Steer: the session continues with the message
    expect(composerCall('new')).toBe('newTaskSession')
  })

  it('steers a running card with no question and answers a card that asks one', () => {
    expect(composerModes(null, true).map(composerCall)).toContain('followUpTask')
    expect(composerModes('Which color?', true).map(composerCall)).toEqual(['answerQuestion', 'newTaskSession'])
    expect(composerModes(null, false).map(composerCall)).toEqual(['newTaskSession'])
  })
})

