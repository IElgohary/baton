import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Module boundaries, enforced by `npm test`:
 * 1. `src/shared` imports only other shared code: no packages (Node, Electron, React…) and nothing outside it.
 * 2. The runtime imports inside each source root (`shared`, `main`, `preload`, `renderer`) form no cycles. Type-only
 *    imports may cycle.
 * 3. `src/renderer/src` imports nothing from `src/main`, except the `Api` type in `src/renderer/src/app/api.ts`.
 * 4. `src/renderer/src/ui` imports no domain folder, and from `app` only the API client `app/api.ts`.
 * 5. Every other folder under `src/renderer/src` is a domain. A domain imports other domains and `ui`, and from `app`
 *    only the API client `app/api.ts`.
 * 6. The runtime imports inside `src/renderer/src` form no cycles. Rules 4 and 5 also apply to type-only imports.
 * 7. `src/main` (production files, type and runtime imports alike):
 *    a. The only file at the root of `src/main` is `index.ts`, the Electron entry.
 *    b. Every folder is `platform`, `app`, `harnesses` or a domain listed in `DOMAIN_IMPORTS`.
 *    c. `platform` imports no domain, no `app` code and not the entry.
 *    d. No domain imports `app` or the entry.
 *    e. Code in a domain, `app` or the entry reaches another domain only through that domain's `index.ts`.
 *    f. A domain imports only the domains its `DOMAIN_IMPORTS` row allows. `platform` and `shared` are always allowed.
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

/** Which domains each `src/main` domain may import, for both type and runtime imports. */
export const DOMAIN_IMPORTS: Record<string, string[]> = {
  settings: [],
  board: [],
  harnesses: [],
  search: [],
  attachments: ['harnesses'],
  usage: ['harnesses', 'settings'],
  verification: ['board'],
  execution: ['board', 'verification', 'attachments', 'harnesses', 'usage', 'settings'],
  epics: ['board', 'execution', 'attachments', 'harnesses', 'usage', 'settings'],
  review: ['board', 'execution', 'harnesses', 'usage', 'settings'],
  delivery: ['board', 'epics', 'verification', 'execution'],
  overview: ['board', 'epics', 'execution']
}

/** An import that is knowingly kept. It suppresses only the violation with the same importing file and target. */
export interface BoundaryException {
  /** Repo-relative path of the importing file, with `/` separators. */
  file: string
  /** Repo-relative path the import resolves to, as the violation reports it. */
  target: string
  /** Why the import stays for now, and what would remove it. */
  reason: string
}

/** Accepted boundary violations. Empty: every import follows the rules. */
export const EXCEPTIONS: BoundaryException[] = []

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

const MAIN_PREFIX = 'src/main/'
const SOURCE_ROOTS = ['shared', 'main', 'preload', 'renderer']

/** The source root a repo-relative path sits in (`shared`, `main`, `preload` or `renderer`), or null. */
function rootOf(path: string): string | null {
  const match = /^src\/(shared|main|preload|renderer)\//.exec(path)
  return match ? match[1] : null
}
const ENTRY = 'src/main/index.ts'
const MAIN_FOLDERS = ['platform', 'app', ...Object.keys(DOMAIN_IMPORTS)]
const isDomain = (name: string | null): name is string => name !== null && Object.prototype.hasOwnProperty.call(DOMAIN_IMPORTS, name)

/**
 * The module a repo-relative path belongs to: `entry` for `src/main/index.ts`, `root` for any other file directly in
 * `src/main`, the folder name for files under it, or `null` outside `src/main`.
 */
function mainModule(path: string): string | null {
  if (path === ENTRY || path === 'src/main/index') return 'entry'
  if (!path.startsWith(MAIN_PREFIX)) return null
  const parts = path.slice(MAIN_PREFIX.length).split('/')
  return parts.length === 1 ? 'root' : parts[0]
}

interface Violation {
  file: string
  /** The resolved import target, when the violation is about one. Only these can be excepted. */
  target: string | null
  message: string
}

/** Rules 4a and 4b: where a production file sits in `src/main`. */
function checkMainLocation(file: string, module: string, add: (v: Violation) => void) {
  if (module === 'root') add({ file, target: null, message: `${file}: only src/main/index.ts may sit at the root of src/main` })
  else if (module !== 'entry' && !MAIN_FOLDERS.includes(module)) {
    add({ file, target: null, message: `${file}: folder "${module}" is not platform, app, harnesses or a listed domain` })
  }
}

