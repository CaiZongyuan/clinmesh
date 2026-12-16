import {
  ambientClinicalMilestoneKindSchema,
  type AgentSessionDetail,
  type AgentSessionSummary,
  type AmbientClinicalMilestoneKind,
  type AmbientClinicalMilestonePayload,
} from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { useEffect, useMemo, useRef, useState } from 'react'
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
const REPORT_ACK_DEBOUNCE_MS = 900

export interface ActiveAmbientMilestoneInfo {
  readonly kind: AmbientClinicalMilestoneKind
  readonly labelZh: string
}

const AMBIENT_MILESTONE_LABELS_ZH: Readonly<Record<AmbientClinicalMilestoneKind, string>> = {
  'emr-signed': '已签署病历',
  'diagnosis-confirmed': '已确认诊断',
  'reports-acknowledged': '检查报告已阅读',
  'diagnosis-updated': '已更新诊断',
  'emr-revised': '已更新病历',
  'prescription-finalized': '已开具处方',
}

function parseMilestoneFromEventKey(eventKey: string | undefined): ActiveAmbientMilestoneInfo | null {
  if (!eventKey) return null
  const prefix = eventKey.split(':')[0]
  const parsed = ambientClinicalMilestoneKindSchema.safeParse(prefix)
  if (!parsed.success) return null
  return {
    kind: parsed.data,
    labelZh: AMBIENT_MILESTONE_LABELS_ZH[parsed.data],
  }
}

export interface ClinicalMilestoneSnapshot {
  readonly signedEmrCount: number
  readonly latestSignedEmrRevision: number
  readonly diagnosisConfirmationId: string | null
  readonly diagnosisRevisionNumber: number
  readonly hasConfirmedPrimaryDiagnosis: boolean
  readonly activeInvestigationCount: number
  readonly acknowledgedReportKeys: readonly string[]
  readonly unacknowledgedReportedCount: number
  readonly finalizedMedicationKey: string | null
}

function stableShortHash(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function buildReportsAcknowledgedEventKey(acknowledgedReportKeys: readonly string[]): string {
  const joined = acknowledgedReportKeys.join(',')
  const raw = `reports-acknowledged:${joined}`
  if (raw.length <= 180) return raw
  return `reports-acknowledged:${acknowledgedReportKeys.length}:${stableShortHash(joined)}`
}

/**
 * Extracts a deterministic milestone snapshot from `DoctorCaseDetail` covering the 6 doctor
 * key clinical operations (EMR sign, Dx confirm, report read/ack, Dx update, EMR revision, Rx finalize).
 */
export function extractClinicalMilestoneSnapshot(caseDetail: DoctorCaseDetail): ClinicalMilestoneSnapshot {
  const signedDocs = caseDetail.clinicalDocument?.signed ?? []
  const latestSignedEmrRevision = signedDocs.reduce(
    (maxRev, doc) => Math.max(maxRev, doc.revisionNumber),
    0,
  )

  const confirmation = caseDetail.diagnosis?.confirmation
  const diagnosisConfirmationId = confirmation?.id ?? null
  const diagnosisRevisionNumber = confirmation?.revisionNumber ?? 0
  const hasConfirmedPrimaryDiagnosis = (confirmation?.entries ?? []).some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )

  const acknowledgedReportKeys: string[] = []
  let unacknowledgedReportedCount = 0
  let activeInvestigationCount = 0

  const inspectGroup = (
    prefix: string,
    requests: ReadonlyArray<{
      readonly id: string
      readonly status: string
      readonly report?: { readonly revisionNumber: number } | undefined
    }> | undefined,
  ) => {
    for (const req of requests ?? []) {
      if (req.status === 'cancelled') continue
      activeInvestigationCount += 1
      if (req.report === undefined) continue
      if (req.status === 'acknowledged') {
        acknowledgedReportKeys.push(`${prefix}:${req.id}:v${req.report.revisionNumber}`)
      } else if (req.status === 'reported') {
        unacknowledgedReportedCount += 1
      }
    }
  }

  inspectGroup('lab', caseDetail.laboratoryRequests?.requests)
  inspectGroup('img', caseDetail.imagingRequests?.requests)
  inspectGroup('path', caseDetail.pathologyRequests?.requests)
  inspectGroup('exam', caseDetail.examinationRequests?.requests)
  acknowledgedReportKeys.sort()

  const rx = caseDetail.medicationConclusion?.prescription
  const noMedication = caseDetail.medicationConclusion?.noMedication
  const finalizedMedicationKey = rx !== undefined && rx.status !== 'withdrawn'
    ? `rx:${rx.id}`
    : noMedication !== undefined
      ? `no-med:${noMedication.id}:v${noMedication.version}`
      : null

  return {
    signedEmrCount: signedDocs.length,
    latestSignedEmrRevision,
    diagnosisConfirmationId,
    diagnosisRevisionNumber,
    hasConfirmedPrimaryDiagnosis,
    activeInvestigationCount,
    acknowledgedReportKeys,
    unacknowledgedReportedCount,
    finalizedMedicationKey,
  }
}

