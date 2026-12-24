import { describe, expect, it } from 'vitest'
import { countComments, findReviewGuideArtifacts, normalizeGuidePath, parseReviewGuide } from './reviewGuide'
import type { Artifact } from '../execution/types'

const FORGOT_PIN_GUIDE = JSON.stringify({
  summary: 'Implements the **Forgot PIN** recovery flow from the lock screen through OTP verification and PIN reset.',
  steps: [
    {
      id: 'step-routing',
      title: 'Step 1: Add Forgot PIN route & navigation',
      description: 'Wires `/forgot-pin` in the router and adds the CTA button on `PinLockScreen`.',
      files: ['./lib/router/app_router.dart', '/lib/features/auth/pin_lock_screen.dart'],
      hunks: [
        { file: 'lib/router/app_router.dart', startLine: 42, endLine: 55 },
        { file: 'lib/features/auth/pin_lock_screen.dart', startLine: 118, endLine: 110 } // reversed -> clamped
      ],
      comments: [
        {
          id: 'c1',
          author: 'claude',
          file: 'lib/router/app_router.dart',
          line: 48,
          severity: 'info',
          body: 'Route stays accessible while session is locked.'
        }
      ]
    },
    {
      title: 'Step 2: OTP verification & rate-limit handling',
      description: 'Validates OTP and clears old PIN key material before persisting the new PIN.',
      files: ['lib/features/auth/forgot_pin_cubit.dart', 'test/features/auth/forgot_pin_cubit_test.dart'],
      hunks: [{ file: 'lib/features/auth/forgot_pin_cubit.dart', startLine: 20, endLine: 64 }],
      comments: [
        {
          author: 'reviewer',
          file: 'lib/features/auth/forgot_pin_cubit.dart',
          line: 51,
          endLine: 56,
          severity: 'warn',
          body: 'Ensure old biometric token is invalidated if `clearKey()` throws.'
        },
        {
          file: 'lib/features/auth/forgot_pin_cubit.dart',
          line: 60,
          severity: 'critical',
          body: 'Missing retry backoff header check on `429`.'
        }
      ]
    },
    {
      id: 'step-manual',
      title: 'Step 3: Manual QA checklist',
      description: '- Verify lock screen recovery on iOS and Android.\n- Confirm biometric re-enrollment prompt.',
      files: [],
      hunks: [],
      comments: []
    }
  ]
})

describe('parseReviewGuide', () => {
  it('parses and normalizes a multi-step review guide JSON payload', () => {
    const guide = parseReviewGuide(FORGOT_PIN_GUIDE)
    expect(guide).not.toBeNull()
    expect(guide!.summary).toContain('**Forgot PIN**')
    expect(guide!.steps).toHaveLength(3)

    const [s1, s2, s3] = guide!.steps
    expect(s1.id).toBe('step-routing')
    expect(s1.files).toEqual(['lib/router/app_router.dart', 'lib/features/auth/pin_lock_screen.dart'])
    expect(s1.hunks[1]).toEqual({
      file: 'lib/features/auth/pin_lock_screen.dart',
      startLine: 110,
      endLine: 118
    })
    expect(s1.comments[0]).toMatchObject({
      id: 'c1',
      author: 'claude',
      file: 'lib/router/app_router.dart',
      line: 48,
      severity: 'info'
    })

    expect(s2.id).toBe('step-2')
    expect(s2.comments).toHaveLength(2)
    expect(s2.comments[0]).toMatchObject({
      severity: 'warning',
      line: 51,
      endLine: 56
    })
    expect(s2.comments[1]).toMatchObject({
      severity: 'error',
      line: 60
    })

    expect(s3.hunks).toEqual([])
    expect(s3.comments).toEqual([])

    const counts = countComments(guide!.steps.flatMap((s) => s.comments))
    expect(counts).toEqual({ total: 3, errors: 1, warnings: 1, infos: 1 })
  })

  it('extracts a fenced ```json block when wrapped in prose', () => {
    const wrapped = `Here is your review guide:\n\n\`\`\`json\n${FORGOT_PIN_GUIDE}\n\`\`\`\n`
    const guide = parseReviewGuide(wrapped)
    expect(guide).not.toBeNull()
    expect(guide!.steps).toHaveLength(3)
  })

  it('includes files referenced only in hunks or comments and normalizes backslashes', () => {
    const guide = parseReviewGuide(
      JSON.stringify({
        summary: 'Summary',
        steps: [
          {
            title: 'Implicit files',
            description: 'Desc',
            files: [],
            hunks: [{ file: '.\\src\\a.ts', startLine: 5, endLine: 10 }],
            comments: [
              { file: '/src/b.ts', line: 3, severity: 'unknown', body: 'Check this' },
              { file: '/src/b.ts', line: 4, severity: 'issue', body: 'Fix this issue' }
            ]
          }
        ]
      })
    )
    expect(guide?.steps[0].files).toEqual(['src/a.ts', 'src/b.ts'])
    expect(guide?.steps[0].comments[0].severity).toBe('info')
    expect(guide?.steps[0].comments[1].severity).toBe('error')
    expect(normalizeGuidePath('./foo\\bar/baz.ts')).toBe('foo/bar/baz.ts')
  })

  it('rejects tasks.json arrays, unrelated objects, empty guides, and malformed JSON', () => {
    const tasksJson = JSON.stringify([
      { title: 'Task 1', description: 'Do thing', blockedBy: [] }
    ])
    expect(parseReviewGuide(tasksJson)).toBeNull()
    expect(parseReviewGuide('{"hello":"world"}')).toBeNull()
    expect(parseReviewGuide('{"summary":"","steps":[]}')).toBeNull()
    expect(parseReviewGuide('not json at all')).toBeNull()
    expect(parseReviewGuide('42')).toBeNull()
  })
})

describe('findReviewGuideArtifacts', () => {
  const mkArtifact = (overrides: Partial<Artifact>): Artifact => ({
    id: 1,
    task_id: 10,
    run_id: 1,
    column_id: 3,
    name: 'review-guide.json',
    content: FORGOT_PIN_GUIDE,
    updated_at: '2026-11-30 12:00:00',
    ...overrides
  })

  it('ignores non-guide artifacts and sorts .json guides ahead of non-.json, newest updated_at first', () => {
    const artifacts: Artifact[] = [
      mkArtifact({ id: 1, name: 'plan.md', content: '# Plan\n1. Step one' }),
      mkArtifact({
        id: 2,
        name: 'tasks.json',
        content: '[{"title":"Build UI","description":"...","blockedBy":[]}]'
      }),
      mkArtifact({
        id: 3,
        name: 'notes.md',
        content: '```json\n' + FORGOT_PIN_GUIDE + '\n```',
        updated_at: '2026-11-30 15:00:00'
      }),
      mkArtifact({
        id: 4,
        name: 'review-old.json',
        updated_at: '2026-11-30 11:00:00'
      }),
      mkArtifact({
        id: 5,
        name: 'review-latest.json',
        updated_at: '2026-11-30 14:00:00'
      }),
      mkArtifact({
        id: 6,
        name: 'report.html',
        content: FORGOT_PIN_GUIDE
      })
    ]

    const found = findReviewGuideArtifacts(artifacts)
    expect(found.map((f) => f.artifact.name)).toEqual([
      'review-latest.json',
      'review-old.json',
      'notes.md'
    ])
  })
})