/** Rules 4c to 4f for one relative import from a production file in `src/main`. */
function checkMainImport(where: string, file: string, from: string, target: string, add: (v: Violation) => void) {
  const to = mainModule(target)
  if (to === null || to === from) return
  const at = (message: string) => add({ file, target, message: `${where}: ${message}` })

  if (from === 'platform') {
    if (to === 'app') at('platform code may not import app code')
    else if (to === 'entry') at('platform code may not import src/main/index.ts')
    else if (isDomain(to)) at(`platform code may not import the ${to} domain`)
    return
  }
  const fromDomain = isDomain(from)
  if (!fromDomain && from !== 'app' && from !== 'entry') return

  if (fromDomain && (to === 'app' || to === 'entry')) {
    at(`domain code may not import ${to === 'app' ? 'app code' : 'src/main/index.ts'}`)
    return
  }
  if (from === 'app' && to === 'entry') {
    at('app code may not import src/main/index.ts')
    return
  }
  if (!isDomain(to)) return

  if (fromDomain && !DOMAIN_IMPORTS[from].includes(to)) {
    at(`the ${from} domain may not import the ${to} domain (allowed: ${DOMAIN_IMPORTS[from].join(', ') || 'none'})`)
  }
  if (target !== `src/main/${to}/index.ts`) {
    at(`cross-domain imports must go through src/main/${to}/index.ts, but this resolves to ${target}`)
  }
}

/** Every boundary violation in a set of files, keyed by repo-relative path with `/` separators. */
export function findViolations(sources: Record<string, string>, exceptions: BoundaryException[] = []): string[] {
  const files = Object.keys(sources).filter((path) => !isTestFile(path)).sort()
  const known = new Set(files)
  const raw: Violation[] = []
  const add = (v: Violation) => raw.push(v)
  // One runtime-import graph per source root: each root's cycles are reported, and no root imports another's files.
  const graphs = new Map<string, Map<string, RuntimeEdge[]>>(SOURCE_ROOTS.map((root) => [root, new Map()]))

  for (const file of files) {
    const isShared = file.startsWith('src/shared/')
    const isRenderer = file.startsWith(RENDERER)
    const root = rootOf(file)
    const module = mainModule(file)
    if (module !== null) checkMainLocation(file, module, add)
    if (root === null) continue
    graphs.get(root)!.set(file, [])

    for (const edge of scanImports(sources[file])) {
      const where = `${file}: imports "${edge.specifier}" (line ${edge.line})`
      const relativeSpec = edge.specifier.startsWith('.')
      const target = relativeSpec ? resolveSpecifier(file, edge.specifier, known) : null

      if (isShared) {
        if (!target) {
          add({ file, target: null, message: `${where}: shared code may import only other shared code, not packages such as Node, Electron or React` })
          continue
        }
        if (!target.startsWith('src/shared/')) {
          add({ file, target: null, message: `${where}: shared code may import only other shared code, but this resolves to ${target}` })
          continue
        }
      }

      if (root !== null && target && !edge.typeOnly && rootOf(target) === root) {
        graphs.get(root)!.get(file)!.push({ to: target, specifier: edge.specifier, line: edge.line })
      }

      if (isRenderer && target && (target === 'src/main' || target.startsWith('src/main/'))) {
        const apiTypeException =
          file === 'src/renderer/src/app/api.ts' &&
          stripExt(target) === 'src/main/app/api' &&
          edge.typeOnly &&
          edge.names.length === 1 &&
          edge.names[0] === 'Api'
        if (!apiTypeException) {
          add({ file, target, message: `${where}: renderer code may not import from src/main (only the Api type in src/renderer/src/app/api.ts may)` })
        }
      }

      if (isRenderer && target) {
        const rule = rendererImportRule(file, target)
        if (rule) add({ file, target, message: `${where}: ${rule}` })
      }

      if (module !== null && target) checkMainImport(where, file, module, target, add)
    }
  }

  for (const [root, graph] of graphs) {
    for (const message of findCycles(graph, `${root} code`)) add({ file: '', target: null, message })
  }
  return applyExceptions(raw, exceptions)
}

