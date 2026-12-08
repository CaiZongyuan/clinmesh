import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  AlertTriangleIcon,
  BarChart3Icon,
  ChevronRightIcon,
  ClapperboardIcon,
  ExternalLinkIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GlobeIcon,
  LayersIcon,
  PaletteIcon,
  PenToolIcon,
  PresentationIcon,
  SparklesIcon,
} from 'lucide-react'
import {
  isDeploymentPolicyAllowedInMatrix,
  useRuntimeCapabilities,
} from '../../shell/runtime-capabilities.ts'
import { formatOpenArtifactTypeLabel } from './open-artifact-api.ts'

export type OpenArtifactContentBlock = Extract<AgentContentBlock, { type: 'open-artifact' }>

export function openArtifactTypeIcon(typeId: string) {
  switch (typeId) {
    case 'slides':
      return PresentationIcon
    case 'sheets':
      return FileSpreadsheetIcon
    case 'docs':
      return FileTextIcon
    case 'data':
      return BarChart3Icon
    case 'whiteboard':
      return PenToolIcon
    case 'design':
      return LayersIcon
    case 'design-system':
      return PaletteIcon
    case 'motion':
      return ClapperboardIcon
    case 'page':
      return GlobeIcon
    default:
      return SparklesIcon
  }
}

export interface OpenArtifactCardTarget {
  artifactId: string
  url: string
  viewUrl: string | null
  title: string
  artifactType: string
}

export interface OpenArtifactCardProps {
  block: OpenArtifactContentBlock
  zh: boolean
  active?: boolean
  presentationEnabled?: boolean
  onOpen?: (target: OpenArtifactCardTarget) => void
  onOpenInFullChat?: (target: OpenArtifactCardTarget) => void
}

export function OpenArtifactCard({
  block,
  zh,
  active = false,
  presentationEnabled = true,
  onOpen,
  onOpenInFullChat,
}: OpenArtifactCardProps): React.JSX.Element {
  const capabilitiesQuery = useRuntimeCapabilities()
  const localFileExportAllowed = isDeploymentPolicyAllowedInMatrix(capabilitiesQuery.data, 'local-file-export')
  const Icon = openArtifactTypeIcon(block.artifactType)
  const typeLabel = formatOpenArtifactTypeLabel(block.artifactType, zh)
  const target: OpenArtifactCardTarget = {
    artifactId: block.artifactId,
    url: block.url,
    viewUrl: block.viewUrl ?? null,
    title: block.title,
    artifactType: block.artifactType,
  }

  if (block.status === 'error') {
    return (
      <div
        className="my-2 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        data-cm-open-artifact-card={block.artifactId}
      >
        <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{block.title}</div>
          <div className="mt-0.5 text-[11px]">
            {block.error || (zh ? '协作画布文档创建或打开失败' : 'Failed to create or open Canvas document')}
          </div>
        </div>
      </div>
    )
  }

  if (!presentationEnabled || (!onOpen && onOpenInFullChat)) {
    return (
      <div
        className="my-2 flex items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-xs"
        data-cm-open-artifact-card={block.artifactId}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-info/10 text-info">
            <Icon aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{block.title}</span>
              <Badge className="h-4 shrink-0 px-1.5 text-[10px]" variant="secondary">
                {typeLabel}
              </Badge>
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {localFileExportAllowed
                ? (zh ? '协作画布 · 支持批注与多格式导出' : 'Canvas · comments & export')
                : (zh ? '协作画布导出与打开视图已被部署策略关闭' : 'Canvas export & open view closed by deployment policy')}
            </div>
          </div>
        </div>
        {onOpenInFullChat ? (
          <Button
            disabled={!localFileExportAllowed}
            onClick={() => {
              if (!localFileExportAllowed) return
              onOpenInFullChat(target)
            }}
            size="xs"
            title={localFileExportAllowed
              ? undefined
              : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export is closed by deployment policy')}
            type="button"
            variant="outline"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
            <span>{zh ? '在全屏聊天中编辑' : 'Edit in Chat'}</span>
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
          ? 'border-info bg-info/5 ring-1 ring-info/30 hover:bg-info/10'
          : 'hover:border-info/40 hover:bg-muted/30',
      ].join(' ')}
      data-cm-open-artifact-card={block.artifactId}
      disabled={!localFileExportAllowed}
      onClick={() => {
        if (!localFileExportAllowed) return
        onOpen?.(target)
      }}
      title={localFileExportAllowed
        ? undefined
        : (zh ? '导出到本机文件已被部署策略关闭' : 'Local file export is closed by deployment policy')}
      type="button"
      variant="ghost"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-info/10 text-info">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-foreground">{block.title}</span>
          <Badge className="h-4 shrink-0 px-1.5 text-[10px]" variant="secondary">
            {typeLabel}
          </Badge>
        </span>
        <span className="mt-0.5 truncate text-[11px] text-muted-foreground">
          {localFileExportAllowed
            ? (zh
                ? '协作画布 · 点击在右侧实时编辑、批注与导出'
                : 'Canvas · click to edit, comment & export side-by-side')
            : (zh
                ? '导出到本机文件已被部署策略关闭'
                : 'Local file export is closed by deployment policy')}
        </span>
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
      />
    </Button>
  )
}
