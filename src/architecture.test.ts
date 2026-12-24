import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Module boundaries, enforced by `npm test`:
 * 1. `src/shared` imports only other shared code: no packages (Node, Electron, React…) and nothing outside it.
 * 2. The runtime imports inside `src/shared` form no cycles. Type-only imports may cross domains and cycle.
 * 3. `src/renderer/src` imports nothing from `src/main`, except the `Api` type in `src/renderer/src/app/api.ts`.
 * 4. `src/renderer/src/ui` imports no domain folder, and from `app` only the API client `app/api.ts`.
 * 5. Every other folder under `src/renderer/src` is a domain. A domain imports other domains and `ui`, and from `app`
 *    only the API client `app/api.ts`.
 * 6. The runtime imports inside `src/renderer/src` form no cycles. Rules 4 and 5 also apply to type-only imports.
 * Test files are exempt. Scanning uses only `node:fs` and `node:path`; it reads import and re-export statements
 * with regular expressions, so it is a guard against accidental imports, not a full TypeScript parser.
 */

export interface ImportEdge {
  /** The module string as written, e.g. `./types` or `node:fs`. */
  specifier: string
  /** Names imported or re-exported (`*` for a namespace); empty for bare imports and `import()` calls. */
  names: string[]
  /** True when erased at compile time: `import type`, `export type`, all-`type` braces, or a type-position `import()`. */
  typeOnly: boolean
  /** 1-based line of the statement. */
  line: number
}

const IDENT = '[\\w$]+'
const NAMESPACE = `\\*(?:[ \\t]+as[ \\t]+${IDENT})?`
// The clause must be one of: `{…}`, `* [as X]`, `X`, or `X, {…}` / `X, * as Y`. Anything else (`export const x =`,
// `export interface X {`) cannot reach a `from '…'`, so declarations are never mistaken for re-exports.
const STATIC_IMPORT =
  new RegExp(
    `^[ \\t]*(import|export)(?:[ \\t]+(type)(?=[ \\t{*]))?[ \\t]+` +
    `(\\{[^}]*\\}|${NAMESPACE}|${IDENT}(?:[ \\t]*,[ \\t]*(?:\\{[^}]*\\}|${NAMESPACE}))?)` +
    `[ \\t]*\\bfrom[ \\t]*(['"])([^'"\\n]+)\\4`,
    'gm'
  )
