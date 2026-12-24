import { useMemo, type ComponentProps } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import { call } from '../app/api'
import { MermaidDiagram } from './MermaidDiagram'

/**
 * GitHub-style HTML sanitization schema: allows safe formatting/structure tags
 * (headings, links, sub/sup, details/summary, tables, etc.) while stripping
 * HTML comments, scripts, styles, event handlers, and unwrapping <picture>/<source>.
 */
const sanitizeSchema = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tag) => tag !== 'picture' && tag !== 'source'),
  // file: links survive sanitizing so a task's Markdown can offer them; the main process decides what opens.
  protocols: { ...defaultSchema.protocols, href: [...(defaultSchema.protocols?.href ?? []), 'file'] }
}

const urlTransform = (url: string) => (url.startsWith('file:') ? url : defaultUrlTransform(url))

/** The local file an agent linked: an absolute path or a file:// URL. Relative paths have no base, so they aren't. */
export function localPath(href?: string): string | null {
  if (!href) return null
  if (href.startsWith('file://')) {
    try { return decodeURIComponent(new URL(href).pathname) } catch { return null }
  }
  if (!/^\/(?!\/)/.test(href) && !/^[A-Za-z]:[\\/]/.test(href)) return null
  try { return decodeURIComponent(href) } catch { return href } // Markdown percent-encodes spaces in a link
}

const linkClass = 'text-indigo-600 underline hover:text-indigo-500 dark:text-indigo-400 dark:hover:text-indigo-300'

const rehypePlugins = [rehypeRaw, [rehypeSanitize, sanitizeSchema] as [typeof rehypeSanitize, typeof sanitizeSchema]]

/** Only absolute http(s) URLs may become links; everything else renders as plain text. */
export function safeHref(url?: string): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/** http(s) links open in the browser; anything else renders as plain text. */
function ExternalLink({ node: _node, href, children, ...props }: ComponentProps<'a'> & { node?: unknown }) {
  const safe = safeHref(href)
  if (!safe) return <span {...props}>{children}</span>
  return (
    <a
      href={safe}
      onClick={(e) => {
        e.preventDefault()
        void call('openExternal', safe)
      }}
      className={linkClass}
      {...props}
    >
      {children}
    </a>
  )
}

const components: Components = {
  h1: ({ node: _node, ...props }) => <h1 className="mt-3 mb-1.5 text-lg font-semibold text-neutral-900 dark:text-neutral-100" {...props} />,
  h2: ({ node: _node, ...props }) => <h2 className="mt-3 mb-1.5 text-base font-semibold text-neutral-900 dark:text-neutral-100" {...props} />,
  h3: ({ node: _node, ...props }) => <h3 className="mt-2.5 mb-1 text-sm font-semibold text-neutral-900 dark:text-neutral-100" {...props} />,
  h4: ({ node: _node, ...props }) => <h4 className="mt-2 mb-1 text-sm font-semibold text-neutral-900 dark:text-neutral-100" {...props} />,
  h5: ({ node: _node, ...props }) => <h5 className="mt-2 mb-1 text-xs font-semibold text-neutral-900 dark:text-neutral-100" {...props} />,
  h6: ({ node: _node, ...props }) => <h6 className="mt-2 mb-1 text-xs font-semibold text-neutral-500 dark:text-neutral-400" {...props} />,
  p: ({ node: _node, ...props }) => <p className="my-1 leading-relaxed" {...props} />,
  ul: ({ node: _node, ...props }) => <ul className="my-1 list-disc space-y-0.5 pl-5" {...props} />,
  ol: ({ node: _node, ...props }) => <ol className="my-1 list-decimal space-y-0.5 pl-5" {...props} />,
  li: ({ node: _node, ...props }) => <li className="pl-0.5" {...props} />,
  input: ({ node: _node, ...props }) => <input {...props} disabled className="mr-1.5 align-middle accent-indigo-600" />,
  table: ({ node: _node, children, ...props }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs" {...props}>{children}</table>
    </div>
  ),
  thead: ({ node: _node, ...props }) => <thead className="bg-neutral-100 dark:bg-neutral-800/70" {...props} />,
  th: ({ node: _node, ...props }) => <th className="border border-neutral-300 px-2 py-1 font-semibold dark:border-neutral-700" {...props} />,
  td: ({ node: _node, ...props }) => <td className="border border-neutral-300 px-2 py-1 align-top dark:border-neutral-700" {...props} />,
  del: ({ node: _node, ...props }) => <del className="text-neutral-500 line-through dark:text-neutral-400" {...props} />,
  hr: ({ node: _node, ...props }) => <hr className="my-2 border-neutral-200 dark:border-neutral-800" {...props} />,
  blockquote: ({ node: _node, ...props }) => <blockquote className="my-1.5 border-l-2 border-neutral-300 pl-3 text-neutral-600 dark:border-neutral-700 dark:text-neutral-400" {...props} />,
  pre: ({ node, ...props }) => {
    const block = (
      <pre
        className="my-1.5 overflow-x-auto rounded-md border border-neutral-200 bg-neutral-100 p-2 font-mono text-xs dark:border-neutral-800 dark:bg-neutral-900 [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit"
        {...props}
      />
    )
    const code = node?.children[0]
    if (code?.type === 'element' && code.tagName === 'code' &&
        Array.isArray(code.properties.className) && code.properties.className.includes('language-mermaid')) {
      const content = code.children[0]
      const source = content?.type === 'text' ? content.value : ''
      return <MermaidDiagram key={source} source={source} fallback={block} />
    }
    return block
  },
  code: ({ node: _node, ...props }) => <code className="rounded bg-neutral-200/70 px-1 py-0.5 font-mono text-[0.85em] dark:bg-neutral-800" {...props} />,
  a: ExternalLink,
  details: ({ node: _node, ...props }) => <details className="my-1.5 rounded border border-neutral-200 px-2.5 py-1.5 dark:border-neutral-800" {...props} />,
  summary: ({ node: _node, ...props }) => <summary className="cursor-pointer font-medium text-neutral-800 dark:text-neutral-200" {...props} />,
  sub: ({ node: _node, ...props }) => <sub className="text-xs text-neutral-500 dark:text-neutral-400" {...props} />,
  sup: ({ node: _node, ...props }) => <sup className="text-[0.75em] text-neutral-500 dark:text-neutral-400" {...props} />,
  img: ({ node: _node, alt }) => (
    alt
      ? <span className="mx-0.5 inline-block rounded bg-neutral-100 px-1.5 py-0.5 align-middle text-[11px] font-medium text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">{alt}</span>
      : null
  )
}

/**
 * Shared renderer for CommonMark, GFM, sanitized GitHub HTML, and Mermaid diagrams.
 *
 * With `openFile`, links to local files (absolute paths, file:// URLs) call it, for the caller to open through the
 * main process (which only opens viewable files inside the task's checkout or worktree). Without it they're plain text.
 */
export function Markdown({ text, className, openFile }: { text: string; className?: string; openFile?: (path: string) => void }) {
  const withFiles = useMemo<Components>(() => !openFile ? components : {
    ...components,
    a: (props) => {
      const path = localPath(props.href)
      if (!path) return <ExternalLink {...props} />
      const { node: _node, href: _href, children, ...rest } = props
      return (
        <a
          href={`file://${encodeURI(path.replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/'))}`}
          title={path}
          onClick={(e) => {
            e.preventDefault()
            openFile(path)
          }}
          className={linkClass}
          {...rest}
        >
          {children}
        </a>
      )
    }
  }, [openFile])
  return (
    <div className={`min-w-0 break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 ${className ?? ''}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={rehypePlugins} components={withFiles} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
