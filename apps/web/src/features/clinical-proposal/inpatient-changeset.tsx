import { inpatientDischargeGroupPayloadSchema, inpatientOrderIssueGroupPayloadSchema, inpatientOrderStopGroupPayloadSchema, inpatientOrderInvestigationGroupPayloadSchema, type ClinicalChangesetGroupView, type ClinicalChangesetSignPreviewResult, type ClinicalChangesetView, type EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationCatalogSchema } from '@clinmesh/contracts/inpatient-investigations'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { Field, FieldError, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ApiClientError, apiGet } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { ClinicalDownstreamReturns } from './downstream-return-panel.tsx'
import { ChangesetRecoveryPanel } from './changeset-recovery-panel.tsx'
import { useInpatientSignReceipt } from './inpatient-sign-receipt.ts'
import { ClinicalSignBar } from './clinical-sign-bar.tsx'
import { InlineDraftFieldWrapper, SectionDraftToolbar } from './inline-draft-controls.tsx'
import { batchDraftIds, latestTurnIdInGroup, listAttentionGroups, resolveScalarFieldDraftState } from './merge-layer.ts'
import { useClinicalChangeset, type ClinicalEditOptions, type ClinicalChangesetController } from './use-clinical-changeset.ts'

type GroupTarget = Pick<ClinicalChangesetGroupView, 'groupId' | 'groupKind' | 'orderAction'>
const InpatientChangesetContext = createContext<(ClinicalChangesetController & { receipt: ReturnType<typeof useInpatientSignReceipt> }) | null>(null)
const InpatientPreviewContext = createContext<ClinicalChangesetSignPreviewResult | null>(null)

export function InpatientChangesetBoundary({ admission, session, children }: { admission: InpatientAdmission; session: SessionContext; children: ReactNode }) {
  const inherited = useContext(InpatientChangesetContext)
  if (inherited || session.actor.roleCode !== 'inpatient-doctor') return children
  return <InpatientChangesetProvider key={JSON.stringify([session.user.id, session.actor, admission.patientId, admission.id])} session={session} admission={admission}>{children}</InpatientChangesetProvider>
}

function InpatientChangesetProvider({ admission, session, children }: { admission: InpatientAdmission; session: SessionContext; children: ReactNode }) {
  const client = useQueryClient()
  const receipt = useInpatientSignReceipt(session, admission)
  const controller = useClinicalChangeset({ subjectKind: 'inpatient', subjectId: admission.id, patientId: admission.patientId, retainFailedEdits: true, enabled: true,
    pollIntervalMs: ['registered', 'admitted', 'discharge-pending'].includes(admission.status) && admission.recordStatus !== 'archived' ? 4_000 : 0,
    submitSign: receipt.submitSign, onClinicalDataCommitted: () => client.invalidateQueries({ queryKey: ['inpatient'] }) })
  return <InpatientChangesetContext value={{ ...controller, receipt }}><InpatientPreviewContext value={receipt.status === 'checking' || receipt.status === 'pending' ? null : controller.previewResult}>{children}</InpatientPreviewContext></InpatientChangesetContext>
}

export function useInpatientChangeset() { return useContext(InpatientChangesetContext) }

