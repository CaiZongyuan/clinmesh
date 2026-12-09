import type {
  ExaminationRequest,
  ImagingRequest,
  LaboratoryRequest,
  PathologyRequest,
} from '@clinmesh/contracts/his'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  acknowledgeExaminationReport,
  acknowledgeImagingReport,
  acknowledgeLaboratoryReport,
  acknowledgePathologyReport,
  ApiClientError,
  newIdempotencyKey,
} from '../../shell/api-client.ts'
import type { OutpatientInvestigationActionContext } from './outpatient-investigation-action-store.ts'

export type AutoAcknowledgeOutpatientReportTarget =
  | { readonly kind: 'laboratory'; readonly request: LaboratoryRequest | undefined }
  | { readonly kind: 'examination'; readonly request: ExaminationRequest | undefined }
  | { readonly kind: 'imaging'; readonly request: ImagingRequest | undefined }
  | { readonly kind: 'pathology'; readonly request: PathologyRequest | undefined }

export type AutoAcknowledgeOutpatientReportParams = AutoAcknowledgeOutpatientReportTarget & {
  readonly active: boolean
  readonly context: OutpatientInvestigationActionContext | undefined
  readonly readOnly: boolean
}

export interface AutoAcknowledgeOutpatientReportState {
  readonly error: Error | null
  readonly pending: boolean
  readonly retry: () => void
}

const inFlightReportKeys = new Set<string>()

/**
 * 门诊医生切换至检验/检查/影像/病理页签并实际展示当前待阅报告时，
 * 自动调用真实的 `acknowledge` 命令记录已阅事实，无需医生手动逐份点击「确认已阅」。
 */
export function useAutoAcknowledgeOutpatientReport(
  params: AutoAcknowledgeOutpatientReportParams,
): AutoAcknowledgeOutpatientReportState {
  const { active, context, kind, readOnly, request } = params
  const report = request?.report
  const eligible = active
    && !readOnly
    && context !== undefined
    && request !== undefined
    && request.status === 'reported'
    && report !== undefined

  const reportKey = eligible
    ? [
        context.session.actor.workspaceId,
        context.session.actor.epoch,
        context.session.actor.practitionerRoleId ?? '',
        context.caseId,
        kind,
        request.id,
        String(request.version),
        report.diagnosticReportId,
        report.diagnosticReportVersion,
      ].join(':')
    : null

  const attemptedKeysRef = useRef<Set<string>>(new Set())
  const latestParamsRef = useRef(params)
  latestParamsRef.current = params
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ readonly error: Error; readonly key: string } | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)

  const retry = useCallback(() => {
    if (reportKey === null) return
    attemptedKeysRef.current.delete(reportKey)
    setFailure(prev => (prev?.key === reportKey ? null : prev))
    setRetryNonce(nonce => nonce + 1)
  }, [reportKey])

  useEffect(() => {
    if (reportKey === null) return
    if (inFlightReportKeys.has(reportKey) || attemptedKeysRef.current.has(reportKey)) return

    const snapshot = latestParamsRef.current
    const actionContext = snapshot.context
    if (actionContext === undefined || snapshot.request === undefined || snapshot.request.report === undefined) {
      return
    }

    inFlightReportKeys.add(reportKey)
    attemptedKeysRef.current.add(reportKey)
    setPendingKey(reportKey)
    setFailure(prev => (prev?.key === reportKey ? null : prev))

    const run = async () => {
      const idempotencyKey = newIdempotencyKey()
      if (snapshot.kind === 'laboratory') {
        const lab = snapshot.request
        if (lab?.report === undefined) return
        await acknowledgeLaboratoryReport({
          diagnosticReportId: lab.report.diagnosticReportId,
          diagnosticReportVersion: lab.report.diagnosticReportVersion,
          requestId: lab.id,
          requestVersion: lab.version,
        }, idempotencyKey)
      } else if (snapshot.kind === 'examination') {
        const exam = snapshot.request
        if (exam?.report === undefined) return
        await acknowledgeExaminationReport(exam, exam.report, idempotencyKey)
      } else if (snapshot.kind === 'imaging') {
        const imaging = snapshot.request
        if (imaging?.report === undefined) return
        await acknowledgeImagingReport(imaging, imaging.report, idempotencyKey)
      } else {
        const pathology = snapshot.request
        if (pathology?.report === undefined) return
        await acknowledgePathologyReport(pathology, pathology.report, idempotencyKey)
      }
      await actionContext.onChanged()
    }

    void run()
      .catch((error: unknown) => {
        // 并发冲突或已在别处已阅时主动同步最新状态，同时向当前视图报告真实错误以允许显式重试。
        if (error instanceof ApiClientError && error.status === 409 && error.code === 'WORKFLOW_CONFLICT') {
          void actionContext.onChanged()
        }
        if (mountedRef.current) {
          setFailure({ error: error instanceof Error ? error : new Error(String(error)), key: reportKey })
        }
      })
      .finally(() => {
        inFlightReportKeys.delete(reportKey)
        if (mountedRef.current) {
          setPendingKey(prev => (prev === reportKey ? null : prev))
        }
      })
  }, [reportKey, retryNonce])

  return {
    error: failure !== null && failure.key === reportKey ? failure.error : null,
    pending: pendingKey !== null && pendingKey === reportKey,
    retry,
  }
}
