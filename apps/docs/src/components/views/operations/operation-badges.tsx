import { useState } from 'react'
import CheckIcon from 'kubai-icons-react/line/icons/check'
import ChevronDownIcon from 'kubai-icons-react/line/icons/chevron-down'
import ChevronRightIcon from 'kubai-icons-react/line/icons/chevron-right'
import CopyIcon from 'kubai-icons-react/line/icons/copy'
import LockIcon from 'kubai-icons-react/line/icons/lock'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import type {
  OperationCatalogEntry,
  OperationMode,
  OperationRisk,
  OperationSchemaField,
  OperationSchemaTree,
  OperationsProjection,
} from '../../../../scripts/extractors/extract-operations.ts'

export function MethodBadge({
  method,
  className = '',
}: {
  readonly method: OperationCatalogEntry['method']
  readonly className?: string
}): React.JSX.Element {
  const styles: Record<OperationCatalogEntry['method'], string> = {
    GET: 'bg-info/15 text-info border-info/30',
    POST: 'bg-success/15 text-success border-success/30',
    PUT: 'bg-warning/15 text-warning border-warning/30',
    DELETE: 'bg-destructive/15 text-destructive border-destructive/30',
  }
  return (
    <span
      className={`inline-flex h-5 min-w-[3.25rem] shrink-0 items-center justify-center rounded border px-1.5 font-mono text-[11px] font-semibold tracking-tight ${styles[method]} ${className}`}
    >
      {method}
    </span>
  )
}

export function RiskBadge({
  risk,
}: {
  readonly risk: OperationRisk
}): React.JSX.Element {
  if (risk === 'high-risk-write') {
    return (
      <Badge variant="destructive" className="gap-1">
        <ShieldAlertIcon className="size-3" aria-hidden="true" />
        高危写
      </Badge>
    )
  }
  if (risk === 'write') {
    return <Badge variant="warning">常规写</Badge>
  }
  return <Badge variant="info">只读</Badge>
}

export function ModeBadge({ mode }: { readonly mode: OperationMode }): React.JSX.Element {
  const variant = mode === 'command'
    ? 'secondary'
    : mode === 'preview'
      ? 'info'
      : mode === 'draft'
        ? 'outline'
        : 'ghost'
  return (
    <Badge variant={variant} className="border border-border/60 font-mono text-[11px]">
      {mode}
    </Badge>
  )
}

export function AgentTierBadge({ op }: { readonly op: OperationCatalogEntry }): React.JSX.Element {
  if (op.agentTier === 'confirm') {
    return (
      <Badge
        variant="destructive"
        className="gap-1"
        title={op.extraConfirmGate
          ? '位于 EXTRA_CONFIRMATION_OPERATION_IDS 显式确认红线中，Agent 必须征得人工 1-click 确认'
          : '高危写操作（high-risk-write），Agent 必须征得人工确认'}
      >
        <LockIcon className="size-3" aria-hidden="true" />
        需人工确认
      </Badge>
    )
  }
  if (op.agentTier === 'deny') {
    return <Badge variant="destructive">禁止调用</Badge>
  }
  return (
    <Badge variant="success" className="gap-1">
      <ShieldCheckIcon className="size-3" aria-hidden="true" />
      默认放行
    </Badge>
  )
}

export function CopyTextButton({
  text,
  label = '复制',
  ariaLabel,
}: {
  readonly text: string
  readonly label?: string
  readonly ariaLabel?: string
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const onCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      onClick={onCopy}
      aria-label={ariaLabel ?? label}
      className="gap-1 text-xs"
    >
      {copied
        ? <CheckIcon className="size-3 text-success" aria-hidden="true" />
        : <CopyIcon className="size-3" aria-hidden="true" />}
      {copied ? '已复制' : label}
    </Button>
  )
}

