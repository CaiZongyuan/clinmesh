import { useState } from 'react'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import type {
  MechanismSequenceDiagram,
  MechanismSequenceId,
  MechanismSourceAnchor,
} from '../../../../scripts/extractors/extract-mechanisms.ts'
import { MermaidDiagram } from '../../mermaid-diagram.tsx'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'

export function SequenceDiagramsPanel({
  sequences,
  anchorById,
  meta,
}: {
  readonly sequences: readonly MechanismSequenceDiagram[]
  readonly anchorById: ReadonlyMap<string, MechanismSourceAnchor>
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const [sequenceId, setSequenceId] = useState<MechanismSequenceId>(sequences[0]?.id ?? 'happy')
  const activeSequence = sequences.find(item => item.id === sequenceId) ?? sequences[0]

  if (activeSequence === undefined) {
    return <p className="text-xs text-muted-foreground">暂无可展示的端到端时序图。</p>
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-3">
        <div className="space-y-0.5">
          <div className="text-sm font-semibold text-foreground">三条关键时序路径（Mermaid 端到端链路）</div>
          <div className="text-xs text-muted-foreground">{activeSequence.summary}</div>
        </div>
        <SegmentedControl
          aria-label="切换端到端时序图"
          onValueChange={val => {
            if (val === 'happy' || val === 'idempotency' || val === 'recovery') {
              setSequenceId(val)
            }
          }}
          value={activeSequence.id}
        >
          {sequences.map(seq => (
            <SegmentedControlItem key={seq.id} value={seq.id}>
              {seq.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      <MermaidDiagram caption={activeSequence.caption} chart={activeSequence.chart} />

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground">
        <span>
          文档出处：
          <PortalLink className="text-info underline-offset-2 hover:underline" to={activeSequence.docRoute}>
            {activeSequence.docCitation}
          </PortalLink>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {activeSequence.codeAnchorIds.map(id => {
            const anchor = anchorById.get(id)
            if (anchor === undefined) return null
            return (
              <SourceLink
                anchor={`L${anchor.lineNumber}`}
                key={anchor.id}
                label={`${anchor.path.split('/').pop() ?? anchor.path}#L${anchor.lineNumber}`}
                meta={meta}
                path={anchor.path}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
