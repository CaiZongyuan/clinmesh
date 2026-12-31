import { registerClockCalibration } from './infra/clock-calibration.ts'
import { readPrevisitRecords } from './application/previsit-records.ts'
import { PREVISIT_TASK_PORT } from '../previsit/ports.ts'
import type { PatientChannelSession } from '../identity/ports.ts'
import type { PatientRoleCard } from '@clinmesh/contracts/patient-channel'
import { IntakeService, rowSchema } from './application/previsit.ts'
import { previsitRoutes } from './http/previsit.ts'
import { roleplayRoutes } from './http/roleplay.ts'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import { CLINICAL_REPORTED_FACTS_PORT, PACK_SELECTION_PORT } from '../clinical-evidence/ports.ts'
import { hasReturnOrigin, patientSummary } from './domain/outpatient-rules.ts'
import { allocateRegistrationNumber } from '../../infrastructure/sqlite/registration-numbering.ts'
import { WorkspaceRepository } from '../../infrastructure/sqlite/workspace-repository.ts'
import {
  AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT,
  AuditQuery,
  ClinicalRequestContextRepository,
  createDisabledPortProxy,
  getTablesByOwner,
  KERNEL_MODEL_EXECUTION_PORT,
  ModuleDisabledError,
  PATIENT_ENCOUNTER_FEED_PORT,
  resolveActorKind,
  resolveEffectivePaymentGatePolicy,
  shouldRegisterInternalCapabilityPort,
  type KernelModelExecutionPort,
  type ModuleDefinition,
  type ModuleLinkContext,
  type PortToken,
} from '../../kernel/index.ts'
import {
  BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK,
  BILLING_OUTPATIENT_PEER_PORT,
  BILLING_PORT,
  type BillingPort,
} from '../billing/ports.ts'
import {
  CDS_OUTPATIENT_PEER_PORT,
  CDS_PORT,
  type CdsPort,
} from '../cds/ports.ts'
import {
  CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT,
  CLINICAL_EVIDENCE_PORT,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  type OutpatientSubjectResolverPort,
} from '../clinical-evidence/ports.ts'
import {
  DIAGNOSTICS_OUTPATIENT_PEER_PORT,
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  type DiagnosticsPort,
} from '../diagnostics/ports.ts'
import {
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  REFERENCE_DATA_PORT,
} from '../hospital-catalog/index.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_WRITE_PORT,
  IDENTITY_PORT,
  OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT,
  PATIENT_CHANNEL_PORT,
  OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
} from '../identity/ports.ts'
import {
  PHARMACY_OUTPATIENT_PEER_PORT,
  PHARMACY_PORT,
  type PharmacyPort,
} from '../pharmacy/ports.ts'
import { ConsultationReplyAttempts } from './application/consultation-reply-attempts.ts'
import {
  createInternalPatientEncounterFeedProvider,
} from './application/narrow-ports.ts'
import { OutpatientCaseSourceService } from './application/outpatient-case-source-service.ts'
import { OutpatientClinicalDocumentService } from './application/outpatient-clinical-document-service.ts'
import { OutpatientConsultationService } from './application/outpatient-consultation-service.ts'
import { OutpatientDiagnosisService } from './application/outpatient-diagnosis-service.ts'
import { OutpatientRegistrationService } from './application/outpatient-registration-service.ts'
import { OutpatientService } from './application/outpatient-service.ts'
import { OutpatientTriageService } from './application/outpatient-triage-service.ts'
import { OutpatientWorkflowContext } from './application/outpatient-workflow-context.ts'
import { WorkflowError } from './domain/workflow-error.ts'
import { createOutpatientRouter } from './http/routes.ts'
import { createOutpatientAccessContributor } from './infra/outpatient-access-contributor.ts'
import { OutpatientCaseRepository } from './infra/outpatient-case-repository.ts'
import { OutpatientConsultationRepository } from './infra/outpatient-consultation-repository.ts'
import { OutpatientDiagnosisRepository } from './infra/outpatient-diagnosis-repository.ts'
import { OutpatientDocumentRepository } from './infra/outpatient-document-repository.ts'
import {
  OUTPATIENT_CHANGESET_EXECUTOR_PORT,
  OUTPATIENT_CONSULTATION_DIALOGUE_PORT,
  OUTPATIENT_INPATIENT_PEER_PORT,
  OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT,
  OUTPATIENT_MEDICATION_CONCLUSION_PORT,
  OUTPATIENT_PORT,
  OUTPATIENT_RETURN_VISIT_PORT,
  OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT,
  OUTPATIENT_REPORT_CLOSURE_PORT,
  OUTPATIENT_SCOPE_LOOKUP_PORT,
  OUTPATIENT_SIMULATION_PORT,
  PREVISIT_CLINICAL_CONTEXT_PORT,
  type OutpatientCatalogPort,
  type OutpatientExternalContextPort,
  type OutpatientInpatientPeerPort,
  type OutpatientPort,
  type OutpatientSimulationPort,
  type PrevisitClinicalContextPort,
} from './ports.ts'

export interface CreateOutpatientModuleOptions {
  readonly previsitSimulationMode?: 'summary' | 'dialogue'
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly outpatient?: OutpatientPort | undefined
  readonly now?: (() => Date) | undefined
  readonly tokenSecret?: string | undefined
}

const OUTPATIENT_OWNED_TABLES = getTablesByOwner('outpatient')

const OUTPATIENT_MODULE_METADATA = {
  id: 'outpatient',
  registerClockCalibration,
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'clinical-evidence'],
  optionalConsumes: ['previsit', 'cds', 'diagnostics', 'pharmacy', 'billing', 'inpatient'],
  ownedTables: OUTPATIENT_OWNED_TABLES,
  providesPorts: [
    OUTPATIENT_PORT,
    OUTPATIENT_RETURN_VISIT_PORT,
    OUTPATIENT_CHANGESET_EXECUTOR_PORT,
    OUTPATIENT_SUBJECT_RESOLVER_PORT,
    OUTPATIENT_MEDICATION_CONCLUSION_PORT,
    OUTPATIENT_REPORT_CLOSURE_PORT,
    CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT,
    BILLING_OUTPATIENT_PEER_PORT,
    CDS_OUTPATIENT_PEER_PORT,
    DIAGNOSTICS_OUTPATIENT_PEER_PORT,
    PHARMACY_OUTPATIENT_PEER_PORT,
    OUTPATIENT_SCOPE_LOOKUP_PORT,
    OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
  ],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    CLINICAL_EVIDENCE_PORT,
  ],
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createUnlinkedPortPlaceholder<T extends object>(token: PortToken<T>): T {
  return createDisabledPortProxy<T>(token.id, token.owner)
}

function createOutpatientSubjectResolver(
  cases: OutpatientCaseRepository | undefined,
  consultations?: OutpatientConsultationRepository,
): OutpatientSubjectResolverPort {
  return {
    listOpenVisits: (scope, patientId) => cases?.listOpenPackVisits(scope, patientId).map(row => ({ ...row, kind: 'outpatient' as const })) ?? [],
    readPatientTurn(actor, visit, sessionId, turn) {
      if (sessionId === visit.caseId) {
        return consultations?.listConsultationTurns(actor, visit.caseId)
          .find(row => row.sequence === turn && row.kind === 'text' && row.speaker === 'patient'
            && row.source !== 'persona-opening')?.message_text
      }
      const session = cases?.boundPrevisit(actor, visit.caseId, visit.patientId)
        .map(row => rowSchema.parse(row))
        .find(row => row.session_id === sessionId && row.visit_id === visit.registrationId)
      const answer = session?.turns_json[turn - 1]?.answer.value
      return typeof answer === 'string' ? answer : undefined
    },
    resolveOutpatientSubject(scope, caseId) {
      if (cases === undefined) return undefined
      const row = cases.findSubjectBinding(scope, caseId)
      if (row === undefined) return undefined
      return {
        caseId: row.case_id,
        visitTypeId: row.visit_type_id ?? undefined,
        registrationId: row.registration_id ?? undefined,
        triage: row.triage_id && row.triage_version && row.chief_complaint ? { id: row.triage_id, version: row.triage_version, chiefComplaint: row.chief_complaint } : undefined,
        writable: !['completed', 'cancelled', 'awaiting-triage', 'awaiting-doctor'].includes(row.status),
        departmentId: row.department_id,
        encounterId: row.encounter_id,
        patientId: row.patient_id,
        arrivedAt: row.arrived_at,
        ...(row.source_case_id === null ? {} : { revisitSourceCaseId: row.source_case_id }),
      }
    },
    listPatientOutpatientEncounters(scope, patientId) {
      if (cases === undefined) return []
      return cases.listPatientOutpatientEncounters(scope, patientId)
    },
  }
}

