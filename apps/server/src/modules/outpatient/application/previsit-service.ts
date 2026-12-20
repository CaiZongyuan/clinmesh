import { bindPrevisitTools } from './previsit-tool-turn.ts'
import { applySafetyDraft } from '../domain/previsit-safety-draft.ts'
import { groundedInterpretation, safetyField, safetyFields } from '../domain/previsit-intent.ts'
import { bindPrevisitRecognitionTool } from './previsit-recognition-tool.ts'
import { preparePrevisitTurn, tracePrevisitTurn } from '../domain/previsit-skills.ts'
import type { ModelCallDetail, PrevisitChatDetail } from '@clinmesh/contracts/agent-sessions'
import { PrevisitChat, redactPrevisitText } from '../infra/previsit-chat.ts'
import { randomUUID } from 'node:crypto'
import {
  PREVISIT_MAX_ATTACHMENTS,
  PREVISIT_MAX_ATTACHMENT_BYTES,
  previsitAttachmentRefSchema,
  previsitContentSchema,
  previsitIntakeContextSchema,
  previsitIntakeViewSchema,
  previsitQueueBadgeSchema,
  previsitQueueStatusSchema,
  previsitUploadableAttachmentKindSchema,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitAttachmentKind,
  type PrevisitIntakeContext,
  type PrevisitIntakeSubmitInput,
  type PrevisitIntakeView,
  type PrevisitMatchedDiseasePack,
  type PrevisitQueueBadge,
  type PrevisitQueueStatus,
  type PrevisitRecognitionInput,
  type PrevisitRecognitionResult,
} from '@clinmesh/contracts/patient-channel'
import { resolvePrevisitComplaintLabels, resolvePrevisitDepartmentBlueprint } from '@clinmesh/contracts/previsit-visual-catalog'
import { previsitSummarySchema, type PrevisitSummary } from '@clinmesh/contracts/previsit-summary'
import {
  SqliteUnitOfWork,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type {
  OutpatientCatalogPort,
  PrevisitAiPort,
  PrevisitAssistStream,
  PrevisitAttachmentBinary,
  PrevisitAttachmentStorePort,
  PrevisitAttachmentUploadInput,
  PrevisitClinicalContextPort,
  PrevisitClinicalContextSnapshot,
  PrevisitVisionPort,
} from '../ports.ts'
import {
  IdentityError,
  createPatientChannelAuditActor,
  type PatientChannelSession,
} from '../../identity/ports.ts'
import {
  PREVISIT_AGENT_TURN_JSON_SCHEMA,
  PREVISIT_INTERJECT_TURN_JSON_SCHEMA,
  buildLlmAgentTurnResponse,
  buildLlmInterjectTurnResponse,
  buildSmartRuleAgentTurn,
  remainingSafetyTurn,
  requestsCompletion,
  isValidAgentTurnLlmOutput,
  isValidInterjectTurnLlmOutput,
  previsitTurnPreview,
} from '../domain/previsit-agent.ts'
import {
  PREVISIT_FOLLOWUPS_SYSTEM_PROMPT,
  PREVISIT_INTERJECT_SYSTEM_PROMPT,
  PREVISIT_LLM_FOLLOWUPS_JSON_SCHEMA,
  PREVISIT_LLM_INTERJECT_JSON_SCHEMA,
  buildDesensitizedAssistPayload,
  buildRuleAssistResponse,
  buildLlmFollowUpsResponse,
  buildLlmInterjectResponse,
  isValidLlmFollowUpOutput,
  isValidLlmInterjectOutput,
} from '../domain/previsit-ai.ts'
import {
  PrevisitAttachmentError,
  PrevisitConflictError,
  buildPrevisitArtifacts,
  classifyPrevisitAgeBand,
  normalizePrevisitSex,
} from '../domain/previsit.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientCaseRepository } from '../infra/outpatient-case-repository.ts'
import { sniffPrevisitAttachmentMimeType } from '../infra/previsit-attachment-store.ts'
import {
  PrevisitRepository,
  parsePrevisitAttachmentsJson,
  parsePrevisitClinicalDraftJson,
  parsePrevisitContentJson,
  parsePrevisitFollowUpsJson,
  type PrevisitIntakeRow,
} from '../infra/previsit-repository.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

export interface PrevisitServiceOptions {
  readonly database: ClinMeshDatabase
  readonly cases: OutpatientCaseRepository
  readonly fhir: FhirRepository
  readonly catalog: OutpatientCatalogPort
  readonly commands?: CommandExecutor | undefined
  readonly repository?: PrevisitRepository
  readonly ai?: PrevisitAiPort | undefined
  readonly clinicalContext?: PrevisitClinicalContextPort | undefined
  readonly attachmentStore?: PrevisitAttachmentStorePort | undefined
  readonly aiTimeoutMs?: number | undefined
}

const DEFAULT_ATTACHMENT_LABEL_ZH: Readonly<Record<PrevisitAttachmentKind, string>> = {
  'report-or-medication': '报告或药盒照片',
  'lab-report': '外院检查/化验报告',
  'medication-box': '药盒照片',
  'symptom-photo': '患处照片',
  other: '补充资料',
}

function sanitizeAttachmentLabel(raw: string | undefined, kind: PrevisitAttachmentKind): string {
  const cleaned = Array.from(raw ?? '')
    .filter(ch => ch.charCodeAt(0) >= 0x20)
    .join('')
    .replace(/[<>`{}]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 80)
  return cleaned.length > 0 ? cleaned : DEFAULT_ATTACHMENT_LABEL_ZH[kind]
}

const ACUITY_PRIORITY_RANK: Readonly<Record<string, number>> = {
  'level-1': 1,
  'level-2': 2,
  'level-3': 3,
  'level-4': 4,
}

const ACUITY_LABEL_ZH: Readonly<Record<string, string>> = {
  'level-1': '一级急危',
  'level-2': '二级优先',
  'level-3': '三级普通',
  'level-4': '四级非急',
}

function formatShortQueueNumber(registrationNumber: string): string {
  const digits = registrationNumber.match(/(\d+)$/u)?.[1]
  if (digits === undefined) return registrationNumber.slice(0, 24)
  const numeric = Number.parseInt(digits, 10)
  if (Number.isNaN(numeric)) return registrationNumber.slice(0, 24)
  return `${String(numeric).padStart(3, '0')} 号`
}

function toQueueBadge(row: PrevisitIntakeRow): PrevisitQueueBadge {
  const preview = row.summary.trim()
  return previsitQueueBadgeSchema.parse({
    status: row.status,
    respondent: row.respondent,
    submittedAt: row.submitted_at,
    summaryPreview: preview.length > 0 ? preview.slice(0, 64) : null,
    redFlags: [],
    hasRedFlags: false,
  })
}

export class PrevisitService {
  readonly #unit: SqliteUnitOfWork
  readonly #cases: OutpatientCaseRepository
  readonly #fhir: FhirRepository
  readonly #catalog: OutpatientCatalogPort
  readonly #commands: CommandExecutor | undefined
  readonly #repository: PrevisitRepository
  readonly #aiTimeoutMs: number
  readonly #turnAiTimeoutMs: number
  readonly chat: PrevisitChat
  readonly #trialIntakes = new Map<string, PrevisitIntakeRow>()
  #ai: PrevisitAiPort | undefined
  #vision: PrevisitVisionPort | undefined
  #clinicalContext: PrevisitClinicalContextPort | undefined
  #attachmentStore: PrevisitAttachmentStorePort | undefined
  #onSessionClosed: ((sessionId: string) => void) | undefined

  constructor(options: PrevisitServiceOptions) {
    this.chat = new PrevisitChat(options.database, options.fhir, this.#trialIntakes)
    this.#unit = new SqliteUnitOfWork({ database: options.database })
    this.#cases = options.cases
    this.#fhir = options.fhir
    this.#catalog = options.catalog
    this.#commands = options.commands
    this.#repository = options.repository ?? new PrevisitRepository(options.database)
    this.#ai = options.ai
    this.#clinicalContext = options.clinicalContext
    this.#attachmentStore = options.attachmentStore
    this.#aiTimeoutMs = options.aiTimeoutMs ?? 20_000
    this.#turnAiTimeoutMs = options.aiTimeoutMs ?? 30_000
  }

  attachVision(vision: PrevisitVisionPort): void {
    this.#vision = vision
  }

  attachAi(ai: PrevisitAiPort | undefined): void {
    this.#ai = ai
  }

  attachClinicalContext(port: PrevisitClinicalContextPort | undefined): void {
    this.#clinicalContext = port
  }

  attachAttachmentStore(store: PrevisitAttachmentStorePort | undefined): void {
    this.#attachmentStore = store
  }

  attachSessionCleanup(onClose: ((sessionId: string) => void) | undefined): void {
    this.#onSessionClosed = onClose
  }

  cleanupTrialSession(sessionId: string): void {
    const existing = this.#trialIntakes.get(sessionId)
    this.chat.forget(sessionId)
    this.#trialIntakes.delete(sessionId)
    if (existing !== undefined && this.#attachmentStore !== undefined) {
      try {
        const attachments = parsePrevisitAttachmentsJson(existing.attachments_json)
        for (const ref of attachments) {
          if (ref.mimeType !== undefined) {
            this.#attachmentStore.remove({
              sessionId,
              attachmentId: ref.attachmentId,
              mimeType: ref.mimeType,
            })
          }
        }
      } catch {
        // Best-effort temp attachment cleanup when FIFO pool recycles a slot.
      }
    }
    if (this.#onSessionClosed !== undefined) {
      try {
        this.#onSessionClosed(sessionId)
      } catch {
        // Best-effort RAM cleanup must never block eviction.
      }
    }
  }

  #assertOpenVisit(session: PatientChannelSession) {
    if (session.trial !== undefined) {
      return {
        caseId: `trial-case:${session.sessionId}`,
        patientId: session.patientId,
        departmentId: session.departmentId,
        visitDate: session.visitDate,
        registrationId: session.scopeId,
      }
    }
    return this.#assertOpenRegistration(session)
  }

  #assertOpenRegistration(session: PatientChannelSession) {
    const visit = this.#cases.findPrevisitRegistration(session)
    if (visit === undefined || visit.patientId !== session.patientId) {
      throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
    }
    return visit
  }

  #buildDesensitizedContext(
    session: PatientChannelSession,
    visit: { readonly caseId: string; readonly departmentId: string; readonly visitDate: string },
  ): PrevisitIntakeContext {
    if (session.trial !== undefined) {
      return previsitIntakeContextSchema.parse({
        departmentId: session.departmentId,
        departmentNameZh: session.trial.departmentNameZh,
        departmentNameEn: session.trial.departmentNameEn,
        visitKind: 'initial',
        ageBand: 'adult',
        sex: 'unknown',
      })
    }
    const departments = this.#catalog.listOutpatientItemsByKindAndIds(
      session,
      'department',
      [visit.departmentId],
    )
    const department = departments.get(visit.departmentId)
    const patient = this.#fhir.tryRead(session, 'Patient', session.patientId)
    const birthDate = typeof patient?.birthDate === 'string' ? patient.birthDate : undefined
    const hasFollowUpSource = this.#cases.hasPrevisitRevisitSignal(session, session.patientId, visit.caseId)
    return previsitIntakeContextSchema.parse({
      departmentId: visit.departmentId,
      departmentNameZh: department?.name_zh ?? visit.departmentId,
      departmentNameEn: department?.name_en ?? visit.departmentId,
      visitKind: hasFollowUpSource ? 'revisit' : 'initial',
      ageBand: classifyPrevisitAgeBand(birthDate, visit.visitDate),
      sex: normalizePrevisitSex(patient?.gender),
    })
  }

  #buildQueueStatus(session: PatientChannelSession): PrevisitQueueStatus | undefined {
    if (session.trial !== undefined) {
      return previsitQueueStatusSchema.parse({
        stage: 'awaiting-doctor',
        queueNumber: `试${String(session.trial.slotNumber).padStart(2, '0')} 号`,
        clinicRoomZh: `${session.trial.departmentNameZh}（免挂号试诊）`,
        aheadCount: 0,
        inConsultationCount: 0,
        totalWaitingCount: session.trial.activeCount,
        estimatedWaitMinutes: 0,
        priorityElevated: false,
        updatedAt: session.now,
      })
    }
    const queueCtx = this.#cases.readPrevisitQueueContext(session, session.scopeId)
    if (queueCtx === undefined) return undefined

    // Queue order is driven solely by clinician-assigned triage acuity (level-1..4) and arrival time.
    const sortedPeers = [...queueCtx.peers].sort((left, right) => {
      const leftAcuity = left.acuityCode ? (ACUITY_PRIORITY_RANK[left.acuityCode] ?? 5) : 5
      const rightAcuity = right.acuityCode ? (ACUITY_PRIORITY_RANK[right.acuityCode] ?? 5) : 5
      if (leftAcuity !== rightAcuity) return leftAcuity - rightAcuity
      const arrivedCmp = left.arrivedAt.localeCompare(right.arrivedAt)
      if (arrivedCmp !== 0) return arrivedCmp
      return left.caseId.localeCompare(right.caseId)
    })

    const myIndex = sortedPeers.findIndex(peer => peer.registrationId === queueCtx.registrationId)
    const aheadCount = myIndex >= 0 ? myIndex : 0
    const priorityElevated = queueCtx.acuityCode === 'level-1'
    const estimatedWaitMinutes = priorityElevated
      ? 0
      : queueCtx.stage === 'awaiting-triage'
        ? aheadCount * 3
        : (aheadCount * 8) + (queueCtx.inConsultationCount > 0 ? 5 : 0)

    let clinicRoomZh: string | undefined
    if (queueCtx.locationId !== null) {
      const location = this.#fhir.tryRead(session, 'Location', queueCtx.locationId)
      const locName = typeof location?.name === 'string' ? location.name.trim() : ''
      if (locName.length > 0) clinicRoomZh = locName.slice(0, 64)
    }

    const acuityLabelZh = queueCtx.acuityCode ? ACUITY_LABEL_ZH[queueCtx.acuityCode] : undefined

    return previsitQueueStatusSchema.parse({
      stage: queueCtx.stage,
      queueNumber: formatShortQueueNumber(queueCtx.registrationNumber),
      ...(clinicRoomZh === undefined ? {} : { clinicRoomZh }),
      aheadCount,
      inConsultationCount: queueCtx.inConsultationCount,
      totalWaitingCount: sortedPeers.length,
      estimatedWaitMinutes,
      priorityElevated,
      ...(acuityLabelZh === undefined ? {} : { acuityLabelZh }),
      updatedAt: session.now,
    })
  }

  #resolveClinicalContext(
    session: PatientChannelSession,
    visit: { readonly caseId: string; readonly departmentId: string },
    complaintText: string,
  ): PrevisitClinicalContextSnapshot | undefined {
    const base = this.#clinicalContext?.resolveContext({
      workspaceId: session.workspaceId,
      epoch: session.epoch,
      patientId: session.patientId,
      caseId: visit.caseId,
      departmentId: visit.departmentId,
      complaintText,
    })
    if (session.trial !== undefined) return base
    const queueCtx = this.#cases.readPrevisitQueueContext(session, session.scopeId)
    const triageComplaint = queueCtx?.triageChiefComplaint?.trim()
    if (base === undefined) {
      if (!triageComplaint) return undefined
      return {
        hasPriorVisits: false,
        priorVisitCount: 0,
        priorSignalTags: [],
        triageChiefComplaint: triageComplaint,
        activePacks: [],
      }
    }
    if (!triageComplaint || base.triageChiefComplaint) return base
    return {
      ...base,
      triageChiefComplaint: triageComplaint,
    }
  }

  #toTrialView(session: PatientChannelSession) {
    if (session.trial === undefined) return undefined
    return {
      slotNumber: session.trial.slotNumber,
      activeCount: session.trial.activeCount,
      maxSlots: session.trial.maxSlots,
      profile: session.trial.profile,
    }
  }

  #toIntakeView(
    row: PrevisitIntakeRow,
    context: PrevisitIntakeContext,
    queue?: PrevisitQueueStatus,
    session?: PatientChannelSession,
  ): PrevisitIntakeView {
    const parsed = previsitContentSchema.safeParse(parsePrevisitContentJson(row.content_json))
    // Privacy red line: never echo server-inferred prior-history disease pack names back to unverified phone views.
    const phoneSafeContent = parsed.success
      ? (parsed.data.kind === 'visual-v1'
          ? { ...parsed.data, matchedDiseasePacks: [] }
          : parsed.data)
      : null
    const trialView = session === undefined ? undefined : this.#toTrialView(session)
    return previsitIntakeViewSchema.parse({
      context,
      ...(queue === undefined ? {} : { queue }),
      ...(trialView === undefined ? {} : { trial: trialView }),
      status: row.status === 'submitted' ? 'submitted' : 'active',
      revision: row.revision,
      respondent: row.respondent,
      content: phoneSafeContent,
      summary: row.summary,
      redFlags: [],
      attachments: parsePrevisitAttachmentsJson(row.attachments_json),
      submittedAt: row.submitted_at,
    })
  }

  #upsertTrialIntakeRow(
    session: PatientChannelSession,
    input: {
      readonly expectedRevision: number
      readonly respondent: PrevisitIntakeSubmitInput['respondent']
      readonly content: PrevisitIntakeSubmitInput['content']
      readonly artifacts: ReturnType<typeof buildPrevisitArtifacts>
      readonly status: 'active' | 'submitted'
    },
  ): PrevisitIntakeRow | undefined {
    const submittedAt = input.status === 'submitted' ? session.now : null
    const existing = this.#trialIntakes.get(session.sessionId)
    if (input.expectedRevision === 0) {
      if (existing !== undefined) return undefined
      const created: PrevisitIntakeRow = {
        workspace_id: session.workspaceId,
        epoch: session.epoch,
        session_id: session.sessionId,
        patient_id: session.patientId,
        registration_id: session.scopeId,
        case_id: null,
        department_id: session.departmentId,
        visit_date: session.visitDate,
        status: input.status,
        respondent: input.respondent,
        content_json: JSON.stringify(input.content),
        summary: input.artifacts.summary,
        opening_prompt: input.artifacts.openingPrompt,
        red_flags_json: JSON.stringify(input.artifacts.redFlags),
        pending_follow_ups_json: JSON.stringify(input.artifacts.pendingFollowUps),
        clinical_draft_json: JSON.stringify(input.artifacts.clinicalDraft),
        attachments_json: '[]',
        revision: 1,
        submitted_at: submittedAt,
        bound_at: null,
        updated_at: session.now,
      }
      this.#trialIntakes.set(session.sessionId, created)
      return created
    }
    if (
      existing === undefined
      || existing.patient_id !== session.patientId
      || existing.registration_id !== session.scopeId
      || existing.revision !== input.expectedRevision
      || (existing.status !== 'active' && existing.status !== 'submitted')
    ) {
      return undefined
    }
    const updated: PrevisitIntakeRow = {
      ...existing,
      respondent: input.respondent,
      content_json: JSON.stringify(input.content),
      summary: input.artifacts.summary,
      opening_prompt: input.artifacts.openingPrompt,
      red_flags_json: JSON.stringify(input.artifacts.redFlags),
      pending_follow_ups_json: JSON.stringify(input.artifacts.pendingFollowUps),
      clinical_draft_json: JSON.stringify(input.artifacts.clinicalDraft),
      status: input.status,
      submitted_at: submittedAt ?? existing.submitted_at,
      revision: existing.revision + 1,
      updated_at: session.now,
    }
    this.#trialIntakes.set(session.sessionId, updated)
    return updated
  }

  read(session: PatientChannelSession): PrevisitIntakeView {
    const visit = this.#assertOpenVisit(session)
    const context = this.#buildDesensitizedContext(session, visit)
    const queue = this.#buildQueueStatus(session)
    const row = session.trial !== undefined
      ? this.#trialIntakes.get(session.sessionId)
      : this.#repository.findBySessionId(session, session.sessionId)
    if (row === undefined) {
      const trialView = this.#toTrialView(session)
      return previsitIntakeViewSchema.parse({
        context,
        ...(queue === undefined ? {} : { queue }),
        ...(trialView === undefined ? {} : { trial: trialView }),
        status: 'active',
        revision: 0,
        respondent: null,
        content: null,
        summary: '',
        redFlags: [],
        attachments: [],
        submittedAt: null,
      })
    }
    if (
      row.patient_id !== session.patientId
      || row.registration_id !== session.scopeId
      || row.status === 'bound'
      || row.status === 'expired'
    ) {
      throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
    }
    return this.#toIntakeView(row, context, queue, session)
  }

  #prepareContentAndArtifacts(
    session: PatientChannelSession,
    visit: { readonly caseId: string; readonly departmentId: string; readonly visitDate: string },
    context: PrevisitIntakeContext,
    input: PrevisitIntakeSubmitInput,
  ) {
    let contentToStore = input.content
    if (input.content.kind === 'visual-v1') {
      const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
      const complaintText = [
        ...resolvePrevisitComplaintLabels(input.content.selectedComplaints, blueprint),
        input.content.freeNote ?? '',
        ...input.content.agentFindings.map(item => `${item.label} ${item.value}`),
        ...input.content.dynamicFollowUpAnswers.map(item => item.label),
      ].join(' ')
      const clinicalCtx = this.#resolveClinicalContext(session, visit, complaintText)
      const serverPacks: PrevisitMatchedDiseasePack[] = (clinicalCtx?.activePacks ?? []).map(pack => ({
        packId: pack.packId,
        titleZh: pack.titleZh,
        matchSource: pack.matchSource,
      }))
      // Match metadata is server-owned. Never trust a patient-supplied pack id.
      contentToStore = { ...input.content, matchedDiseasePacks: serverPacks.slice(0, 6) }
    }
    const artifacts = buildPrevisitArtifacts(input.respondent, contentToStore, context)
    const status: 'active' | 'submitted' = input.action === 'save' ? 'active' : 'submitted'
    return { contentToStore, artifacts, status }
  }

  write(session: PatientChannelSession, input: PrevisitIntakeSubmitInput): PrevisitIntakeView {
    if (session.trial !== undefined) {
      const visit = this.#assertOpenVisit(session)
      const context = this.#buildDesensitizedContext(session, visit)
      const { contentToStore, artifacts, status } = this.#prepareContentAndArtifacts(session, visit, context, input)
      const saved = this.#upsertTrialIntakeRow(session, {
        expectedRevision: input.expectedRevision,
        respondent: input.respondent,
        content: contentToStore,
        artifacts,
        status,
      })
      if (saved === undefined) {
        throw new PrevisitConflictError('预问诊内容已更新，请刷新后重试')
      }
      return this.#toIntakeView(saved, context, this.#buildQueueStatus(session), session)
    }
    return this.#unit.runInTransaction(() => {
      const visit = this.#assertOpenRegistration(session)
      const context = this.#buildDesensitizedContext(session, visit)
      const { contentToStore, artifacts, status } = this.#prepareContentAndArtifacts(session, visit, context, input)
      const saved = this.#repository.upsertPlaceholder(session, {
        expectedRevision: input.expectedRevision,
        respondent: input.respondent,
        content: contentToStore,
        summary: artifacts.summary,
        openingPrompt: artifacts.openingPrompt,
        redFlags: artifacts.redFlags,
        pendingFollowUps: artifacts.pendingFollowUps,
        clinicalDraft: artifacts.clinicalDraft,
        status,
        now: session.now,
      })
      if (saved === undefined) {
        throw new PrevisitConflictError('预问诊内容已更新，请刷新后重试')
      }
      this.#commands?.recordAuditEvent(
        createPatientChannelAuditActor(session),
        'outpatient.previsit.write',
        {
          sessionId: session.sessionId,
          registrationId: session.scopeId,
          action: input.action,
          respondent: input.respondent,
          revision: saved.revision,
          redFlagCount: artifacts.redFlags.length,
        },
        'success',
        {
          action: 'E',
          entityReference: `PrevisitIntakeSession/${session.sessionId}`,
          entityRole: 'previsit-intake',
        },
      )
      const updatedQueue = this.#buildQueueStatus(session)
      return this.#toIntakeView(saved, context, updatedQueue, session)
    })
  }

  async assist(
    session: PatientChannelSession,
    input: PrevisitAssistInput,
    stream?: PrevisitAssistStream,
    onFinal?: (result: PrevisitAssistResponse) => void,
  ): Promise<PrevisitAssistResponse> {
    stream?.signal.throwIfAborted()
    const visit = this.#assertOpenVisit(session)
    const context = this.#buildDesensitizedContext(session, visit)
    const isTurn = input.mode === 'turn'
    const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
    const complaintTextForContext = isTurn
      ? [
          ...resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint),
          input.freeNote ?? '',
          input.latestUserMessage,
          ...input.transcript.filter(entry => entry.role === 'user').map(entry => entry.text),
        ].join(' ')
      : [
          ...resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint),
          input.freeNote ?? '',
        ].join(' ')
    const clinicalContext = isTurn && (!input.isInterjection || input.imageExcerpts)
      ? this.#resolveClinicalContext(session, visit, complaintTextForContext)
      : undefined
    const prior = isTurn ? this.chat.latestFacts(session) : undefined
    const patientText = isTurn ? redactPrevisitText(input.latestUserMessage) : ''
    const runner = isTurn ? this.#ai?.bindToolRunner?.(session.workspaceId, session.sessionId) : undefined
    const finish = isTurn && !runner && requestsCompletion(patientText)
    let nativeTool: string | undefined
    let nativeAnswered = false
    let exposed = false
    let plan = isTurn && !runner ? preparePrevisitTurn(context, input, clinicalContext, prior, patientText) : undefined
    const calls: ModelCallDetail[] = []
    // Resolve a new conflict locally. A subsequent free reply may correct it or end the interview.
    const wasVerifying = prior?.focus === 'clarify' || prior?.facts.some(fact => fact.status === 'conflict')
    let result: PrevisitAssistResponse | undefined = finish || wasVerifying ? undefined : plan?.clarification
    function repeated(message: string) {
      if (!plan || plan.interruption) return false
      const question = message.match(/[^。！!?？]*[？?]/u)?.[0].split(/[，,]/u).at(-1) ?? ''
      const known = (field: string) => plan?.state.facts.some(f => f.field === field && f.status !== 'conflict')
      return (isTurn && input.selectedComplaints.length > 0 && /主要(?:想看哪|是想看哪|哪里不舒服|哪方面|有什么不适)|最想解决哪/u.test(question))
        || (known('起病方式') && /起病方式|(?:突然|突发).*(?:逐渐|渐进|慢慢)|(?:逐渐|渐进|慢慢).*突然/u.test(question))
        || (known('病程') && !/每次|单次/u.test(question) && /什么时候开始|多久前开始|持续多久了|几周前|什么时候出现/u.test(question))
        || (known('患耳侧别') && /哪只耳|哪侧耳|哪边耳|单侧.*双侧/u.test(question))
    }
    let feedback = ''
    const validateTurn = (value: unknown) => {
      if (!isTurn || !isValidAgentTurnLlmOutput(value, input) || !value || typeof value !== 'object') {
        feedback = '每轮只提一个问题。检查工具与组件类型、标题、选项去重、色值和否认摘要是否匹配。'
        return false
      }
      const interpretation = 'interpretation' in value ? groundedInterpretation(value.interpretation, patientText, prior) : undefined
      if ('interpretation' in value && !interpretation) {
        feedback = '请重新核对 interpretation。每条 quote 必须逐字来自本轮患者文字。value 可作同义归类，药名和数值按原文记录。无依据时留空。'
        return false
      }
      if (interpretation && 'assistantMessage' in value && typeof value.assistantMessage === 'string') {
        const { intent, nextField } = interpretation
        if ((intent === 'finish' && (!('action' in value) || value.action !== 'complete' || !patientText || nextField || plan?.interruption)) || (intent === 'question' && !('keepCurrentWidgets' in value && value.keepCurrentWidgets))
          || (safetyFields.has(nextField) && safetyField(value.assistantMessage) !== nextField)) {
          feedback = '意图、下一问字段与患者原话或实际问句不一致。仅患者明确要求结束时使用 finish，纯问题需保留原卡。'
          return false
        }
        const answered = interpretation.facts.some(f => f.field === nextField)
          || prior?.facts.some(f => f.field === nextField && f.status !== 'conflict')
        if (answered && ['病程', '患耳侧别', '起病方式', '单次发作时长'].includes(nextField)) {
          feedback = '该时间或侧别字段已回答，请改问其他缺失字段。'
          return false
        }
      }
      if ('action' in value && value.action === 'ask' && 'keepCurrentWidgets' in value && !value.keepCurrentWidgets
        && 'assistantMessage' in value && typeof value.assistantMessage === 'string' && repeated(value.assistantMessage)) {
        feedback = '本轮问题重复询问了已核实的字段，请根据 patientFacts 选择尚未回答的内容。'
        return false
      }
      return true
    }
    let reason: PrevisitChatDetail['turns'][number]['reason']

    if (!result && this.#ai !== undefined) {
      const controller = new AbortController()
      const timeoutMs = isTurn ? this.#turnAiTimeoutMs : this.#aiTimeoutMs
      const timeout = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const signal = stream ? AbortSignal.any([controller.signal, stream.signal]) : controller.signal
        if (runner && isTurn) {
          const agent = bindPrevisitTools(context, input, clinicalContext, prior, patientText)
          const assistantMessage = await runner({
            systemPrompt: agent.systemPrompt, userPayload: agent.userPayload, tools: agent.tools,
            execute: agent.execute, signal,
            cacheRetention: input.imageExcerpts ? 'none' : 'short',
            onCall: input.imageExcerpts ? undefined : call => calls.push(call),
            onPreview: stream ? text => {
              exposed = true
              stream.onPreview(text)
            } : undefined,
            usageContext: {
              workspaceId: session.workspaceId, epoch: session.epoch,
              taskId: `previsit-assist:${session.sessionId}:turn:${input.turnNumber}:${randomUUID()}`,
              caseId: visit.caseId, stage: 'previsit', trigger: 'manual',
              sources: [{ kind: 'case', id: visit.caseId, relationship: 'trigger' }],
            },
          })
          signal.throwIfAborted()
          const completed = agent.finish(assistantMessage)
          plan = completed.plan
          result = completed.response
          nativeTool = completed.selected
          nativeAnswered = true
        } else {
          const isFollowUps = input.mode === 'followups'
          const isTurnInterjection = plan?.interruption
          let previous = ''
          const onPartialJson = (snapshot: unknown) => {
            if (!stream || !isTurn || signal.aborted || finish || plan?.clarification) return
            const text = previsitTurnPreview(snapshot, input)
            if (text === previous || (text.includes('？') && repeated(text))) return
            previous = text
            stream.onPreview(text)
          }
          const completion = await this.#ai.completeJson({
            // Image excerpts are transient. Do not persist the model request in chat snapshots.
            ...(isTurn && input.imageExcerpts ? {} : { onCall: (call: ModelCallDetail) => calls.push(call) }),
            ...(stream && isTurn ? { onPartialJson } : {}),
            sessionId: session.sessionId,
            jsonSchema: isTurnInterjection
              ? PREVISIT_INTERJECT_TURN_JSON_SCHEMA
              : isTurn
                ? PREVISIT_AGENT_TURN_JSON_SCHEMA
                : (isFollowUps ? PREVISIT_LLM_FOLLOWUPS_JSON_SCHEMA : PREVISIT_LLM_INTERJECT_JSON_SCHEMA),
            schemaName: 'previsit_intake_assist',
            systemPrompt: plan?.prompt ?? (isFollowUps ? PREVISIT_FOLLOWUPS_SYSTEM_PROMPT : PREVISIT_INTERJECT_SYSTEM_PROMPT),
            userPayload: plan && !plan.interruption ? {
              ...plan.payload, patientFacts: prior?.facts ?? [], awaiting: prior?.awaiting,
            } : plan?.payload ?? buildDesensitizedAssistPayload(context, input),
            validationFeedback: () => feedback,
            signal,
            validate: value => (
              isTurnInterjection
                ? isValidInterjectTurnLlmOutput(value)
                : isTurn
                  ? validateTurn(value)
                  : (isFollowUps
                      ? isValidLlmFollowUpOutput(value)
                      : isValidLlmInterjectOutput(value))
            ),
            usageContext: {
              workspaceId: session.workspaceId,
              epoch: session.epoch,
              taskId: `previsit-assist:${session.sessionId}:${input.mode}${isTurn ? `:${input.turnNumber}` : ''}${isTurnInterjection ? ':q' : ''}:${randomUUID()}`,
              caseId: visit.caseId,
              stage: 'previsit',
              trigger: 'manual',
              sources: [{ kind: 'case', id: visit.caseId, relationship: 'trigger' }],
            },
          })
          if (completion !== undefined && !signal.aborted) {
            if (isTurn && !isTurnInterjection) {
              const raw: unknown = JSON.parse(completion.content)
              if (!validateTurn(raw)) {
                reason = 'validation'
              } else if (raw && typeof raw === 'object' && 'interpretation' in raw) {
                const interpretation = groundedInterpretation(raw.interpretation, patientText, prior)
                plan = preparePrevisitTurn(context, input, clinicalContext, prior, patientText, interpretation)
              }
            }
            result = reason === 'validation' ? undefined : isTurnInterjection
              ? buildLlmInterjectTurnResponse(completion.content)
              : isTurn
                ? buildLlmAgentTurnResponse(completion.content, context, input)
                : (isFollowUps
                    ? buildLlmFollowUpsResponse(completion.content)
                    : buildLlmInterjectResponse(completion.content))
          }
        }
      } catch (error) {
        stream?.signal.throwIfAborted()
        // Once a patient has seen text, terminate a failed stream instead of replacing it with another answer.
        if (exposed) throw new Error('预问诊回复中断，请重试')
        reason = controller.signal.aborted ? 'timeout' : 'failure'
        // Patient-facing strict resilience: timeout, quota, or provider outage falls back cleanly to rules.
        if (process.env.VITEST === undefined) {
          const chain: Array<{ readonly name?: string; readonly code?: string; readonly httpStatus?: number }> = []
          let cursor: unknown = error
          for (let depth = 0; depth < 5 && cursor !== null && typeof cursor === 'object'; depth += 1) {
            const node = cursor as { readonly name?: string; readonly code?: string; readonly httpStatus?: number; readonly cause?: unknown }
            chain.push({
              ...(node.name ? { name: node.name } : {}),
              ...(node.code ? { code: node.code } : {}),
              ...(node.httpStatus !== undefined ? { httpStatus: node.httpStatus } : {}),
            })
            cursor = node.cause
          }
          console.warn('[previsit-assist] fallback to rules', {
            mode: input.mode,
            isInterjection: isTurn && input.isInterjection === true,
            chain,
          })
        }
      } finally {
        clearTimeout(timeout)
      }
    }

    stream?.signal.throwIfAborted()
    if (!plan && isTurn) plan = preparePrevisitTurn(context, input, clinicalContext, prior, patientText)
    if (plan && (this.chat.latestFacts(session)?.turn ?? 0) !== plan.state.turn - 1) {
      throw new PrevisitConflictError('已有更新的预问诊回答，请重新核对后发送')
    }
    const ending = finish || (plan?.interpretation?.intent === 'finish' && result?.action === 'complete')
    if (finish && isTurn && result?.action !== 'complete') result = buildSmartRuleAgentTurn(context, input, clinicalContext, plan?.state)
    if (!nativeAnswered && !ending && plan?.clarification) result = plan.clarification
    result ??= isTurn
      ? buildSmartRuleAgentTurn(context, input, clinicalContext, plan?.state)
      : buildRuleAssistResponse(context, input)
    let safetyOverride = false
    if (!nativeAnswered && isTurn && plan && !ending && result.action === 'complete') {
      const next = remainingSafetyTurn(input, plan.state, context.visitKind)
      if (next) {
        safetyOverride = true
        result = next
      }
    }
    if (session.trial === undefined) {
      this.#commands?.recordAuditEvent(
        createPatientChannelAuditActor(session),
        'outpatient.previsit.assist',
        {
          sessionId: session.sessionId,
          registrationId: session.scopeId,
          mode: input.mode,
          source: result.source,
          ...(plan ? { factRevision: plan.state.turn, factChanges: plan.state.changes } : {}),
          ...(result.action === undefined ? {} : { action: result.action }),
          ...(result.widgets === undefined ? {} : { widgetCount: result.widgets.length }),
          redFlagCount: result.redFlags.length,
        },
        'success',
        {
          action: 'R',
          entityReference: `PrevisitIntakeSession/${session.sessionId}`,
          entityRole: 'previsit-intake',
        },
      )
    }
    // Only a verified correction may supersede a patient's previously selected onset.
    if (isTurn && plan && !plan.interruption && !input.imageExcerpts) {
      const hasOnset = input.duration || input.agentFindings.some(item => /^(病程|起病时间)$/u.test(item.label))
      if (plan.correctedDuration || (hasOnset && result.factPatch?.inferredDuration)) {
        result = {
          ...result,
          factPatch: {
            positiveFindings: [], deniedFindings: [], ...result.factPatch,
            inferredDuration: plan.correctedDuration,
          },
        }
      }
    }
    if (isTurn && plan && !plan.interruption) result = applySafetyDraft(result, plan.state, prior, input)
    onFinal?.(result)
    if (isTurn && plan) {
      const last = calls.at(-1)
      if (last && result.source === 'rules' && !safetyOverride && !plan.clarification) {
        reason ??= 'validation'
        last.status = 'ERROR'
        last.errorMessage = reason === 'timeout' ? '请求超时' : reason === 'validation' ? '输出未通过校验' : '模型调用失败'
        last.response = []
      }
      this.chat.append(session, {
        turn: {
          trace: tracePrevisitTurn(plan, input, result, calls.map(call => call.id), nativeTool),
          patient: redactPrevisitText(input.latestUserMessage || '上传图片'),
          assistant: redactPrevisitText(result.assistantMessage ?? ''),
          options: (result.widgets ?? []).flatMap(widget => widget.kind === 'choice_cards'
            ? [...widget.options.map(option => option.title), ...(widget.denyLabel ? [widget.denyLabel] : [])].map(redactPrevisitText)
            : [redactPrevisitText(widget.title)]),
          source: result.source, reason, callId: last?.id,
        },
        calls,
      })
    }
    return result
  }

  bindForCase(context: RepositoryContext, caseId: string, now: string): number {
    const found = this.#cases.findRegistrationIdForCase(context, caseId)
    if (found === undefined) return 0
    const changes = this.#repository.bindByRegistration(context, {
      registrationId: found.registrationId,
      patientId: found.patientId,
      caseId,
      now,
    })
    if (changes > 0 && this.#onSessionClosed !== undefined) {
      try {
        const boundRows = this.#repository.listBoundByCaseId(context, caseId, found.patientId)
        for (const row of boundRows) {
          this.#onSessionClosed(row.session_id)
        }
      } catch {
        // Best-effort RAM cleanup must never block clinical bind.
      }
    }
    return changes
  }

  queueBadgesByRegistrationIds(
    context: RepositoryContext,
    registrationIds: readonly string[],
  ): Map<string, PrevisitQueueBadge> {
    const rows = this.#repository.listLatestByRegistrationIds(context, registrationIds)
    const badges = new Map<string, PrevisitQueueBadge>()
    for (const [registrationId, row] of rows) {
      badges.set(registrationId, toQueueBadge(row))
    }
    return badges
  }

  doctorSummary(
    workflowContext: OutpatientWorkflowContext,
    context: ActorContext,
    caseId: string,
  ): PrevisitSummary {
    workflowContext.assertRole(context, ['outpatient-doctor'])
    const outpatientCase = workflowContext.caseById(context, caseId)
    workflowContext.assertDoctorDepartmentAccess(context, caseId)
    if (outpatientCase.status === 'awaiting-triage' || outpatientCase.status === 'awaiting-doctor') {
      throw new WorkflowError('WORKFLOW_CONFLICT', '需先开始接诊后方可查看诊前预问诊小结')
    }
    workflowContext.assertCaseResponsibility(context, caseId)
    const rows = this.#repository.listBoundByCaseId(context, caseId, outpatientCase.patient_id)
    return previsitSummarySchema.parse({
      sessions: rows.map(row => ({
        sessionId: row.session_id,
        registrationId: row.registration_id,
        status: row.status,
        respondent: row.respondent,
        summary: row.summary,
        openingPrompt: row.opening_prompt,
        redFlags: [],
        pendingFollowUps: parsePrevisitFollowUpsJson(row.pending_follow_ups_json),
        clinicalDraft: parsePrevisitClinicalDraftJson(row.clinical_draft_json),
        attachments: parsePrevisitAttachmentsJson(row.attachments_json),
        content: parsePrevisitContentJson(row.content_json),
        submittedAt: row.submitted_at,
        boundAt: row.bound_at,
        updatedAt: row.updated_at,
      })),
    })
  }

  uploadAttachment(
    session: PatientChannelSession,
    input: PrevisitAttachmentUploadInput,
  ): PrevisitIntakeView {
    if (this.#attachmentStore === undefined) {
      throw new PrevisitAttachmentError('INVALID_INPUT', '当前环境未启用预问诊附件存储')
    }
    const kindParsed = previsitUploadableAttachmentKindSchema.safeParse(input.kind)
    if (!kindParsed.success) {
      throw new PrevisitAttachmentError('INVALID_INPUT', '仅支持上传外院报告、化验单或药盒/处方资料')
    }
    if (input.bytes.byteLength === 0) {
      throw new PrevisitAttachmentError('INVALID_INPUT', '上传文件不能为空')
    }
    if (input.bytes.byteLength > PREVISIT_MAX_ATTACHMENT_BYTES) {
      throw new PrevisitAttachmentError('PAYLOAD_TOO_LARGE', '单个附件不能超过 5 MB，请压缩后重试')
    }
    const mimeType = sniffPrevisitAttachmentMimeType(input.bytes)
    if (mimeType === undefined) {
      throw new PrevisitAttachmentError('INVALID_INPUT', '仅支持 JPG、PNG、WebP 图片或 PDF 报告')
    }

    const attachmentId = randomUUID()
    const attachmentRef = previsitAttachmentRefSchema.parse({
      attachmentId,
      kind: kindParsed.data,
      label: sanitizeAttachmentLabel(input.label, kindParsed.data),
      mimeType,
      sizeBytes: input.bytes.byteLength,
      uploadedAt: session.now,
    })

    // Write file to Zone 2 disk before transaction; roll back file immediately if transaction rejects.
    this.#attachmentStore.save({
      sessionId: session.sessionId,
      attachmentId,
      mimeType,
      bytes: input.bytes,
    })

    try {
      if (session.trial !== undefined) {
        const visit = this.#assertOpenVisit(session)
        const context = this.#buildDesensitizedContext(session, visit)
        const existing = this.#trialIntakes.get(session.sessionId)
        let saved: PrevisitIntakeRow
        if (existing === undefined) {
          saved = {
            workspace_id: session.workspaceId,
            epoch: session.epoch,
            session_id: session.sessionId,
            patient_id: session.patientId,
            registration_id: session.scopeId,
            case_id: null,
            department_id: session.departmentId,
            visit_date: session.visitDate,
            status: 'active',
            respondent: 'self',
            content_json: JSON.stringify({ kind: 'visual-v1' }),
            summary: '',
            opening_prompt: '',
            red_flags_json: '[]',
            pending_follow_ups_json: '[]',
            clinical_draft_json: '{}',
            attachments_json: JSON.stringify([attachmentRef]),
            revision: 1,
            submitted_at: null,
            bound_at: null,
            updated_at: session.now,
          }
        } else {
          if (
            existing.patient_id !== session.patientId
            || existing.registration_id !== session.scopeId
            || (existing.status !== 'active' && existing.status !== 'submitted')
          ) {
            throw new PrevisitConflictError('预问诊会话状态已变化，请刷新后重试')
          }
          const current = parsePrevisitAttachmentsJson(existing.attachments_json)
          if (current.length >= PREVISIT_MAX_ATTACHMENTS) {
            throw new PrevisitAttachmentError(
              'INVALID_INPUT',
              `单次预问诊最多上传 ${PREVISIT_MAX_ATTACHMENTS} 份资料`,
            )
          }
          saved = {
            ...existing,
            attachments_json: JSON.stringify([...current, attachmentRef]),
            revision: existing.revision + 1,
            updated_at: session.now,
          }
        }
        this.#trialIntakes.set(session.sessionId, saved)
        return this.#toIntakeView(saved, context, this.#buildQueueStatus(session), session)
      }
      return this.#unit.runInTransaction(() => {
        const visit = this.#assertOpenRegistration(session)
        const context = this.#buildDesensitizedContext(session, visit)
        const saved = this.#repository.appendAttachment(
          session,
          attachmentRef,
          session.now,
          PREVISIT_MAX_ATTACHMENTS,
        )
        if (saved === 'limit-exceeded') {
          throw new PrevisitAttachmentError(
            'INVALID_INPUT',
            `单次预问诊最多上传 ${PREVISIT_MAX_ATTACHMENTS} 份资料`,
          )
        }
        if (saved === undefined) {
          throw new PrevisitConflictError('预问诊会话状态已变化，请刷新后重试')
        }
        this.#commands?.recordAuditEvent(
          createPatientChannelAuditActor(session),
          'outpatient.previsit.attachment.upload',
          {
            sessionId: session.sessionId,
            registrationId: session.scopeId,
            attachmentId,
            kind: attachmentRef.kind,
            mimeType,
            sizeBytes: input.bytes.byteLength,
          },
          'success',
          {
            action: 'E',
            entityReference: `PrevisitIntakeSession/${session.sessionId}`,
            entityRole: 'previsit-intake',
          },
        )
        const queue = this.#buildQueueStatus(session)
        return this.#toIntakeView(saved, context, queue, session)
      })
    } catch (error) {
      this.#attachmentStore.remove({
        sessionId: session.sessionId,
        attachmentId,
        mimeType,
      })
      throw error
    }
  }

  visionAllowedAttachmentIds(view: PrevisitIntakeView): string[] {
    const vision = this.#vision
    if (!vision || view.status !== 'active') return []
    return view.attachments
      .filter(ref => ref.mimeType && vision.allows({ ref, mimeType: ref.mimeType }))
      .map(ref => ref.attachmentId)
  }

  readAttachment(session: PatientChannelSession, attachmentId: string): PrevisitAttachmentBinary {
    this.#assertOpenVisit(session)
    if (this.#attachmentStore === undefined) {
      throw new PrevisitAttachmentError('NOT_FOUND', '附件不存在')
    }
    const row = session.trial !== undefined
      ? this.#trialIntakes.get(session.sessionId)
      : this.#repository.findBySessionId(session, session.sessionId)
    if (
      row === undefined
      || row.patient_id !== session.patientId
      || row.registration_id !== session.scopeId
      || row.status === 'bound'
      || row.status === 'expired'
    ) {
      throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
    }
    const ref = parsePrevisitAttachmentsJson(row.attachments_json).find(item => item.attachmentId === attachmentId)
    if (ref === undefined || ref.mimeType === undefined) {
      throw new PrevisitAttachmentError('NOT_FOUND', '未找到对应附件')
    }
    const bytes = this.#attachmentStore.read({
      sessionId: row.session_id,
      attachmentId: ref.attachmentId,
      mimeType: ref.mimeType,
    })
    if (bytes === undefined) {
      throw new PrevisitAttachmentError('NOT_FOUND', '附件文件已失效或不存在')
    }
    const attachment = { ref, mimeType: ref.mimeType, bytes }
    const visionAllowed = row.status === 'active' && this.#vision?.allows(attachment) === true
    return { ...attachment, visionAllowed }
  }

  async recognizeAttachment(
    session: PatientChannelSession,
    input: PrevisitRecognitionInput,
    reauthenticate: () => PatientChannelSession,
    signal: AbortSignal,
  ): Promise<PrevisitRecognitionResult> {
    const vision = this.#vision
    if (!vision) {
      throw new PrevisitAttachmentError('INVALID_INPUT', '未启用图片识别')
    }
    const assertCurrent = () => {
      const current = reauthenticate()
      const row = current.trial !== undefined
        ? this.#trialIntakes.get(current.sessionId)
        : this.#repository.findBySessionId(current, current.sessionId)
      if (current.sessionId !== session.sessionId || row?.status !== 'active' || row.revision !== input.expectedRevision) {
        throw new PrevisitConflictError('资料已变化，请关闭预览后重新打开')
      }
      return this.#assertOpenVisit(current)
    }
    const { caseId } = assertCurrent()
    const attachment = this.readAttachment(session, input.attachmentId)
    if (!attachment.visionAllowed) {
      throw new PrevisitAttachmentError('INVALID_INPUT', '当前附件不支持识别，可供接诊医生查看')
    }
    const tool = bindPrevisitRecognitionTool({
      session, vision, assertCurrent, signal, timeoutMs: this.#turnAiTimeoutMs,
      attachment, caseId, expectedRevision: input.expectedRevision,
    })
    let delivered = false
    try {
      const result = await tool.execute(input)
      delivered = result.status === 'recognized'
      return result
    } finally {
      if (session.trial === undefined) {
        this.#commands?.recordAuditEvent(
          createPatientChannelAuditActor(session), 'outpatient.previsit.attachment.recognize',
          { sessionId: session.sessionId, attachmentId: input.attachmentId, kind: attachment.ref.kind },
          delivered ? 'success' : 'failed',
          { action: 'R', entityReference: `PrevisitIntakeSession/${session.sessionId}`, entityRole: 'previsit-intake' },
        )
      }
    }
  }

  deleteAttachment(session: PatientChannelSession, attachmentId: string): PrevisitIntakeView {
    const result = session.trial !== undefined
      ? (() => {
          const visit = this.#assertOpenVisit(session)
          const context = this.#buildDesensitizedContext(session, visit)
          const existing = this.#trialIntakes.get(session.sessionId)
          if (
            existing === undefined
            || existing.patient_id !== session.patientId
            || existing.registration_id !== session.scopeId
            || (existing.status !== 'active' && existing.status !== 'submitted')
          ) {
            throw new PrevisitAttachmentError('NOT_FOUND', '未找到可删除的附件')
          }
          const current = parsePrevisitAttachmentsJson(existing.attachments_json)
          const removed = current.find(item => item.attachmentId === attachmentId)
          if (removed === undefined) {
            throw new PrevisitAttachmentError('NOT_FOUND', '未找到可删除的附件')
          }
          const updated: PrevisitIntakeRow = {
            ...existing,
            attachments_json: JSON.stringify(current.filter(item => item.attachmentId !== attachmentId)),
            revision: existing.revision + 1,
            updated_at: session.now,
          }
          this.#trialIntakes.set(session.sessionId, updated)
          return {
            view: this.#toIntakeView(updated, context, this.#buildQueueStatus(session), session),
            removedRef: removed,
          }
        })()
      : this.#unit.runInTransaction(() => {
          const visit = this.#assertOpenRegistration(session)
          const context = this.#buildDesensitizedContext(session, visit)
          const removed = this.#repository.removeAttachment(session, attachmentId, session.now)
          if (removed === undefined) {
            throw new PrevisitAttachmentError('NOT_FOUND', '未找到可删除的附件')
          }
          this.#commands?.recordAuditEvent(
            createPatientChannelAuditActor(session),
            'outpatient.previsit.attachment.delete',
            {
              sessionId: session.sessionId,
              registrationId: session.scopeId,
              attachmentId,
              kind: removed.removed.kind,
            },
            'success',
            {
              action: 'E',
              entityReference: `PrevisitIntakeSession/${session.sessionId}`,
              entityRole: 'previsit-intake',
            },
          )
          const queue = this.#buildQueueStatus(session)
          return {
            view: this.#toIntakeView(removed.row, context, queue, session),
            removedRef: removed.removed,
          }
        })
    if (result.removedRef.mimeType !== undefined) {
      this.#attachmentStore?.remove({
        sessionId: session.sessionId,
        attachmentId: result.removedRef.attachmentId,
        mimeType: result.removedRef.mimeType,
      })
    }
    return result.view
  }

  doctorAttachment(
    workflowContext: OutpatientWorkflowContext,
    context: ActorContext,
    caseId: string,
    attachmentId: string,
  ): PrevisitAttachmentBinary {
    workflowContext.assertRole(context, ['outpatient-doctor'])
    const outpatientCase = workflowContext.caseById(context, caseId)
    workflowContext.assertDoctorDepartmentAccess(context, caseId)
    if (outpatientCase.status === 'awaiting-triage' || outpatientCase.status === 'awaiting-doctor') {
      throw new WorkflowError('WORKFLOW_CONFLICT', '需先开始接诊后方可查看患者上传附件')
    }
    workflowContext.assertCaseResponsibility(context, caseId)
    if (this.#attachmentStore === undefined) {
      throw new PrevisitAttachmentError('NOT_FOUND', '当前环境未启用附件存储')
    }
    const rows = this.#repository.listBoundByCaseId(context, caseId, outpatientCase.patient_id)
    for (const row of rows) {
      const ref = parsePrevisitAttachmentsJson(row.attachments_json).find(item => item.attachmentId === attachmentId)
      if (ref !== undefined && ref.mimeType !== undefined) {
        const bytes = this.#attachmentStore.read({
          sessionId: row.session_id,
          attachmentId: ref.attachmentId,
          mimeType: ref.mimeType,
        })
        if (bytes === undefined) {
          throw new PrevisitAttachmentError('NOT_FOUND', '附件文件不存在')
        }
        return { ref, mimeType: ref.mimeType, bytes }
      }
    }
    throw new PrevisitAttachmentError('NOT_FOUND', '未找到对应预问诊附件')
  }
}
