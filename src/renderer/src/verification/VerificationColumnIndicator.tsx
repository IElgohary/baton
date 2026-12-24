/** The verification step's header mark, distinct from the amber agent ⚡ mark (and shown when collapsed). */
export function VerificationColumnIndicator({ compact = false }: { compact?: boolean }) {
  return (
    <span data-verification-column="true" className="text-xs text-emerald-600 dark:text-emerald-400"
      title="Runs the board's trusted scripts">
      ✓{compact ? '' : ' script'}{compact ? '' : <span className="sr-only"> verify</span>}
    </span>
  )
}

/** Script terminology alias of the column indicator. */
export const ScriptColumnIndicator = VerificationColumnIndicator
