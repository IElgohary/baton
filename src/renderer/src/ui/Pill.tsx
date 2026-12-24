import { TONE, type Tone } from './tones'

/** A small pill with a colored dot: the same look for every status in the app. */
export function Pill({ tone, label, title }: { tone: Tone; label: string; title?: string }) {
  return (
    <span title={title} className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium ${TONE[tone].pill}`}>
      <span className={`size-1.5 rounded-full ${TONE[tone].dot}`} />
      {label}
    </span>
  )
}