function SchemaFieldRow({
  field,
  depth,
}: {
  readonly field: OperationSchemaField
  readonly depth: number
}): React.JSX.Element {
  const hasChildren = field.children !== undefined && field.children.length > 0
  const [open, setOpen] = useState(depth < 1)

  return (
    <div className={depth > 0 ? 'border-l border-border/70 pl-3' : ''}>
      <div className="group flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50">
        {hasChildren ? (
          <button
            type="button"
            onClick={() => setOpen(prev => !prev)}
            aria-expanded={open}
            aria-label={open ? `折叠字段 ${field.name}` : `展开字段 ${field.name}`}
            className="mt-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {open
              ? <ChevronDownIcon className="size-3.5" aria-hidden="true" />
              : <ChevronRightIcon className="size-3.5" aria-hidden="true" />}
          </button>
        ) : (
          <span className="mt-1.5 inline-block size-1.5 shrink-0 rounded-full bg-border" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <code className="font-mono text-xs font-semibold text-foreground">{field.name}</code>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {field.type}
            </span>
            {field.required ? (
              <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                必填
              </span>
            ) : (
              <span className="text-[10px] text-muted-foreground">可选</span>
            )}
            {hasChildren ? (
              <span className="text-[10px] text-muted-foreground">
                {field.children!.length} 子字段{field.more !== undefined ? ` (+${field.more})` : ''}
              </span>
            ) : null}
          </div>
          {field.description !== undefined ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{field.description}</p>
          ) : null}
          {field.enumValues !== undefined && field.enumValues.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              <span className="text-[10px] text-muted-foreground">枚举:</span>
              {field.enumValues.map(val => (
                <code
                  key={val}
                  className="rounded border border-border/80 bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                >
                  {val}
                </code>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {hasChildren && open ? (
        <div className="mt-0.5 ml-2 space-y-0.5">
          {field.children!.map((child, idx) => (
            <SchemaFieldRow key={`${child.name}-${idx}`} field={child} depth={depth + 1} />
          ))}
          {field.more !== undefined ? (
            <p className="pl-5 text-[11px] text-muted-foreground">
              … 其余 {field.more} 个字段见源码 Zod Schema
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function SchemaFieldTree({
  tree,
  emptyLabel = '无显式输入字段（空对象 / 无参请求）',
}: {
  readonly tree: OperationSchemaTree
  readonly emptyLabel?: string
}): React.JSX.Element {
  if (tree.fields.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border bg-muted/30 px-3 py-4 text-xs text-muted-foreground">
        <span className="font-mono text-foreground">{tree.type}</span> — {emptyLabel}
      </div>
    )
  }
  return (
    <div className="space-y-0.5 rounded-lg border border-border bg-card p-2">
      {tree.fields.map((field, idx) => (
        <SchemaFieldRow key={`${field.name}-${idx}`} field={field} depth={0} />
      ))}
      {tree.more !== undefined ? (
        <p className="px-3 py-1.5 text-xs text-muted-foreground">
          … 另有 {tree.more} 个顶层字段（已按提取上限截断）
        </p>
      ) : null}
    </div>
  )
}

export function OperationSourceLinks({
  op,
  sources,
  meta,
}: {
  readonly op: OperationCatalogEntry
  readonly sources: OperationsProjection['sources']
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap gap-2">
      {op.route !== null ? (
        <SourceLink
          meta={meta}
          path={op.route.path}
          anchor={`L${op.route.line}`}
          label={`后端路由 ${op.route.path.split('/').pop() ?? op.route.path}:${op.route.line}`}
        />
      ) : null}
      <SourceLink
        meta={meta}
        path={sources.catalog}
        {...(op.catalogLine !== null ? { anchor: `L${op.catalogLine}` } : {})}
        label={`契约目录 his-operations.ts${op.catalogLine !== null ? `:${op.catalogLine}` : ''}`}
      />
      <SourceLink
        meta={meta}
        path={sources.runtime}
        {...(op.runtimeLine !== null ? { anchor: `L${op.runtimeLine}` } : {})}
        label={`运行时 Schema his-operations-runtime.ts${op.runtimeLine !== null ? `:${op.runtimeLine}` : ''}`}
      />
      {op.skillPath !== null ? (
        <SourceLink
          meta={meta}
          path={op.skillPath}
          {...(op.skillLine !== null ? { anchor: `L${op.skillLine}` } : {})}
          label={`Skill 文档 ${op.skill}${op.skillLine !== null ? `:${op.skillLine}` : ''}`}
        />
      ) : null}
    </div>
  )
}