function useInpatientGroupLabels(session: SessionContext, locale: WorkspaceLocale, controller: ClinicalChangesetController | null, enabled: boolean) {
  const groups = controller?.changeset?.groups.filter(group => ['draft', 'queued', 'executing', 'failed', 'ambiguous'].includes(group.status)) ?? [], admissionId = controller?.changeset?.subjectId ?? ''
  const scope = ['inpatient', session.actor.workspaceId, session.actor.epoch, session.actor.practitionerRoleId]
  const catalog = useQuery({ queryKey: [...scope, 'clinical-catalog'], enabled: enabled && groups.some(group => group.orderAction === 'issue'), queryFn: ({ signal }) => apiGet('/api/his/v1/inpatient/clinical-catalog', inpatientFullCatalogSchema, signal) })
  const clinical = useQuery({ queryKey: [...scope, admissionId, 'clinical'], enabled: enabled && groups.some(group => group.orderAction === 'request-stop'), queryFn: ({ signal }) => apiGet(`/api/his/v1/inpatient/admissions/${admissionId}/clinical`, inpatientFullClinicalSchema, signal) })
  const investigations = useQuery({ queryKey: ['inpatient', session.user.id, session.actor, 'investigation-catalog'], enabled: enabled && groups.some(group => group.orderAction === 'investigation-issue'), queryFn: ({ signal }) => apiGet('/api/his/v1/inpatient/investigation-catalog', inpatientInvestigationCatalogSchema, signal) })
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const medicationName = (group: ClinicalChangesetGroupView) => catalog.isError ? null : catalog.data?.medications.find(item => item.id === group.payload.catalogItemId)?.display
    ?? (catalog.isPending ? undefined : null)
  const groupLabel = (group: ClinicalChangesetGroupView) => {
    if (group.groupKind === 'inpatient-discharge') return t('出院医嘱', 'Discharge order')
    if (group.orderAction === 'request-stop') return `${t('停嘱', 'Stop order')} · ${clinical.data?.orders.find(order => order.id === group.payload.orderId)?.display ?? t('医嘱', 'Order')}`
    if (group.orderAction === 'investigation-issue') return investigations.data?.items.find(item => item.id === (group.payload.catalogItemId ?? group.payload.serviceId))?.display ?? t('住院检查', 'Inpatient investigation')
    if (group.payload.kind === 'medication') return medicationName(group) ?? t('住院医嘱', 'Inpatient order')
    return catalog.data?.services.find(item => item.id === group.payload.catalogItemId)?.display ?? t('住院医嘱', 'Inpatient order')
  }
  return { groupLabel, medicationName }
}

export function InpatientChangesetSigning({ session, locale, disabled = false }: { session: SessionContext; locale: WorkspaceLocale; disabled?: boolean }) {
  const controller = useInpatientChangeset()
  const { groupLabel, medicationName } = useInpatientGroupLabels(session, locale, controller, !disabled)
  if (!controller || disabled) return null
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  if (controller.receipt.status === 'checking' || controller.receipt.status === 'pending') return <Alert><AlertDescription>
    {t('签批结果尚未确认，请勿重复签批。', 'Signing result unconfirmed. Do not sign again.')}
    <Button agentResponsibility variant="outline" disabled={controller.receipt.status === 'checking'} onClick={controller.receipt.retry}>{t('重查签批回执', 'Check signing receipt again')}</Button>
  </AlertDescription></Alert>
  return <>{controller.receipt.status === 'missing' ? <Alert><AlertDescription>
    {listAttentionGroups(controller.changeset).length > 0
      ? t('未查到签批回执，请先核对并处理执行中断或失败的组。', 'No receipt found. Review and resolve interrupted or failed groups first.')
      : t('未查到签批回执，请重新核对并确认签批。', 'No receipt found. Review and confirm signing again.')}
    <Button agentResponsibility variant="outline" disabled={controller.signMutation.isPending} onClick={controller.receipt.retry}>{t('重查签批回执', 'Check signing receipt again')}</Button>
  </AlertDescription></Alert> : null}
  <ClinicalSignBar key={`${controller.approvalScope}:${controller.receipt.status}:${controller.receipt.confirmationRevision}`} ariaLabel={t('签批与待批准操作', 'Signing and action approvals')} getGroupLabel={groupLabel} getItemName={medicationName} changeset={controller.changeset} pendingActionProposals={controller.pendingActionProposals} locale={locale}
    previewPending={controller.previewSignMutation.isPending} signPending={controller.signMutation.isPending}
    approvalPending={controller.approveActionProposalsMutation.isPending || controller.rejectActionProposalMutation.isPending}
    onPreviewSign={selectedGroupIds => controller.previewSignMutation.mutateAsync({ selectedGroupIds: [...selectedGroupIds] })}
    onSign={({ groupOverrides, ...input }) => controller.signMutation.mutateAsync({ ...input, selectedGroupIds: [...input.selectedGroupIds], ...(groupOverrides ? { groupOverrides: [...groupOverrides] } : {}) })}
    onApproveActionProposals={ids => controller.approveActionProposalsMutation.mutateAsync(ids)}
    onRejectActionProposal={id => controller.rejectActionProposalMutation.mutateAsync(id)} /></>
}

