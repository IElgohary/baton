import { useCallback, useEffect, useState } from 'react'
import { loadProgress, saveProgress } from './review-progress'

/** The reviewed steps and viewed files for one guide version, saved as they change. */
export function useReviewProgress(progressKey: string) {
  const [reviewedSteps, setReviewedSteps] = useState<Set<string>>(
    () => new Set(loadProgress(progressKey).reviewedSteps)
  )
  const [viewedFiles, setViewedFiles] = useState<Set<string>>(
    () => new Set(loadProgress(progressKey).viewedFiles)
  )

  useEffect(() => {
    const loaded = loadProgress(progressKey)
    setReviewedSteps(new Set(loaded.reviewedSteps))
    setViewedFiles(new Set(loaded.viewedFiles))
  }, [progressKey])

  const persist = useCallback(
    (nextSteps: Set<string>, nextFiles: Set<string>) => saveProgress(progressKey, nextSteps, nextFiles),
    [progressKey]
  )

  const toggleStepReviewed = useCallback(
    (stepId: string) => {
      setReviewedSteps((prev) => {
        const next = new Set(prev)
        if (next.has(stepId)) next.delete(stepId)
        else next.add(stepId)
        persist(next, viewedFiles)
        return next
      })
    },
    [persist, viewedFiles]
  )

  const toggleFileViewed = useCallback(
    (file: string) => {
      setViewedFiles((prev) => {
        const next = new Set(prev)
        if (next.has(file)) next.delete(file)
        else next.add(file)
        persist(reviewedSteps, next)
        return next
      })
    },
    [persist, reviewedSteps]
  )

  return { reviewedSteps, viewedFiles, toggleStepReviewed, toggleFileViewed }
}
