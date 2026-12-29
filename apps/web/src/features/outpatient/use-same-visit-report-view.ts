import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { sameVisitReportViewResponseSchema, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import { useCallback, useRef, useState } from 'react'
import { z } from 'zod'
import { ApiClientError, apiGet, apiMutation, newIdempotencyKey } from '../../shell/api-client.ts'
import { reportRecordId, reportStatus, type ReportRecord } from '../../shell/outpatient-report-records.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { OutpatientInvestigationActionContext } from '../diagnostics/index.ts'

export function reportViewIdentity(record: ReportRecord): string {
  const report = record.request.report!
  return JSON.stringify([reportRecordId(record), report.diagnosticReportId, report.diagnosticReportVersion])
}

const SAME_VISIT_VIEW_OPERATION_ID = 'same-visit-report.view'
const sameVisitViewIntentSchema = z.object({
  identity: z.string().min(1),
  reportId: z.string().min(1),
  version: z.string().min(1),
  key: z.string().min(8),
}).strict()

export type SameVisitViewIntent = z.infer<typeof sameVisitViewIntentSchema>

export function sameVisitReportViewStorageKey(context: OutpatientInvestigationActionContext): string {
  const { session, caseId, patientId, encounterId } = context
  const scope = { accountId: session.user.id, actor: session.actor, caseId, patientId, encounterId }
  return `same-visit-view-intent:clinmesh.outpatient-report-reader:v1:${encodeURIComponent(JSON.stringify(scope))}`
}

export function readSameVisitViewIntent(storageKey: string): SameVisitViewIntent | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = sameVisitViewIntentSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function writeSameVisitViewIntent(storageKey: string, intent: SameVisitViewIntent | null): void {
  try {
    if (intent === null) window.sessionStorage.removeItem(storageKey)
    else window.sessionStorage.setItem(storageKey, JSON.stringify(intent))
  } catch {
    // 遵循私稿存储异常不阻断主流程原则
  }
}

function isDefiniteViewRejection(error: unknown): boolean {
  return error instanceof ApiClientError
    && error.status >= 400
    && error.status < 500
    && !['UNEXPECTED_RESPONSE', 'IDEMPOTENCY_KEY_REUSED'].includes(error.code)
}

export function useSameVisitReportView({
  context,
  detail,
  locale,
  readOnly,
}: {
  readonly context: OutpatientInvestigationActionContext
  readonly detail: DoctorCaseDetail
  readonly locale: WorkspaceLocale
  readonly readOnly: boolean
}) {
  const zh = locale === 'zh-CN'
  const intentStorageKey = sameVisitReportViewStorageKey(context)
  const [failedIdentities, setFailedIdentities] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingIntent, setPendingIntent] = useState<SameVisitViewIntent | null>(() => readSameVisitViewIntent(intentStorageKey))
  const [recovering, setRecovering] = useState(false)
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null)
  const attempted = useRef<Set<string>>(new Set())

  const clearPendingIntent = useCallback(() => {
    writeSameVisitViewIntent(intentStorageKey, null)
    setPendingIntent(null)
  }, [intentStorageKey])

  const sendView = useCallback((intent: SameVisitViewIntent) => (
    apiMutation(
      `/api/his/v1/encounters/${encodeURIComponent(context.encounterId)}/reports/actions/view`,
      sameVisitReportViewResponseSchema,
      { input: { reportId: intent.reportId, version: intent.version } },
      { idempotencyKey: intent.key },
    )
  ), [context.encounterId])

  const recoverOriginalView = useCallback(async () => {
    const intent = pendingIntent ?? readSameVisitViewIntent(intentStorageKey)
    if (!intent || recovering) return
    setRecovering(true)
    setRecoveryNotice(null)
    try {
      let receipt
      try {
        receipt = await apiGet(
          `/api/his/v1/command-receipts?${new URLSearchParams({ operationId: SAME_VISIT_VIEW_OPERATION_ID, idempotencyKey: intent.key })}`,
          commandReceiptLookupSchema,
        )
      } catch (error) {
        if (!(error instanceof ApiClientError && error.status === 404 && error.code === 'COMMAND_RECEIPT_NOT_FOUND')) {
          setRecoveryNotice(zh ? '原查看回执查询失败，请稍后重试恢复。' : 'Failed to look up the original view receipt. Try again.')
          return
        }
      }
      if (receipt) {
        if (receipt.operationId !== SAME_VISIT_VIEW_OPERATION_ID || receipt.idempotencyKey !== intent.key || receipt.status !== 'completed') {
          setRecoveryNotice(zh ? '原查看记录仍在处理中，请稍后重试恢复。' : 'Original view record is still pending. Try again shortly.')
          return
        }
        const proof = sameVisitReportViewResponseSchema.parse(receipt.response)
        if (proof.data.reportId !== intent.reportId || proof.data.version !== intent.version) {
          setRecoveryNotice(zh ? '原查看回执与目标报告不一致，已停止写入。' : 'Original view receipt mismatch; write stopped.')
          return
        }
      } else {
        if (readOnly) {
          setRecoveryNotice(zh ? '当前就诊只读，未查到原回执。' : 'Encounter is read-only and original receipt was not found.')
          return
        }
        try {
          await sendView(intent)
        } catch (error) {
          if (isDefiniteViewRejection(error)) {
            clearPendingIntent()
            setFailedIdentities(prev => new Set(prev).add(intent.identity))
            await context.onChanged()
            return
          }
          setRecoveryNotice(zh ? '原查看记录结果仍待查明，请重新恢复。' : 'Original view result is still unknown. Please recover again.')
          return
        }
      }
      clearPendingIntent()
      attempted.current.delete(intent.identity)
      setFailedIdentities((prev) => {
        if (!prev.has(intent.identity)) return prev
        const next = new Set(prev)
        next.delete(intent.identity)
        return next
      })
      await context.onChanged()
    } catch {
      setRecoveryNotice(zh ? '原查看回执校验失败，请重试恢复。' : 'Original view receipt verification failed. Try again.')
    } finally {
      setRecovering(false)
    }
  }, [clearPendingIntent, context, intentStorageKey, pendingIntent, readOnly, recovering, sendView, zh])

  const resetAttempt = useCallback((identityValue?: string) => {
    if (identityValue === undefined) {
      attempted.current.clear()
      setFailedIdentities(new Set())
      return
    }
    attempted.current.delete(identityValue)
    setFailedIdentities((prev) => {
      if (!prev.has(identityValue)) return prev
      const next = new Set(prev)
      next.delete(identityValue)
      return next
    })
  }, [])

  const recordReady = useCallback((record: ReportRecord, ready: boolean) => {
    const report = record.request.report
    if (!ready || readOnly || report === undefined || record.request.status !== 'reported'
      || reportStatus(record, detail) !== '待查看' || pendingIntent !== null || recovering) return
    const id = reportViewIdentity(record)
    if (attempted.current.has(id)) return
    const existing = readSameVisitViewIntent(intentStorageKey)
    if (existing !== null) {
      setPendingIntent(existing)
      return
    }
    attempted.current.add(id)
    const intent: SameVisitViewIntent = {
      identity: id,
      reportId: report.diagnosticReportId,
      version: report.diagnosticReportVersion,
      key: newIdempotencyKey(),
    }
    writeSameVisitViewIntent(intentStorageKey, intent)
    void sendView(intent)
      .then(() => {
        clearPendingIntent()
        void context.onChanged()
      })
      .catch((error: unknown) => {
        if (isDefiniteViewRejection(error)) {
          clearPendingIntent()
          setFailedIdentities(prev => new Set(prev).add(id))
          return
        }
        setPendingIntent(intent)
        setRecoveryNotice(zh ? '查看记录响应丢失，已停止后续写入，请凭原回执恢复。' : 'View response was lost. Subsequent writes are paused; recover using the original receipt.')
      })
  }, [clearPendingIntent, context, detail, intentStorageKey, pendingIntent, readOnly, recovering, sendView, zh])

  return {
    failedIdentities,
    intentStorageKey,
    pendingIntent,
    recordReady,
    recoverOriginalView,
    recovering,
    recoveryNotice,
    resetAttempt,
  }
}
