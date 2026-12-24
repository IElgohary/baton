/**
 * Generic argument checks shared by every domain's argument table. Renderer input is untrusted: a check returns true
 * only for a value the method may receive. Domain-specific checks (triggers, scripts, attachments…) live with their
 * domain.
 */
export type Check = (v: unknown) => boolean

export const MAX_TEXT = 200_000
export const MAX_QUERY = 1000

export const id: Check = (v) => Number.isSafeInteger(v) && (v as number) > 0
export const index: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0
export const flag: Check = (v) => v === 0 || v === 1
export const str: Check = (v) => typeof v === 'string' && v.length <= MAX_TEXT
export const queryStr: Check = (v) => typeof v === 'string' && v.length <= MAX_QUERY
export const bool: Check = (v) => typeof v === 'boolean'
export const obj: Check = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
export const opt = (c: Check): Check => (v) => v === undefined || c(v)
export const nullable = (c: Check): Check => (v) => v === null || c(v)
export const oneOf = (...values: unknown[]): Check => (v) => values.includes(v)
export const arrayOf = (c: Check, max = 1000): Check => (v) => Array.isArray(v) && v.length <= max && v.every(c)
/** Object with only these keys, each optional (a patch). */
export const patch = (fields: Record<string, Check>): Check => (v) =>
  obj(v) && Object.entries(v as object).every(([k, x]) => Object.hasOwn(fields, k) && fields[k](x))
/** Object with exactly these keys. */
export const shape = (fields: Record<string, Check>): Check => (v) =>
  obj(v) && Object.keys(v as object).every((k) => Object.hasOwn(fields, k)) &&
  Object.entries(fields).every(([k, c]) => c((v as Record<string, unknown>)[k]))

export const noNullByte = (v: string) => !v.includes('\u0000')
export const nonEmpty = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && noNullByte(v)
