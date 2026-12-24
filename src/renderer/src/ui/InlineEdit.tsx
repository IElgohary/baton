import { useMobileLayout } from './useMobileLayout'
import { useState, type ReactNode } from 'react'

/** Text that turns into an input on double-click; saves on Enter/blur. */
export function InlineEdit({ value, onSave, className }: { value: string; onSave: (v: string) => void; className?: string }): ReactNode {
  const [editing, setEditing] = useState(false)
  const mobile = useMobileLayout()
  if (!editing) return <span className={`cursor-text truncate ${className ?? ''}`} onDoubleClick={() => setEditing(true)} onClick={() => { if (mobile) setEditing(true) }} title={mobile ? "Tap to edit" : "Double-click to edit"}>{value}</span>
  const save = (v: string) => { setEditing(false); if (v.trim() && v.trim() !== value) onSave(v.trim()) }
  return (
    <input autoFocus defaultValue={value} className={`input w-auto select-text ${className ?? ''}`}
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={(e) => save(e.currentTarget.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') save(e.currentTarget.value); if (e.key === 'Escape') setEditing(false) }} />
  )
}
