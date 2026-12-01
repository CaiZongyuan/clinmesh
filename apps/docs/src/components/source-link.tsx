import ExternalLinkIcon from 'kubai-icons-react/line/icons/external-link'
import FileCode2Icon from 'kubai-icons-react/line/icons/file-code'

export interface PortalBuildMeta {
  readonly repositoryUrl: string
  readonly repositoryRef: string
  readonly generatedAtRef: string
  readonly branchHint: string
}

export function buildSourceCommitUrl(meta: PortalBuildMeta, repoPath: string, anchor?: string): string {
  const cleanPath = repoPath.replace(/^\/+/, '')
  const suffix = anchor === undefined || anchor === '' ? '' : `#${anchor.replace(/^#/, '')}`
  return `${meta.repositoryUrl.replace(/\/$/, '')}/blob/${meta.repositoryRef}/${cleanPath}${suffix}`
}

export function SourceLink({
  meta,
  path,
  anchor,
  label,
}: {
  meta: PortalBuildMeta
  path: string
  anchor?: string
  label?: string
}): React.JSX.Element {
  const href = buildSourceCommitUrl(meta, path, anchor)
  return (
    <a
      className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:border-info hover:text-info"
      href={href}
      rel="noreferrer"
      target="_blank"
    >
      <FileCode2Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate">{label ?? (anchor ? `${path}#${anchor}` : path)}</span>
      <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
    </a>
  )
}
