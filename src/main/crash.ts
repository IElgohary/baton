export type ProcessErrorCtx = {
  started: boolean
  log?: (label: string, err: unknown) => void
  exit: (code: number) => void
}

/** Log every uncaught error; exit only if it happened before startup finished. Returns what it did. */
export function onProcessError(
  kind: 'uncaughtException' | 'unhandledRejection',
  err: unknown,
  ctx: ProcessErrorCtx
): 'handled' | 'fatal' {
  ;(ctx.log ?? console.error)(`[baton] ${kind}:`, err)
  if (ctx.started) return 'handled'
  ctx.exit(1)
  return 'fatal'
}
