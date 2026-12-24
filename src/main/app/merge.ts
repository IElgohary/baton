type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never

/**
 * Merge the method tables of several domains into one flat object. A name claimed twice would silently hide one
 * domain's method, so that is an error at startup rather than a surprise at call time.
 */
export function mergeUnique<T extends object[]>(...parts: T): UnionToIntersection<T[number]> {
  const merged: Record<string, unknown> = {}
  for (const part of parts) {
    for (const [name, value] of Object.entries(part)) {
      if (Object.hasOwn(merged, name)) throw new Error(`Duplicate API method "${name}"`)
      merged[name] = value
    }
  }
  return merged as UnionToIntersection<T[number]>
}
