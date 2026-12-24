import { createHighlighterCore, type HighlighterCore, type LanguageInput } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import type { InlineSpan } from '../../../shared/review/diff'

const LANG_LOADERS = {
  dart: () => import('@shikijs/langs/dart'),
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  python: () => import('@shikijs/langs/python'),
  go: () => import('@shikijs/langs/go'),
  rust: () => import('@shikijs/langs/rust'),
  java: () => import('@shikijs/langs/java'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  swift: () => import('@shikijs/langs/swift'),
  c: () => import('@shikijs/langs/c'),
  cpp: () => import('@shikijs/langs/cpp'),
  csharp: () => import('@shikijs/langs/csharp'),
  ruby: () => import('@shikijs/langs/ruby'),
  php: () => import('@shikijs/langs/php'),
  sql: () => import('@shikijs/langs/sql'),
  json: () => import('@shikijs/langs/json'),
  yaml: () => import('@shikijs/langs/yaml'),
  toml: () => import('@shikijs/langs/toml'),
  html: () => import('@shikijs/langs/html'),
  css: () => import('@shikijs/langs/css'),
  scss: () => import('@shikijs/langs/scss'),
  markdown: () => import('@shikijs/langs/markdown'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  dockerfile: () => import('@shikijs/langs/dockerfile'),
  graphql: () => import('@shikijs/langs/graphql'),
  xml: () => import('@shikijs/langs/xml'),
  vue: () => import('@shikijs/langs/vue'),
  svelte: () => import('@shikijs/langs/svelte')
} satisfies Record<string, () => Promise<LanguageInput>>

export type SupportedLang = keyof typeof LANG_LOADERS

const EXT_TO_LANG: Record<string, SupportedLang> = {
  dart: 'dart',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  py: 'python',
  pyi: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  sql: 'sql',
  json: 'json',
  jsonc: 'json',
  arb: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  md: 'markdown',
  markdown: 'markdown',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  graphql: 'graphql',
  gql: 'graphql',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  vue: 'vue',
  svelte: 'svelte'
}

/** Map a repository file path to a Shiki grammar name, or `null` when plain text should be used. */
export function detectLanguage(filePath: string): SupportedLang | null {
  const base = filePath.split('/').pop() ?? filePath
  if (/^dockerfile(\..+)?$/i.test(base)) return 'dockerfile'
  const dot = base.lastIndexOf('.')
  if (dot < 0 || dot === base.length - 1) return null
  const ext = base.slice(dot + 1).toLowerCase()
  return EXT_TO_LANG[ext] ?? null
}

export interface HighlightToken {
  content: string
  light?: string
  dark?: string
}

export interface StyledSegment {
  text: string
  light?: string
  dark?: string
  changed: boolean
}

let highlighterInstance: HighlighterCore | null = null
let highlighterPromise: Promise<HighlighterCore> | null = null
const loadedLangs = new Set<SupportedLang>()
const loadingLangs = new Map<SupportedLang, Promise<void>>()
const blockCache = new Map<string, HighlightToken[][]>()
const MAX_BLOCK_CACHE = 1000

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [
        import('@shikijs/themes/github-light'),
        import('@shikijs/themes/github-dark')
      ],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true })
    }).then((h) => {
      highlighterInstance = h
      return h
    })
  }
  return highlighterPromise
}

export function isLanguageReady(lang: SupportedLang | null): boolean {
  return lang !== null && highlighterInstance !== null && loadedLangs.has(lang)
}

/** Lazily initialize Shiki's JS regex engine and load `lang` once. */
export function ensureLanguageLoaded(lang: SupportedLang): Promise<void> {
  if (loadedLangs.has(lang)) return Promise.resolve()
  const existing = loadingLangs.get(lang)
  if (existing) return existing

  const p = (async () => {
    const h = await getHighlighter()
    if (!loadedLangs.has(lang)) {
      const mod = await LANG_LOADERS[lang]()
      await h.loadLanguage(mod)
      loadedLangs.add(lang)
    }
  })().finally(() => {
    loadingLangs.delete(lang)
  })

  loadingLangs.set(lang, p)
  return p
}

/**
 * Synchronously tokenize a multi-line code block when `lang` is already loaded.
 * Returns `null` on the initial frame before the grammar finishes loading so rendering never blocks.
 */
export function highlightBlockSync(lang: SupportedLang | null, lines: readonly string[]): HighlightToken[][] | null {
  if (!lang || !highlighterInstance || !loadedLangs.has(lang)) return null
  if (lines.length === 0) return []
  const code = lines.join('\n')
  const key = `${lang}\0${code}`
  const cached = blockCache.get(key)
  if (cached) return cached

  try {
    const res = highlighterInstance.codeToTokens(code, {
      lang,
      themes: { light: 'github-light', dark: 'github-dark' },
      defaultColor: false
    })
    const tokenized: HighlightToken[][] = res.tokens.map((lineTokens) =>
      lineTokens.map((t) => ({
        content: t.content,
        light: t.htmlStyle?.['--shiki-light'],
        dark: t.htmlStyle?.['--shiki-dark']
      }))
    )
    if (blockCache.size >= MAX_BLOCK_CACHE) {
      const oldest = blockCache.keys().next().value
      if (oldest !== undefined) blockCache.delete(oldest)
    }
    blockCache.set(key, tokenized)
    return tokenized
  } catch {
    return null
  }
}

/**
 * Combine Shiki syntax tokens with optional intra-line changed-word spans so modified lines
 * keep both syntax colors and character/word diff emphasis.
 */
export function mergeTokensAndSpans(
  tokens: readonly HighlightToken[] | null | undefined,
  content: string,
  spans?: readonly InlineSpan[]
): StyledSegment[] {
  if (!content) return []
  const baseTokens: readonly HighlightToken[] =
    tokens && tokens.length > 0 ? tokens : [{ content }]

  if (!spans || spans.length === 0) {
    return baseTokens.map((t) => ({
      text: t.content,
      light: t.light,
      dark: t.dark,
      changed: false
    }))
  }

  const out: StyledSegment[] = []
  let tIdx = 0
  let tOff = 0
  let sIdx = 0
  let sOff = 0

  while (tIdx < baseTokens.length && sIdx < spans.length) {
    const tok = baseTokens[tIdx]
    const span = spans[sIdx]
    const tokRem = tok.content.length - tOff
    const spanRem = span.text.length - sOff
    if (tokRem <= 0) {
      tIdx++
      tOff = 0
      continue
    }
    if (spanRem <= 0) {
      sIdx++
      sOff = 0
      continue
    }
    const take = Math.min(tokRem, spanRem)
    const slice = tok.content.slice(tOff, tOff + take)
    const prev = out.at(-1)
    if (prev && prev.light === tok.light && prev.dark === tok.dark && prev.changed === span.changed) {
      prev.text += slice
    } else {
      out.push({
        text: slice,
        light: tok.light,
        dark: tok.dark,
        changed: span.changed
      })
    }
    tOff += take
    sOff += take
  }

  // Append any remainder if token/span lengths ever diverged
  while (tIdx < baseTokens.length) {
    const tok = baseTokens[tIdx++]
    const rest = tok.content.slice(tOff)
    tOff = 0
    if (rest) out.push({ text: rest, light: tok.light, dark: tok.dark, changed: false })
  }

  return out
}
