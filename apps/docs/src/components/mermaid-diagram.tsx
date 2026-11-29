import { useEffect, useId, useState } from 'react'
import { useDark } from '@rspress/core/runtime'

export function MermaidDiagram({
  chart,
  caption,
}: {
  chart: string
  caption: string
}): React.JSX.Element {
  const dark = useDark()
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [svg, setSvg] = useState<string>('')
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const mermaidModule = await import('mermaid')
        const mermaid = mermaidModule.default
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: dark ? 'dark' : 'neutral',
          flowchart: { htmlLabels: false },
        })
        const rendered = await mermaid.render(`cm-mermaid-${reactId}-${dark ? 'd' : 'l'}`, chart)
        if (!cancelled) {
          setSvg(rendered.svg)
          setError(undefined)
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [chart, dark, reactId])

  return (
    <figure className="rounded-lg border border-border bg-card p-4">
      <figcaption className="mb-2 text-xs font-medium text-muted-foreground">{caption}</figcaption>
      {error !== undefined ? (
        <p className="text-xs text-destructive">静态流程图渲染失败：{error}</p>
      ) : svg === '' ? (
        <p className="text-xs text-muted-foreground">正在加载流程图…</p>
      ) : (
        <div
          aria-label={caption}
          className="overflow-x-auto [&_svg]:mx-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
          role="img"
        />
      )}
      <details className="mt-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none hover:text-foreground">查看文本等价源码（可访问性回退）</summary>
        <pre className="mt-2 overflow-x-auto rounded bg-muted p-2 font-mono text-[11px] text-foreground">{chart}</pre>
      </details>
    </figure>
  )
}