function linkOutpatientHooks(
  context: ModuleLinkContext,
  outpatient: OutpatientPort,
  cases?: OutpatientCaseRepository,
  workflowContext?: OutpatientWorkflowContext,
): void {
  const inTransactionHooks = context.kernel.inTransactionHooks
  if (inTransactionHooks === undefined) {
    throw new Error(
      'outpatient module requires kernel.inTransactionHooks during link() to subscribe to diagnostics.report-published and billing.outpatient-payment.settled',
    )
  }
  if (context.isModuleEnabled('diagnostics')) {
    inTransactionHooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload, hookContext) => {
        // 仅检验报告以报告卡形式注入门诊医患对话；功能检查、放射与病理报告不注入患者对话卡片。
        if (payload.kind !== 'laboratory') return
        outpatient.appendReportCardTurn(
          hookContext.transaction,
          payload.context,
          payload.caseId,
          {
            reportName: payload.reportName ?? '检验报告',
            reportReference: payload.reportReference,
          },
        )
      },
    })
  }
  if (context.isModuleEnabled('billing')) {
    inTransactionHooks.register(BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK, {
      subscriberModuleId: 'outpatient',
      handler: (payload) => {
        if (payload.category === 'medication' && workflowContext !== undefined) {
          workflowContext.reconcileCaseStatusAfterPrescriptionChange(
            payload.context,
            payload.caseId,
            payload.updatedAt,
            { paidPrescriptionId: payload.prescriptionId },
          )
          return
        }
        cases?.updateCaseStatus(payload.context, {
          caseId: payload.caseId,
          status: payload.nextStatus,
          updatedAt: payload.updatedAt,
        })
      },
    })
  }
}