const SIDE_EFFECT_IMPORT = /^[ \t]*import[ \t]+(['"])([^'"\n]+)\1/gm
const DYNAMIC_IMPORT = /\bimport\(\s*(['"])([^'"\n]+)\1\s*\)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)/g
const REQUIRE_CALL = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length

const lineText = (source: string, index: number) => {
  const start = source.lastIndexOf('\n', index - 1) + 1
  const end = source.indexOf('\n', index)
  return source.slice(start, end === -1 ? undefined : end).trim()
}

function clauseNames(clause: string): { names: string[]; allTypeBraces: boolean } {
  if (!clause.startsWith('{')) return { names: [clause.replace(/\s+/g, ' ').trim()], allTypeBraces: false }
  const items = clause.slice(1, clause.lastIndexOf('}')).split(',').map((s) => s.trim()).filter(Boolean)
  const names = items.map((item) => item.replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
  return { names, allTypeBraces: items.length > 0 && items.every((item) => /^type\s+/.test(item)) }
}

/** Import, re-export, side-effect import, `import()` and `require()` edges in one source file. */
export function scanImports(source: string): ImportEdge[] {
  const edges: ImportEdge[] = []
  for (const m of source.matchAll(STATIC_IMPORT)) {
    const [, , typeKeyword, clause, , specifier] = m
    const { names, allTypeBraces } = clauseNames(clause)
    edges.push({ specifier, names, typeOnly: !!typeKeyword || allTypeBraces, line: lineOf(source, m.index) })
  }
  for (const m of source.matchAll(SIDE_EFFECT_IMPORT)) {
    edges.push({ specifier: m[2], names: [], typeOnly: false, line: lineOf(source, m.index) })
  }
  for (const m of source.matchAll(DYNAMIC_IMPORT)) {
    if (/^(\/\/|\/\*|\*)/.test(lineText(source, m.index))) continue
    const before = source.slice(Math.max(0, m.index - 10), m.index)
    const hasQualifier = m[3].trim() !== ''
    const next = source.slice(m.index + m[0].length).trimStart()[0]
    // `import('x').Name` in a type is erased; `import('x').then(…)` or `await import('x')` runs.
    const typeOnly = /typeof\s*$/.test(before) || (hasQualifier && next !== '(')
    edges.push({ specifier: m[2], names: [], typeOnly, line: lineOf(source, m.index) })
  }
  for (const m of source.matchAll(REQUIRE_CALL)) {
    if (/^(\/\/|\/\*|\*)/.test(lineText(source, m.index))) continue
    edges.push({ specifier: m[2], names: [], typeOnly: false, line: lineOf(source, m.index) })
  }
  return edges
}

const isTestFile = (path: string) => /\.test\.tsx?$/.test(path)
const stripExt = (path: string) => path.replace(/\.tsx?$/, '').replace(/\/index$/, '')

/** The repo-relative path a relative specifier points at: the real file when it exists, else the bare target path. */
function resolveSpecifier(fromFile: string, specifier: string, files: Set<string>): string {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier))
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, base]) {
    if (files.has(candidate)) return candidate
  }
  return base
}

const RENDERER = 'src/renderer/src/'

/** The renderer folder a repo-relative file sits in (`ui`, `app`, a domain name), or null for root files and non-renderer paths. */
function rendererFolder(file: string): string | null {
  if (!file.startsWith(RENDERER)) return null
  const rest = file.slice(RENDERER.length)
  const slash = rest.indexOf('/')
  return slash === -1 ? null : rest.slice(0, slash)
}

/** Why a renderer file may not import a target, or null when the import is allowed. */
function rendererImportRule(file: string, target: string): string | null {
  const from = rendererFolder(file)
  const to = rendererFolder(target)
  if (from === null || to === null || from === to) return null
  if (to === 'app') {
    if (stripExt(target) === `${RENDERER}app/api`) return null
    return `${from} code may import from app only the API client (src/renderer/src/app/api.ts)`
  }
  if (from === 'ui') return `ui code may not import from ${to} (ui is domain-free); pass a callback instead`
  return null
}

/** Every boundary violation in a set of files, keyed by repo-relative path with `/` separators. */
export function findViolations(sources: Record<string, string>): string[] {
  const files = Object.keys(sources).filter((path) => !isTestFile(path)).sort()
  const known = new Set(files)
  const violations: string[] = []
  type Graph = Map<string, { to: string; specifier: string; line: number }[]>
  const sharedGraph: Graph = new Map()
  const rendererGraph: Graph = new Map()

  for (const file of files) {
    const isShared = file.startsWith('src/shared/')
    const isRenderer = file.startsWith(RENDERER)
    if (!isShared && !isRenderer) continue
    if (isShared) sharedGraph.set(file, [])
    if (isRenderer) rendererGraph.set(file, [])

    for (const edge of scanImports(sources[file])) {
      const where = `${file}: imports "${edge.specifier}" (line ${edge.line})`
      const relativeSpec = edge.specifier.startsWith('.')
      const target = relativeSpec ? resolveSpecifier(file, edge.specifier, known) : null

      if (isShared) {
        if (!target) {
          violations.push(`${where}: shared code may import only other shared code, not packages such as Node, Electron or React`)
          continue
        }
        if (!target.startsWith('src/shared/')) {
          violations.push(`${where}: shared code may import only other shared code, but this resolves to ${target}`)
          continue
        }
        if (!edge.typeOnly) sharedGraph.get(file)!.push({ to: target, specifier: edge.specifier, line: edge.line })
      }

      if (isRenderer && target && (target === 'src/main' || target.startsWith('src/main/'))) {
        const apiTypeException =
          file === 'src/renderer/src/app/api.ts' &&
          stripExt(target) === 'src/main/api' &&
          edge.typeOnly &&
          edge.names.length === 1 &&
          edge.names[0] === 'Api'
        if (!apiTypeException) {
          violations.push(`${where}: renderer code may not import from src/main (only the Api type in src/renderer/src/app/api.ts may)`)
        }
      }

      if (isRenderer && target) {
        const rule = rendererImportRule(file, target)
        if (rule) violations.push(`${where}: ${rule}`)
        if (!edge.typeOnly) rendererGraph.get(file)!.push({ to: target, specifier: edge.specifier, line: edge.line })
      }
    }
  }

  violations.push(...findCycles(sharedGraph, 'shared code'), ...findCycles(rendererGraph, 'renderer code'))
  return violations
}

/** Each runtime cycle in a graph of runtime imports, described as the files and imports that close it. */
function findCycles(graph: Map<string, { to: string; specifier: string; line: number }[]>, label: string): string[] {
  const done = new Set<string>()
  const onPath: string[] = []
  const pathEdges: { to: string; specifier: string; line: number }[] = []
  const cycles: string[] = []

  const visit = (node: string) => {
    onPath.push(node)
    for (const edge of graph.get(node) ?? []) {
      const at = onPath.indexOf(edge.to)
      if (at !== -1) {
        const hops = [...pathEdges.slice(at), edge]
        const chain = onPath.slice(at).map((file, i) => `${file} imports "${hops[i].specifier}" (line ${hops[i].line})`)
        cycles.push(`import cycle in ${label}: ${chain.join(' -> ')} -> back to ${edge.to}`)
      } else if (!done.has(edge.to) && graph.has(edge.to)) {
        pathEdges.push(edge)
        visit(edge.to)
        pathEdges.pop()
      }
    }
    onPath.pop()
    done.add(node)
  }

  for (const node of [...graph.keys()].sort()) if (!done.has(node)) visit(node)
  return cycles
}

// ---- The real tree -------------------------------------------------------------------------------------------

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function readSources(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) readSources(full, out)
    else if (/\.tsx?$/.test(entry.name)) out[relative(ROOT, full).split(sep).join('/')] = readFileSync(full, 'utf8')
  }
  return out
}