export function InpatientDownstreamReturns({ locale, kind, readOnly = false }: { locale: WorkspaceLocale; kind: 'orders' | 'investigations'; readOnly?: boolean }) {
  const controller = useInpatientChangeset()
  if (!controller) return null
  const canHandleReturns = controller.receipt.status === 'idle' || (controller.receipt.status === 'missing'
    && controller.changeset?.groups.every(group => group.status === 'committed' || group.status === 'discarded'))
  return <ClinicalDownstreamReturns controller={controller} locale={locale} readOnly={readOnly} disabled={!canHandleReturns || controller.signMutation.isPending}
    groups={controller.changeset?.groups.filter(group => group.groupKind === 'inpatient-order'
      && (kind === 'investigations' ? group.orderAction === 'investigation-issue' : group.orderAction !== 'investigation-issue'))} />
}

export function InpatientChangesetRecovery({ session, locale, disabled = false }: { session: SessionContext; locale: WorkspaceLocale; disabled?: boolean }) {
  const controller = useInpatientChangeset()
  const { groupLabel } = useInpatientGroupLabels(session, locale, controller, !disabled)
  if (!controller || disabled) return null
  const conflict = controller.pendingEditError instanceof ApiClientError && controller.pendingEditError.status === 409
  const canRecover = controller.receipt.status === 'idle' || controller.receipt.status === 'missing'
  return <>
    {controller.hasPendingEditFailure ? <Alert variant="destructive"><AlertDescription>{locale === 'zh-CN' ? '有修改尚未保存，请重试后再签批。' : 'Some edits are not saved. Retry before signing.'}{conflict ? <details><summary>{locale === 'zh-CN' ? '查看已保存内容' : 'Review saved content'}</summary>{controller.changeset?.groups.filter(group => group.status === 'draft').map(group => <p key={group.groupId}>{groupLabel(group)} · {Object.entries(group.payload).filter(([key, value]) => ['doseText', 'doseQuantity', 'reason', 'indication', 'followUpPlan', 'dischargeSummary', 'medicationsNote'].includes(key) && (typeof value === 'string' || typeof value === 'number')).map(([, value]) => String(value)).join(' · ')}</p>)}</details> : null}
      {controller.staleRetry?.kind === 'set' && <p className="whitespace-pre-wrap">{locale === 'zh-CN' ? '引用资料已更新，请核对并确认采纳修改' : 'Source data changed. Review and confirm this edit'} · {String(controller.staleRetry.value)}</p>}
      <Button data-agent-responsibility="" variant="outline" disabled={controller.editMutation.isPending} onClick={() => { void controller.retryFailedEdits().catch(() => {}) }}>{locale === 'zh-CN' ? conflict ? '核对后重试保存' : '重试保存' : 'Retry saving'}</Button></AlertDescription></Alert> : null}
    {controller.changesetQuery.error ? <Alert variant="destructive"><AlertDescription>{getWorkspaceErrorMessage(controller.changesetQuery.error, getWorkspaceMessages(locale))}<Button variant="outline" onClick={() => { void controller.changesetQuery.refetch() }}>{locale === 'zh-CN' ? '重试待签批变更' : 'Reload pending changes'}</Button></AlertDescription></Alert> : null}
    <ChangesetRecoveryPanel getGroupLabel={groupLabel} groups={listAttentionGroups(controller.changeset)} currentActorId={session.actor.actorId} locale={locale}
      disabled={!canRecover || controller.changeset?.status === 'executing' || controller.signMutation.isPending || controller.recoverMutation.isPending} pendingGroupId={controller.recoverMutation.isPending ? controller.recoverMutation.variables?.groupId : null}
      errorMessage={controller.recoverMutation.error ? getWorkspaceErrorMessage(controller.recoverMutation.error, getWorkspaceMessages(locale)) : null}
      onRecover={({ group, action, reconciliationVerdict, externalReceiptId, reason }) => controller.recoverMutation.mutate({ groupId: group.groupId, expectedGroupStatus: group.status, action, ...(group.attemptActorId ? { expectedAttemptActorId: group.attemptActorId } : {}), ...(reconciliationVerdict ? { reconciliationVerdict } : {}), ...(externalReceiptId ? { externalReceiptId } : {}), ...(reason ? { reason } : {}) })} />
  </>
}

