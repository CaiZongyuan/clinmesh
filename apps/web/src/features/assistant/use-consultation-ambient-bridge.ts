import type {
  AgentSessionDetail,
  AgentSessionSummary,
} from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { useEffect, useRef } from 'react'
import {
  doctorCaseDetailQueryKey,
  resolveConsultationAmbientEnabled,
  useCachedQueryData,
  useCaseAmbientState,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import {
  createAgentSession,
  triggerAmbientConsultationEvent,
} from './agent-sessions-api.ts'

const AMBIENT_DEBOUNCE_MS = 400

export interface UseConsultationAmbientBridgeOptions {
  readonly session: SessionContext
  readonly activeCaseId: string | null
  readonly activeDetail: AgentSessionDetail | null
  readonly selectedSessionId: string | null
  readonly sessions: readonly AgentSessionSummary[]
  readonly sessionsLoaded: boolean
  readonly onSessionReady: (detail: AgentSessionDetail) => void
  readonly onAmbientNotice?: ((message: string) => void) | undefined
}

/**
 * Connects outpatient live consultation patient replies (read directly from TanStack Query's
 * `doctor-case` cache) to the right-side `pi-durable` clinician assistant via debounced,
 * watermark-deduplicated `POST /ambient-events`.
 */
export function useConsultationAmbientBridge({
  session,
  activeCaseId,
  activeDetail,
  selectedSessionId,
  sessions,
  sessionsLoaded,
  onSessionReady,
  onAmbientNotice,
}: UseConsultationAmbientBridgeOptions): {
  ambientEnabled: boolean
  ambientActive: boolean
} {
  const ambientOverride = useConsultationAmbientStore(state => state.ambientOverride)
  const ambientEnabled = resolveConsultationAmbientEnabled(ambientOverride, session.previewMode)
  const setActiveSessionForCase = useConsultationAmbientStore(state => state.setActiveSessionForCase)
  const setCaseLocalSyncing = useConsultationAmbientStore(state => state.setCaseLocalSyncing)

  // Read live outpatient case state directly from TanStack Query cache (prefix matches optional reportId segment).
  const caseDetail = useCachedQueryData<DoctorCaseDetail>(
    activeCaseId !== null ? doctorCaseDetailQueryKey(session.actor, activeCaseId) : null,
    { prefix: true },
  )
  const latestPatientTurn = caseDetail?.consultation?.turns.findLast(
    turn => turn.speaker === 'patient' && turn.kind === 'text',
  )
  const latestPatientTurnSequence = latestPatientTurn?.sequence ?? 0
  const isInProgress = Boolean(
    caseDetail !== undefined
    && caseDetail.consultation !== undefined
    && caseDetail.encounter.status === 'in-progress'
    && caseDetail.status !== 'awaiting-doctor',
  )

  const baselineSeqByCaseRef = useRef<Map<string, number>>(new Map())
  const dispatchedSeqByCaseRef = useRef<Map<string, number>>(new Map())
  const inFlightCaseRef = useRef<Set<string>>(new Set())
  const onSessionReadyRef = useRef(onSessionReady)
  onSessionReadyRef.current = onSessionReady
  const onAmbientNoticeRef = useRef(onAmbientNotice)
  onAmbientNoticeRef.current = onAmbientNotice

  // Bind the active UI pointer (`caseId -> sessionId`) so outpatient views read TanStack Query directly.
  useEffect(() => {
    if (activeCaseId === null || selectedSessionId === null) return
    if (activeDetail === null || activeDetail.session.sessionId !== selectedSessionId) return
    if (activeDetail.session.scope.caseId !== null && activeDetail.session.scope.caseId !== activeCaseId) return
    setActiveSessionForCase(activeCaseId, selectedSessionId)
  }, [activeCaseId, activeDetail, selectedSessionId, setActiveSessionForCase])

  // Track initial turn watermark per case so opening an existing case doesn't fire unsolicited LLM calls.
  useEffect(() => {
    if (caseDetail === undefined || caseDetail.consultation === undefined) return
    if (!baselineSeqByCaseRef.current.has(caseDetail.caseId)) {
      baselineSeqByCaseRef.current.set(caseDetail.caseId, latestPatientTurnSequence)
    }
  }, [caseDetail, latestPatientTurnSequence])

  useEffect(() => {
    if (!ambientEnabled) return
    if (session.actor.roleCode !== 'outpatient-doctor') return
    if (caseDetail === undefined || !isInProgress) return
    if (latestPatientTurnSequence <= 0) return
    if (!sessionsLoaded) return

    const matchingDetail = activeDetail !== null && activeDetail.session.scope.caseId === caseDetail.caseId
      ? activeDetail
      : null
    const baselineSeq = baselineSeqByCaseRef.current.get(caseDetail.caseId) ?? latestPatientTurnSequence
    const serverProcessedSeq = matchingDetail?.ambientState?.lastProcessedTurnSequence ?? 0
    const serverPendingSeq = matchingDetail?.ambientState?.pendingTurnSequence ?? 0
    const localDispatchedSeq = dispatchedSeqByCaseRef.current.get(caseDetail.caseId) ?? 0
    const watermark = Math.max(baselineSeq, serverProcessedSeq, serverPendingSeq, localDispatchedSeq)

    if (latestPatientTurnSequence <= watermark) return
    if (inFlightCaseRef.current.has(caseDetail.caseId)) return

    const targetCaseId = caseDetail.caseId
    const targetEncounterId = caseDetail.encounter.id
    const targetPatientId = caseDetail.patient.id
    const targetPatientName = caseDetail.patient.name
    const targetSeq = latestPatientTurnSequence

    const timer = window.setTimeout(() => {
      if (inFlightCaseRef.current.has(targetCaseId)) return
      inFlightCaseRef.current.add(targetCaseId)
      dispatchedSeqByCaseRef.current.set(targetCaseId, targetSeq)
      setCaseLocalSyncing(targetCaseId, true)

      void (async () => {
        try {
          const matchingSelected = (
            selectedSessionId !== null
            && activeDetail !== null
            && activeDetail.session.sessionId === selectedSessionId
            && activeDetail.session.scope.encounterId === targetEncounterId
          )
            ? selectedSessionId
            : null
          const matchingFromList = sessions.find(
            item => item.scope.encounterId === targetEncounterId,
          )?.sessionId ?? null
          let targetSessionId = matchingSelected ?? matchingFromList
          if (targetSessionId === null) {
            const created = await createAgentSession({
              title: `${targetPatientName} · 门诊伴随记录`,
              encounterId: targetEncounterId,
              caseId: targetCaseId,
              patientId: targetPatientId,
              patientName: targetPatientName,
              presentationEnabled: false,
            })
            targetSessionId = created.session.sessionId
            setActiveSessionForCase(targetCaseId, targetSessionId)
            onSessionReadyRef.current(created)
          }

          const storeSnapshot = useConsultationAmbientStore.getState()
          const humanEditedFields = storeSnapshot.humanEditedFieldsByCaseId[targetCaseId] ?? []
          const unsavedFieldPreviews = storeSnapshot.unsavedPreviewsByCaseId[targetCaseId]

          const response = await triggerAmbientConsultationEvent(targetSessionId, {
            caseId: targetCaseId,
            encounterId: targetEncounterId,
            latestTurnSequence: targetSeq,
            ...(humanEditedFields.length > 0 ? { humanEditedFields } : {}),
            ...(unsavedFieldPreviews !== undefined && Object.keys(unsavedFieldPreviews).length > 0
              ? { unsavedFieldPreviews }
              : {}),
          })

          setActiveSessionForCase(targetCaseId, response.detail.session.sessionId)
          onSessionReadyRef.current(response.detail)
        } catch {
          // Quiet failure per ClinMesh calm feedback rule: roll back local watermark so next turn can retry cleanly.
          dispatchedSeqByCaseRef.current.set(targetCaseId, Math.max(0, targetSeq - 1))
          onAmbientNoticeRef.current?.('自动病历同步暂停（请检查模型配置或稍后重试）')
        } finally {
          setCaseLocalSyncing(targetCaseId, false)
          inFlightCaseRef.current.delete(targetCaseId)
        }
      })()
    }, AMBIENT_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
    }
  }, [
    activeDetail,
    ambientEnabled,
    caseDetail,
    isInProgress,
    latestPatientTurnSequence,
    selectedSessionId,
    session.actor.roleCode,
    sessions,
    sessionsLoaded,
    setActiveSessionForCase,
    setCaseLocalSyncing,
  ])

  const { ambientSyncing } = useCaseAmbientState(activeCaseId ?? undefined)

  return {
    ambientEnabled,
    ambientActive: ambientSyncing,
  }
}
