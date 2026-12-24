import { useState } from 'react'

export function AddInline({ label, placeholder, onAdd }: { label: string; placeholder: string; onAdd: (v: string) => void }) {
  const [editing, setEditing] = useState(false)
  if (!editing) {
    return <button className="rounded-md px-2 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800" onClick={() => setEditing(true)}>{label}</button>
  }
  return (
    <input autoFocus className="input" placeholder={placeholder}
      onBlur={() => setEditing(false)}
      onKeyDown={(e) => {
        const v = e.currentTarget.value.trim()
        if (e.key === 'Enter' && v) { onAdd(v); e.currentTarget.value = '' }
        if (e.key === 'Escape') setEditing(false)
      }} />
  )
}
