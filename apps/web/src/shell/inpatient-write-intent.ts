import { abnormalFollowupSchema, actionOperations, claimOrphanSchema, issueExternalSchema, returnVisitSchema } from '@clinmesh/contracts/longitudinal-care'
import { inpatientRiskAssessmentInputSchema, inpatientVitalSignsInputSchema } from '@clinmesh/contracts/clinical-scores'
import { inpatientDrgExplainInputSchema } from '@clinmesh/contracts/inpatient-drg-explanation'
import { inpatientMaterialEstimateRequestInputSchema, inpatientMaterialEstimateSaveInputSchema, inpatientMaterialEstimateConfirmInputSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { inpatientDrgReviewTodoActionInputSchema, inpatientDrgReviewHandoffInputSchema } from '@clinmesh/contracts/inpatient-drg-review'
import { inpatientPciSelectionConfirmInputSchema, inpatientPciSelectionSaveInputSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import { insuranceTargetSchema } from '@clinmesh/contracts/insurance'
import { chargeAdjustmentInputSchema, refundPreviewInputSchema, refundConfirmInputSchema, refundRecoverInputSchema } from '@clinmesh/contracts/refunds'
import { inpatientFinancialInsuranceCancelInputSchema, inpatientFinancialInsurancePreviewInputSchema, inpatientFinancialInsuranceConfirmInputSchema } from '@clinmesh/contracts/inpatient-finance'
import { inpatientRecordSubmitInputSchema, inpatientRecordReviewInputSchema, inpatientRecordArchiveInputSchema } from '@clinmesh/contracts/inpatient-record'
import { inpatientMaterialReservationCreateInputSchema, inpatientMaterialReservationReleaseInputSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientDrgPayerReviewCreateInputSchema } from '@clinmesh/contracts/inpatient-drg-payer'
import { inpatientFinancialAdjustmentInputSchema, inpatientFinancialRefundPreviewInputSchema, inpatientFinancialRefundConfirmInputSchema, inpatientFinancialRefundRecoverInputSchema, inpatientFinancialPaymentPreviewInputSchema } from '@clinmesh/contracts/inpatient-finance'
import { inpatientDischargeInputSchema, inpatientDischargeIssueInputSchema, inpatientDepartInputSchema, inpatientSettleInputSchema,
  inpatientPaymentInputSchema, inpatientPaymentConfirmInputSchema, inpatientPaymentRecoverInputSchema,
  inpatientRefundInputSchema, inpatientRefundConfirmInputSchema, inpatientRefundRecoverInputSchema } from '@clinmesh/contracts/inpatient-discharge'
import { inpatientSurgeryRequestInputSchema, inpatientSurgeryActionInputSchema, inpatientSurgeryConfirmConsentInputSchema, inpatientSurgeryExecuteInputSchema, inpatientSurgeryStartInputSchema, inpatientSurgeryRecordMaterialInputSchema, inpatientSurgeryRecordMedicationInputSchema, inpatientSurgerySupplementMaterialInputSchema, inpatientSurgeryCorrectMaterialInputSchema, inpatientSurgeryCompleteInputSchema, inpatientSurgeryConvertToPciInputSchema, inpatientSurgeryFinalizeStandbyInputSchema } from '@clinmesh/contracts/inpatient-surgery'
import { inpatientInvestigationIssueInputSchema,inpatientInvestigationActionInputSchema,inpatientInvestigationAcknowledgeInputSchema } from '@clinmesh/contracts/inpatient-investigations'
import { inpatientTransferRequestInputSchema,inpatientTransferActionInputSchema,inpatientTransferReceiveInputSchema } from '@clinmesh/contracts/inpatient-transfer'
import { inpatientDiagnosisConfirmInputSchema, inpatientOrderIssueInputSchema, inpatientOrderReturnInputSchema, inpatientDispenseReturnInputSchema, inpatientOrderActionInputSchema, inpatientOrderReasonInputSchema, inpatientExecutionActionInputSchema, inpatientDispenseInputSchema, inpatientChargeReverseInputSchema } from '@clinmesh/contracts/inpatient-clinical'
import { z } from 'zod'
import { authoredCasePackPrepareRequestSchema, inpatientPciDataPrepareRequestSchema, pciCaseSourcePrepareRequestSchema, startSyntheticInpatientCaseRequestSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { returnPrescriptionRequestSchema, type SessionContext } from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema, getHisOperation, multiChargePaymentPreviewOperationInputSchema, multiChargePaymentConfirmOperationInputSchema,
  multiChargePaymentRecoverOperationInputSchema, refundAllocationPreviewOperationInputSchema } from '@clinmesh/contracts/his-operations'
import { advanceVirtualTimeInputSchema, advanceVirtualTimeResponseSchema, inpatientBedInputSchema,
  inpatientRegistrationInputSchema, inpatientSwapInputSchema, inpatientReferralInputSchema, inpatientDetailSchema } from '@clinmesh/contracts/inpatient'
import { useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError, apiGet, apiMutation, getSession, newIdempotencyKey } from './api-client.ts'
import { inpatientIntentBindingSchema as bindingSchema, inpatientIntentKey, inpatientLogoutRevision } from './inpatient-intent-storage.ts'
import { completeInpatientReviewDraft } from './inpatient-review-draft.ts'
import { completeInpatientReviewQueue, InpatientReviewStorageUnreadable } from './inpatient-review-queue.ts'
import {
  CollectedMultiChargeDraftUnreadable,
  OriginalContinuationUnreadable,
  outpatientStartCommandSchema,
  runWriteIntentCompleteSettlers,
  runWriteIntentRejectSettlers,
} from './write-intent-settlement.ts'

export { CollectedMultiChargeDraftUnreadable, OriginalContinuationUnreadable }

/** 以 hisOperationCatalog 为单一真源判定挂起命令是否属于高危写入。 */
export function isHighRiskWriteOperation(operation: string): boolean {
  return operation !== 'scenario.advance-time' && getHisOperation(operation).risk === 'high-risk-write'
}

const cmd = <O extends string, I extends z.ZodTypeAny>(operation: O, input: I) => z.object({ operation: z.literal(operation), input }).strict()
const commandSchema = z.discriminatedUnion('operation', [
  cmd('longitudinal.action.edit', actionOperations.edit),
  cmd('longitudinal.action.preview', actionOperations.preview),
  cmd('longitudinal.action.apply', actionOperations.apply),
  cmd('longitudinal.closure.claim-orphan', claimOrphanSchema),
  cmd('longitudinal.closure.issue-external', issueExternalSchema),
  cmd('longitudinal.closure.abnormal-followup', abnormalFollowupSchema),
  cmd('longitudinal.closure.return-visit', returnVisitSchema),
  outpatientStartCommandSchema,
  z.object({ operation: z.literal('payment.multi-charge.preview'), patientId: z.string().min(1), encounterId: z.string().min(1), input: multiChargePaymentPreviewOperationInputSchema }).strict(),
  z.object({ operation: z.literal('payment.multi-charge.confirm'), caseId: z.string().min(1), patientId: z.string().min(1), encounterId: z.string().min(1), input: multiChargePaymentConfirmOperationInputSchema }).strict(),
  z.object({ operation: z.literal('payment.multi-charge.recover'), caseId: z.string().min(1), patientId: z.string().min(1), encounterId: z.string().min(1), input: multiChargePaymentRecoverOperationInputSchema }).strict(),
  cmd('inpatient.drg.record-checks.explain', inpatientDrgExplainInputSchema),
  cmd('inpatient.material-estimate.request', inpatientMaterialEstimateRequestInputSchema),
  cmd('inpatient.material-estimate.cancel', inpatientMaterialEstimateRequestInputSchema),
  cmd('inpatient.material-estimate.save', inpatientMaterialEstimateSaveInputSchema),
  cmd('inpatient.material-estimate.confirm', inpatientMaterialEstimateConfirmInputSchema),
  cmd('inpatient.drg.review.todo.act', inpatientDrgReviewTodoActionInputSchema),
  cmd('inpatient.drg.review.handoff', inpatientDrgReviewHandoffInputSchema),
  cmd('inpatient.pci-selection.confirm', inpatientPciSelectionConfirmInputSchema),
  cmd('inpatient.pci-selection.save', inpatientPciSelectionSaveInputSchema),
  cmd('inpatient.pci-data.prepare', inpatientPciDataPrepareRequestSchema.shape.input),
  cmd('admin.pci-case.prepare', pciCaseSourcePrepareRequestSchema.shape.input),
  cmd('admin.authored-case-pack.prepare', authoredCasePackPrepareRequestSchema.shape.input),
  cmd('registration.synthetic-case.start-inpatient', startSyntheticInpatientCaseRequestSchema.extend({ caseId: z.string().min(1).max(128) }).strict()),
  cmd('inpatient.drg.reservation.create', inpatientMaterialReservationCreateInputSchema),
  cmd('inpatient.drg.reservation.release', inpatientMaterialReservationReleaseInputSchema),
  cmd('inpatient.drg.payer.review', inpatientDrgPayerReviewCreateInputSchema),
  cmd('billing.charge.adjust', chargeAdjustmentInputSchema.extend({ caseId: z.string().min(1), chargeVersion: z.number().int().positive() }).strict()),
  z.object({ operation: z.literal('refund.preview'), caseId: z.string().min(1), input: refundPreviewInputSchema.extend({ chargeItemId: z.string().min(1), chargeVersion: z.number().int().positive() }).strict() }).strict(),
  z.object({ operation: z.literal('refund.allocation.preview'), caseId: z.string().min(1), input: refundAllocationPreviewOperationInputSchema }).strict(),
  z.object({ operation: z.literal('refund.confirm'), caseId: z.string().min(1), input: refundConfirmInputSchema.extend({ previewId: z.string().min(1), chargeItemId: z.string().min(1), chargeVersion: z.number().int().positive() }).strict() }).strict(),
  z.object({ operation: z.literal('refund.recover'), caseId: z.string().min(1), input: refundRecoverInputSchema.extend({ refundId: z.string().min(1), chargeItemId: z.string().min(1), chargeVersion: z.number().int().positive() }).strict() }).strict(),
  cmd('inpatient.financial.insurance.cancel', inpatientFinancialInsuranceCancelInputSchema),
  cmd('inpatient.financial.insurance.preview', inpatientFinancialInsurancePreviewInputSchema),
  cmd('inpatient.financial.insurance.confirm', inpatientFinancialInsuranceConfirmInputSchema),
  cmd('insurance.confirm', insuranceTargetSchema.extend({ previewId: z.string().min(1), commitToken: z.string().min(16).max(256) })),
  cmd('insurance.cancel', insuranceTargetSchema.extend({ settlementId: z.string().min(1), expectedBalanceVersion: z.number().int().nonnegative() })),
  cmd('inpatient.financial.adjust', inpatientFinancialAdjustmentInputSchema),
  cmd('inpatient.financial.refund.preview', inpatientFinancialRefundPreviewInputSchema),
  cmd('inpatient.financial.refund.confirm', inpatientFinancialRefundConfirmInputSchema),
  cmd('inpatient.financial.refund.recover', inpatientFinancialRefundRecoverInputSchema),
  cmd('inpatient.financial.payment.preview', inpatientFinancialPaymentPreviewInputSchema),
  cmd('inpatient.financial.payment.confirm', inpatientPaymentConfirmInputSchema),
  cmd('inpatient.financial.payment.recover', inpatientPaymentRecoverInputSchema),
  cmd('inpatient.payment.preview', inpatientPaymentInputSchema),
  cmd('inpatient.payment.confirm', inpatientPaymentConfirmInputSchema),
  cmd('inpatient.payment.recover', inpatientPaymentRecoverInputSchema),
  cmd('inpatient.refund.preview', inpatientRefundInputSchema),
  cmd('inpatient.refund.confirm', inpatientRefundConfirmInputSchema),
  cmd('inpatient.refund.recover', inpatientRefundRecoverInputSchema),
  cmd('inpatient.record.submit', inpatientRecordSubmitInputSchema),
  cmd('inpatient.record.review', inpatientRecordReviewInputSchema),
  cmd('inpatient.record.archive', inpatientRecordArchiveInputSchema),
  cmd('inpatient.admission.register', inpatientRegistrationInputSchema),
  cmd('inpatient.admission.receive', inpatientBedInputSchema),
  cmd('inpatient.admission.move-bed', inpatientBedInputSchema),
  cmd('inpatient.admission.swap-bed', inpatientSwapInputSchema),
  cmd('inpatient.referral.issue', inpatientReferralInputSchema),
  cmd('inpatient.diagnosis.confirm', inpatientDiagnosisConfirmInputSchema),
  cmd('inpatient.vital-signs.record', inpatientVitalSignsInputSchema),
  cmd('inpatient.risk-assessment.record', inpatientRiskAssessmentInputSchema),
  cmd('inpatient.order.issue', inpatientOrderIssueInputSchema),
  cmd('prescription.return', returnPrescriptionRequestSchema.shape.input.extend({ prescriptionId: z.string().min(1) }).strict()),
  cmd('inpatient.order.return', inpatientOrderReturnInputSchema),
  cmd('inpatient.dispense.return', inpatientDispenseReturnInputSchema),
  cmd('inpatient.order.verify', inpatientOrderActionInputSchema),
  cmd('inpatient.order.request-stop', inpatientOrderReasonInputSchema),
  cmd('inpatient.order.verify-stop', inpatientOrderActionInputSchema),
  cmd('inpatient.execution.request-prn', inpatientOrderReasonInputSchema),
  cmd('inpatient.execution.dispense', inpatientDispenseInputSchema),
  cmd('inpatient.execution.administer', inpatientExecutionActionInputSchema),
  cmd('inpatient.execution.complete', inpatientExecutionActionInputSchema),
  cmd('inpatient.charge.reverse', inpatientChargeReverseInputSchema),
  cmd('inpatient.discharge.issue', inpatientDischargeIssueInputSchema),
  cmd('inpatient.discharge.depart', inpatientDepartInputSchema),
  cmd('inpatient.discharge.recall', inpatientDischargeInputSchema),
  cmd('inpatient.discharge.clear', inpatientDischargeInputSchema),
  cmd('inpatient.discharge.settle', inpatientSettleInputSchema),
  cmd('inpatient.surgery.request', inpatientSurgeryRequestInputSchema),
  cmd('inpatient.surgery.check-preop', inpatientSurgeryActionInputSchema),
  cmd('inpatient.surgery.confirm-consent', inpatientSurgeryConfirmConsentInputSchema),
  cmd('inpatient.surgery.cancel', inpatientSurgeryActionInputSchema),
  cmd('inpatient.surgery.start', inpatientSurgeryStartInputSchema),
  cmd('inpatient.surgery.record-material', inpatientSurgeryRecordMaterialInputSchema),
  cmd('inpatient.surgery.record-medication', inpatientSurgeryRecordMedicationInputSchema),
  cmd('inpatient.surgery.supplement-material', inpatientSurgerySupplementMaterialInputSchema),
  cmd('inpatient.surgery.correct-material', inpatientSurgeryCorrectMaterialInputSchema),
  cmd('inpatient.surgery.complete', inpatientSurgeryCompleteInputSchema),
  cmd('inpatient.surgery.execute', inpatientSurgeryExecuteInputSchema),
  cmd('inpatient.surgery.convert-to-pci', inpatientSurgeryConvertToPciInputSchema),
  cmd('inpatient.surgery.finalize-standby', inpatientSurgeryFinalizeStandbyInputSchema),
  cmd('inpatient.investigation.issue', inpatientInvestigationIssueInputSchema),
  cmd('inpatient.investigation.send', inpatientInvestigationActionInputSchema),
  cmd('inpatient.investigation.cancel', inpatientInvestigationActionInputSchema),
  cmd('inpatient.investigation.retry', inpatientInvestigationActionInputSchema),
  cmd('inpatient.investigation.acknowledge', inpatientInvestigationAcknowledgeInputSchema),
  cmd('inpatient.transfer.request', inpatientTransferRequestInputSchema),
  cmd('inpatient.transfer.handover', inpatientTransferActionInputSchema),
  cmd('inpatient.transfer.receive', inpatientTransferReceiveInputSchema),
  cmd('inpatient.transfer.cancel', inpatientTransferActionInputSchema),
  cmd('scenario.advance-time', advanceVirtualTimeInputSchema),
])
const closureScopeSchema = z.union([
  z.object({ patientId: z.string().min(1), encounterId: z.string().min(1) }).strict(),
  z.object({ patientId: z.string().min(1), closureId: z.string().min(1) }).strict(),
])
const intentSchema = z.object({ version: z.literal(1), binding: bindingSchema, closureScope: closureScopeSchema.optional(),
  idempotencyKey: z.uuid(), command: commandSchema }).strict().refine(intent =>
  !('expectedEpoch' in intent.command.input) || intent.command.input.expectedEpoch === intent.binding.actor.epoch)
  .refine(({ command, closureScope }) => {
    if (!closureScope) return !command.operation.startsWith('longitudinal.')
    if (!('patientId' in command.input) || command.input.patientId !== closureScope.patientId) return false
    if ('closureId' in closureScope) return command.operation.startsWith('longitudinal.action.')
      && 'closureId' in command.input && command.input.closureId === closureScope.closureId
    return command.operation.startsWith('longitudinal.closure.')
      && (!('encounterId' in command.input) || command.input.encounterId === closureScope.encounterId)
  })
type InpatientWriteCommand = z.infer<typeof commandSchema>
// 身份未变化也可能已切走视图；发送前守卫不进入可恢复意图。
type InpatientWriteAttempt = InpatientWriteCommand & { isCurrent?: () => boolean; canSend?: () => boolean; idempotencyKey?: string; recoverOriginal?: true; discardUnreadMultiChargeDraft?: true; discardUnreadContinuationDraft?: true }
type InpatientWriteIntent = z.infer<typeof intentSchema>
const intentChangedEvent = 'clinmesh.inpatient-intent.changed'
const receiptRecoveries = new Map<symbol, string>()
const receiptRecoveryListeners = new Set<() => void>()
const publishReceiptRecoveries = () => { for (const listener of receiptRecoveryListeners) listener() }
const subscribeReceiptRecoveries = (listener: () => void) => {
  receiptRecoveryListeners.add(listener)
  return () => { receiptRecoveryListeners.delete(listener) }
}

export function useInpatientReceiptRecoveryPending(session?: SessionContext): boolean {
  const scope = session === undefined ? undefined : JSON.stringify(binding(session))
  return useSyncExternalStore(subscribeReceiptRecoveries, () => scope !== undefined && [...receiptRecoveries.values()].includes(scope), () => false)
}

/** 只表示实际 Command 请求的确定拒绝；回执读取失败仍须恢复原尝试。 */
export class InpatientCommandRejection extends ApiClientError {
  readonly commandRejected = true
  constructor(error: ApiClientError) { super(error.status, error.code, error.message, error.conflict, error.correlationId, { reason: error.reason, clinicalQuality: error.clinicalQuality }) }
}
class InpatientCommandNotSent extends ApiClientError {
  readonly commandNotSent = true
  constructor() { super(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The new inpatient command was not sent') }
}

export function isInpatientDraftSave(command: Pick<InpatientWriteCommand, 'operation'> | undefined): boolean {
  return command?.operation === 'inpatient.material-estimate.save' || command?.operation === 'inpatient.pci-selection.save'
}

function binding(session: SessionContext) { return bindingSchema.parse({ accountId: session.user.id, actor: session.actor }) }
function storageError() { return new ApiClientError(0, 'INPATIENT_INTENT_STORAGE_UNAVAILABLE', 'Inpatient intent storage unavailable') }

function intentKey(binding: z.infer<typeof bindingSchema>, closureScope?: z.infer<typeof closureScopeSchema>) {
  return inpatientIntentKey(binding) + (closureScope ? `:closure:${encodeURIComponent(JSON.stringify(closureScopeSchema.parse(closureScope)))}` : '')
}

export function hasPendingClosureAction(session: SessionContext, patientId: string, closureId: string) {
  const owner = binding(session)
  return load(intentKey(owner, { patientId, closureId }), owner).intent !== null
}

function load(key: string, expectedBinding: z.infer<typeof bindingSchema>) {
  try {
    const value = sessionStorage.getItem(key)
    if (value === null) return { key, intent: null, error: null }
    const raw: unknown = JSON.parse(value)
    if (typeof raw === 'object' && raw !== null && 'command' in raw && typeof raw.command === 'object' && raw.command !== null
      && 'operation' in raw.command && raw.command.operation === 'synthetic-case.authored-pack.prepare') {
      raw.command.operation = 'admin.authored-case-pack.prepare'
    }
    const intent = intentSchema.parse(raw)
    if (JSON.stringify(intent.binding) !== JSON.stringify(expectedBinding) || intentKey(intent.binding, intent.closureScope) !== key) throw storageError()
    return { key, intent, error: null }
  } catch { return { key, intent: null, error: storageError() } }
}

/** 保存当前受信会话的原始写意图，供住院及门诊财务恢复；查询结果继续由 TanStack Query 拥有。 */
export function useInpatientWriteIntent(session: SessionContext, onSuccess: (command: InpatientWriteCommand, response: unknown) => void | Promise<void>,
  closureScope?: z.infer<typeof closureScopeSchema>) {
  const expectedBinding = binding(session)
  const scope = JSON.stringify(expectedBinding)
  const key = intentKey(expectedBinding, closureScope)
  const currentScope = useRef(scope)
  currentScope.current = scope
  const mounted = useRef(true)
  const inFlight = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [stored, setStored] = useState(() => load(key, expectedBinding))
  useEffect(() => {
    const refresh = () => setStored(load(key, bindingSchema.parse(JSON.parse(scope))))
    const changed = (event: Event) => { if (event instanceof CustomEvent && event.detail === key) refresh() }
    refresh()
    window.addEventListener(intentChangedEvent, changed)
    return () => window.removeEventListener(intentChangedEvent, changed)
  }, [key, scope])
  const pending = stored.key === key ? stored.intent : null
  const storageFailure = stored.key === key ? stored.error : null
  const mutation = useMutation({ mutationFn: async (raw?: InpatientWriteAttempt) => {
    if (inFlight.current) throw new ApiClientError(409, 'INPATIENT_INTENT_PENDING', 'The original command is pending')
    inFlight.current = true
    const recovery = raw === undefined || raw.recoverOriginal ? Symbol() : undefined
    try {
      if (recovery !== undefined) { receiptRecoveries.set(recovery, scope); publishReceiptRecoveries() }
      const logoutRevision = inpatientLogoutRevision()
      const current = load(key, expectedBinding)
      if (current.error !== null) throw current.error
      if (raw !== undefined && current.intent !== null && (!raw.recoverOriginal || raw.idempotencyKey !== current.intent.idempotencyKey)) {
        setStored(current)
        throw new ApiClientError(409, 'INPATIENT_INTENT_PENDING', 'Resolve the existing inpatient intent')
      }
      const isCurrent = () => raw?.isCurrent?.() !== false
      if (!isCurrent()) throw new ApiClientError(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The inpatient context changed')
      let submitted: unknown = raw
      if (raw !== undefined) {
        const { isCurrent: _guard, canSend: _sendGuard, idempotencyKey: _key, recoverOriginal: _recover, discardUnreadMultiChargeDraft: _discard, discardUnreadContinuationDraft: _discardContinuation, ...command } = raw
        submitted = command
      }
      let intent: InpatientWriteIntent
      try {
        if (raw?.discardUnreadContinuationDraft && (!raw.recoverOriginal || current.intent === null)) throw storageError()
        if (raw?.recoverOriginal && (raw.idempotencyKey === undefined || current.intent !== null
          && JSON.stringify(commandSchema.parse(submitted)) !== JSON.stringify(current.intent.command))) throw storageError()
        intent = current.intent ?? intentSchema.parse({ version: 1, binding: expectedBinding, closureScope,
          idempotencyKey: raw?.idempotencyKey ?? newIdempotencyKey(), command: submitted })
      } catch { throw new ApiClientError(400, 'INVALID_INPUT', 'Invalid inpatient intent') }
      const assertCurrent = async () => {
        if (currentScope.current !== scope || !mounted.current || !isCurrent()
          || JSON.stringify(binding(await getSession())) !== scope || currentScope.current !== scope || !mounted.current || !isCurrent()) {
          throw new ApiClientError(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The inpatient context changed')
        }
      }
      await assertCurrent()
      const concurrent = load(key, expectedBinding)
      if (concurrent.error !== null) throw concurrent.error
      if (concurrent.intent !== null && concurrent.intent.idempotencyKey !== intent.idempotencyKey) {
        setStored(concurrent)
        throw new ApiClientError(409, 'INPATIENT_INTENT_PENDING', 'Resolve the existing inpatient intent')
      }
      try { sessionStorage.setItem(key, JSON.stringify(intent)) } catch { throw storageError() }
      window.dispatchEvent(new CustomEvent(intentChangedEvent, { detail: key }))
      const clear = () => {
        const latest = load(key, expectedBinding)
        if (latest.error !== null) throw latest.error
        if (latest.intent !== null && latest.intent.idempotencyKey !== intent.idempotencyKey) {
          setStored(latest)
          return
        }
        try { sessionStorage.removeItem(key) } catch { throw storageError() }
        window.dispatchEvent(new CustomEvent(intentChangedEvent, { detail: key }))
      }
      const sameLogin = () => logoutRevision === inpatientLogoutRevision()
      const stillOwnsIntent = () => {
        const latest = load(key, expectedBinding)
        if (latest.error !== null) throw latest.error
        return latest.intent?.idempotencyKey === intent.idempotencyKey
      }
      // 原视图卸载后仍须完成原范围清稿；存储失败时保留可恢复意图。
      const complete = (response: unknown, receiptProven = false) => {
        const command = intent.command
        const keepContinuation = sameLogin()
        const result = { command, response, scope, logoutRevision }
        if (!keepContinuation && !stillOwnsIntent()) return result
        const recovered = current.intent !== null || raw?.recoverOriginal === true
        const discardUnread = receiptProven && raw?.discardUnreadContinuationDraft === true
        const completeCtx = {
          command,
          idempotencyKey: intent.idempotencyKey,
          session,
          binding: intent.binding,
          response,
          recovered,
          receiptProven,
          discardUnreadContinuationDraft: discardUnread,
          discardUnreadMultiChargeDraft: raw?.recoverOriginal === true && raw.discardUnreadMultiChargeDraft === true,
          keepContinuation,
          issueOutcome: { response, discardUnread },
        }
        runWriteIntentCompleteSettlers('before-review', completeCtx)
        if (command.operation === 'inpatient.record.submit' || command.operation === 'inpatient.record.review'
          || command.operation === 'inpatient.record.archive' || command.operation === 'inpatient.drg.payer.review') {
          const parsed = z.object({ data: z.object({ admissionId: z.string() }) }).safeParse(response)
          if (!parsed.success || parsed.data.data.admissionId !== command.input.admissionId) {
            throw new ApiClientError(0, 'UNEXPECTED_RESPONSE', 'Original review admission changed')
          }
        }
        runWriteIntentCompleteSettlers('after-review', completeCtx)
        try {
          if (keepContinuation) completeInpatientReviewDraft(command, intent.binding, discardUnread)
          else completeInpatientReviewQueue(command, intent.binding, discardUnread, false)
        } catch (error) {
          if (error instanceof InpatientReviewStorageUnreadable) {
            throw new OriginalContinuationUnreadable(intent.idempotencyKey)
          }
          throw error
        }
        clear()
        return result
      }
      const operation = intent.command.operation === 'scenario.advance-time' ? undefined : getHisOperation(intent.command.operation)
      let sent = false
      try {
        if ((current.intent !== null || raw?.recoverOriginal) && operation !== undefined) {
          const query = new URLSearchParams({ operationId: operation.id, idempotencyKey: intent.idempotencyKey })
          try {
            const receipt = await apiGet(`/api/his/v1/command-receipts?${query}`, commandReceiptLookupSchema)
            const matches = receipt.operationId === operation.id && receipt.idempotencyKey === intent.idempotencyKey
            if (!matches && intent.command.operation === 'registration.synthetic-case.start') throw new ApiClientError(0, 'UNEXPECTED_RESPONSE', 'Original command receipt changed')
            if (!matches || receipt.status !== 'completed') {
              throw new ApiClientError(409, 'INPATIENT_INTENT_PENDING', 'The original command is pending')
            }
            if (!isCurrent()) throw new ApiClientError(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The inpatient context changed')
            const response = operation.output.parse(receipt.response)
            await assertCurrent()
            return complete(response, true)
          } catch (error) {
            if (!(error instanceof ApiClientError) || error.code !== 'COMMAND_RECEIPT_NOT_FOUND' || error.status !== 404) throw error
          }
          if (raw?.discardUnreadMultiChargeDraft || raw?.discardUnreadContinuationDraft) {
            throw new ApiClientError(409, 'INPATIENT_INTENT_PENDING', 'A completed original receipt is required before discarding its private draft')
          }
          await assertCurrent()
          // 全局恢复入口没有动作窗口守卫；缺失回执后仍须读取原住院的最新可写状态。
          if (intent.command.operation === 'inpatient.investigation.acknowledge'
            || intent.command.operation === 'inpatient.execution.administer'
            || intent.command.operation === 'inpatient.execution.complete'
            || intent.command.operation === 'inpatient.execution.request-prn') {
            const admissionId = intent.command.input.admissionId
            const detail = await apiGet(`/api/his/v1/inpatient/admissions/${encodeURIComponent(admissionId)}`,
              inpatientDetailSchema.refine(value => value.admission.id === admissionId))
            await assertCurrent()
            if (detail.admission.recordStatus === 'archived'
              || intent.command.operation !== 'inpatient.investigation.acknowledge' && detail.admission.status !== 'admitted') {
              throw new ApiClientError(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The original inpatient command cannot be resent')
            }
          }
        }
        if (currentScope.current !== scope || !mounted.current || !isCurrent()) {
          if (current.intent === null) clear()
          throw new ApiClientError(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The inpatient context changed')
        }
        if (raw?.canSend?.() === false) {
          if (current.intent === null && !raw.recoverOriginal) { clear(); throw new InpatientCommandNotSent() }
          throw new ApiClientError(409, 'INPATIENT_INTENT_CONTEXT_CHANGED', 'The original inpatient command cannot be resent')
        }
        let response: unknown
        sent = true
        if (intent.command.operation === 'scenario.advance-time') {
          response = await apiMutation(`/api/sim/v1/scenario-runs/${intent.binding.actor.scenarioRunId}/actions/advance-time`,
            advanceVirtualTimeResponseSchema, { input: intent.command.input }, { idempotencyKey: intent.idempotencyKey })
        } else {
          const definition = getHisOperation(intent.command.operation)
          const input = intent.command.input
          let path = 'admissionId' in input ? definition.http.path.replace(':admissionId', encodeURIComponent(input.admissionId)) : 'kind' in input && 'id' in input ? definition.http.path.replace(':kind', input.kind).replace(':id', encodeURIComponent(input.id)) : definition.http.path
          if ('prescriptionId' in input) path = path.replace(':prescriptionId', encodeURIComponent(input.prescriptionId))
          if ('caseId' in input) path = path.replace(':caseId', encodeURIComponent(input.caseId))
          if ('closureId' in input) path = path.replace(':closureId', encodeURIComponent(input.closureId))
          if ('previewId' in input) path = path.replace(':previewId', encodeURIComponent(input.previewId))
          if ('refundId' in input) path = path.replace(':refundId', encodeURIComponent(input.refundId))
          if ('paymentId' in input) path = path.replace(':paymentId', encodeURIComponent(input.paymentId))
          if ('adjustmentId' in input) path = path.replace(':adjustmentId', encodeURIComponent(input.adjustmentId))
          if ('reservationId' in input) path = path.replace(':reservationId', encodeURIComponent(input.reservationId))
          response = await apiMutation(path, definition.output, definition.http.encodeBody!(input), {
            idempotencyKey: intent.idempotencyKey,
            ...(definition.http.method === 'GET' || definition.http.method === 'POST' ? {} : { method: definition.http.method }),
          })
        }
        return complete(response)
      } catch (error) {
        if (sent && error instanceof ApiClientError && [400, 403, 404, 409, 422].includes(error.status)
          && !['UNEXPECTED_RESPONSE', 'IDEMPOTENCY_KEY_REUSED', 'INPATIENT_INTENT_PENDING', 'INPATIENT_INTENT_CONTEXT_CHANGED'].includes(error.code)) {
          if (!sameLogin() && !stillOwnsIntent()) throw new InpatientCommandRejection(error)
          runWriteIntentRejectSettlers({
            command: intent.command,
            idempotencyKey: intent.idempotencyKey,
            session,
            error,
            recovered: current.intent !== null || raw?.recoverOriginal === true,
            issueFailure: {
              failure: {
                status: error.status,
                code: error.code,
                ...(error.reason === undefined ? {} : { reason: error.reason }),
                ...(error.clinicalQuality === undefined ? {} : { clinicalQuality: error.clinicalQuality }),
                ...(intent.command.operation === 'inpatient.order.issue'
                  && (error.code === 'CATALOG_CONFLICT' || error.clinicalQuality !== undefined)
                  ? { message: error.message }
                  : {}),
              },
            },
          })
          clear()
          throw new InpatientCommandRejection(error)
        }
        throw error
      }
    } finally {
      inFlight.current = false
      if (recovery !== undefined) { receiptRecoveries.delete(recovery); publishReceiptRecoveries() }
    }
  }, onMutate: raw => raw ?? load(key, expectedBinding).intent?.command,
  onSuccess: result => { if (mounted.current && result.scope === currentScope.current && result.logoutRevision === inpatientLogoutRevision()) return onSuccess(result.command, result.response) } })
  return { pending, storageFailure, mutation, blocked: pending !== null || storageFailure !== null || mutation.isPending }
}
