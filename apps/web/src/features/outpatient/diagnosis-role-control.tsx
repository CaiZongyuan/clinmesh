import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export function sortDiagnosesPrimaryFirst<T extends { readonly role: 'primary' | 'secondary' }>(
  entries: readonly T[],
): T[] {
  return [...entries].sort((left, right) => Number(right.role === 'primary') - Number(left.role === 'primary'))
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
  role: 'primary' | 'secondary'
  secondaryLabel?: string | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const primaryText = primaryLabel ?? (zh ? '主诊断' : 'Primary')
  const secondaryText = secondaryLabel ?? (zh ? '次诊断' : 'Secondary')

  if (role === 'primary') {
    return (
      <Badge className="justify-self-start" variant="success">
        {primaryText}
      </Badge>
    )
  }

  if (canPromote && onPromote !== undefined) {
    return (
      <Button
        agentResponsibility
        aria-label={`${zh ? '设为主诊断' : 'Set as primary'} ${display}`}
        className="justify-self-start"
        disabled={disabled}
        onClick={onPromote}
        size="xs"
        title={zh ? '点击切换为主诊断并置顶至 1 号位' : 'Click to set as primary diagnosis'}
        type="button"
        variant="secondary"
      >
        {secondaryText}
      </Button>
    )
  }

  return (
    <Badge className="justify-self-start" variant="secondary">
      {secondaryText}
    </Badge>
  )
}
