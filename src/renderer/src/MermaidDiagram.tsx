import { useEffect, useState, type ReactNode } from 'react'

let nextDiagramId = 0
let mermaidModule: Promise<typeof import('mermaid').default> | undefined

function loadMermaid() {
  return mermaidModule ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      htmlLabels: false,
      secure: ['secure', 'startOnLoad', 'securityLevel', 'suppressErrorRendering', 'maxTextSize', 'maxEdges',
        'htmlLabels', 'dompurifyConfig', 'themeCSS']
    })
    return mermaid
  })
}

type DiagramImage = { src: string; alt: string }

export function MermaidDiagram({ source, fallback }: { source: string; fallback: ReactNode }) {
  const [image, setImage] = useState<DiagramImage | false | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadMermaid().then(async (mermaid) => {
      if (cancelled) return

      // Mermaid measures the SVG in the DOM. Use a temporary host so closed previews can render too.
      const host = document.createElement('div')
      host.className = 'invisible fixed'
      document.body.append(host)
      try {
        const { svg } = await mermaid.render(`baton-mermaid-${++nextDiagramId}`, source, host)
        if (cancelled) return

        const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
        if (!(root instanceof SVGSVGElement)) throw new Error('Invalid Mermaid SVG')
        const alt = [root.querySelector('title')?.textContent, root.querySelector('desc')?.textContent]
          .filter(Boolean).join('. ') || 'Mermaid diagram'
        // Give percentage-sized SVGs intrinsic dimensions so wide diagrams can scroll at full size.
        const { width, height } = root.viewBox.baseVal
        if (width > 0 && height > 0) {
          root.setAttribute('width', String(width))
          root.setAttribute('height', String(height))
        }
        // Display SVG in image mode so generated markup stays outside the app DOM.
        const markup = new XMLSerializer().serializeToString(root)
        setImage({ src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`, alt })
      } finally {
        host.remove()
      }
    }).catch(() => { if (!cancelled) setImage(false) })
    return () => { cancelled = true }
  }, [source])

  if (image === null) return <p role="status" className="my-1.5 text-xs text-neutral-500">Rendering Mermaid diagram…</p>
  if (image === false) return (
    <div className="my-1.5">
      <p role="status" className="text-xs text-neutral-600 dark:text-neutral-400">Couldn’t render Mermaid diagram.</p>
      {fallback}
    </div>
  )

  return (
    <div className="my-1.5 overflow-x-auto rounded-md border border-neutral-200 bg-white p-2 dark:border-neutral-800">
      <img src={image.src} alt={image.alt} className="max-w-none" onError={() => setImage(false)} />
    </div>
  )
}