/**
 * Compares the previous baseline milestone snapshot against the current case snapshot and returns
 * the next doctor clinical milestone event to trigger automatically, if any.
 *
 * Implements Plan A for report reading: `reports-acknowledged` fires only when at least one new
 * report has been acknowledged (`status === 'acknowledged'`) AND no currently returned reports
 * remain unread (`unacknowledgedReportedCount === 0`).
 */
export function detectNextClinicalMilestone(
  prev: ClinicalMilestoneSnapshot,
  next: ClinicalMilestoneSnapshot,
): AmbientClinicalMilestonePayload | null {
  // 1. 签署首版病历
  if (prev.signedEmrCount === 0 && next.signedEmrCount >= 1) {
    return {
      kind: 'emr-signed',
      eventKey: `emr-signed:v${next.latestSignedEmrRevision || next.signedEmrCount}`,
      summary: '医生已签署首版门诊病历，请分析病史并推荐初步诊断草稿',
    }
  }

  // 2. 更新病历（签署第 2 版及以上修订病历）
  if (
    prev.signedEmrCount >= 1
    && (next.signedEmrCount > prev.signedEmrCount || next.latestSignedEmrRevision > prev.latestSignedEmrRevision)
  ) {
    const rev = next.latestSignedEmrRevision || next.signedEmrCount
    return {
      kind: 'emr-revised',
      eventKey: `emr-revised:v${rev}`,
      summary: `医生已更新并签署第 ${rev} 版病历，请核查安全红线并推荐下一步处方或收治方案`,
    }
  }

  // 3. 首次确认诊断
  if (prev.diagnosisConfirmationId === null && next.diagnosisConfirmationId !== null) {
    return {
      kind: 'diagnosis-confirmed',
      eventKey: `diagnosis-confirmed:${next.diagnosisConfirmationId}`,
      summary: next.hasConfirmedPrimaryDiagnosis
        ? '医生已确认主诊断，请评估下一步必要检查或合规处方方案'
        : '医生已确认初步诊断，请结合专病路径推荐本院可开立检验检查清单',
    }
  }

  // 4. 更新诊断（修订/确证已有诊断）
  if (
    prev.diagnosisConfirmationId !== null
    && next.diagnosisConfirmationId !== null
    && (
      next.diagnosisConfirmationId !== prev.diagnosisConfirmationId
      || next.diagnosisRevisionNumber > prev.diagnosisRevisionNumber
    )
  ) {
    return {
      kind: 'diagnosis-updated',
      eventKey: `diagnosis-updated:${next.diagnosisConfirmationId}:v${next.diagnosisRevisionNumber}`,
      summary: next.acknowledgedReportKeys.length > 0 && next.signedEmrCount < 2
        ? '医生已结合检查结果更新确认诊断，请回填报告并起草第二版病历修订草稿'
        : '医生已更新诊断，请结合最新诊断刷新总览并推进下一步病历修订或处方方案',
    }
  }

  // 5. 开具检查并已阅读（方案 A：新增已读报告且当前所有已出报告均已阅读）
  const newlyAcknowledged = next.acknowledgedReportKeys.filter(
    key => !prev.acknowledgedReportKeys.includes(key),
  )
  if (newlyAcknowledged.length > 0 && next.unacknowledgedReportedCount === 0) {
    return {
      kind: 'reports-acknowledged',
      eventKey: buildReportsAcknowledgedEventKey(next.acknowledgedReportKeys),
      summary: `医生已阅读全部 ${next.acknowledgedReportKeys.length} 份已回报检查报告（新增 ${newlyAcknowledged.length} 份），请综合结果推进下一步诊断或病历建议`,
    }
  }

  // 6. 开处方（正式签发处方或确认无需用药）
  if (
    next.finalizedMedicationKey !== null
    && next.finalizedMedicationKey !== prev.finalizedMedicationKey
  ) {
    return {
      kind: 'prescription-finalized',
      eventKey: `prescription-finalized:${next.finalizedMedicationKey}`,
      summary: next.finalizedMedicationKey.startsWith('no-med:')
        ? '医生已确认无需开具门诊处方，请核查完诊门禁与病历完整性'
        : '医生已正式签发门诊处方，请核查完诊门禁与病历处置/随访完整性',
    }
  }

  return null
}