describe('module boundaries in the real tree', () => {
  it('has no violations', () => {
    expect(findViolations(readSources(join(ROOT, 'src')))).toEqual([])
  })
})

describe('module boundary checker', () => {
  const check = (sources: Record<string, string>) => findViolations(sources)

  describe('shared code', () => {
    it('allows imports between domains, including type-only ones', () => {
      expect(check({
        'src/shared/board/types.ts': "import type { Epic } from '../epics/types'\nexport interface Board { id: number }",
        'src/shared/epics/types.ts': "import type { Board } from '../board/types'\nexport interface Epic { board: Board }",
        'src/shared/usage/analytics.ts': "import { normalize } from '../board/columns'\nexport const x = normalize",
        'src/shared/board/columns.ts': 'export const normalize = 1'
      })).toEqual([])
    })

    it('rejects Node, Electron and React imports', () => {
      const out = check({
        'src/shared/a.ts': "import { readFileSync } from 'node:fs'\nexport const a = readFileSync",
        'src/shared/b.ts': "import { app } from 'electron'\nexport const b = app",
        'src/shared/c.tsx': "import { useState } from 'react'\nexport const c = useState"
      })
      expect(out).toHaveLength(3)
      expect(out[0]).toContain('src/shared/a.ts: imports "node:fs" (line 1)')
      expect(out[1]).toContain('src/shared/b.ts: imports "electron"')
      expect(out[2]).toContain('src/shared/c.tsx: imports "react"')
    })

    it('rejects relative imports that leave src/shared, including main', () => {
      const out = check({
        'src/shared/a.ts': "import { db } from '../main/db'\nexport const a = db",
        'src/shared/b.ts': "import type { X } from '../renderer/src/x'\nexport type B = X"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/shared/a.ts: imports "../main/db"')
      expect(out[1]).toContain('resolves to src/renderer/src/x')
    })

    it('reads multi-line imports and re-exports, and ignores commented-out ones', () => {
      const out = check({
        'src/shared/a.ts': "import {\n  readFileSync,\n  writeFileSync\n} from 'node:fs'\nexport const a = readFileSync",
        'src/shared/b.ts': "export {\n  x\n} from '../../main/x'\nexport * from 'electron'",
        'src/shared/c.ts': "// import { z } from 'node:fs'\n/* export * from 'react' */\nexport const c = 1"
      })
      expect(out.map((m) => m.split(':')[0])).toEqual(['src/shared/a.ts', 'src/shared/b.ts', 'src/shared/b.ts'])
      expect(out[0]).toContain('"node:fs" (line 1)')
      expect(out[1]).toContain('"../../main/x" (line 1)')
      expect(out[2]).toContain('"electron" (line 4)')
    })

    it('allows a type-only cycle and rejects a runtime cycle, naming the files and imports', () => {
      expect(check({
        'src/shared/a.ts': "import type { B } from './b'\nexport interface A { b: B }",
        'src/shared/b.ts': "import type { A } from './a'\nexport interface B { a: A }"
      })).toEqual([])

      const out = check({
        'src/shared/a.ts': "import { b } from './b'\nexport const a = () => b",
        'src/shared/b.ts': "import { a } from './a'\nexport const b = () => a"
      })
      expect(out).toHaveLength(1)
      expect(out[0]).toContain('import cycle in shared code')
      expect(out[0]).toContain('src/shared/a.ts imports "./b" (line 1)')
      expect(out[0]).toContain('src/shared/b.ts imports "./a" (line 1)')
    })

    it('treats a mixed import with one value name as runtime', () => {
      const out = check({
        'src/shared/a.ts': "import { type B, makeB } from './b'\nexport const makeA = () => makeB\nexport type A = B",
        'src/shared/b.ts': "import { type A, makeA } from './a'\nexport const makeB = makeA\nexport type B = A"
      })
      expect(out).toHaveLength(1)
      expect(out[0]).toContain('import cycle in shared code')
    })
  })

  describe('renderer code', () => {
    it('rejects imports from src/main, including type-only and dynamic ones', () => {
      const out = check({
        'src/renderer/src/Board.tsx': "import type { Db } from '../../main/db'\nexport const b = 1",
        'src/renderer/src/Other.tsx': "const x = await import('../../main/prs')\nexport { x }"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/renderer/src/Board.tsx: imports "../../main/db" (line 1)')
      expect(out[1]).toContain('src/renderer/src/Other.tsx: imports "../../main/prs"')
    })

    it('allows only the Api type in src/renderer/src/app/api.ts', () => {
      expect(check({
        'src/renderer/src/app/api.ts': "import type { Api } from '../../../main/api'\nexport const call = (a: Api) => a",
        'src/main/api.ts': 'export type Api = {}'
      })).toEqual([])
    })

    it('rejects another name from main in app/api.ts, and the Api type from any other file', () => {
      const out = check({
        'src/renderer/src/app/api.ts': "import type { Api, Db } from '../../../main/api'\nexport const call = (a: Api) => a",
        'src/renderer/src/settings/Settings.tsx': "import type { Api } from '../../../main/api'\nexport const s = 1",
        'src/main/api.ts': 'export type Api = {}'
      })
      expect(out).toHaveLength(2)
      expect(out.join('\n')).toContain('src/renderer/src/app/api.ts: imports "../../../main/api" (line 1): renderer code may not import from src/main')
      expect(out.join('\n')).toContain('src/renderer/src/settings/Settings.tsx: imports "../../../main/api" (line 1)')
    })

    it('rejects a bare import of main or main/index, which resolves to the main entry', () => {
      const out = check({
        'src/renderer/src/board/Board.tsx': "import { x } from '../../../main'\nexport const b = x",
        'src/renderer/src/board/Other.tsx': "import type { Y } from '../../../main/index'\nexport type O = Y"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/renderer/src/board/Board.tsx: imports "../../../main" (line 1)')
      expect(out[1]).toContain('src/renderer/src/board/Other.tsx: imports "../../../main/index" (line 1)')
    })

    it('keeps ui free of domains: rejects a domain or app import, type-only included', () => {
      const out = check({
        'src/renderer/src/ui/Pill.tsx': "import type { Tone } from '../board/status'\nexport const p = 1",
        'src/renderer/src/ui/Markdown.tsx': "import { App } from '../app/App'\nexport const m = App",
        'src/renderer/src/ui/Modal.tsx': "import { call } from '../app/api'\nimport { TONE } from './tones'\nexport const m = [call, TONE]"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/renderer/src/ui/Markdown.tsx: imports "../app/App" (line 1): ui code may import from app only the API client')
      expect(out[1]).toContain('src/renderer/src/ui/Pill.tsx: imports "../board/status" (line 1): ui code may not import from board')
    })

    it('lets a domain import the API client but not app components', () => {
      const out = check({
        'src/renderer/src/board/Board.tsx': "import { Sidebar } from '../app/Sidebar'\nexport const b = Sidebar",
        'src/renderer/src/review/PrsView.tsx': "import { call } from '../app/api'\nimport { Pill } from '../ui/Pill'\nexport const p = [call, Pill]",
        'src/renderer/src/epics/EpicDialog.tsx': "import type { Act } from '../app/api'\nexport type E = Act"
      })
      expect(out).toHaveLength(1)
      expect(out[0]).toContain('src/renderer/src/board/Board.tsx: imports "../app/Sidebar" (line 1)')
      expect(out[0]).toContain('board code may import from app only the API client')
    })

    it('allows domains to import each other and ui, and rejects a renderer runtime cycle', () => {
      expect(check({
        'src/renderer/src/board/Board.tsx': "import { PrsView } from '../review/PrsView'\nexport const b = PrsView",
        'src/renderer/src/review/PrsView.tsx': "import { Pill } from '../ui/Pill'\nexport const PrsView = Pill",
        'src/renderer/src/ui/Pill.tsx': 'export const Pill = 1'
      })).toEqual([])

      const out = check({
        'src/renderer/src/board/a.ts': "import { b } from './b'\nexport const a = () => b",
        'src/renderer/src/board/b.ts': "import { a } from './a'\nexport const b = () => a"
      })
      expect(out).toHaveLength(1)
      expect(out[0]).toContain('import cycle in renderer code')
      expect(out[0]).toContain('src/renderer/src/board/a.ts imports "./b" (line 1)')
      expect(out[0]).toContain('src/renderer/src/board/b.ts imports "./a" (line 1)')
    })

    it('allows a type-only cycle between renderer files', () => {
      expect(check({
        'src/renderer/src/board/a.ts': "import type { B } from './b'\nexport interface A { b: B }",
        'src/renderer/src/board/b.ts': "import type { A } from './a'\nexport interface B { a: A }"
      })).toEqual([])
    })

    it('exempts test files', () => {
      expect(check({
        'src/renderer/src/Board.test.ts': "import { createDb } from '../../main/db'\nexport const t = createDb",
        'src/shared/a.test.ts': "import { readFileSync } from 'node:fs'\nexport const a = readFileSync"
      })).toEqual([])
    })
  })
})
