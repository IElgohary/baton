import { inlineDiffSpans, type DiffHunk, type DiffLine, type InlineSpan } from '../../../shared/review/diff'
import { detectLanguage, highlightBlockSync, isLanguageReady, type HighlightToken } from './highlight'

export function fileCardDomId(filePath: string): string {
  return `diff-file-${filePath.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

export function splitDirAndBase(path: string): { dir: string; base: string } {
  const idx = path.lastIndexOf('/')
  if (idx < 0) return { dir: '', base: path }
  return { dir: path.slice(0, idx + 1), base: path.slice(idx + 1) }
}

export function buildUnifiedInlineSpans(lines: readonly DiffLine[]): Map<DiffLine, InlineSpan[]> {
  const map = new Map<DiffLine, InlineSpan[]>()
  let i = 0
  while (i < lines.length) {
    if (lines[i].kind === 'context') {
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++])
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++])
    const pairs = Math.min(dels.length, adds.length)
    for (let k = 0; k < pairs; k++) {
      const spans = inlineDiffSpans(dels[k].content, adds[k].content)
      map.set(dels[k], spans.left)
      map.set(adds[k], spans.right)
    }
  }
  return map
}

export function tokenizeHunkLines(langPath: string, hunk: DiffHunk, readyTick: number): Map<DiffLine, HighlightToken[]> {
  void readyTick
  const map = new Map<DiffLine, HighlightToken[]>()
  const lang = detectLanguage(langPath)
  if (!lang || !isLanguageReady(lang)) return map

  // Tokenize old-side and new-side streams separately so deleted lines don't corrupt multi-line state of added lines
  const oldLines = hunk.lines.filter((l) => l.kind !== 'add')
  const newLines = hunk.lines.filter((l) => l.kind !== 'del')

  const oldTokens = highlightBlockSync(lang, oldLines.map((l) => l.content))
  if (oldTokens) {
    oldLines.forEach((line, idx) => {
      if (oldTokens[idx]) map.set(line, oldTokens[idx])
    })
  }

  const newTokens = highlightBlockSync(lang, newLines.map((l) => l.content))
  if (newTokens) {
    newLines.forEach((line, idx) => {
      if (newTokens[idx]) map.set(line, newTokens[idx])
    })
  }

  return map
}