export function createOutpatientModule(options: CreateOutpatientModuleOptions = {}): ModuleDefinition {
  if (options.outpatient !== undefined) {
    const injectedOutpatient = options.outpatient
    return {
      ...OUTPATIENT_MODULE_METADATA,
      providesPorts: [OUTPATIENT_PORT, OUTPATIENT_SUBJECT_RESOLVER_PORT],
      register(context) {
        const cases = context.unitOfWork === undefined
          ? undefined
          : new OutpatientCaseRepository(context.unitOfWork.database)
        context.ports.register(OUTPATIENT_PORT, injectedOutpatient, { providerModuleId: 'outpatient' })
        context.ports.register(
          OUTPATIENT_SUBJECT_RESOLVER_PORT,
          createOutpatientSubjectResolver(cases),
          { providerModuleId: 'outpatient' },
        )
        const identity = context.ports.resolve(IDENTITY_PORT)
        context.ports.resolve(HOSPITAL_CATALOG_PORT)
        context.ports.resolve(CLINICAL_EVIDENCE_PORT)
        context.mountRoutes('/', createOutpatientRouter({
          identity,
          outpatient: injectedOutpatient,
        }))
        return {
          healthCheck: () => ({
            ok: true,
            message: 'Outpatient module ready',
            details: { ownedTableCount: OUTPATIENT_OWNED_TABLES.length },
          }),
        }
      },
      link(context) {
        linkOutpatientHooks(context, injectedOutpatient)
      },
    }
  }

  return {
    ...OUTPATIENT_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(CLINICAL_EVIDENCE_PORT)
      const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_REPOSITORY_PORT)
      const referenceData = context.ports.tryResolve(REFERENCE_DATA_PORT)

      if (context.unitOfWork === undefined) {
        throw new Error('outpatient module self-assembly requires kernel unitOfWork')
      }
      const { businessClock, commands, database, fhir: rootFhir } = context.unitOfWork
      const fhir = rootFhir.forModule('outpatient')
      const workspaces = new WorkspaceRepository(database)
      const auditQuery = new AuditQuery(database)
      const requestContexts = new ClinicalRequestContextRepository(database)

      const cases = new OutpatientCaseRepository(database)
      const patientChannel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
      const previsitTasks = () => context.ports.tryResolve(PREVISIT_TASK_PORT)
      function patientPersona(session: PatientChannelSession) {
        if (context.worldMode !== 'sandbox' || context.capabilityScope !== 'full-hospital') return
        const outpatientCaseId = session.scopeKind === 'previsit' ? cases.previsitRegistration(session)?.caseId
          : session.scopeKind === 'roleplay' ? session.scopeId : undefined
        if (!outpatientCaseId) return
        const binding = externalContext.readOutpatientCaseSource(session, outpatientCaseId, session.patientId)
        if (!binding) return
        const persona = simulationPort?.readCasePersonaBinding(session, binding.case_id)?.content
        if (!persona || !('symptomExperience' in persona)) return
        return persona
      }
      function roleCard(session: PatientChannelSession): PatientRoleCard | undefined {
        const persona = patientPersona(session)
        if (!persona) return
        const { openingStatement, symptomExperience, knownHistorySummary, medicationMemory } = persona
        return { openingStatement, symptomExperience, knownHistorySummary, medicationMemory }
      }
      const facts = context.ports.tryResolve(CLINICAL_REPORTED_FACTS_PORT)
      let modelExecution: KernelModelExecutionPort | undefined
      let previsitClinicalContext: PrevisitClinicalContextPort | undefined
      const resolveSessionPeriod = (iso: string | null): string | undefined => {
        if (!iso) return undefined
        const timestamp = Date.parse(iso)
        if (!Number.isFinite(timestamp)) return undefined
        const shanghaiHour = new Date(timestamp + 8 * 60 * 60 * 1000).getUTCHours()
        if (shanghaiHour < 12) return '上午'
        if (shanghaiHour < 18) return '下午'
        return '晚间'
      }
      const resolveHospitalName = (scope: { workspaceId: string; epoch: string }): string => {
        const packName = context.ports.resolve(HOSPITAL_CATALOG_PORT).getEpochBoundPack(scope.workspaceId, scope.epoch)?.raw.hospital.name
        if (packName && packName.trim().length > 0) return packName.trim()
        const org = fhir.tryRead(scope, 'Organization', 'organization-clinmesh')
        if (typeof org?.name === 'string' && org.name.trim().length > 0) return org.name.trim()
        return 'ClinMesh 医院'
      }
      const displayContext: ConstructorParameters<typeof IntakeService>[2] = (scope, visit) => {
          const dept = hospitalCatalog.findActiveOutpatientCatalogItem(scope.workspaceId, scope.epoch, visit.departmentId, 'department')
          const department = dept?.name_zh ?? '门诊'
          const slot = hospitalCatalog.findActiveOutpatientCatalogItem(scope.workspaceId, scope.epoch, visit.slot, 'visit-type')
          const slotLabel = slot?.name_zh
          const location = visit.locationId ? fhir.tryRead(scope, 'Location', visit.locationId) : undefined
          const room = typeof location?.name === 'string' && location.name.trim().length > 0 ? location.name.trim() : undefined
          const sessionPeriod = resolveSessionPeriod(visit.arrivedAt)
          const excludedCaseIds = simulationPort?.listArchivedDoctorQueueCaseIds?.({
            actorId: 'actor-previsit-intake-system',
            roleCode: 'system-background',
            workspaceId: scope.workspaceId,
            epoch: scope.epoch,
            scenarioRunId: visit.scenarioRunId,
          }) ?? []
          const aheadCount = visit.arrivedAt
            ? cases.countPrevisitQueueAhead(scope, {
                scenarioRunId: visit.scenarioRunId,
                departmentId: visit.departmentId,
                arrivedAt: visit.arrivedAt,
                caseId: visit.caseId,
                excludedCaseIds,
              })
            : 0
          const ticketNumber = visit.registrationNumber && visit.registrationNumber.trim().length > 0
            ? visit.registrationNumber.trim()
            : undefined
          const statusLabel = visit.caseStatus === 'awaiting-triage' ? '待分诊' : '候诊中'
          return {
            department, departmentCode: dept?.code, clinicCode: slot?.code,
            voiceAllowed: context.deploymentPolicy?.isAllowed('cloud-and-browser-voice') ?? false,
            sandbox: context.worldMode === 'sandbox' ? true : undefined,
            registration: {
              hospital: resolveHospitalName(scope),
              department,
              visitDate: visit.visitDate,
              ...(slotLabel ? { slotLabel } : {}),
              ...(sessionPeriod ? { sessionPeriod } : {}),
              ...(room ? { room } : {}),
            },
            queue: {
              ...(ticketNumber ? { ticketNumber } : {}),
              aheadCount,
              statusLabel,
            },
          }
        }
      const intake = facts && new IntakeService(
        context.unitOfWork, cases, displayContext,
        () => modelExecution,
        roleCard,
        () => previsitClinicalContext,
        previsitTasks,
      )
      if (patientChannel && intake) context.mountRoutes('/', previsitRoutes(identity, patientChannel, intake))
      patientChannel?.registerResolver('previsit', (target, issuer) => {
        const visit = issuer ? cases.previsitRegistration(target) : cases.previsitSessionRegistration(target)
        if (!visit) return undefined
        // 独立问诊完诊后，挂号和病例可能仍在等待结算。
        if ('encounterId' in visit) {
          const encounter = fhir.tryRead(target, 'Encounter', visit.encounterId)
          if (visit.ended || encounter?.status === 'completed' || encounter?.status === 'cancelled') {
            return { ...visit, canIssue: false, visitEnded: true }
          }
          if (!encounter) return undefined
        }
        const canIssue = issuer?.roleCode === 'registrar'
          || ((issuer?.roleCode === 'triage-nurse' || issuer?.roleCode === 'outpatient-doctor')
            && issuer.organizationId === visit.departmentId)
          || ((issuer?.roleCode === 'outpatient-doctor' || issuer?.roleCode === 'administrator')
            && context.worldMode === 'sandbox'
            && context.capabilityScope === 'full-hospital'
            && simulationPort?.ownsHumanRegistration?.(issuer, target.scopeId) === true
            && (issuer.roleCode === 'administrator' || context.ports.tryResolve(ACCESS_JUDGMENT_PORT)?.evaluateSubjectAccess(issuer, {
              subjectKind: 'outpatient', subjectId: visit.caseId, patientId: visit.patientId,
            }).canClaim === true))
        return { ...visit, canIssue }
      })
      const consultations = new OutpatientConsultationRepository(database)
      const diagnoses = new OutpatientDiagnosisRepository(database)
      const documents = new OutpatientDocumentRepository(database)

      let inpatientPeer: OutpatientInpatientPeerPort | undefined
      let simulationPort: OutpatientSimulationPort | undefined

      const catalogPort: OutpatientCatalogPort = {
        findActiveOutpatientItem(scope, itemId, kind) {
          return hospitalCatalog.findActiveOutpatientCatalogItem(scope.workspaceId, scope.epoch, itemId, kind)
        },
        findOutpatientDepartmentCode(scope, departmentId) {
          return hospitalCatalog.findOutpatientDepartmentCode(scope.workspaceId, scope.epoch, departmentId)
        },
        listActiveRegistrationItems(scope) {
          return hospitalCatalog.listActiveRegistrationCatalogItems(scope.workspaceId, scope.epoch)
        },
        listOutpatientItemsByKindAndIds(scope, kind, ids) {
          return hospitalCatalog.listOutpatientCatalogItemsByKindAndIds(scope.workspaceId, scope.epoch, kind, ids)
        },
        listActiveOutpatientItemsByKindAndIds(scope, kind, ids) {
          return hospitalCatalog.listActiveOutpatientCatalogItemsByKindAndIds(scope.workspaceId, scope.epoch, kind, ids)
        },
        listActiveClinicalItems(scope) {
          return hospitalCatalog.listActiveClinicalCatalogItems(scope.workspaceId, scope.epoch)
        },
        listActiveDiagnoses(scope) {
          return hospitalCatalog.listActiveDiagnosesFull(scope.workspaceId, scope.epoch)
        },
        findActiveDiagnosisById(scope, itemId) {
          return hospitalCatalog.findActiveDiagnosisById(scope.workspaceId, scope.epoch, itemId)
        },
        findDiagnosisByIdAnyStatus(scope, itemId) {
          return hospitalCatalog.findDiagnosisByIdAnyStatus(scope.workspaceId, scope.epoch, itemId)
        },
        findDiagnosisItemIdByCode(scope, codeSystem, code) {
          return hospitalCatalog.findDiagnosisItemIdByCode(scope.workspaceId, scope.epoch, codeSystem, code)
        },
        searchGeneralHospitalServices(scope, input) {
          return hospitalCatalog.searchGeneralHospitalServices(scope.workspaceId, scope.epoch, input)
        },
        findActiveGeneralHospitalService(scope, serviceId) {
          return hospitalCatalog.findActiveGeneralHospitalService(scope.workspaceId, scope.epoch, serviceId)
        },
        diagnosisReferenceById(actor, itemId) {
          return referenceData?.diagnosisById(actor, itemId)
        },
        diagnosisReferenceByCode(actor, codeSystem, code) {
          const itemId = hospitalCatalog.findDiagnosisItemIdByCode(actor.workspaceId, actor.epoch, codeSystem, code)
          return itemId === undefined ? undefined : referenceData?.diagnosisById(actor, itemId)
        },
        medicationReferenceById(actor, productId) {
          return referenceData?.medicationById(actor, productId)
        },
      }

      const externalContext: OutpatientExternalContextPort = {
        virtualTime(actor) {
          const value = businessClock.tryNow({
            workspaceId: actor.workspaceId,
            epoch: actor.epoch,
            scenarioRunId: actor.scenarioRunId,
          })
          if (value === undefined) {
            throw new WorkflowError('WORKFLOW_CONFLICT', 'The active Scenario Run virtual time was not found')
          }
          return value
        },
        assertCurrentWorkspaceContext(actor) {
          workspaces.assertCurrent(actor, actor.scenarioRunId)
        },
        assertActiveWorkspaceContext(actor) {
          workspaces.assertActive(actor, actor.scenarioRunId)
        },
        readWorkspaceContextStatus(actor) {
          return workspaces.readWorkspaceContextStatus(actor)
        },
        allocateRegistrationNumber(visitDate) {
          return allocateRegistrationNumber(database, visitDate)
        },
        registerOutpatientRequestContext(scope, input) {
          requestContexts.insertOutpatientRequestContext(scope, input)
        },
        runImmediateTransaction<T>(work: () => T): T {
          return database.driver.transaction(work).immediate()
        },
        runWithSavepoint<T>(name: string, work: () => T): T {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            throw new Error(`Invalid SQLite savepoint name: ${name}`)
          }
          database.driver.exec(`SAVEPOINT ${name}`)
          try {
            const result = work()
            database.driver.exec(`RELEASE SAVEPOINT ${name}`)
            return result
          } catch (error) {
            database.driver.exec(`ROLLBACK TO SAVEPOINT ${name}`)
            database.driver.exec(`RELEASE SAVEPOINT ${name}`)
            throw error
          }
        },
        isInpatientCase(scope, caseId) {
          return inpatientPeer?.isInpatientCase(scope, caseId) ?? false
        },
        hasPendingModelReplyWait(scope, attemptId) {
          return modelExecution?.hasPendingModelReplyWait(scope, attemptId) ?? false
        },
        hasActiveInpatientWork(scope) {
          return inpatientPeer?.hasActiveInpatientWork(scope) ?? false
        },
        markScenarioRunCompleted(actor, now) {
          return workspaces.markScenarioRunCompleted(actor, now)
        },
        hasActiveInpatientAdmission(scope, patientId) {
          return inpatientPeer?.hasActiveInpatientAdmission(scope, patientId) ?? false
        },
        readCasePersonaBinding(actor, sourceCaseId) {
          return simulationPort?.readCasePersonaBinding(actor, sourceCaseId)
        },
        listDraftDeletionTraceRows(actor) {
          return auditQuery.listDraftDeletionTraceRows(actor)
        },
        readOutpatientCaseSource(actor, caseId, patientId) {
          if (simulationPort === undefined) return undefined
          const current = cases.findCaseById(actor, caseId)
          if (current === undefined) return undefined
          if (patientId !== undefined && current.patient_id !== patientId) return undefined
          const sourceCaseId = cases.findOutpatientCaseSourceId(actor, caseId)
          return simulationPort.resolveMaterializedCaseSource(actor, {
            outpatientCaseId: current.case_id,
            encounterId: current.encounter_id,
            patientId: current.patient_id,
            ...(sourceCaseId === undefined ? {} : { sourceCaseId }),
          })
        },
        readUniquePatientCaseSource(scope, patientId) {
          if (inpatientPeer?.hasActiveInpatientAdmission(scope, patientId)) return undefined
          return simulationPort?.readUniquePatientCaseSource(scope, patientId)
        },
        hasVisibleHistoryEntry(workspaceId, sourceCaseId, entryId) {
          return simulationPort?.hasVisibleHistoryEntry(workspaceId, sourceCaseId, entryId) ?? false
        },
        listVisibleHistory(input) {
          return simulationPort?.listVisibleHistory(input) ?? {
            items: [],
            page: input.page,
            pageSize: input.pageSize,
            total: 0,
          }
        },
        readVisibleHistoryDetail(workspaceId, sourceCaseId, entryId) {
          return simulationPort?.readVisibleHistoryDetail(workspaceId, sourceCaseId, entryId)
        },
        listVisibleHistoryDetails(workspaceId, sourceCaseId) {
          return simulationPort?.listVisibleHistoryDetails(workspaceId, sourceCaseId) ?? []
        },
        listInpatientHistoryItems(actor, patientId) {
          return inpatientPeer?.listInpatientHistoryItems(actor, patientId) ?? []
        },
        readInpatientHistoryDetail(actor, patientId, entryId) {
          const detail = inpatientPeer?.readInpatientHistoryDetail(actor, patientId, entryId)
          if (detail === undefined) {
            throw new WorkflowError('WORKFLOW_CONFLICT', 'The authorized history entry was not found')
          }
          return detail
        },
        listSyntheticCaseReplays(actor) {
          if (simulationPort === undefined) return []
          const rows = simulationPort.listSyntheticCaseMaterializationReplays(actor)
          return rows.flatMap(row => {
            const visitMeta = cases.findCaseRegistrationVisitMeta(actor, row.outpatient_case_id, row.registration_id)
            if (visitMeta === undefined) return []
            return [{
              brief_content_json: row.brief_content_json,
              brief_revision: row.brief_revision,
              case_id: row.case_id,
              case_revision: row.case_revision,
              demographics_json: row.demographics_json,
              department_id: visitMeta.departmentId,
              identity_json: row.identity_json,
              location_id: visitMeta.locationId,
              profile_id: row.profile_id,
              profile_revision: row.profile_revision,
              visit_type_id: visitMeta.visitTypeId,
            }]
          })
        },
        listArchivedDoctorQueueCaseIds(actor) {
          return simulationPort?.listArchivedDoctorQueueCaseIds?.(actor) ?? []
        },
        findSyntheticCaseInstance(workspaceId, caseId) {
          return simulationPort?.findSyntheticCaseInstance(workspaceId, caseId)
        },
        hasSyntheticCaseMaterialization(workspaceId, caseId) {
          return simulationPort?.hasSyntheticCaseMaterialization(workspaceId, caseId) ?? false
        },
        markSyntheticCaseStarted(input) {
          return simulationPort?.markSyntheticCaseStarted(input) ?? false
        },
        materializeSyntheticPatient(input) {
          if (simulationPort === undefined) {
            throw new ModuleDisabledError(
              OUTPATIENT_SIMULATION_PORT.id,
              'case-simulation',
              'Synthetic patient materialization requires case-simulation',
            )
          }
          return simulationPort.materializeSyntheticPatient(input)
        },
        insertSyntheticCaseMaterialization(actor, input) {
          if (simulationPort === undefined) {
            throw new ModuleDisabledError(
              OUTPATIENT_SIMULATION_PORT.id,
              'case-simulation',
              'Synthetic case materialization requires case-simulation',
            )
          }
          simulationPort.insertSyntheticCaseMaterialization(actor, input)
        },
      }

      const effectivePaymentGatePolicy = resolveEffectivePaymentGatePolicy({
        capabilityScope: context.capabilityScope,
        paymentGatePolicy: context.paymentGatePolicy,
      })

      const workflowContext = new OutpatientWorkflowContext({
        agentActionProposalLifecycle: context.ports.tryResolve(AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT),
        billing: createUnlinkedPortPlaceholder<BillingPort>(BILLING_PORT),
        previsitTasks,
        bindPrevisit: intake ? (actor, caseId, now) => intake.bindForCase(actor, caseId, now) : undefined,
        careTeamWrite: context.ports.tryResolve(CARE_TEAM_WRITE_PORT),
        catalog: catalogPort,
        cases,
        cds: createUnlinkedPortPlaceholder<CdsPort>(CDS_PORT),
        commands,
        consultations,
        diagnoses,
        diagnostics: createUnlinkedPortPlaceholder<DiagnosticsPort>(DIAGNOSTICS_PORT),
        documents,
        effectivePaymentGatePolicy,
        externalContext,
        fhir,
        now: options.now ?? (() => new Date()),
        pharmacy: createUnlinkedPortPlaceholder<PharmacyPort>(PHARMACY_PORT),
        tokenSecret: options.tokenSecret ?? 'clinmesh-outpatient-token-secret',
      })

      const caseSources = new OutpatientCaseSourceService(workflowContext)
      const clinicalDocuments = new OutpatientClinicalDocumentService({
        context: workflowContext,
        caseSources,
      })
      const diagnosisService = new OutpatientDiagnosisService(workflowContext)
      const consultation = new OutpatientConsultationService({
        context: workflowContext,
        caseSources,
        clinicalDocuments,
        diagnoses: diagnosisService,
      })
      const registration = new OutpatientRegistrationService({
        context: workflowContext,
        caseSources,
        onPersonaOpeningTurn: (actor, caseId, persona) => {
          consultation.appendPersonaOpeningTurn(actor, caseId, persona)
        },
      })
      const triage = new OutpatientTriageService(workflowContext)

      const replyAttempts = new ConsultationReplyAttempts(
        consultations,
        externalContext,
        { reconcileOnConstruct: false },
      )
      const outpatient = new OutpatientService({
        context: workflowContext,
        caseSources,
        registration,
        triage,
        consultation,
        diagnoses: diagnosisService,
        clinicalDocuments,
        replyAttempts,
      })

      if (intake && patientChannel && context.worldMode === 'sandbox' && context.capabilityScope === 'full-hospital') {
        const evidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)
        outpatient.simulatePrevisit = (actor, { registrationId, runId }) => {
          const { workspaceId, epoch } = actor
          const target = { workspaceId, epoch, scopeId: registrationId, scopeKind: 'previsit' as const }
          const visit = cases.previsitRegistration(target)
          const source = visit && externalContext.readOutpatientCaseSource(actor, visit.caseId, visit.patientId)
          if (!source || !visit || source.case_id !== runId || !cases.findCaseInScenarioRun(actor, visit.caseId)) {
            throw new WorkflowError('WORKFLOW_CONFLICT', '当前挂号不属于本次仿真')
          }
          const binding = { ...target, patientId: visit.patientId }
          let followup: (() => Promise<void>) | undefined
          patientChannel.withSimulatedPrevisit(actor, binding, (_raw, _recorder, uploader, session) => {
            const card = patientPersona(session)
            if (!card) throw new WorkflowError('WORKFLOW_CONFLICT', '当前患者角色卡不可用')
            const runLoop = options.previsitSimulationMode === 'dialogue'
              ? intake.simulate(session, card)
              : intake.prepareFeedback(session, card)
            evidence.submitMaterial?.(uploader, session)
            followup = () => runLoop(execute => patientChannel.withSimulatedPrevisit(actor, binding,
              (patient, _system, _uploader, current) => execute(patient, current), session.sessionId))
          })
          return followup
        }
      }
      context.ports.register(OUTPATIENT_PORT, outpatient, { providerModuleId: 'outpatient' })
      context.ports.register(OUTPATIENT_RETURN_VISIT_PORT, {
        start: (actor, patientId, encounterId) => registration.returnVisit(actor, patientId, encounterId),
      }, { providerModuleId: 'outpatient' })
      context.ports.register(
        OUTPATIENT_CHANGESET_EXECUTOR_PORT,
        outpatient.createChangesetExecutor(),
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        OUTPATIENT_SUBJECT_RESOLVER_PORT,
        createOutpatientSubjectResolver(cases, consultations),
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        OUTPATIENT_MEDICATION_CONCLUSION_PORT,
        workflowContext.medicationConclusion,
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        OUTPATIENT_REPORT_CLOSURE_PORT,
        workflowContext.reportClosure,
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT,
        {
          isActiveResponsibleCase: (actor, caseId) => cases.isActiveResponsibleCase(actor, caseId),
          assertRole: (actor, roles) => workflowContext.assertRole(actor, roles),
          requireDoctorCase: (actor, caseId) => workflowContext.requireDoctorCase(actor, caseId),
          assertCaseResponsibility: (actor, caseId) => workflowContext.assertCaseResponsibility(actor, caseId),
          assertCaseReadable: (actor, caseId) => workflowContext.assertCaseReadable(actor, caseId),
          patientAllergyCodes: (actor, patientId) => workflowContext.patientAllergyCodes(actor, patientId),
          virtualTime: (actor) => workflowContext.virtualTime(actor),
        },
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        BILLING_OUTPATIENT_PEER_PORT,
        {
          isReturnRegistration(scope, patientId, caseId, encounterId) {
            const visit = cases.findCaseById(scope, caseId)
            if (visit?.patient_id !== patientId || visit.encounter_id !== encounterId) return false
            const encounter = fhir.tryRead(scope, 'Encounter', encounterId)
            return hasReturnOrigin(encounter?.extension)
          },
          readCaseBinding: (scope, caseId) => cases.readBillingCaseBinding(scope, caseId),
          readCaseBindingsByIds: (scope, caseIds) => cases.readBillingCaseBindingsByIds(scope, caseIds),
          listArchivedCaseIds: actor => simulationPort?.listArchivedDoctorQueueCaseIds?.(actor) ?? [],
          listCaseIdsForScenarioRun: (actor) => cases.listCaseIdsForScenarioRun(actor),
          completeScenarioIfReady: (actor) => workflowContext.completeScenarioIfReady(actor).effects,
        },
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        CDS_OUTPATIENT_PEER_PORT,
        {
          assertRole: (actor, roles) => workflowContext.assertRole(actor, [...roles]),
          assertCaseResponsibility: (actor, caseId) => workflowContext.assertCaseResponsibility(actor, caseId),
          assertCaseReadable: (actor, caseId) => workflowContext.assertCaseReadable(actor, caseId),
          assertExpectedVersions: (expectedVersions, references) => (
            workflowContext.assertExpectedVersions(expectedVersions, references)
          ),
          requireDoctorCase: (actor, caseId) => workflowContext.requireDoctorCase(actor, caseId),
          caseByEncounter: (actor, encounterId) => {
            const row = workflowContext.caseByEncounter(actor, encounterId)
            return {
              caseId: row.case_id,
              encounterId: row.encounter_id,
              patientId: row.patient_id,
              status: row.status,
            }
          },
          readCaseSnapshotFacts: (scope, caseId) => cases.readCaseSnapshotFacts(scope, caseId),
          patientAllergyCodes: (actor, patientId) => workflowContext.patientAllergyCodes(actor, patientId),
          confirmedDiagnosisCodes: (actor, caseId) => (
            workflowContext.confirmedDiagnoses(actor, caseId)?.entries.filter(entry => entry.verificationStatus === 'confirmed').map(entry => entry.code) ?? []
          ),
          virtualTime: (actor) => workflowContext.virtualTime(actor),
          createConflictError: (code, message) => new WorkflowError(code, message),
          readOutpatientTriageChiefComplaint: (scope, caseId) => cases.readTriageChiefComplaint(scope, caseId),
          findOutpatientCaseByEncounter: (scope, encounterId) => {
            const row = cases.findCaseByEncounter(scope, encounterId)
            if (row === undefined) return undefined
            return { case_id: row.case_id, encounter_id: row.encounter_id, patient_id: row.patient_id }
          },
          readBoundComplaint: (actor, caseId, concept) => {
            const visit = cases.findCaseInScenarioRun(actor, caseId)
            if (!visit || ['completed', 'cancelled', 'awaiting-doctor', 'awaiting-triage'].includes(visit.status)) return
            const handoff = previsitTasks()?.handoff(actor, { visitId: visit.registration_id, patientId: visit.patient_id })
            const symptom = handoff?.visitFacts.facts.find(fact =>
              fact.subject === 'self' && fact.status === 'present' && fact.concept === concept)
            if (!symptom || handoff?.priority) return
            const sessions = cases.boundPrevisit(actor, caseId, visit.patient_id)
            if (sessions.length !== 1) return
            const intake = rowSchema.parse(sessions[0])
            const facts = symptom.sources.flatMap(source => {
              if (source.kind !== 'patient' || source.sessionId !== intake.session_id) return []
              const turn = intake.turns_json[source.turn - 1]
              return turn ? [{ item: 'complaint' as const, quote: source.quote, turn: source.turn,
                version: turn.card.version, answerId: turn.answerId }] : []
            })
            const first = facts.at(0)
            if (!first) return
            return {
              sessionId: intake.session_id, respondent: intake.respondent,
              complaint: { answerId: first.answerId, turn: first.turn, version: first.version, quote: first.quote, facts },
              interview: consultations.listConsultationTurns(actor, caseId)
                .filter(row => row.kind === 'text' && row.source !== 'persona-opening')
                .slice(-40).map(row => ({
                  turnId: row.turn_id, sequence: row.sequence, speaker: row.speaker, text: row.message_text,
                })),
            }
          },
          findOutpatientCaseById: (scope, caseId) => {
            const row = cases.findCaseById(scope, caseId)
            if (row === undefined) return undefined
            return { encounter_id: row.encounter_id, patient_id: row.patient_id }
          },
        },
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        DIAGNOSTICS_OUTPATIENT_PEER_PORT,
        {
          assertRole: (actor, roles) => workflowContext.assertRole(actor, [...roles]),
          assertCaseResponsibility: (actor, caseId) => workflowContext.assertCaseResponsibility(actor, caseId),
          assertCaseReadable: (actor, caseId) => workflowContext.assertCaseReadable(actor, caseId),
          assertExpectedVersions: (expectedVersions, references) => (
            workflowContext.assertExpectedVersions(expectedVersions, references)
          ),
          assertDoctorCaseAccessible: (actor, caseId) => {
            outpatient.doctorCaseDetail(actor, caseId)
          },
          requireDoctorCase: (actor, caseId) => workflowContext.requireDoctorCase(actor, caseId),
          caseByEncounter: (actor, encounterId) => workflowContext.caseByEncounter(actor, encounterId),
          hasConsultation: (actor, caseId) => workflowContext.hasConsultation(actor, caseId),
          patientAllergyCodes: (actor, patientId) => workflowContext.patientAllergyCodes(actor, patientId),
          catalogItem: (actor, itemId, kind) => workflowContext.catalogItem(actor, itemId, kind),
          expectedVersionWorkflowError: (error, details) => workflowContext.expectedVersionWorkflowError(error, details),
          readFirstVisitDraftVersion: (actor, caseId) => (
            documents.findLegacyClinicalDraft(actor, caseId, 'first-visit')?.version
          ),
          markOutpatientCaseAwaitingLabPayment: (actor, input) => {
            const encounter = fhir.read(actor, 'Encounter', input.encounterId)
            const task = fhir.read(actor, 'Task', input.doctorTaskId)
            const updatedEncounter = fhir.update(actor, {
              ...encounter,
              status: 'in-progress',
              extension: [
                ...(Array.isArray(encounter.extension) ? encounter.extension : []),
                {
                  url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/workflow-phase',
                  valueCode: 'awaiting-lab-payment',
                },
              ],
            }, encounter.meta?.versionId ?? '1')
            const completedTask = fhir.update(actor, {
              ...task,
              status: 'completed',
              executionPeriod: {
                ...((typeof task.executionPeriod === 'object' && task.executionPeriod !== null)
                  ? task.executionPeriod as Record<string, unknown>
                  : {}),
                end: input.now,
              },
            }, task.meta?.versionId ?? '1')
            cases.markCaseAwaitingLabPayment(actor, input.caseId, input.serviceRequestId, input.now)
            return { completedTask, updatedEncounter }
          },
          markOutpatientCaseAwaitingLis: (actor, input) => {
            const encounter = fhir.read(actor, 'Encounter', input.encounterId)
            const task = fhir.read(actor, 'Task', input.doctorTaskId)
            const updatedEncounter = fhir.update(actor, {
              ...encounter,
              status: 'in-progress',
              extension: [
                ...(Array.isArray(encounter.extension) ? encounter.extension : []),
                {
                  url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/workflow-phase',
                  valueCode: 'awaiting-lis',
                },
              ],
            }, encounter.meta?.versionId ?? '1')
            const completedTask = fhir.update(actor, {
              ...task,
              status: 'completed',
              executionPeriod: {
                ...((typeof task.executionPeriod === 'object' && task.executionPeriod !== null)
                  ? task.executionPeriod as Record<string, unknown>
                  : {}),
                end: input.now,
              },
            }, task.meta?.versionId ?? '1')
            cases.markCaseAwaitingLis(actor, input.caseId, input.serviceRequestId, input.now)
            return { completedTask, updatedEncounter }
          },
          findOutpatientCaseResponsibleRoleId: (scope, caseId) => (
            cases.findCaseResponsibility(scope, caseId)?.practitioner_role_id
          ),
          readOutpatientCaseForLegacyLis: (actor, caseId) => cases.readCaseForLegacyLis(actor, caseId),
          markOutpatientCaseAwaitingRevisit: (actor, input) => {
            const encounter = fhir.read(actor, 'Encounter', input.encounterId)
            const updatedEncounter = fhir.update(actor, {
              ...encounter,
              status: 'in-progress',
              extension: [
                ...(Array.isArray(encounter.extension) ? encounter.extension : []),
                {
                  url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/workflow-phase',
                  valueCode: 'awaiting-revisit',
                },
              ],
            }, encounter.meta?.versionId ?? '1')
            const responsibleRoleId = cases.findCaseResponsibility(actor, input.caseId)?.practitioner_role_id
              ?? 'practitioner-role-outpatient-doctor'
            const revisitTask = fhir.create(actor, {
              resourceType: 'Task',
              id: input.revisitTaskId,
              status: 'requested',
              intent: 'order',
              code: { text: 'Outpatient revisit after final laboratory report' },
              for: { reference: `Patient/${input.patientId}` },
              focus: { reference: `Encounter/${input.encounterId}` },
              owner: { reference: `PractitionerRole/${responsibleRoleId}` },
              authoredOn: input.now,
              input: [{
                type: { text: 'Diagnostic report' },
                valueReference: { reference: `DiagnosticReport/${input.diagnosticReportId}` },
              }],
            })
            cases.markCaseAwaitingRevisit(actor, input.caseId, input.diagnosticReportId, input.revisitTaskId, input.now)
            return { revisitTask, updatedEncounter }
          },
          readLegacyCompletedCaseLaboratoryRefs: (actor, caseId) => (
            cases.readLegacyCompletedCaseLaboratoryRefs(actor, caseId)
          ),
          hasReferenceLaboratoryItem: (actor, catalogItemId) => (
            referenceData?.laboratoryById(actor, catalogItemId) !== undefined
          ),
          requiresSameVisitReview: (actor, caseId) => workflowContext.requiresSameVisitReview(actor, caseId),
          assertOutpatientOrderPrerequisites: (actor, caseId) => {
            if (inpatientPeer?.isInpatientCase(actor, caseId)) return
            workflowContext.assertOutpatientOrderPrerequisites(actor, caseId, 'investigation')
          },
        },
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        PHARMACY_OUTPATIENT_PEER_PORT,
        {
          assertRole: (actor, roles) => workflowContext.assertRole(actor, [...roles]),
          assertCaseResponsibility: (actor, caseId) => workflowContext.assertCaseResponsibility(actor, caseId),
          assertCasePersonalOwner: (actor, caseId) => workflowContext.assertCasePersonalOwner(actor, caseId),
          assertCaseReadable: (actor, caseId) => workflowContext.assertCaseReadable(actor, caseId),
          assertExpectedVersions: (expectedVersions, references) => (
            workflowContext.assertExpectedVersions(expectedVersions, references)
          ),
          assertNoLegacyPrescriptionOwner: (actor, caseId) => (
            workflowContext.assertNoLegacyPrescriptionOwner(actor, caseId)
          ),
          assertOutpatientOrderPrerequisites: (actor, caseId, purpose = 'prescription') => {
            if (inpatientPeer?.isInpatientCase(actor, caseId)) return
            workflowContext.assertOutpatientOrderPrerequisites(actor, caseId, purpose)
          },
          requireDoctorCase: (actor, caseId) => workflowContext.requireDoctorCase(actor, caseId),
          caseByEncounter: (actor, encounterId) => workflowContext.caseByEncounter(actor, encounterId),
          readCaseById: (scope, caseId) => {
            const row = cases.readBillingCaseBinding(scope, caseId)
            if (row === undefined) return undefined
            return {
              case_id: row.caseId,
              encounter_id: row.encounterId,
              patient_id: row.patientId,
              scenario_run_id: row.scenarioRunId,
              status: row.status,
            }
          },
          readCasesByIds: (scope, caseIds) => {
            const bindings = cases.readBillingCaseBindingsByIds(scope, caseIds)
            const result = new Map<string, {
              readonly case_id: string
              readonly encounter_id: string
              readonly patient_id: string
              readonly scenario_run_id: string
              readonly status: string
            }>()
            for (const [caseId, row] of bindings) {
              result.set(caseId, {
                case_id: row.caseId,
                encounter_id: row.encounterId,
                patient_id: row.patientId,
                scenario_run_id: row.scenarioRunId,
                status: row.status,
              })
            }
            return result
          },
          listPharmacyQueueCases: (scope, input) => cases.listPharmacyQueueCases(scope, input),
          clearCasePrescription: (scope, caseId, prescriptionId, updatedAt) => cases.clearPrescription(scope, caseId, prescriptionId, updatedAt),
          bindCasePrescriptionIfUnset: (scope, caseId, prescriptionId, updatedAt) => (
            cases.bindPrescriptionIfUnset(scope, caseId, prescriptionId, updatedAt)
          ),
          markCaseCompletedIfAwaitingDispense: (scope, caseId, updatedAt) => {
            cases.updateCaseStatus(scope, {
              caseId,
              status: 'completed',
              updatedAt,
              expectedStatus: 'awaiting-dispense',
            })
          },
          reconcileCaseStatusAfterPrescriptionChange: (actor, caseId, updatedAt) => {
            workflowContext.reconcileCaseStatusAfterPrescriptionChange(actor, caseId, updatedAt)
          },
          confirmedDiagnoses: (actor, caseId) => workflowContext.confirmedDiagnoses(actor, caseId),
          patientAllergyCodes: (actor, patientId) => workflowContext.patientAllergyCodes(actor, patientId),
          patientAllergyWarnings: (actor, patientId) => workflowContext.patientAllergyWarnings(actor, patientId),
          catalogItem: (actor, itemId, kind) => workflowContext.catalogItem(actor, itemId, kind),
          referenceMedicationById: (actor, itemId) => catalogPort.medicationReferenceById?.(actor, itemId),
          expectedVersionWorkflowError: (error, details) => workflowContext.expectedVersionWorkflowError(error, details),
          completeScenarioIfReady: (actor, now) => workflowContext.completeScenarioIfReady(actor, now),
        },
        { providerModuleId: 'outpatient' },
      )
      context.ports.register(
        OUTPATIENT_SCOPE_LOOKUP_PORT,
        {
          isActiveResponsibleCase: (actor, caseId) => cases.isActiveResponsibleCase(actor, caseId),
          patientDisplayName: (actor, patientId) => patientSummary(fhir.read(actor, 'Patient', patientId), { omitAddress: true }).name,
          findCaseIdByComposition: (scope, id) => documents.findSignedDocumentRevisionSourceByComposition(scope, id)?.case_id,
          findCaseScopeByCaseId: (scope, caseId) => {
            const row = cases.findCaseById(scope, caseId)
            if (row === undefined) return undefined
            return { caseId: row.case_id, encounterId: row.encounter_id, patientId: row.patient_id }
          },
          findCaseScopeByEncounterId: (scope, encounterId) => {
            const row = cases.findCaseByEncounter(scope, encounterId)
            if (row === undefined) return undefined
            return { caseId: row.case_id, encounterId: row.encounter_id, patientId: row.patient_id }
          },
          findCaseScopeByServiceRequestId: (scope, serviceRequestId) => (
            cases.findCaseScopeByServiceRequestId(scope, serviceRequestId)
          ),
          hasCaseForPatient: (scope, patientId) => cases.hasCaseForPatient(scope, patientId),
          listResponsibleCaseIds: (scope, practitionerRoleId) => cases.listResponsibleCaseIds(scope, practitionerRoleId),
        },
        { providerModuleId: 'outpatient' },
      )
      if (!context.ports.has(OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT)) {
        context.ports.register(
          OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
          {
            async ensureOutpatientLaunchCase(input) {
              // 仅允许已认证人类门诊医生拉起时触发门诊直入，严格保持门诊直入权限与仅限人类直连规则。
              if (resolveActorKind(input.actor) !== 'human' || input.actor.roleCode !== 'outpatient-doctor') {
                return undefined
              }
              const scope = { workspaceId: input.workspaceId, epoch: input.epoch }
              const launched = (caseId: string, encounterId: string, patientId: string) => {
                const intent = input.intent?.trim()
                if (intent && intent.length <= 128 && cases.listOpenPackVisits(scope, patientId).some(row => row.id === caseId)) {
                  workflowContext.packSelection?.suggest(input.actor, { kind: 'outpatient', id: caseId, patientId }, {
                    kind: 'launch-intent', sourceId: input.idempotencyKey, version: '1', conceptCodes: [intent],
                  })
                }
                return { caseId, encounterId, patientId }
              }

              const resolveLocalPatient = (rawId: string | undefined): FhirResource | undefined => {
                const trimmed = rawId?.trim()
                if (trimmed === undefined || trimmed.length === 0) return undefined
                const direct = fhir.tryRead(scope, 'Patient', trimmed)
                if (direct !== undefined) return direct
                const byIdentifier = fhir.searchAll(
                  scope,
                  'Patient',
                  new URLSearchParams({ identifier: trimmed }),
                )
                return byIdentifier.length === 1 ? byIdentifier[0] : undefined
              }

              const explicitPatientId = input.patientId?.trim()
              const hasExplicitPatient = explicitPatientId !== undefined && explicitPatientId.length > 0
              const snapshotExternalPatientId = input.encounterSnapshot?.externalPatientId?.trim()
              const hasSnapshotPatient = snapshotExternalPatientId !== undefined && snapshotExternalPatientId.length > 0

              const explicitPatient = resolveLocalPatient(explicitPatientId)
              const snapshotPatient = resolveLocalPatient(snapshotExternalPatientId)

              // 同时携带显式患者标识与外部就诊快照时，必须分别解析并校验一致性，严禁在冲突时回落打开另一患者病历。
              if (hasExplicitPatient && hasSnapshotPatient) {
                if (explicitPatient !== undefined && snapshotPatient !== undefined && explicitPatient.id !== snapshotPatient.id) {
                  throw new WorkflowError(
                    'WORKFLOW_CONFLICT',
                    'Launch patient and encounter refer to different patients',
                  )
                }
                if (
                  explicitPatient === undefined
                  && snapshotPatient !== undefined
                  && explicitPatientId !== snapshotExternalPatientId
                ) {
                  throw new WorkflowError(
                    'WORKFLOW_CONFLICT',
                    'Launch patient does not match the launch encounter patient',
                  )
                }
                if (
                  explicitPatient !== undefined
                  && snapshotPatient === undefined
                  && explicitPatientId !== snapshotExternalPatientId
                ) {
                  const explicitMatchesSnapshot =
                    explicitPatient.id === snapshotExternalPatientId
                    || (Array.isArray(explicitPatient.identifier)
                      && explicitPatient.identifier.some(
                        entry => typeof entry === 'object' && entry !== null && 'value' in entry && entry.value === snapshotExternalPatientId,
                      ))
                  if (!explicitMatchesSnapshot) {
                    throw new WorkflowError(
                      'WORKFLOW_CONFLICT',
                      'Launch encounter patient does not match the requested patient',
                    )
                  }
                }
              }

              if (input.encounterId !== undefined) {
                const byEncounter = cases.findCaseByEncounter(scope, input.encounterId)
                if (byEncounter !== undefined) {
                  const explicitMismatchesEncounter = hasExplicitPatient && (
                    explicitPatient !== undefined
                      ? byEncounter.patient_id !== explicitPatient.id
                      : byEncounter.patient_id !== explicitPatientId
                  )
                  const snapshotMismatchesEncounter =
                    snapshotPatient !== undefined && byEncounter.patient_id !== snapshotPatient.id
                  if (explicitMismatchesEncounter || snapshotMismatchesEncounter) {
                    throw new WorkflowError(
                      'WORKFLOW_CONFLICT',
                      'Launch encounter does not belong to the requested patient',
                    )
                  }
                  return launched(byEncounter.case_id, byEncounter.encounter_id, byEncounter.patient_id)
                }
              }

              const patient = explicitPatient ?? snapshotPatient
              if (patient === undefined) {
                return undefined
              }

              const existingActive = workflowContext.activeCaseByPatient(input.actor, patient.id)
              if (existingActive !== undefined) {
                return launched(existingActive.case_id, existingActive.encounter_id, patient.id)
              }

              const departments = catalogPort.listActiveRegistrationItems(scope).filter(item => item.kind === 'department')
              const claims = [input.departmentId, input.encounterSnapshot?.departmentCode].filter((value): value is string => !!value)
              const matchesDepartmentCode = (item: (typeof departments)[number], code: string) =>
                item.item_id === code || catalogPort.findOutpatientDepartmentCode(scope, item.item_id) === code
              let resolvedDepartmentId: string | undefined
              if (claims.length > 0) {
                const matched = departments.filter(item => claims.every(code => matchesDepartmentCode(item, code)))
                resolvedDepartmentId = matched.length === 1 ? matched[0]?.item_id : undefined
              } else {
                const actorOrgId = input.actor.organizationId?.trim()
                const byRoleDepartment = actorOrgId
                  ? departments.filter(item => matchesDepartmentCode(item, actorOrgId))
                  : []
                if (byRoleDepartment.length === 1) {
                  resolvedDepartmentId = byRoleDepartment[0]?.item_id
                } else if (departments.length === 1) {
                  resolvedDepartmentId = departments[0]?.item_id
                } else if (actorOrgId) {
                  const actorOrg = fhir.tryRead(scope, 'Organization', actorOrgId)
                  const isHospitalRoot = actorOrg === undefined
                    ? actorOrgId === 'organization-clinmesh'
                    : actorOrg.active !== false && actorOrg.partOf === undefined
                  if (isHospitalRoot) {
                    const packDepartments = context.ports
                      .tryResolve(HOSPITAL_CATALOG_PORT)
                      ?.getEpochBoundPack(scope.workspaceId, scope.epoch)
                      ?.organization.departments ?? []
                    const displayOrderById = new Map(packDepartments.map(dept => [dept.id, dept.displayOrder]))
                    const ranked = departments
                      .map(item => ({ id: item.item_id, order: displayOrderById.get(item.item_id) }))
                      .filter((entry): entry is { id: string; order: number } => typeof entry.order === 'number')
                      .toSorted((left, right) => left.order - right.order)
                    if (
                      ranked.length > 0
                      && (ranked.length === 1 || ranked[0]!.order < ranked[1]!.order)
                    ) {
                      resolvedDepartmentId = ranked[0]!.id
                    }
                  }
                }
              }
              if (resolvedDepartmentId === undefined) {
                return undefined
              }

              const candidateLocationId = input.actor.locationId
              const location = candidateLocationId === undefined
                ? undefined
                : fhir.tryRead(scope, 'Location', candidateLocationId)
              if (location === undefined || location.resourceType !== 'Location' || location.status !== 'active') {
                return undefined
              }

              const patientVersion = patient.meta?.versionId ?? '1'
              let result: ReturnType<typeof outpatient.directIntake>
              try {
                result = outpatient.directIntake({
                  context: input.actor,
                  expectedVersions: { [`Patient/${patient.id}`]: patientVersion },
                  idempotencyKey: input.idempotencyKey,
                  intake: {
                    departmentId: resolvedDepartmentId,
                    initialStatus: 'first-visit',
                    intakeSource: 'direct-intake',
                    locationId: location.id,
                    patientId: patient.id,
                    ...(input.actor.practitionerRoleId === undefined
                      ? {}
                      : { targetPractitionerRoleId: input.actor.practitionerRoleId }),
                  },
                })
              } catch (error) {
                if (error instanceof WorkflowError && error.code === 'WORKFLOW_CONFLICT') {
                  const concurrentActive = workflowContext.activeCaseByPatient(input.actor, patient.id)
                  if (concurrentActive !== undefined) {
                    return launched(concurrentActive.case_id, concurrentActive.encounter_id, patient.id)
                  }
                }
                throw error
              }

              return launched(result.data.caseId, result.data.encounterId, result.data.patientId)
            },
          },
          { providerModuleId: 'outpatient' },
        )
      }

      if (!context.ports.has(OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT)) {
        context.ports.register(
          OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT,
          {
            syncTransferredResponsibility(syncInput) {
              cases.transferCaseResponsibility(
                { workspaceId: syncInput.workspaceId, epoch: syncInput.epoch },
                {
                  caseId: syncInput.caseId,
                  fromPractitionerRoleId: syncInput.fromPractitionerRoleId,
                  toPractitionerRoleId: syncInput.toPractitionerRoleId,
                  assignedAt: syncInput.assignedAt,
                },
              )
            },
          },
          { providerModuleId: 'outpatient' },
        )
      }

      const channel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
      if (context.worldMode === 'sandbox' && channel) {
        channel.registerResolver('roleplay', (target, issuer) => consultation.roleplaySubject(target, issuer))
        context.mountRoutes('/', roleplayRoutes(identity, channel, outpatient, context.capabilityScope === 'full-hospital', roleCard))
      }
      context.mountRoutes('/', createOutpatientRouter({
        identity,
        outpatient,
      }))

      let unregisterAccessContributor: (() => void) | undefined

      return {
        link(linkContext) {
          if (intake) previsitTasks()?.bindPatientTurn(intake.recordPatientTurn, intake.recordSubmission)
          previsitTasks()?.bindHospitalRecords(session => {
            if (!session.verified || !session.revisit) return []
            const visit = cases.previsitRegistration(session)
            if (!visit?.revisit || visit.patientId !== session.patientId) return []
            return readPrevisitRecords(session, cases.recentCompletedVisits(session, session.patientId, visit.visitDate), {
              fhir, hospital: resolveHospitalName(session),
              catalogName: (id, kind) => hospitalCatalog.findActiveOutpatientCatalogItem(session.workspaceId, session.epoch, id, kind)?.name_zh,
              diagnostics: linkContext.ports.tryResolve(DIAGNOSTICS_PORT),
              pharmacy: linkContext.ports.tryResolve(PHARMACY_PORT),
            })
          })
          previsitTasks()?.bindWaitingRoom((session, text) => {
            const visit = cases.previsitRegistration(session, true)
            if (!visit || visit.patientId !== session.patientId) return
            const display = displayContext(session, visit)
            const role = cases.findCaseResponsibility(session, visit.caseId)?.practitioner_role_id
            const practitioner = role && fhir.tryRead(session, 'PractitionerRole', role)?.practitioner
            const doctor = practitioner && typeof practitioner === 'object' && 'display' in practitioner
              && typeof practitioner.display === 'string' ? practitioner.display : undefined
            const received = !['awaiting-doctor', 'awaiting-triage'].includes(visit.caseStatus)
            return {
              registration: display.registration, departmentCode: display.departmentCode, clinicCode: display.clinicCode,
              ...(intake && text !== undefined && { forbiddenTerms: intake.forbiddenTerms(session, visit, text) }),
              revisit: visit.revisit, waiting: {
                doctor, voiceAllowed: display.voiceAllowed, phase: received ? 'received' : 'waiting',
                ticketNumber: display.queue?.ticketNumber,
                aheadCount: visit.arrivedAt && visit.caseStatus === 'awaiting-doctor' ? display.queue?.aheadCount : undefined,
              },
            }
          })
          const accessJudgment = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          unregisterAccessContributor?.()
          unregisterAccessContributor = accessJudgment?.registerTaskContributor(
            createOutpatientAccessContributor(database),
          )
          workflowContext.attachPorts({
            factLedger: linkContext.ports.tryResolve(CLINICAL_EVIDENCE_PORT)?.factLedger,
            packSelection: linkContext.ports.tryResolve(PACK_SELECTION_PORT),
            accessJudgment,
            agentActionProposalLifecycle: linkContext.ports.tryResolve(AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT),
            billing: linkContext.optionalPort(BILLING_PORT),
            careTeamWrite: linkContext.ports.tryResolve(CARE_TEAM_WRITE_PORT),
            cds: linkContext.optionalPort(CDS_PORT),
            diagnostics: linkContext.optionalPort(DIAGNOSTICS_PORT),
            hasBilling: linkContext.ports.tryResolve(BILLING_PORT) !== undefined,
            hasCds: linkContext.ports.tryResolve(CDS_PORT) !== undefined,
            hasDiagnostics: linkContext.ports.tryResolve(DIAGNOSTICS_PORT) !== undefined,
            hasPharmacy: linkContext.ports.tryResolve(PHARMACY_PORT) !== undefined,
            medicationConclusionExtension: linkContext.ports.tryResolve(OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT),
            pharmacy: linkContext.optionalPort(PHARMACY_PORT),
            reportClosureExtension: linkContext.ports.tryResolve(OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT),
          })
          inpatientPeer = linkContext.ports.tryResolve(OUTPATIENT_INPATIENT_PEER_PORT)
          simulationPort = linkContext.ports.tryResolve(OUTPATIENT_SIMULATION_PORT)
          modelExecution = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
          previsitClinicalContext = linkContext.ports.tryResolve(PREVISIT_CLINICAL_CONTEXT_PORT)
          const consultationDialogue = linkContext.ports.tryResolve(OUTPATIENT_CONSULTATION_DIALOGUE_PORT)
          if (consultationDialogue !== undefined) {
            outpatient.attachConsultationDialogue(consultationDialogue)
          } else if (!linkContext.isModuleEnabled('agent-runtime')) {
            outpatient.attachConsultationDialogue({
              ask() {
                throw new ModuleDisabledError(
                  OUTPATIENT_CONSULTATION_DIALOGUE_PORT.id,
                  'agent-runtime',
                  'Patient consultation dialogue requires disabled module "agent-runtime"',
                )
              },
              retryReply() {
                throw new ModuleDisabledError(
                  OUTPATIENT_CONSULTATION_DIALOGUE_PORT.id,
                  'agent-runtime',
                  'Patient consultation dialogue requires disabled module "agent-runtime"',
                )
              },
            })
          }
          linkOutpatientHooks(linkContext, outpatient, cases, workflowContext)

          const clockNow = options.now
          const resolveActiveScope = (requested?: { readonly workspaceId?: string | undefined; readonly epoch?: string | undefined }) => {
            if (requested?.workspaceId !== undefined && requested.epoch !== undefined) {
              return { status: 'resolved' as const, scope: { workspaceId: requested.workspaceId, epoch: requested.epoch } }
            }
            const active = workspaces.listActiveWorkspaceEpochs()
            if (requested?.workspaceId !== undefined) {
              const matched = active.find(item => item.workspaceId === requested.workspaceId)
              return matched === undefined
                ? { status: 'not-found' as const, workspaceId: requested.workspaceId }
                : { status: 'resolved' as const, scope: { workspaceId: matched.workspaceId, epoch: matched.epoch } }
            }
            if (active.length === 0) return { status: 'empty' as const }
            if (active.length > 1) {
              return { status: 'ambiguous' as const, workspaceIds: active.map(item => item.workspaceId) }
            }
            return { status: 'resolved' as const, scope: { workspaceId: active[0]!.workspaceId, epoch: active[0]!.epoch } }
          }

          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'patient-encounter-feed',
            })
          ) {
            linkContext.ports.register(
              PATIENT_ENCOUNTER_FEED_PORT,
              createInternalPatientEncounterFeedProvider({
                fhir,
                resolveScope: resolveActiveScope,
                now: clockNow,
              }),
              { providerModuleId: 'outpatient' },
            )
          }
        },
        start() {
          replyAttempts.reconcileInterrupted()
        },
        healthCheck: () => ({
          ok: true,
          message: 'Outpatient module ready',
          details: { ownedTableCount: OUTPATIENT_OWNED_TABLES.length },
        }),
        close: () => {
          unregisterAccessContributor?.()
          unregisterAccessContributor = undefined
          workflowContext.attachPorts({ accessJudgment: undefined })
          inpatientPeer = undefined
          simulationPort = undefined
          modelExecution = undefined
          previsitClinicalContext = undefined
        },
      }
    },
  }
}

export const outpatientModule: ModuleDefinition = createOutpatientModule()
