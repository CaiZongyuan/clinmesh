import {
  previsitContentSchema,
  previsitIntakeContextSchema,
  previsitIntakeViewSchema,
  previsitQueueBadgeSchema,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitIntakeContext,
  type PrevisitIntakeSubmitInput,
  type PrevisitIntakeView,
  type PrevisitQueueBadge,
} from '@clinmesh/contracts/patient-channel'
import { previsitSummarySchema, type PrevisitSummary } from '@clinmesh/contracts/previsit-summary'
import {
  SqliteUnitOfWork,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { OutpatientCatalogPort, PrevisitAiPort } from '../ports.ts'
import {
  IdentityError,
  createPatientChannelAuditActor,
  type PatientChannelSession,
} from '../../identity/ports.ts'
import {
  PREVISIT_FOLLOWUPS_SYSTEM_PROMPT,
  PREVISIT_INTERJECT_SYSTEM_PROMPT,
  PREVISIT_LLM_FOLLOWUPS_JSON_SCHEMA,
  PREVISIT_LLM_INTERJECT_JSON_SCHEMA,
  buildDesensitizedAssistPayload,
  buildRuleAssistResponse,
  buildSafeLlmFollowUpsResponse,
  buildSafeLlmInterjectResponse,
  isValidSafeLlmFollowUpOutput,
  isValidSafeLlmInterjectOutput,
} from '../domain/previsit-ai.ts'
import {
  PrevisitConflictError,
  buildPrevisitArtifacts,
  classifyPrevisitAgeBand,
  normalizePrevisitSex,
} from '../domain/previsit.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientCaseRepository } from '../infra/outpatient-case-repository.ts'
import {
  PrevisitRepository,
  parsePrevisitAttachmentsJson,
  parsePrevisitClinicalDraftJson,
  parsePrevisitContentJson,
  parsePrevisitFollowUpsJson,
  parsePrevisitRedFlagsJson,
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
  readonly aiTimeoutMs?: number | undefined
}

function toQueueBadge(row: PrevisitIntakeRow): PrevisitQueueBadge {
  const preview = row.summary.trim()
  const redFlags = parsePrevisitRedFlagsJson(row.red_flags_json)
  return previsitQueueBadgeSchema.parse({
    status: row.status,
    respondent: row.respondent,
    submittedAt: row.submitted_at,
    summaryPreview: preview.length > 0 ? preview.slice(0, 64) : null,
    redFlags,
    hasRedFlags: redFlags.length > 0,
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
  #ai: PrevisitAiPort | undefined

  constructor(options: PrevisitServiceOptions) {
    this.#unit = new SqliteUnitOfWork({ database: options.database })
    this.#cases = options.cases
    this.#fhir = options.fhir
    this.#catalog = options.catalog
    this.#commands = options.commands
    this.#repository = options.repository ?? new PrevisitRepository(options.database)
    this.#ai = options.ai
    this.#aiTimeoutMs = options.aiTimeoutMs ?? 2_500
  }

  attachAi(ai: PrevisitAiPort | undefined): void {
    this.#ai = ai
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

  #toIntakeView(row: PrevisitIntakeRow, context: PrevisitIntakeContext): PrevisitIntakeView {
    const content = previsitContentSchema.safeParse(parsePrevisitContentJson(row.content_json))
    return previsitIntakeViewSchema.parse({
      context,
      status: row.status === 'submitted' ? 'submitted' : 'active',
      revision: row.revision,
      respondent: row.respondent,
      content: content.success ? content.data : null,
      summary: row.summary,
      redFlags: parsePrevisitRedFlagsJson(row.red_flags_json),
      attachments: parsePrevisitAttachmentsJson(row.attachments_json),
      submittedAt: row.submitted_at,
    })
  }

  read(session: PatientChannelSession): PrevisitIntakeView {
    const visit = this.#assertOpenRegistration(session)
    const context = this.#buildDesensitizedContext(session, visit)
    const row = this.#repository.findBySessionId(session, session.sessionId)
    if (row === undefined) {
      return previsitIntakeViewSchema.parse({
        context,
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
    return this.#toIntakeView(row, context)
  }

  write(session: PatientChannelSession, input: PrevisitIntakeSubmitInput): PrevisitIntakeView {
    return this.#unit.runInTransaction(() => {
      const visit = this.#assertOpenRegistration(session)
      const context = this.#buildDesensitizedContext(session, visit)
      const artifacts = buildPrevisitArtifacts(input.respondent, input.content, context)
      const status = input.action === 'save' ? 'active' : 'submitted'
      const saved = this.#repository.upsertPlaceholder(session, {
        expectedRevision: input.expectedRevision,
        respondent: input.respondent,
        content: input.content,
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
      return this.#toIntakeView(saved, context)
    })
  }

  async assist(
    session: PatientChannelSession,
    input: PrevisitAssistInput,
  ): Promise<PrevisitAssistResponse> {
    const visit = this.#assertOpenRegistration(session)
    const context = this.#buildDesensitizedContext(session, visit)
    const ruleBaseline = buildRuleAssistResponse(context, input)
    let result: PrevisitAssistResponse = ruleBaseline

    if (this.#ai !== undefined) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), this.#aiTimeoutMs)
      try {
        const isFollowUps = input.mode === 'followups'
        const completion = await this.#ai.completeJson({
          jsonSchema: isFollowUps ? PREVISIT_LLM_FOLLOWUPS_JSON_SCHEMA : PREVISIT_LLM_INTERJECT_JSON_SCHEMA,
          schemaName: 'previsit_intake_assist',
          systemPrompt: isFollowUps ? PREVISIT_FOLLOWUPS_SYSTEM_PROMPT : PREVISIT_INTERJECT_SYSTEM_PROMPT,
          userPayload: buildDesensitizedAssistPayload(context, input),
          signal: controller.signal,
          validate: value => (
            isFollowUps
              ? isValidSafeLlmFollowUpOutput(value)
              : isValidSafeLlmInterjectOutput(value)
          ),
          usageContext: {
            workspaceId: session.workspaceId,
            epoch: session.epoch,
            taskId: `previsit-assist:${session.sessionId}:${input.mode}`,
            caseId: visit.caseId,
            stage: 'previsit',
            trigger: 'manual',
            sources: [{ kind: 'case', id: visit.caseId, relationship: 'trigger' }],
          },
        })
        const safeLlm = isFollowUps
          ? buildSafeLlmFollowUpsResponse(completion.content, ruleBaseline)
          : buildSafeLlmInterjectResponse(completion.content, ruleBaseline)
        if (safeLlm !== undefined) {
          result = safeLlm
        }
      } catch {
        // Patient-facing strict resilience: timeout, quota, or provider outage falls back cleanly to rules.
      } finally {
        clearTimeout(timeout)
      }
    }

    this.#commands?.recordAuditEvent(
      createPatientChannelAuditActor(session),
      'outpatient.previsit.assist',
      {
        sessionId: session.sessionId,
        registrationId: session.scopeId,
        mode: input.mode,
        source: result.source,
        redFlagCount: result.redFlags.length,
      },
      'success',
      {
        action: 'R',
        entityReference: `PrevisitIntakeSession/${session.sessionId}`,
        entityRole: 'previsit-intake',
      },
    )
    return result
  }

  bindForCase(context: RepositoryContext, caseId: string, now: string): number {
    const found = this.#cases.findRegistrationIdForCase(context, caseId)
    if (found === undefined) return 0
    return this.#repository.bindByRegistration(context, {
      registrationId: found.registrationId,
      patientId: found.patientId,
      caseId,
      now,
    })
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
        redFlags: parsePrevisitRedFlagsJson(row.red_flags_json),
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
}
