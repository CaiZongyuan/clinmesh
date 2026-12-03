import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import type { ArtifactKind } from '@clinmesh/contracts/artifacts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  AlertTriangleIcon,
  ChevronRightIcon,
  Code2Icon,
  ExternalLinkIcon,
  FileTextIcon,
  LayoutDashboardIcon,
  ShapesIcon,
} from 'lucide-react'

export type ArtifactContentBlock = Extract<AgentContentBlock, { type: 'artifact' }>

export function artifactKindMeta(kind: ArtifactKind, zh: boolean): {
  label: string
  Icon: typeof LayoutDashboardIcon
} {
  switch (kind) {
    case 'html':
      return { label: zh ? '交互视图' : 'Interactive HTML', Icon: LayoutDashboardIcon }
    case 'svg':
      return { label: zh ? '矢量图表' : 'SVG Diagram', Icon: ShapesIcon }
    case 'markdown':
      return { label: zh ? '临床文档' : 'Document', Icon: FileTextIcon }
    case 'code':
      return { label: zh ? '代码片段' : 'Code', Icon: Code2Icon }
  }
}

export interface ArtifactCardProps {
  block: ArtifactContentBlock
  zh: boolean
  active?: boolean
  presentationEnabled?: boolean
  onOpen: (target: { artifactId: string; versionId: string; title: string }) => void
  onOpenInFullChat?: (target: { artifactId: string; versionId: string; title: string }) => void
}

export function ArtifactCard({
  block,
  zh,
  active = false,
  presentationEnabled = true,
  onOpen,
  onOpenInFullChat,
}: ArtifactCardProps): React.JSX.Element {
  const { label, Icon } = artifactKindMeta(block.artifactType, zh)
  const target = {
    artifactId: block.artifactId,
    versionId: block.versionId,
    title: block.title,
  }

  if (block.status === 'error') {
    return (
      <div className="my-2 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
        <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{block.title}</div>
          <div className="mt-0.5 text-[11px]">{block.error || (zh ? '产物写入失败' : 'Artifact write failed')}</div>
        </div>
      </div>
    )
  }

  // Presentation disabled (e.g. fast outpatient clinical drawer):
  // show read-only historical card metadata + one-click full-chat handoff without mounting ArtifactPanel.
  if (!presentationEnabled) {
    return (
      <div
        className="my-2 flex items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-xs"
        data-cm-artifact-card={block.artifactId}
        data-cm-artifact-readonly="true"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/50 text-muted-foreground">
            <Icon aria-hidden="true" className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{block.title}</span>
              <Badge className="h-4 shrink-0 px-1.5 font-mono text-[10px]" variant="secondary">
                v{block.revision}
              </Badge>
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {label}
              {(block.sources?.length ?? 0) > 0
                ? ` · ${zh ? `来源 ${block.sources!.length} 项` : `${block.sources!.length} sources`}`
                : ''}
              {' · '}
              {zh ? '当前已关闭可视化扩展' : 'Presentation disabled'}
            </div>
          </div>
        </div>
        {onOpenInFullChat ? (
          <Button onClick={() => onOpenInFullChat(target)} size="xs" type="button" variant="outline">
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '在全屏聊天中打开' : 'Open in Chat'}</span>
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <Button
      className={[
        'group my-2 h-auto w-full items-center justify-start gap-3 rounded-lg border bg-card px-3 py-2.5 text-left font-normal transition-colors',
        active
          ? 'border-primary bg-primary/5 ring-1 ring-primary/30 hover:bg-primary/10'
          : 'hover:border-primary/40 hover:bg-muted/30',
      ].join(' ')}
      data-cm-artifact-card={block.artifactId}
      onClick={() => onOpen(target)}
      type="button"
      variant="ghost"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-muted/50 text-primary">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{block.title}</span>
          <Badge className="h-4 shrink-0 px-1.5 font-mono text-[10px]" variant="secondary">
            v{block.revision}
          </Badge>
        </span>
        <span className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
          <span>{label}</span>
          {(block.sources?.length ?? 0) > 0 ? (
            <span>· {zh ? `来源 ${block.sources!.length} 项` : `${block.sources!.length} sources`}</span>
          ) : null}
          <span>· {zh ? '点击在工作区预览与查看版本' : 'Click to inspect & view history'}</span>
        </span>
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
      />
    </Button>
  )
}
