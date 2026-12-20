import type {
  ClinicalChangesetGroupView,
  ClinicalChangesetRecoverAction,
  ClinicalChangesetReconciliationVerdict,
} from '@clinmesh/contracts/clinical-proposal'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  Undo2Icon,
  UserCheckIcon,
  XCircleIcon,
} from 'lucide-react'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatChangesetGroupLabel } from './merge-layer.ts'

export interface ChangesetRecoverRequest {
  readonly group: ClinicalChangesetGroupView
  readonly action: ClinicalChangesetRecoverAction
  readonly reconciliationVerdict?: ClinicalChangesetReconciliationVerdict | undefined
  readonly externalReceiptId?: string | undefined
  readonly reason?: string | undefined
}

function RecoveryGroupCard({
  group,
  getGroupLabel,
  currentActorId,
  locale,
  disabled,
  pending,
  onRecover,
}: {
  readonly group: ClinicalChangesetGroupView
  readonly getGroupLabel?: ((group: ClinicalChangesetGroupView) => string) | undefined
  readonly currentActorId: string
  readonly locale: WorkspaceLocale
  readonly disabled: boolean
  readonly pending: boolean
  readonly onRecover: (request: ChangesetRecoverRequest) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [externalReceiptId, setExternalReceiptId] = useState('')
  const [verdictReason, setVerdictReason] = useState('')

  const groupLabel = getGroupLabel?.(group) ?? formatChangesetGroupLabel(group.groupKind, group.investigationKind, locale)
  const details = getGroupLabel ? [typeof group.payload.doseText === 'string' ? group.payload.doseText : typeof group.payload.doseQuantity === 'number' ? `${zh ? '每次数量' : 'Quantity per dose'}：${group.payload.doseQuantity}` : '', group.payload.reason].filter((value): value is string => typeof value === 'string' && value.trim().length > 0).join(' · ') : ''
  const isFrozenExternal = group.status === 'ambiguous' || group.reconciliationState === 'frozen'
  const isInternalFailed = group.status === 'failed' && group.executionBinding === 'internal-command'
  const isExternalFailed = group.status === 'failed' && group.executionBinding === 'external-write-port'
  const isSameDoctor = group.attemptActorId === null || group.attemptActorId === undefined || group.attemptActorId === currentActorId
  const canColleagueTakeover = isInternalFailed && group.attemptActorId !== null && group.attemptActorId !== undefined && group.attemptActorId !== currentActorId

  return (
    <div
      className="flex flex-col gap-2.5 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
      data-recovery-group-id={group.groupId}
      data-recovery-group-status={group.status}
      data-testid={`changeset-recovery-group-${group.groupId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {isFrozenExternal ? (
            <ShieldAlertIcon aria-hidden="true" className="size-4 shrink-0 text-warning" />
          ) : (
            <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-destructive" />
          )}
          <span className="font-medium text-foreground">{groupLabel}</span>
          <Badge variant={isFrozenExternal ? 'warning' : 'destructive'}>
            {isFrozenExternal
              ? (zh ? '外部对账冻结' : 'Reconciliation frozen')
              : (zh ? '签批失败' : 'Signing failed')}
          </Badge>
        </div>
      </div>

      {details ? <p className="whitespace-pre-wrap text-xs text-foreground">{details}</p> : null}
      {group.error?.message ? (
        <p className="text-xs text-foreground">{group.error.message}</p>
      ) : null}

      {isFrozenExternal ? (
        <div className="flex flex-col gap-2 rounded-md border border-warning/40 bg-background/85 p-2.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-warning">
            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              {zh
                ? '请人工核实医院系统实际状态后登记对账结论'
                : 'Verify the external hospital system status and record a reconciliation verdict'}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              aria-label={zh ? '外部回执号（选填）' : 'External receipt ID (optional)'}
              disabled={disabled || pending}
              onChange={event => setExternalReceiptId(event.target.value)}
              placeholder={zh ? '外部回执号（选填）' : 'External receipt ID (optional)'}
              value={externalReceiptId}
            />
            <Input
              aria-label={zh ? '核实说明（选填）' : 'Verification note (optional)'}
              disabled={disabled || pending}
              onChange={event => setVerdictReason(event.target.value)}
              placeholder={zh ? '核实说明（选填）' : 'Verification note (optional)'}
              value={verdictReason}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-agent-confirm={zh ? '确认医院系统已生效' : 'Confirm applied externally'}
              data-testid={`recover-reconcile-applied-${group.groupId}`}
              disabled={disabled || pending}
              onClick={() => onRecover({
                group,
                action: 'reconcile-verdict',
                reconciliationVerdict: 'confirmed-applied',
                ...(externalReceiptId.trim().length > 0 ? { externalReceiptId: externalReceiptId.trim() } : {}),
                ...(verdictReason.trim().length > 0 ? { reason: verdictReason.trim() } : {}),
              })}
              size="sm"
              type="button"
              variant="default"
            >
              <CheckCircle2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {zh ? '确认医院系统已生效' : 'Confirmed applied'}
            </Button>
            <Button
              data-agent-confirm={zh ? '确认医院系统未生效' : 'Confirm not applied externally'}
              data-testid={`recover-reconcile-not-applied-${group.groupId}`}
              disabled={disabled || pending}
              onClick={() => onRecover({
                group,
                action: 'reconcile-verdict',
                reconciliationVerdict: 'confirmed-not-applied',
                ...(verdictReason.trim().length > 0 ? { reason: verdictReason.trim() } : {}),
              })}
              size="sm"
              type="button"
              variant="outline"
            >
              <XCircleIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {zh ? '确认医院系统未生效' : 'Confirmed not applied'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {(isInternalFailed || isExternalFailed) && isSameDoctor ? (
            <Button
              data-agent-confirm={zh ? '以原幂等键重试本组签批' : 'Retry group with original key'}
              data-testid={`recover-retry-${group.groupId}`}
              disabled={disabled || pending}
              onClick={() => onRecover({ group, action: 'retry-original-key' })}
              size="sm"
              type="button"
              variant="default"
            >
              <RotateCcwIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {zh ? '原键重试' : 'Retry'}
            </Button>
          ) : null}

          {isInternalFailed ? (
            <Button
              data-agent-confirm={zh ? '将失败组退回草稿重新编辑' : 'Return failed group to draft'}
              data-testid={`recover-return-draft-${group.groupId}`}
              disabled={disabled || pending}
              onClick={() => onRecover({ group, action: 'return-to-draft' })}
              size="sm"
              type="button"
              variant="outline"
            >
              <Undo2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {zh ? '回到草稿' : 'Return to draft'}
            </Button>
          ) : null}

          {canColleagueTakeover ? (
            <Button
              data-agent-confirm={zh ? '由当前医生接手该失败组' : 'Take over colleague failed group'}
              data-testid={`recover-takeover-${group.groupId}`}
              disabled={disabled || pending}
              onClick={() => onRecover({ group, action: 'colleague-takeover' })}
              size="sm"
              type="button"
              variant="outline"
            >
              <UserCheckIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {zh ? '同事接手' : 'Take over'}
            </Button>
          ) : null}

          {group.status === 'failed' ? (
            <Button
              data-agent-confirm={zh ? '放弃本组失败签批' : 'Discard failed group'}
              data-testid={`recover-discard-${group.groupId}`}
              disabled={disabled || pending}
              onClick={() => onRecover({ group, action: 'discard' })}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {zh ? '放弃' : 'Discard'}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  )
}

/**
 * 签批异常与外部对账冻结恢复面板（A5 / A6）：
 * - 内部失败组：支持原键重试 / 回到草稿 / 同事接手 / 放弃；
 * - 外部失败组：支持原键重试 / 放弃；
 * - 外部对账冻结组：仅允许通过人工核实结论（confirmed-applied / confirmed-not-applied）离开冻结。
 */
export function ChangesetRecoveryPanel({
  groups,
  getGroupLabel,
  currentActorId,
  locale,
  disabled = false,
  pendingGroupId,
  errorMessage,
  onRecover,
}: {
  readonly groups: readonly ClinicalChangesetGroupView[]
  readonly getGroupLabel?: ((group: ClinicalChangesetGroupView) => string) | undefined
  readonly currentActorId: string
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly pendingGroupId?: string | null | undefined
  readonly errorMessage?: string | null | undefined
  readonly onRecover: (request: ChangesetRecoverRequest) => void
}): React.JSX.Element | null {
  if (groups.length === 0) return null
  const zh = locale === 'zh-CN'

  return (
    <section
      aria-label={zh ? '待处理签批异常' : 'Signing recovery'}
      className="flex flex-col gap-2"
      data-changeset-recovery-panel=""
      data-testid="changeset-recovery-panel"
    >
      {errorMessage ? (
        <Alert variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{zh ? '恢复操作未完成' : 'Recovery failed'}</AlertTitle>
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}
      {groups.map(group => (
        <RecoveryGroupCard
          currentActorId={currentActorId}
          disabled={disabled}
          group={group}
          getGroupLabel={getGroupLabel}
          key={group.groupId}
          locale={locale}
          onRecover={onRecover}
          pending={pendingGroupId === group.groupId}
        />
      ))}
    </section>
  )
}
