import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { localPath, Markdown, safeHref } from './Markdown'

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }))

describe('Markdown', () => {
  test('renders GFM tables', () => {
    expect(render('| a | b |\n| - | - |\n| 1 | 2 |')).toContain('<table')
  })

  test('renders task list checkboxes as disabled inputs', () => {
    const html = render('- [x] done')
    expect(html).toContain('<input')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('disabled')
  })

  test('renders GFM strikethrough', () => {
    expect(render('~~x~~')).toContain('<del')
  })

  test('renders fenced code blocks as pre > code', () => {
    const html = render('```js\nconst x = 1\n```')
    expect(html).toContain('<pre')
    expect(html).toContain('<code')
    expect(html).not.toContain('Rendering Mermaid diagram')
  })

  test('renders Mermaid fences through the diagram component and keeps inline code', () => {
    const html = render('`mermaid`\n\n```mermaid\nflowchart LR\nA --> B\n```')
    expect(html).toContain('Rendering Mermaid diagram')
    expect(html).toContain('>mermaid</code>')
    expect(html).not.toContain('<pre')
  })

  test('does not render raw HTML as elements', () => {
    const html = render('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<img')
  })

  test('does not emit href for unsafe schemes', () => {
    expect(render('[x](javascript:alert(1))')).not.toContain('href')
  })

  test('renders images as alt text only', () => {
    const html = render('![diagram](https://example.com/x.png)')
    expect(html).toContain('diagram')
    expect(html).not.toContain('<img')
  })

  test('renders sanitized GitHub HTML comments cleanly and strips HTML comments and picture/source tags', () => {
    const greptileComment = [
      '<!-- greptile_summary --> <h2>Confidence Score: 4/5<a href="https://app.greptile.com/api/retrigger?id=1&amp;sig=abc"><picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.svg"><img alt="Retrigger" src="https://example.com/light.svg" align="right"></picture></a></h2>',
      '',
      '<h2>Findings</h2>',
      '<img alt="P2" src="https://example.com/p2.svg" align="top"> Screen cleanup lacks tests <a href="https://github.com/org/repo/pull/1#discussion_r1">▶</a>',
      '<h3>Summary</h3>',
      '<!-- greptile_confidence_score:4 -->',
      '<sub>Reviews (1) · Reviewed by Greptile</sub>'
    ].join('\n')

    const html = render(greptileComment)
    expect(html).toContain('<h2')
    expect(html).toContain('Confidence Score: 4/5')
    expect(html).toContain('Retrigger')
    expect(html).toContain('href="https://app.greptile.com/api/retrigger?id=1&amp;sig=abc"')
    expect(html).toContain('Findings')
    expect(html).toContain('P2')
    expect(html).toContain('Screen cleanup lacks tests')
    expect(html).toContain('<h3')
    expect(html).toContain('<sub')
    expect(html).toContain('Reviews (1) · Reviewed by Greptile')
    expect(html).not.toContain('greptile_summary')
    expect(html).not.toContain('greptile_confidence_score')
    expect(html).not.toContain('&lt;h2&gt;')
    expect(html).not.toContain('<picture')
    expect(html).not.toContain('<source')
    expect(html).not.toContain('<img')
  })

  test('sanitizes unsafe raw HTML links and preserves HTML inside fenced code blocks', () => {
    const unsafe = render('<a href="javascript:alert(1)" onclick="alert(2)">click</a>')
    expect(unsafe).not.toContain('href')
    expect(unsafe).not.toContain('onclick')
    expect(unsafe).toContain('click')

    const fenced = render('```html\n<h2>literal</h2>\n```')
    expect(fenced).toContain('&lt;h2&gt;literal&lt;/h2&gt;')
    expect(fenced).not.toContain('<h2')
  })
})

describe('safeHref', () => {
  test('accepts http and https URLs', () => {
    expect(safeHref('http://example.com/a')).toBe('http://example.com/a')
    expect(safeHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
  })

  test('rejects unsafe schemes and relative paths', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('file:///etc/passwd')).toBeNull()
    expect(safeHref('data:text/html,hi')).toBeNull()
    expect(safeHref('/relative')).toBeNull()
    expect(safeHref('relative/path')).toBeNull()
    expect(safeHref('')).toBeNull()
    expect(safeHref(undefined)).toBeNull()
  })

  test('localPath reads absolute paths and file:// URLs, nothing else', () => {
    expect(localPath('/Users/me/repo/runs/a b/index.html')).toBe('/Users/me/repo/runs/a b/index.html')
    expect(localPath('file:///Users/me/repo/runs/a%20b/index.html')).toBe('/Users/me/repo/runs/a b/index.html')
    expect(localPath('C:\\repo\\index.html')).toBe('C:\\repo\\index.html')
    for (const no of ['https://x/y', 'runs/index.html', '../x.html', '//host/share', 'javascript:alert(1)', '', undefined]) {
      expect(localPath(no), String(no)).toBeNull()
    }
  })

  test('local file links become links only when the caller can open them', () => {
    const link = '[Review](/repo/runs/index.html)'
    expect(render(link)).not.toContain('<a')
    expect(renderToStaticMarkup(createElement(Markdown, { text: link, openFile: () => {} }))).toContain('<a href="file:///repo/runs/index.html"')
  })
})