type FieldAdoption = { fieldPath: string; adoptedFromDraftId: string; confirmStale?: true | undefined }

export function inpatientGroupEdit(group: GroupTarget, values: Record<string, unknown>, adoption?: FieldAdoption): EditGroupInput {
  const root = group.groupKind === 'inpatient-discharge' ? 'inpatientDischarge' : 'inpatientOrder'
  return { groupId: group.groupId, groupKind: group.groupKind, ...(group.orderAction ? { orderAction: group.orderAction } : {}), action: 'patch',
    operations: Object.entries(values).map(([field, value]) => value === '' || value === undefined
      ? { kind: 'clear', fieldPath: `${root}.${field}` }
      : { kind: 'set', fieldPath: `${root}.${field}`, value, ...(adoption?.fieldPath === `${root}.${field}` ? adoption : {}) }) }
}

type DraftField = { key: string; label: string; type?: 'number' | undefined; multiline?: boolean; presentation?: 'toggle'; options?: readonly { value: string; label: string }[] | undefined }

function InpatientDraftField({ id, field, group, target, preview, locale, disabled, onChange, transformEdit }: {
  id: string; field: DraftField; group: ClinicalChangesetGroupView | undefined; target: GroupTarget; preview: ClinicalChangesetSignPreviewResult | null
  locale: WorkspaceLocale; disabled: boolean; onChange(value: unknown, options: ClinicalEditOptions, adoption?: FieldAdoption): Promise<ClinicalChangesetView>
  transformEdit: ((key: string, value: unknown) => Record<string, unknown>) | undefined
}) {
  const controller = useInpatientChangeset()!, [buffer, setBuffer] = useState<string | null>(null)
  const root = target.groupKind === 'inpatient-discharge' ? 'inpatientDischarge' : 'inpatientOrder', path = `${root}.${field.key}`
  const displayValue = (value: unknown) => field.options?.find(option => option.value === String(value))?.label ?? String(value ?? '')
  const staleFailure = controller.pendingEditError instanceof ApiClientError
    && controller.pendingEditError.code === 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED'
  const rawResolution = resolveScalarFieldDraftState({ group, fieldPath: path, doctorHasWritten: buffer !== null && staleFailure, previewGroup: preview?.groups.find(item => item.groupId === target.groupId) })
  const resolution = rawResolution.mode === 'suggestion' ? { ...rawResolution, suggestionText: displayValue(rawResolution.draft.value) } : rawResolution
  const doctorValue = group?.payload[field.key], value = resolution.mode === 'fill' ? resolution.draftValue : doctorValue == null ? '' : String(doctorValue)
  const typedValue = (value: string) => field.type === 'number' && value !== '' ? Number(value) : value
  const canSave = () => { const current = controller.readCachedChangeset()?.groups.find(group => group.groupId === target.groupId); return current ? current.status === 'draft' : group === undefined }
  type LocalEdit = { adoption?: FieldAdoption | undefined; value: string; revision: number; sequence: number; savedRevision?: number }
  const pending = useRef<LocalEdit | null>(null), local = useRef<LocalEdit | null>(null), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), sequence = useRef(0)
  const latest = useRef({ onChange, canSave, revision: controller.changeset?.rev ?? 0 }); latest.current = { onChange, canSave, revision: controller.changeset?.rev ?? 0 }
  const flush = useCallback(async () => {
    clearTimeout(timer.current)
    const next = pending.current
    pending.current = null
    if (next === null || !latest.current.canSave()) return
    const saved = await latest.current.onChange(field.type === 'number' && next.value !== '' ? Number(next.value) : next.value, { expectedRev: next.revision, automatic: !next.adoption?.confirmStale }, next.adoption)
    if (local.current?.sequence === next.sequence) local.current = { ...next, savedRevision: saved.rev }
  }, [field.type])
  useEffect(() => controller?.registerBeforeSignFlush(flush), [controller?.registerBeforeSignFlush, flush])
  useEffect(() => () => { void flush().catch(() => {}) }, [flush])
  useEffect(() => {
    const edit = local.current
    if (!edit || controller?.editMutation.isPending || controller?.hasPendingEditFailure) return
    const revision = controller?.changeset?.rev ?? 0
    if (edit.savedRevision !== undefined && revision >= edit.savedRevision || revision > edit.revision && value === edit.value) { local.current = null; setBuffer(null) }
  }, [controller?.changeset?.rev, controller?.editMutation.isPending, controller?.hasPendingEditFailure, value])
  const change = (next: string, immediate: boolean, selected?: FieldAdoption, revision = local.current?.revision ?? latest.current.revision) => {
    const source = local.current === null && resolution.mode === 'fill' ? resolution.draft.draftId : local.current?.adoption?.adoptedFromDraftId
    const adoption = next.trim() === '' ? undefined : selected ?? (source ? { fieldPath: path, adoptedFromDraftId: source } : undefined)
    const entry = { adoption, value: next, revision, sequence: ++sequence.current }
    local.current = entry; pending.current = entry; setBuffer(next)
    clearTimeout(timer.current)
    if (immediate) void flush().catch(() => {})
    else timer.current = setTimeout(() => { void flush().catch(() => {}) }, 300)
  }
  const append = async (suggestion: string, nextValue: string, adoption: FieldAdoption) => {
    if (staleFailure && adoption.confirmStale && local.current) {
      change(nextValue, true, adoption, latest.current.revision)
      return
    }
    let inputSequence: number, revision: number
    do {
      inputSequence = sequence.current
      revision = local.current?.revision ?? latest.current.revision
      await controller.flushPendingEdits()
    } while (inputSequence !== sequence.current)
    if (!latest.current.canSave()) return
    const savedValue = controller.readCachedChangeset()?.groups.find(item => item.groupId === target.groupId)?.payload[field.key]
    const currentValue = local.current?.value ?? String(savedValue ?? '')
    change(currentValue.trim().length === 0 ? suggestion : `${currentValue.trimEnd()}\n${suggestion}`, true, adoption, revision)
  }
  const schema = target.groupKind === 'inpatient-discharge' ? inpatientDischargeGroupPayloadSchema : target.orderAction === 'request-stop' ? inpatientOrderStopGroupPayloadSchema : target.orderAction === 'investigation-issue' ? inpatientOrderInvestigationGroupPayloadSchema : inpatientOrderIssueGroupPayloadSchema
  const currentValue = buffer ?? value
  const values = transformEdit?.(field.key, typedValue(currentValue)) ?? { [field.key]: typedValue(currentValue) }
  const validation = schema.safeParse(Object.fromEntries(Object.entries(values).filter(([, value]) => value !== '' && value !== undefined)))
  const errors = validation.success ? [] : validation.error.issues.map(issue => ({ message: `${field.label}：${issue.message}` }))
  const invalid = errors.length > 0, errorId = `${id}-error`
  const accessibility = { 'data-agent-responsibility': '', 'aria-invalid': invalid, 'aria-describedby': invalid ? errorId : undefined }
  const props = { id, disabled, ...accessibility, value: currentValue, onBlur: () => { void flush().catch(() => {}) },
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(event.currentTarget.value, false) }
  const input = field.presentation === 'toggle' && field.options ? <ToggleGroup id={id} aria-label={field.label} {...accessibility} disabled={disabled} value={currentValue ? [currentValue] : []} onValueChange={values => { if (values[0]) change(values[0], true) }}>{field.options.map(item => <ToggleGroupItem key={item.value} value={item.value}>{item.label}</ToggleGroupItem>)}</ToggleGroup>
    : field.options ? <WorkspaceSelect id={id} {...accessibility} disabled={disabled} value={currentValue || null} items={[...field.options]} onValueChange={next => change(next ?? '', true)} />
    : field.multiline ? <Textarea {...props} /> : <Input {...props} type={field.type ?? 'text'} />
  return <Field invalid={invalid}><FieldLabel htmlFor={id}>{field.label}</FieldLabel>
    <InlineDraftFieldWrapper fieldPath={path} resolution={resolution} currentDoctorValue={displayValue(buffer ?? doctorValue)} locale={locale} disabled={disabled}
      allowAppend={field.multiline === true || ['reason', 'indication', 'instructions'].includes(field.key)}
      onAdoptFill={(draft, confirmStale) => controller.adoptMutation.mutate({ scope: 'entry', groupId: target.groupId, draftId: draft.draftId, confirmStale })}
      onDismissDraft={draftId => controller.dismissDraft(target.groupId, draftId)}
      onReplaceWithSuggestion={(draft, value, confirmStale) => change(String(field.type === 'number' || field.options ? draft.value : value), true, { fieldPath: path, adoptedFromDraftId: draft.draftId, confirmStale })}
      onAppendSuggestion={(draft, nextValue, confirmStale) => { void append(displayValue(draft.value), nextValue, { fieldPath: path, adoptedFromDraftId: draft.draftId, confirmStale }).catch(() => {}) }}>
      {input}
    </InlineDraftFieldWrapper>
    {invalid ? <FieldError id={errorId} errors={errors} /> : null}
  </Field>
}

