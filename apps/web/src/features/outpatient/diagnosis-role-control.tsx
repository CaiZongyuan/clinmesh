import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

/** 稳定排序：主诊断永远置顶至第 1 号位，次诊断保持原相对顺序。 */
export function sortDiagnosesPrimaryFirst<T extends { role: 'primary' | 'secondary' | null }>(
  entries: readonly T[],
): T[] {
  const primary: T[] = []
  const secondary: T[] = []
  for (const entry of entries) {
    if (entry.role === 'primary') primary.push(entry)
    else secondary.push(entry)
  }
  return [...primary, ...secondary]
}

export function DiagnosisRoleControl({
  canPromote,
  disabled = false,
  display,
  locale,
  onPromote,
  primaryLabel,
  role,
  secondaryLabel,
}: {
  canPromote: boolean
  disabled?: boolean | undefined
  display: string
  locale: WorkspaceLocale
  onPromote?: (() => void) | undefined
  primaryLabel?: string | undefined
  role: 'primary' | 'secondary' | null
  secondaryLabel?: string | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const primaryText = primaryLabel ?? (zh ? '主诊断' : 'Primary')
  const secondaryText = secondaryLabel ?? (zh ? '次诊断' : 'Secondary')

  if (role === 'primary') {
    return (
      <Badge className="border-success/40 bg-success/10 text-success" variant="outline">
        {primaryText}
      </Badge>
    )
  }

  if (role === 'secondary' && canPromote && onPromote !== undefined) {
    return (
      <Button
        aria-label={`${zh ? '设为主诊断' : 'Set as primary'} ${display}`}
        className="h-5 rounded-md border border-border bg-secondary px-2 text-xs font-medium text-secondary-foreground hover:border-info/50 hover:bg-info/10 hover:text-info"
        disabled={disabled}
        onClick={onPromote}
        size="xs"
        title={zh ? '点击切换为主诊断并置顶至 1 号位' : 'Click to set as primary diagnosis'}
        type="button"
        variant="ghost"
      >
        {secondaryText}
      </Button>
    )
  }

  return (
    <Badge variant="secondary">
      {role === null ? (zh ? '主次待确认' : 'Role pending') : secondaryText}
    </Badge>
  )
}
