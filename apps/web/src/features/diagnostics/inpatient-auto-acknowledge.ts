import type { SessionContext } from '@clinmesh/contracts/his'
import { getHisOperation } from '@clinmesh/contracts/his-operations-runtime'
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import {
  inpatientInvestigationResponseSchema,
  type inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { z } from 'zod'
import { ApiClientError, apiMutation, newIdempotencyKey } from '../../shell/api-client.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

type InpatientInvestigationsFacts = z.infer<typeof inpatientInvestigationsSchema>

export interface InpatientAutoAcknowledgeFailure {
  readonly error: Error
  readonly requestId: string
  readonly title: string
}

export interface AutoAcknowledgeInpatientReportsParams {
  readonly active: boolean
  readonly admission: InpatientAdmission
  readonly data: InpatientInvestigationsFacts | undefined
  readonly loading: boolean
  readonly locale: WorkspaceLocale
  readonly onAcknowledged: (requestId: string) => void
  readonly refresh: () => Promise<unknown>
  readonly session: SessionContext
}

export interface AutoAcknowledgeInpatientReportsState {
  readonly failures: readonly InpatientAutoAcknowledgeFailure[]
  readonly pending: boolean
  readonly retry: () => void
}

interface PendingInpatientReportItem {
  readonly input: {
    readonly admissionId: string
    readonly diagnosticReportId: string
    readonly diagnosticReportVersion: string
    readonly expectedRequestVersion: number
    readonly requestId: string
    readonly serviceRequestVersion: string
    readonly taskVersion: string
  }
  readonly key: string
  readonly requestId: string
  readonly title: string
}

const inFlightAdmissionScopes = new Set<string>()

function collectUnreadItems(
  admissionId: string,
  session: SessionContext,
  data: InpatientInvestigationsFacts,
  locale: WorkspaceLocale,
): PendingInpatientReportItem[] {
  const scopePrefix = [
    session.actor.workspaceId,
    session.actor.epoch,
    session.actor.practitionerRoleId ?? '',
    admissionId,
  ].join(':')
  const items: PendingInpatientReportItem[] = []

  for (const request of data.laboratoryRequests) {
    if (request.status !== 'reported' || request.report === undefined || request.taskId === undefined || request.taskVersion === undefined) {
      continue
    }
    const title = (locale === 'zh-CN'
      ? request.laboratoryService?.nameZh
      : request.laboratoryService?.nameEn ?? request.laboratoryService?.nameZh)
      ?? request.referenceConcept?.display
      ?? request.catalogItemId
    items.push({
      input: {
        admissionId,
        diagnosticReportId: request.report.diagnosticReportId,
        diagnosticReportVersion: request.report.diagnosticReportVersion,
        expectedRequestVersion: request.version,
        requestId: request.id,
        serviceRequestVersion: request.serviceRequestVersion,
        taskVersion: request.taskVersion,
      },
      key: `${scopePrefix}:laboratory:${request.id}:${request.version}:${request.report.diagnosticReportId}:${request.report.diagnosticReportVersion}`,
      requestId: request.id,
      title,
    })
  }

  for (const request of data.examinationRequests) {
    if (request.status !== 'reported' || request.report === undefined || request.taskId === undefined || request.taskVersion === undefined) {
      continue
    }
    items.push({
      input: {
        admissionId,
        diagnosticReportId: request.report.diagnosticReportId,
        diagnosticReportVersion: request.report.diagnosticReportVersion,
        expectedRequestVersion: request.version,
        requestId: request.id,
        serviceRequestVersion: request.serviceRequestVersion,
        taskVersion: request.taskVersion,
      },
      key: `${scopePrefix}:examination:${request.id}:${request.version}:${request.report.diagnosticReportId}:${request.report.diagnosticReportVersion}`,
      requestId: request.id,
      title: request.service.name,
    })
  }

  for (const request of data.imagingRequests) {
    if (request.status !== 'reported' || request.report === undefined || request.taskId === undefined || request.taskVersion === undefined) {
      continue
    }
    items.push({
      input: {
        admissionId,
        diagnosticReportId: request.report.diagnosticReportId,
        diagnosticReportVersion: request.report.diagnosticReportVersion,
        expectedRequestVersion: request.version,
        requestId: request.id,
        serviceRequestVersion: request.serviceRequestVersion,
        taskVersion: request.taskVersion,
      },
      key: `${scopePrefix}:imaging:${request.id}:${request.version}:${request.report.diagnosticReportId}:${request.report.diagnosticReportVersion}`,
      requestId: request.id,
      title: request.service.name,
    })
  }

  return items
}

/**
 * 住院医生切入「检查检验」阶段并看到待阅报告内容时，
 * 顺序调用真实的 `inpatient.investigation.acknowledge` 命令自动完成已阅确认。
 */
export function useAutoAcknowledgeInpatientReports(
  params: AutoAcknowledgeInpatientReportsParams,
): AutoAcknowledgeInpatientReportsState {
  const { active, admission, data, loading, locale, onAcknowledged, refresh, session } = params
  const eligible = active
    && session.actor.roleCode === 'inpatient-doctor'
    && admission.recordStatus !== 'archived'
    && !loading
    && data !== undefined

  const unreadItems = useMemo(
    () => (eligible ? collectUnreadItems(admission.id, session, data, locale) : []),
    [admission.id, data, eligible, locale, session],
  )
  const batchSignature = unreadItems.map(item => item.key).join('|')
  const admissionScope = `${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId ?? ''}:${admission.id}`

  const attemptedKeysRef = useRef<Set<string>>(new Set())
  const latestItemsRef = useRef(unreadItems)
  latestItemsRef.current = unreadItems
  const latestCallbacksRef = useRef({ onAcknowledged, refresh })
  latestCallbacksRef.current = { onAcknowledged, refresh }
  const activeScopeRef = useRef(admissionScope)
  activeScopeRef.current = admissionScope
  const activeRef = useRef(active)
  activeRef.current = active
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [pending, setPending] = useState(false)
  const [failures, setFailures] = useState<readonly InpatientAutoAcknowledgeFailure[]>([])
  const [retryNonce, setRetryNonce] = useState(0)
  const [completionNonce, setCompletionNonce] = useState(0)

  // 切换住院记录时清空失败提示
  useEffect(() => {
    setFailures([])
  }, [admissionScope])

  const retry = useCallback(() => {
    for (const item of latestItemsRef.current) {
      attemptedKeysRef.current.delete(item.key)
    }
    setFailures([])
    setRetryNonce(nonce => nonce + 1)
  }, [])

  useEffect(() => {
    if (!eligible || batchSignature === '') return
    if (inFlightAdmissionScopes.has(admissionScope)) return

    const toProcess = latestItemsRef.current.filter(item => !attemptedKeysRef.current.has(item.key))
    if (toProcess.length === 0) return

    const runScope = admissionScope
    inFlightAdmissionScopes.add(runScope)
    setPending(true)

    const definition = getHisOperation('inpatient.investigation.acknowledge')
    const path = definition.http.path.replace(':admissionId', encodeURIComponent(admission.id))

    const run = async () => {
      let shouldRefresh = false
      const nextFailures: InpatientAutoAcknowledgeFailure[] = []

      for (const item of toProcess) {
        if (!mountedRef.current || activeScopeRef.current !== runScope || !activeRef.current) break
        attemptedKeysRef.current.add(item.key)
        try {
          await apiMutation(
            path,
            inpatientInvestigationResponseSchema,
            definition.http.encodeBody!(item.input),
            { idempotencyKey: newIdempotencyKey() },
          )
          shouldRefresh = true
          if (mountedRef.current && activeScopeRef.current === runScope) {
            latestCallbacksRef.current.onAcknowledged(item.requestId)
          }
        } catch (error) {
          if (error instanceof ApiClientError && error.status === 409 && error.code === 'WORKFLOW_CONFLICT') {
            shouldRefresh = true
          }
          nextFailures.push({
            error: error instanceof Error ? error : new Error(String(error)),
            requestId: item.requestId,
            title: item.title,
          })
        }
      }

      if (shouldRefresh) {
        await latestCallbacksRef.current.refresh()
      }
      if (mountedRef.current && activeScopeRef.current === runScope) {
        setFailures(nextFailures)
      }
    }

    void run().finally(() => {
      inFlightAdmissionScopes.delete(runScope)
      if (mountedRef.current) {
        setPending(false)
        if (
          activeScopeRef.current === runScope
          && activeRef.current
          && latestItemsRef.current.some(item => !attemptedKeysRef.current.has(item.key))
        ) {
          setCompletionNonce(nonce => nonce + 1)
        }
      }
    })
  }, [admission.id, admissionScope, batchSignature, completionNonce, eligible, retryNonce])

  const activeFailures = useMemo(() => {
    if (unreadItems.length === 0) return []
    const unreadIds = new Set(unreadItems.map(item => item.requestId))
    return failures.filter(item => unreadIds.has(item.requestId))
  }, [failures, unreadItems])

  return {
    failures: activeFailures,
    pending,
    retry,
  }
}
