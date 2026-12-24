import type { Task } from '../../../shared/board/types'
import { Pill } from '../ui/Pill'
import { TASK_STATUS } from './status'

export function StatusBadge({ status }: { status: Task['status'] }) {
  const s = TASK_STATUS[status]
  return s ? <Pill tone={s.tone} label={s.label} /> : null
}
