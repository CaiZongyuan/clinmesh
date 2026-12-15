import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
} from '@clinmesh/ui/components/card'
import {
  ArrowRightIcon,
  Building2Icon,
  CircleAlertIcon,
  LogOutIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
} from 'lucide-react'
import clinmeshMarkUrl from '../assets/clinmesh-mark.webp'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from './workspace-error.ts'
import { getWorkspaceMessages, ROLE_MESSAGE_KEYS, type WorkspaceLocale } from './workspace-i18n.ts'

export type SessionRoleOption = SessionContext['availableRoles'][number]

export function sanitizePreviewLabel(value: string, previewMode?: boolean): string {
  const base = value.replace(/^合成/, '').replace(/^Synthetic\s+/i, '')
  if (previewMode !== true) return base
  return base
    .replaceAll('仿真', '')
    .replaceAll('合成', '')
    .replace(/\bScenario\s+Run\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function getClinicalPortalRoles(session: SessionContext): SessionRoleOption[] {
  return session.availableRoles.filter(role => role.code !== 'administrator')
}

export function hasGovernancePrivilege(session: SessionContext): boolean {
  return session.actor.roleCode === 'administrator'
    || session.availableRoles.some(role => role.code === 'administrator')
}

/**
 * 属于同一自然人（与治理授权共用同一 `practitionerId`）的临床执业角色。
 * - Preview 演示主任医师（林海）：所有 4 个角色共用同一 `practitionerId`，返回 3 个临床科室。
 * - 默认研发管理员（`admin@demo.clinmesh.local`）：管理员角色与其他代切岗位分属不同 `practitionerId`，返回空数组。
 */
export function getClinicalGovernanceRoles(session: SessionContext): SessionRoleOption[] {
  const adminRole = session.availableRoles.find(role => role.code === 'administrator')
  if (adminRole === undefined) return []
  return session.availableRoles.filter(
    role => role.code !== 'administrator' && role.practitionerId === adminRole.practitionerId,
  )
}

export function isClinicalGovernanceChief(session: SessionContext): boolean {
  return getClinicalGovernanceRoles(session).length > 0
}

export function shouldShowDepartmentPortal(session: SessionContext): boolean {
  if (session.previewMode !== true) return false
  if (session.roleSelectedExplicitly === true) return false
  return getClinicalPortalRoles(session).length > 1
}

export function formatDepartmentRoleTitle(
  role: SessionRoleOption,
  locale: WorkspaceLocale,
  previewMode?: boolean,
): string {
  const messages = getWorkspaceMessages(locale)
  const roleLabel = messages[ROLE_MESSAGE_KEYS[role.code]]
  const org = role.organizationName ? sanitizePreviewLabel(role.organizationName, previewMode) : ''
  const loc = role.locationName ? sanitizePreviewLabel(role.locationName, previewMode) : ''

  if (role.code === 'inpatient-doctor' || role.code === 'ward-nurse') {
    if (loc.length > 0) return loc
    if (org.length > 0) return org
    return roleLabel
  }
  if (role.organizationId !== 'organization-clinmesh' && org.length > 0 && loc.length > 0 && loc !== org) {
    return `${org} · ${loc}`
  }
  if (org.length > 0 && role.organizationId !== 'organization-clinmesh') return org
  if (loc.length > 0) return loc
  return roleLabel
}

export function formatDepartmentWorkbenchLabel(role: SessionRoleOption, locale: WorkspaceLocale): string {
  const zh = locale === 'zh-CN'
  if (role.code === 'inpatient-doctor' || role.code === 'ward-nurse') {
    return zh ? '住院工作台' : 'Inpatient Workbench'
  }
  if (role.code === 'outpatient-doctor') {
    return zh ? '门诊工作台' : 'Outpatient Workbench'
  }
  const messages = getWorkspaceMessages(locale)
  return messages[ROLE_MESSAGE_KEYS[role.code]]
}

export function DepartmentPortal({
  error,
  locale,
  onCancel,
  onEnterGovernance,
  onSelectRole,
  onSignOut,
  pending,
  session,
  signOutPending,
}: {
  error?: Error | null | undefined
  locale: WorkspaceLocale
  onCancel?: (() => void) | undefined
  onEnterGovernance?: (() => void) | undefined
  onSelectRole: (practitionerRoleId: string) => void
  onSignOut: () => void
  pending: boolean
  session: SessionContext
  signOutPending: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const clinicalRoles = getClinicalPortalRoles(session)
  const displayRoles = clinicalRoles.length > 0 ? clinicalRoles : session.availableRoles
  const hospitalTitle = sanitizePreviewLabel(
    session.hospitalName ?? (zh ? '安康市中心医院' : 'Ankang Central Hospital'),
    session.previewMode,
  )
  const userName = sanitizePreviewLabel(session.user.name, session.previewMode)
  const hasAdminRole = session.availableRoles.some(role => role.code === 'administrator')

  return (
    <main
      aria-label={zh ? '选择本次登录科室' : 'Select working department'}
      className="flex min-h-svh flex-col items-center justify-center bg-app-shell p-4 sm:p-6"
      data-clinmesh-department-portal=""
    >
      <Card className="w-full max-w-4xl overflow-hidden border-border bg-card">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background p-1.5">
              <img alt="ClinMesh" className="size-6 object-contain" src={clinmeshMarkUrl} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-base font-semibold text-foreground">
                  {`${hospitalTitle} · ClinMesh`}
                </h1>
                {session.previewMode ? (
                  <Badge variant="info">Preview</Badge>
                ) : null}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {userName}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {onCancel !== undefined ? (
              <Button
                disabled={pending}
                onClick={onCancel}
                size="sm"
                type="button"
                variant="ghost"
              >
                {zh ? '返回当前工作台' : 'Back to workspace'}
              </Button>
            ) : null}
            <Button
              disabled={signOutPending}
              onClick={onSignOut}
              size="sm"
              type="button"
              variant="outline"
            >
              <LogOutIcon aria-hidden="true" data-icon="inline-start" />
              {messages.signOut}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-4 px-6 py-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold tracking-wide text-muted-foreground">
              {zh ? '选择本次登录科室' : 'Select department for this session'}
            </h2>
            <span className="text-xs text-muted-foreground">
              {zh ? `共 ${displayRoles.length} 个执业工作站` : `${displayRoles.length} workstations`}
            </span>
          </div>

          {error !== undefined && error !== null ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{getWorkspaceErrorTitle(error, messages, messages.operationFailed)}</AlertTitle>
              <AlertDescription>{getWorkspaceErrorMessage(error, messages)}</AlertDescription>
            </Alert>
          ) : null}

          <div
            className="grid grid-cols-1 gap-3 md:grid-cols-3"
            role="list"
          >
            {displayRoles.map(role => {
              const title = formatDepartmentRoleTitle(role, locale, session.previewMode)
              const roleLabel = messages[ROLE_MESSAGE_KEYS[role.code]]
              const workbenchLabel = formatDepartmentWorkbenchLabel(role, locale)
              const isCurrent = session.roleSelectedExplicitly === true
                && session.actor.practitionerRoleId === role.id
              const isInpatient = role.code === 'inpatient-doctor' || role.code === 'ward-nurse'
              const countSummary = role.activeCaseCount === undefined
                ? null
                : isInpatient
                  ? (zh ? `在院 ${role.activeCaseCount} 床` : `${role.activeCaseCount} admitted`)
                  : (zh ? `候诊 ${role.activeCaseCount} 人` : `${role.activeCaseCount} waiting`)
              const orgBase = isInpatient && role.organizationName
                ? `${roleLabel} · ${sanitizePreviewLabel(role.organizationName, session.previewMode)}`
                : roleLabel
              const orgSubtitle = countSummary === null ? orgBase : `${orgBase} · ${countSummary}`

              return (
                <div key={role.id} role="listitem">
                  <Button
                    aria-current={isCurrent ? 'true' : undefined}
                    className={isCurrent
                      ? 'h-auto min-h-36 w-full flex-col items-stretch justify-between gap-3 rounded-lg border border-info/60 bg-info/5 p-4 text-left whitespace-normal hover:bg-info/10'
                      : 'h-auto min-h-36 w-full flex-col items-stretch justify-between gap-3 rounded-lg border border-border bg-card p-4 text-left whitespace-normal hover:border-info/50 hover:bg-accent/40'}
                    data-department-role-id={role.id}
                    disabled={pending}
                    onClick={() => onSelectRole(role.id)}
                    type="button"
                    variant="ghost"
                  >
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">{title}</span>
                        {isCurrent ? (
                          <Badge className="shrink-0" variant="info">
                            {zh ? '当前' : 'Active'}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="text-xs font-normal text-muted-foreground tabular-nums">
                        {orgSubtitle}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t border-border/80 pt-3 text-xs">
                      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                        {isInpatient
                          ? <Building2Icon aria-hidden="true" className="size-3.5" />
                          : <StethoscopeIcon aria-hidden="true" className="size-3.5" />}
                        <span>{workbenchLabel}</span>
                      </span>
                      <span className="inline-flex items-center gap-1 font-medium text-info">
                        <span>{zh ? '进入' : 'Enter'}</span>
                        <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                      </span>
                    </div>
                  </Button>
                </div>
              )
            })}
          </div>
        </CardContent>

        {hasAdminRole && onEnterGovernance !== undefined ? (
          <CardFooter className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/40 px-6 py-3.5">
            <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <ShieldCheckIcon aria-hidden="true" className="size-4 text-info" />
              {zh
                ? '主任医师 / 科主任临床治理：专病包安全底线、上线准入考试与操作留痕'
                : 'Chief physician governance: disease packs, admission exam, and audit trail'}
            </span>
            <Button
              disabled={pending}
              onClick={onEnterGovernance}
              size="sm"
              type="button"
              variant="outline"
            >
              {zh ? '进入专病管理后台' : 'Open Disease Governance'}
            </Button>
          </CardFooter>
        ) : null}
      </Card>
    </main>
  )
}