/** Drops violations that an exception names, and reports exceptions that name nothing or have no reason. */
function applyExceptions(raw: Violation[], exceptions: BoundaryException[]): string[] {
  const used = new Set<BoundaryException>()
  const messages: string[] = []
  for (const v of raw) {
    const exception = exceptions.find((e) => v.target !== null && e.file === v.file && e.target === v.target)
    if (exception) used.add(exception)
    else messages.push(v.message)
  }
  for (const e of exceptions) {
    if (!e.reason.trim()) messages.push(`exception for ${e.file} -> ${e.target} needs a reason`)
    if (!used.has(e)) messages.push(`exception matches no violation, so remove it: ${e.file} imports "${e.target}" (${e.reason})`)
  }
  return messages
}

/** A runtime import between two files of one graph: the target file, and where the import is written. */
interface RuntimeEdge {
  to: string
  specifier: string
  line: number
}

/** Each runtime cycle in a graph, described as the files and imports that close it. `label` names the graph. */
function findCycles(graph: Map<string, RuntimeEdge[]>, label: string): string[] {
  const done = new Set<string>()
  const onPath: string[] = []
  const pathEdges: RuntimeEdge[] = []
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
    expect(findViolations(readSources(join(ROOT, 'src')), EXCEPTIONS)).toEqual([])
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
        'src/shared/a.ts': "import { db } from '../main/platform/db'\nexport const a = db",
        'src/shared/b.ts': "import type { X } from '../renderer/src/x'\nexport type B = X"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/shared/a.ts: imports "../main/platform/db"')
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

  describe('main and preload code', () => {
    it('rejects a runtime cycle between main files, naming the files and imports', () => {
      const out = check({
        'src/main/execution/queue.ts': "import { step } from './agent-step'\nexport const pump = () => step",
        'src/main/execution/agent-step.ts': "import { pump } from './queue'\nexport const step = () => pump"
      })
      expect(out).toHaveLength(1)
      expect(out[0]).toContain('import cycle in main code')
      expect(out[0]).toContain('src/main/execution/queue.ts imports "./agent-step" (line 1)')
      expect(out[0]).toContain('src/main/execution/agent-step.ts imports "./queue" (line 1)')
    })

    it('rejects a runtime cycle in preload, which has no domain rules of its own', () => {
      const out = check({
        'src/preload/a.ts': "import { b } from './b'\nexport const a = () => b",
        'src/preload/b.ts': "import { a } from './a'\nexport const b = () => a"
      })
      expect(out).toHaveLength(1)
      expect(out[0]).toContain('import cycle in preload code')
    })

    it('allows a type-only cycle between main files', () => {
      expect(check({
        'src/main/execution/runner.ts': "import type { Core } from './control'\nexport const run = (c: Core) => c",
        'src/main/execution/control.ts': "import { run } from './runner'\nexport type Core = ReturnType<typeof run>"
      })).toEqual([])
    })
  })

  describe('renderer code', () => {
    it('rejects imports from src/main, including type-only and dynamic ones', () => {
      const out = check({
        'src/renderer/src/Board.tsx': "import type { Db } from '../../main/platform/db'\nexport const b = 1",
        'src/renderer/src/Other.tsx': "const x = await import('../../main/review/prs')\nexport { x }"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/renderer/src/Board.tsx: imports "../../main/platform/db" (line 1)')
      expect(out[1]).toContain('src/renderer/src/Other.tsx: imports "../../main/review/prs"')
    })

    it('allows only the Api type in src/renderer/src/app/api.ts', () => {
      expect(check({
        'src/renderer/src/app/api.ts': "import type { Api } from '../../../main/app/api'\nexport const call = (a: Api) => a",
        'src/main/app/api.ts': 'export type Api = {}'
      })).toEqual([])
    })

    it('rejects another name from main in app/api.ts, and the Api type from any other file', () => {
      const out = check({
        'src/renderer/src/app/api.ts': "import type { Api, Db } from '../../../main/app/api'\nexport const call = (a: Api) => a",
        'src/renderer/src/settings/Settings.tsx': "import type { Api } from '../../../main/app/api'\nexport const s = 1",
        'src/main/app/api.ts': 'export type Api = {}'
      })
      expect(out).toHaveLength(2)
      expect(out.join('\n')).toContain('src/renderer/src/app/api.ts: imports "../../../main/app/api" (line 1): renderer code may not import from src/main')
      expect(out.join('\n')).toContain('src/renderer/src/settings/Settings.tsx: imports "../../../main/app/api" (line 1)')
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
        'src/renderer/src/Board.test.ts': "import { createDb } from '../../main/platform/db'\nexport const t = createDb",
        'src/shared/a.test.ts': "import { readFileSync } from 'node:fs'\nexport const a = readFileSync"
      })).toEqual([])
    })
  })

  describe('main process code', () => {
    it('keeps only index.ts at the root of src/main', () => {
      expect(check({ 'src/main/index.ts': 'export const a = 1' })).toEqual([])
      const out = check({ 'src/main/index.ts': 'export const a = 1', 'src/main/db.ts': 'export const b = 1' })
      expect(out).toEqual(['src/main/db.ts: only src/main/index.ts may sit at the root of src/main'])
    })

    it('allows only platform, app, harnesses and listed domain folders', () => {
      expect(check({ 'src/main/platform/git.ts': 'export const g = 1', 'src/main/review/prs.ts': 'export const p = 1' })).toEqual([])
      const out = check({ 'src/main/newthing/x.ts': 'export const x = 1' })
      expect(out).toEqual(['src/main/newthing/x.ts: folder "newthing" is not platform, app, harnesses or a listed domain'])
    })

    it('lets platform import shared code and its own files, but not a domain, app code or the entry', () => {
      expect(check({
        'src/main/platform/git.ts': "import { x } from '../../shared/board/columns'\nimport { y } from './proc'\nexport const g = [x, y]",
        'src/main/platform/proc.ts': 'export const y = 1',
        'src/shared/board/columns.ts': 'export const x = 1'
      })).toEqual([])

      const out = check({
        'src/main/platform/git.ts': "import { s } from '../execution'\nexport const g = s",
        'src/main/platform/proc.ts': "import { a } from '../app/api'\nexport const p = a",
        'src/main/platform/crash.ts': "import { m } from '../index'\nexport const c = m",
        'src/main/execution/index.ts': 'export const s = 1',
        'src/main/app/api.ts': 'export const a = 1',
        'src/main/index.ts': 'export const m = 1'
      })
      // Violations are reported in file order: crash.ts, git.ts, proc.ts.
      expect(out).toHaveLength(3)
      expect(out[0]).toContain('platform code may not import src/main/index.ts')
      expect(out[1]).toContain('platform code may not import the execution domain')
      expect(out[2]).toContain('platform code may not import app code')
    })

    it('stops a domain importing app code or the entry, and allows it to import platform', () => {
      expect(check({
        'src/main/delivery/finish.ts': "import { db } from '../platform/db'\nexport const f = db",
        'src/main/platform/db/index.ts': 'export const db = 1'
      })).toEqual([])

      const out = check({
        'src/main/delivery/finish.ts': "import { api } from '../app/api'\nimport { m } from '../index'\nexport const f = [api, m]",
        'src/main/app/api.ts': 'export const api = 1',
        'src/main/index.ts': 'export const m = 1'
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('domain code may not import app code')
      expect(out[1]).toContain('domain code may not import src/main/index.ts')
    })

    it('requires cross-domain imports to go through the target index.ts', () => {
      const sources = {
        'src/main/verification/index.ts': 'export { evaluateTaskVerification } from "./verify"',
        'src/main/verification/verify.ts': 'export const evaluateTaskVerification = 1'
      }
      expect(check({
        ...sources,
        'src/main/delivery/finish.ts': "import { evaluateTaskVerification } from '../verification'\nexport const f = evaluateTaskVerification"
      })).toEqual([])

      const out = check({
        ...sources,
        'src/main/delivery/finish.ts': "import { evaluateTaskVerification } from '../verification/verify'\nexport const f = evaluateTaskVerification"
      })
      expect(out).toEqual([
        'src/main/delivery/finish.ts: imports "../verification/verify" (line 1): cross-domain imports must go through src/main/verification/index.ts, but this resolves to src/main/verification/verify.ts'
      ])
    })

    it('requires app code and the entry to import other domains through their index.ts', () => {
      const out = check({
        'src/main/app/api.ts': "import { createVerifier } from '../verification/verify'\nexport const a = createVerifier",
        'src/main/verification/verify.ts': 'export const createVerifier = 1',
        'src/main/index.ts': "import { createVerifier } from './verification/verify'\nexport const m = createVerifier"
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('src/main/app/api.ts: imports "../verification/verify"')
      expect(out[0]).toContain('must go through src/main/verification/index.ts')
      expect(out[1]).toContain('src/main/index.ts: imports "./verification/verify"')
    })

    it('limits a domain to the domains its row allows', () => {
      expect(check({
        'src/main/execution/runner.ts': "import { evaluateTaskVerification } from '../verification'\nexport const r = evaluateTaskVerification",
        'src/main/verification/index.ts': 'export const evaluateTaskVerification = 1'
      })).toEqual([])

      const out = check({
        'src/main/verification/verify.ts': "import { startSession } from '../execution'\nexport const v = startSession",
        'src/main/execution/index.ts': 'export const startSession = 1'
      })
      expect(out).toEqual([
        'src/main/verification/verify.ts: imports "../execution" (line 1): the verification domain may not import the execution domain (allowed: board)'
      ])
    })

    it('rejects type-only and dynamic imports that break a rule, and checks them like runtime imports', () => {
      const out = check({
        'src/main/delivery/finish.ts': "import type { Verifier } from '../verification/verify'\nexport const f = async () => import('../verification/verify')",
        'src/main/verification/index.ts': 'export type Verifier = number',
        'src/main/verification/verify.ts': 'export type Verifier = number'
      })
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('imports "../verification/verify" (line 1): cross-domain imports must go through')
      expect(out[1]).toContain('imports "../verification/verify" (line 2): cross-domain imports must go through')
    })

    it('exempts test files', () => {
      expect(check({
        'src/main/delivery/finish.test.ts': "import { createApi } from '../app/api'\nexport const t = createApi",
        'src/main/app/api.ts': 'export const createApi = 1'
      })).toEqual([])
    })

    it('suppresses an exact file and target match, and reports an exception that matches nothing', () => {
      const sources = {
        'src/main/delivery/finish.ts': "import { createVerifier } from '../verification/verify'\nexport const f = createVerifier",
        'src/main/verification/verify.ts': 'export const createVerifier = 1',
        'src/main/verification/index.ts': 'export { createVerifier } from "./verify"'
      }
      const kept = findViolations(sources, [{ file: 'src/main/delivery/finish.ts', target: 'src/main/verification/verify.ts', reason: 'until the verify split' }])
      expect(kept).toEqual([])

      const out = findViolations(sources, [{ file: 'src/main/delivery/finish.ts', target: 'src/main/verification/other.ts', reason: 'wrong target' }])
      expect(out).toHaveLength(2)
      expect(out[0]).toContain('cross-domain imports must go through')
      expect(out[1]).toContain('exception matches no violation, so remove it: src/main/delivery/finish.ts imports "src/main/verification/other.ts" (wrong target)')
    })

    it('fails an exception that matches no violation, and one with no reason', () => {
      const out = findViolations({ 'src/main/platform/git.ts': 'export const g = 1' }, [
        { file: 'src/main/platform/git.ts', target: 'src/main/execution/runner.ts', reason: 'old import' },
        { file: 'src/main/platform/git.ts', target: 'src/main/execution/runner.ts', reason: ' ' }
      ])
      expect(out).toHaveLength(3)
      expect(out[0]).toContain('exception matches no violation, so remove it')
      expect(out[1]).toContain('needs a reason')
      expect(out[2]).toContain('exception matches no violation, so remove it')
    })
  })
})

/** Pure rule files: no Node, Electron or repository code; they import only shared code and each other. */
const RULE_FILES = [
  'src/main/board/task-status.ts',
  'src/main/board/column-modes.ts',
  'src/main/board/routes.ts',
  'src/main/board/dependencies.ts',
  'src/main/board/workflow-assignment.ts',
  'src/main/board/draft-blockers.ts',
  'src/main/board/default-columns.ts',
  'src/main/overview/sections.ts'
]

describe('pure rule files', () => {
  it('import only src/shared or another rule file', () => {
    const out: string[] = []
    for (const file of RULE_FILES) {
      const source = readFileSync(join(ROOT, file), 'utf8')
      for (const edge of scanImports(source)) {
        const resolved = posix.normalize(posix.join(posix.dirname(file), edge.specifier))
        const allowed = resolved.startsWith('src/shared/') || RULE_FILES.includes(`${resolved}.ts`)
        if (!allowed) out.push(`${file}:${edge.line} imports "${edge.specifier}"`)
      }
    }
    expect(out).toEqual([])
  })
})
