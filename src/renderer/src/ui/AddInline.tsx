import { useState } from 'react'

export function AddInline({ label, placeholder, onAdd, mobile, startEditing, onCancel }: {
  label: string; placeholder: string; onAdd: (v: string) => Promise<unknown>; mobile?: boolean; startEditing?: boolean; onCancel?: () => void
}) {
  const [editing, setEditing] = useState(!!startEditing)
  const [value, setValue] = useState('')
  const [adding, setAdding] = useState(false)
  if (!editing) {
    return <button className="rounded-md px-2 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800 max-md:border max-md:border-dashed max-md:border-neutral-300 max-md:py-3 max-md:font-medium max-md:text-indigo-600 dark:max-md:border-neutral-700 dark:max-md:text-indigo-400" onClick={() => setEditing(true)}>{label}</button>
  }
  if (mobile) return (
    <form className="flex flex-wrap gap-2" onSubmit={async (e) => {
      e.preventDefault()
      if (!value.trim() || adding) return
      setAdding(true)
      const result = await onAdd(value.trim())
      setAdding(false)
      if (result !== undefined) { setValue(''); setEditing(false) }
    }}>
      <input autoFocus className="input min-w-0 flex-1" aria-label={placeholder} placeholder={placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
      <button type="submit" className="btn-primary" disabled={!value.trim() || adding}>{adding ? 'Adding…' : 'Add'}</button>
      <button type="button" className="btn-ghost" disabled={adding} onClick={() => { setEditing(false); setValue(''); onCancel?.() }}>Cancel</button>
    </form>
  )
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