export function InpatientDraftFields({ group, newGroup, fields, locale, disabled = false, transformEdit }: {
  group: ClinicalChangesetGroupView | undefined; newGroup?: GroupTarget; fields: readonly DraftField[]; locale: WorkspaceLocale; disabled?: boolean
  transformEdit?: (key: string, value: unknown) => Record<string, unknown>
}) {
  const controller = useInpatientChangeset(), preview = useContext(InpatientPreviewContext), [error, setError] = useState('')
  const formId = useId()
  useEffect(() => { if (!controller?.hasPendingEditFailure && !controller?.editMutation.isPending) setError('') }, [controller?.hasPendingEditFailure, controller?.editMutation.isPending])
  const target = group ?? newGroup
  if (!controller || !target) return null
  const locked = disabled || group !== undefined && group.status !== 'draft' || controller.changeset?.status === 'executing' || controller.signMutation.isPending || controller.recoverMutation.isPending || controller.changesetQuery.isError || controller.changesetQuery.isPending
  const root = target.groupKind === 'inpatient-discharge' ? 'inpatientDischarge' : 'inpatientOrder'
  const draftIds = batchDraftIds(fields.flatMap(field => {
    const resolution = resolveScalarFieldDraftState({ group, fieldPath: `${root}.${field.key}` })
    return resolution.mode === 'fill' ? [resolution.draft] : []
  }))
  const save = async (key: string, value: unknown, options: ClinicalEditOptions = { expectedRev: controller.changeset?.rev ?? 0, automatic: true }, adoption?: FieldAdoption) => {
    const values = transformEdit?.(key, value) ?? { [key]: value }
    try { const saved = await controller.enqueueEdit([inpatientGroupEdit(target, values, adoption)], options); setError(''); return saved }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); throw error }
  }
  return <div className="flex flex-col gap-2" data-agent-single-track="true" data-changeset-group-id={target.groupId}>
    {group ? <SectionDraftToolbar unadoptedCount={group.agentDrafts.length} hasNonStaleDrafts={draftIds.length > 0} pending={controller.adoptMutation.isPending || controller.editMutation.isPending || controller.dismissMutation.isPending} latestTurnId={latestTurnIdInGroup(group)} locale={locale} disabled={locked}
      onAdoptAll={() => controller.adoptMutation.mutate({ scope: 'section', groupId: group.groupId, draftIds })}
      onUndoTurn={turnId => controller.dismissMutation.mutate({ mode: 'turn', turnId })} /> : null}
    <FieldGroup className="gap-2">{fields.map(field => <InpatientDraftField key={field.key} id={`${formId}-${field.key}`} field={field} group={group} target={target} preview={preview} locale={locale} disabled={locked} transformEdit={transformEdit}
      onChange={(value, options, adoption) => save(field.key, value, options, adoption)} />)}</FieldGroup>
    {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
    {!locked && group ? <Button agentResponsibility variant="ghost" size="sm" onClick={() => controller.editMutation.mutate({ edits: [{ groupId: group.groupId, groupKind: group.groupKind, ...(group.orderAction ? { orderAction: group.orderAction } : {}), action: 'discard-group' }], options: { expectedRev: controller.changeset?.rev ?? 0 } })}>{locale === 'zh-CN' ? '丢弃草稿' : 'Discard draft'}</Button> : null}
  </div>
}