/**
 * Advances only the baseline slice corresponding to the dispatched milestone so concurrent
 * independent actions (e.g. reading reports + confirming diagnosis) never mask one another.
 */
export function advanceMilestoneBaseline(
  prev: ClinicalMilestoneSnapshot,
  next: ClinicalMilestoneSnapshot,
  kind: AmbientClinicalMilestoneKind,
): ClinicalMilestoneSnapshot {
  switch (kind) {
    case 'emr-signed':
    case 'emr-revised':
      return {
        ...prev,
        signedEmrCount: next.signedEmrCount,
        latestSignedEmrRevision: next.latestSignedEmrRevision,
      }
    case 'diagnosis-confirmed':
    case 'diagnosis-updated':
      return {
        ...prev,
        diagnosisConfirmationId: next.diagnosisConfirmationId,
        diagnosisRevisionNumber: next.diagnosisRevisionNumber,
        hasConfirmedPrimaryDiagnosis: next.hasConfirmedPrimaryDiagnosis,
      }
    case 'reports-acknowledged':
      return {
        ...prev,
        activeInvestigationCount: next.activeInvestigationCount,
        acknowledgedReportKeys: next.acknowledgedReportKeys,
        unacknowledgedReportedCount: next.unacknowledgedReportedCount,
      }
    case 'prescription-finalized':
      return {
        ...prev,
        finalizedMedicationKey: next.finalizedMedicationKey,
      }
  }
}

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
 * Connects outpatient live consultation patient replies AND the 6 clinician workflow milestones
 * (read directly from TanStack Query's `doctor-case` cache) to the right-side `pi-durable`
 * clinician assistant via debounced, watermark-deduplicated `POST /ambient-events`.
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
  activeMilestone: ActiveAmbientMilestoneInfo | null
} {
  const ambientOverride = useConsultationAmbientStore(state => state.ambientOverride)
  const ambientEnabled = resolveConsultationAmbientEnabled(ambientOverride, session.previewMode)
  const setActiveSessionForCase = useConsultationAmbientStore(state => state.setActiveSessionForCase)
  const setCaseLocalSyncing = useConsultationAmbientStore(state => state.setCaseLocalSyncing)
  const [dispatchTick, setDispatchTick] = useState(0)
  const [localMilestoneByCase, setLocalMilestoneByCase] = useState<Record<string, ActiveAmbientMilestoneInfo | null>>({})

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
    && caseDetail.encounter.status === 'in-progress'
    && caseDetail.status !== 'awaiting-doctor',
  )
  const hasConsultationInProgress = Boolean(
    isInProgress && caseDetail?.consultation !== undefined,
  )

  const baselineSeqByCaseRef = useRef<Map<string, number>>(new Map())
  const dispatchedSeqByCaseRef = useRef<Map<string, number>>(new Map())
  const baselineMilestoneByCaseRef = useRef<Map<string, ClinicalMilestoneSnapshot>>(new Map())
  const dispatchedMilestoneKeysByCaseRef = useRef<Map<string, Set<string>>>(new Map())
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

  // Track initial turn watermark & milestone baseline per case so opening an existing case doesn't fire unsolicited LLM calls.
  useEffect(() => {
    if (caseDetail === undefined) return
    if (caseDetail.consultation !== undefined && !baselineSeqByCaseRef.current.has(caseDetail.caseId)) {
      baselineSeqByCaseRef.current.set(caseDetail.caseId, latestPatientTurnSequence)
    }
    const snapshot = extractClinicalMilestoneSnapshot(caseDetail)
    const existingBaseline = baselineMilestoneByCaseRef.current.get(caseDetail.caseId)
    if (existingBaseline === undefined || !ambientEnabled) {
      baselineMilestoneByCaseRef.current.set(caseDetail.caseId, snapshot)
    } else if (existingBaseline.finalizedMedicationKey !== null && snapshot.finalizedMedicationKey === null) {
      // If a finalized prescription is withdrawn, reset that baseline slice silently so a newly issued Rx triggers cleanly.
      baselineMilestoneByCaseRef.current.set(caseDetail.caseId, {
        ...existingBaseline,
        finalizedMedicationKey: null,
      })
    }
  }, [ambientEnabled, caseDetail, latestPatientTurnSequence])

  // 1. Consultation patient-reply ambient bridge
  useEffect(() => {
    if (!ambientEnabled) return
    if (session.actor.roleCode !== 'outpatient-doctor') return
    if (caseDetail === undefined || !hasConsultationInProgress) return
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
          setDispatchTick(tick => tick + 1)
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
    dispatchTick,
    hasConsultationInProgress,
    latestPatientTurnSequence,
    selectedSessionId,
    session.actor.roleCode,
    sessions,
    sessionsLoaded,
    setActiveSessionForCase,
    setCaseLocalSyncing,
  ])

  // 2. Doctor 6-milestone clinical progression bridge (EMR sign, Dx confirm, report read, Dx update, EMR revision, Rx issue)
  useEffect(() => {
    if (!ambientEnabled) return
    if (session.actor.roleCode !== 'outpatient-doctor') return
    if (caseDetail === undefined || !isInProgress) return
    if (!sessionsLoaded) return

    const targetCaseId = caseDetail.caseId
    const prevBaseline = baselineMilestoneByCaseRef.current.get(targetCaseId)
    if (prevBaseline === undefined) return

    const currentSnapshot = extractClinicalMilestoneSnapshot(caseDetail)
    const milestone = detectNextClinicalMilestone(prevBaseline, currentSnapshot)
    if (milestone === null) return

    const matchingDetail = activeDetail !== null && activeDetail.session.scope.caseId === targetCaseId
      ? activeDetail
      : null
    const serverProcessedKeys = matchingDetail?.ambientState?.processedMilestoneKeys ?? []
    const serverPendingKeys = matchingDetail?.ambientState?.pendingMilestoneKeys ?? []
    const localDispatched = dispatchedMilestoneKeysByCaseRef.current.get(targetCaseId)

    if (
      serverProcessedKeys.includes(milestone.eventKey)
      || serverPendingKeys.includes(milestone.eventKey)
      || localDispatched?.has(milestone.eventKey)
    ) {
      baselineMilestoneByCaseRef.current.set(
        targetCaseId,
        advanceMilestoneBaseline(prevBaseline, currentSnapshot, milestone.kind),
      )
      return
    }

    if (inFlightCaseRef.current.has(targetCaseId)) return

    const targetEncounterId = caseDetail.encounter.id
    const targetPatientId = caseDetail.patient.id
    const targetPatientName = caseDetail.patient.name
    const debounceMs = milestone.kind === 'reports-acknowledged'
      ? REPORT_ACK_DEBOUNCE_MS
      : AMBIENT_DEBOUNCE_MS

    const timer = window.setTimeout(() => {
      if (inFlightCaseRef.current.has(targetCaseId)) return
      inFlightCaseRef.current.add(targetCaseId)
      let dispatchedSet = dispatchedMilestoneKeysByCaseRef.current.get(targetCaseId)
      if (dispatchedSet === undefined) {
        dispatchedSet = new Set<string>()
        dispatchedMilestoneKeysByCaseRef.current.set(targetCaseId, dispatchedSet)
      }
      dispatchedSet.add(milestone.eventKey)
      const previousBaselineForRollback = baselineMilestoneByCaseRef.current.get(targetCaseId) ?? prevBaseline
      baselineMilestoneByCaseRef.current.set(
        targetCaseId,
        advanceMilestoneBaseline(previousBaselineForRollback, currentSnapshot, milestone.kind),
      )
      setCaseLocalSyncing(targetCaseId, true)
      setLocalMilestoneByCase(prev => ({
        ...prev,
        [targetCaseId]: { kind: milestone.kind, labelZh: AMBIENT_MILESTONE_LABELS_ZH[milestone.kind] },
      }))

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
            milestone,
            ...(humanEditedFields.length > 0 ? { humanEditedFields } : {}),
            ...(unsavedFieldPreviews !== undefined && Object.keys(unsavedFieldPreviews).length > 0
              ? { unsavedFieldPreviews }
              : {}),
          })

          setActiveSessionForCase(targetCaseId, response.detail.session.sessionId)
          onSessionReadyRef.current(response.detail)
        } catch {
          dispatchedMilestoneKeysByCaseRef.current.get(targetCaseId)?.delete(milestone.eventKey)
          baselineMilestoneByCaseRef.current.set(targetCaseId, previousBaselineForRollback)
          onAmbientNoticeRef.current?.('自动推进下一步建议暂停（请检查模型配置或稍后手动刷新）')
        } finally {
          setCaseLocalSyncing(targetCaseId, false)
          setLocalMilestoneByCase(prev => (prev[targetCaseId] === null ? prev : { ...prev, [targetCaseId]: null }))
          inFlightCaseRef.current.delete(targetCaseId)
          setDispatchTick(tick => tick + 1)
        }
      })()
    }, debounceMs)

    return () => {
      window.clearTimeout(timer)
    }
  }, [
    activeDetail,
    ambientEnabled,
    caseDetail,
    dispatchTick,
    isInProgress,
    selectedSessionId,
    session.actor.roleCode,
    sessions,
    sessionsLoaded,
    setActiveSessionForCase,
    setCaseLocalSyncing,
  ])

  const { ambientSyncing } = useCaseAmbientState(activeCaseId ?? undefined)
  const activeMilestone = useMemo<ActiveAmbientMilestoneInfo | null>(() => {
    if (!ambientSyncing || activeCaseId === null) return null
    const localMilestone = localMilestoneByCase[activeCaseId] ?? null
    if (localMilestone !== null) return localMilestone
    const matchesCase = activeDetail !== null && (
      activeDetail.session.scope.caseId === null || activeDetail.session.scope.caseId === activeCaseId
    )
    if (!matchesCase) return null
    const parsedFromPending = parseMilestoneFromEventKey(activeDetail.ambientState?.pendingMilestoneKeys?.at(-1))
    if (parsedFromPending !== null) return parsedFromPending
    if (activeDetail.session.status === 'running') {
      for (let i = activeDetail.messages.length - 1; i >= 0; i -= 1) {
        const msg = activeDetail.messages[i]!
        if (msg.role === 'user' && msg.triggerMeta !== undefined) {
          if (msg.triggerMeta.kind === 'ambient-milestone') {
            return {
              kind: msg.triggerMeta.milestone,
              labelZh: msg.triggerMeta.labelZh,
            }
          }
          break
        }
      }
    }
    return null
  }, [activeCaseId, activeDetail, ambientSyncing, localMilestoneByCase])

  return {
    ambientEnabled,
    ambientActive: ambientSyncing,
    activeMilestone,
  }
}
