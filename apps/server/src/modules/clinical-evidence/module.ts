import { createVisitFactsPort } from './infra/visit-facts.ts'
import { visitFactRoutes } from './http/visit-facts.ts'
import type { DiseasePackDevDirectories } from './infra/disease-pack-dev-directory.ts'
import { PatientPackBindingService } from './application/patient-pack-binding-service.ts'
import { PackSelection } from './application/pack-selection.ts'
import { PackReview } from './application/pack-review.ts'
import { PatientPackBindingRepository } from './infra/patient-pack-binding-repository.ts'
import { convertLegacySubjects } from './infra/legacy-subject-conversion.ts'
import { dirname, join } from 'node:path'
import { DiseasePackEnablementRepository } from './infra/disease-pack-enablement-repository.ts'
import { DiseasePackInstallService } from './application/disease-pack-install-service.ts'
import type { DiseasePackTrustStore } from './infra/disease-pack-trust.ts'
import { createHash } from 'node:crypto'
import type { ClinicalReviewerRecord } from '@clinmesh/contracts/knowledge-claims'
import {
  diagnosticReportFeedPayloadSchema,
  type DiagnosticReportFeedEnvelope,
  type DiagnosticReportFeedPayload,
} from '@clinmesh/contracts/narrow-ports'
import type { GuidelineCorpus } from '../../infrastructure/sqlite/guideline-corpus.ts'
import {
  AuditQuery,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  InboundMessageProcessingError,
  ModuleDisabledError,
  getTablesByOwner,
  shouldRegisterInternalCapabilityPort,
  type ActorContext,
  type ModuleDefinition,
  type ModuleLinkContext,
} from '../../kernel/index.ts'
import {
  CONCEPT_MAPPING_PORT,
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  REFERENCE_DATA_PORT,
  type ConceptMappingPort,
  type HospitalCatalogRepository,
  type ReferenceDataService,
} from '../hospital-catalog/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import { defaultPatientDocumentPolicy } from '@clinmesh/contracts/runtime-assembly'
import { patientMaterials } from './application/upload-document.ts'
import { patientDocumentRoutes } from './http/patient-documents.ts'
import { doctorDocumentRoutes } from './http/doctor-documents.ts'
import { PatientDocumentStore } from './infra/patient-document-store.ts'
import { ClinicalEvidenceService } from './application/clinical-evidence-service.ts'
import {
  ClinicalFactLedgerService,
  type ClinicalFactLedgerReadPort,
} from './application/clinical-fact-ledger-service.ts'
import { ClinicalFindingLinkService } from './application/clinical-finding-link-service.ts'
import {
  DiseasePackExamService,
  type EphemeralExamHarnessFactory,
} from './application/disease-pack-exam-service.ts'
import {
  DiseasePackRegistry,
  DiseasePackRuntimeService,
  type DiseasePackRuntimeReadPort,
} from './application/disease-pack-runtime-service.ts'
import {
  createInternalExternalEvidenceSourceProvider,
} from './application/external-evidence-source.ts'
import { ExternalReportIngestionService } from './application/external-report-ingestion-service.ts'
import {
  KnowledgePipelineService,
  type KnowledgePipelineReadPort,
} from './application/knowledge-pipeline-service.ts'
import { type GuidelineAnchorFingerprintIndex } from './application/guideline-anchor-fingerprints.ts'
import { KnowledgeSemanticService } from './application/knowledge-semantic-service.ts'
import {
  LocalSourceIngestionService,
  type LocalSourceIngestionReadPort,
} from './application/local-source-ingestion-service.ts'
import {
  ClinicalFactLedgerError,
  DiseasePackRuntimeError,
  ExternalReportIdempotencyConflictError,
  ExternalReportIngestionError,
  ExternalReportPatientUnmatchedError,
} from './domain/errors.ts'
import { createClinicalEvidenceRouter } from './http/routes.ts'
import { ClinicalEvidenceRepository } from './infra/clinical-evidence-repository.ts'
import { DiseasePackVersionRepository } from './infra/disease-pack-version-repository.ts'
import type { QuickJsOperatorSandbox } from './infra/operator-sandbox.ts'
import { createPrevisitClinicalContextAdapter } from './application/previsit-clinical-context.ts'
import {
  CLINICAL_REPORTED_FACTS_PORT,
  VISIT_FACTS_PORT,
  LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT,
  CLINICAL_EVIDENCE_CDS_READ_PORT,
  CLINICAL_EVIDENCE_DIAGNOSTICS_READ_PORT,
  CLINICAL_EVIDENCE_INPATIENT_HOST_PORT,
  CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT,
  CLINICAL_EVIDENCE_PORT,
  CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
  CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK,
  DISEASE_PACK_DEV_RELOAD_PORT,
  SUBJECT_PACK_TRANSACTION_PORT,
  PACK_SELECTION_PORT,
  PACK_BINDING_PLAN_IMPACT_PORT,
  type PackBindingPlanImpactPort,
  DISEASE_PACK_DECLARATION_READ_PORT,
  DISEASE_PACK_EXAM_SCORER_PORT,
  INPATIENT_SUBJECT_RESOLVER_PORT,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  PREVISIT_CLINICAL_CONTEXT_PORT,
  PRIVATE_CLINICAL_OPERATORS_PORT,
  type ClinicalEvidenceCdsReadPort,
  type ClinicalEvidenceDiagnosticsReadPort,
  type ClinicalEvidenceOutpatientContext,
  type ClinicalEvidencePort,
  type DiseasePackDeclarationReadPort,
  type DiseasePackGoldenBaselineProvider,
  type ExternalDocumentEvidenceChangedHookPayload,
  type ExternalDocumentEvidenceChangeListener,
  type ExternalEvidenceSourcePort,
  type InpatientSubjectResolverPort,
  type OutpatientSubjectResolverPort,
  type PrivateClinicalOperatorsPort,
} from './ports.ts'

export interface CreateClinicalEvidenceInjectedModuleOptions {
  readonly diseasePackTrustStore?: DiseasePackTrustStore | undefined
  readonly clinicalEvidence: ClinicalEvidencePort
  readonly verifyStartupActivePacks?: boolean | undefined
}

export interface CreateClinicalEvidenceSelfAssembleModuleOptions {
  readonly packBindingPlanImpact?: PackBindingPlanImpactPort | 'not-installed' | 'unavailable'
  readonly diseasePackDevDirectories?: DiseasePackDevDirectories | undefined
  readonly isDevelopmentMode?: boolean | undefined
  readonly worldMode?: 'sandbox' | 'live' | undefined
  readonly diseasePackArtifactRoot?: string | undefined
  readonly diseasePackTrustStore?: DiseasePackTrustStore | undefined
  readonly baselineProvider?: DiseasePackGoldenBaselineProvider | undefined
  readonly artifactExam?: Pick<DiseasePackExamService, 'runArtifactExam'> | undefined
  readonly createExamHarness?: EphemeralExamHarnessFactory | undefined
  readonly diseasePacks?: readonly unknown[] | undefined
  readonly diseasePackDirs?: readonly string[] | undefined
  readonly diseasePackDirRoot?: string | undefined
  readonly guidelines?: GuidelineCorpus | undefined
  readonly guidelineAnchorFingerprints?: GuidelineAnchorFingerprintIndex | undefined
  readonly hospitalOverlays?: readonly unknown[] | undefined
  readonly includeBuiltinDraftDiseasePacks?: boolean | undefined
  readonly now?: (() => Date) | undefined
  readonly operatorSandbox?: QuickJsOperatorSandbox | undefined
  readonly privateClinicalOperators?: PrivateClinicalOperatorsPort | undefined
  readonly registeredClinicianReviewers?: readonly ClinicalReviewerRecord[] | undefined
  readonly skipStartupExamVerification?: boolean | undefined
  readonly beforePackReviewCommit?: ((taskKey: string) => Promise<void>) | undefined
  readonly tokenSecret: string
  readonly verifyStartupActivePacks?: boolean | undefined
}

export type CreateClinicalEvidenceModuleOptions =
  | CreateClinicalEvidenceInjectedModuleOptions
  | CreateClinicalEvidenceSelfAssembleModuleOptions

function isInjectedClinicalEvidenceOptions(
  options: CreateClinicalEvidenceModuleOptions,
): options is CreateClinicalEvidenceInjectedModuleOptions {
  return 'clinicalEvidence' in options && options.clinicalEvidence !== undefined
}

function registerDiagnosticReportFeedInboundHandler(
  linkContext: ModuleLinkContext,
  clinicalEvidence: ClinicalEvidencePort,
): void {
  const inboundReliability = linkContext.kernel.inboundReliability
  if (inboundReliability === undefined) return

  inboundReliability.registerMessageHandler<DiagnosticReportFeedPayload>(
    'diagnostic-report-feed',
    (handlerContext) => {
      const payload = diagnosticReportFeedPayloadSchema.parse(handlerContext.payload)
      const envelope: DiagnosticReportFeedEnvelope = {
        eventKind: 'event',
        messageId: handlerContext.messageId
          ?? `diagnostic-report:${payload.fillerReportNo}:${payload.sourceRevision ?? handlerContext.payloadSha256.slice(0, 16)}`,
        occurredAt: handlerContext.occurredAt ?? payload.issuedAt ?? new Date().toISOString(),
        payload,
        portKey: 'diagnostic-report-feed',
        ...(handlerContext.revision === undefined ? {} : { revision: handlerContext.revision }),
        sequence: handlerContext.sequence ?? 1,
        sourceSystem: payload.sourceSystem,
      }
      const commandIdempotencyDigest = createHash('sha256')
        .update([
          handlerContext.sourceSystem,
          handlerContext.messageId ?? '',
          handlerContext.sequence === undefined ? '' : String(handlerContext.sequence),
          handlerContext.payloadSha256,
        ].join('\0'))
        .digest('hex')
        .slice(0, 48)

      const idempotencyKey = `inbound-drf-${commandIdempotencyDigest}`
      const hadCompletedCommandReceipt = linkContext.commands?.lookupCommandReceiptForScope(
        { workspaceId: handlerContext.workspaceId, epoch: handlerContext.epoch },
        handlerContext.systemActor.actorId,
        [['evidence.external-report.ingest', idempotencyKey]],
      )?.responseJson != null

      try {
        const result = clinicalEvidence.ingestFromDiagnosticReportFeed({
          context: handlerContext.systemActor,
          envelope,
          idempotencyKey,
        })
        if (hadCompletedCommandReceipt || result.data.outcome === 'duplicate') {
          return { outcome: 'duplicate', detail: 'duplicate' }
        }
        if (result.data.outcome === 'stale-ignored' || result.data.outcome === 'ignored-status') {
          return { outcome: 'ignored-stale', detail: result.data.outcome }
        }
        return {
          outcome: 'accepted',
          effects: result.effects,
          detail: result.data.outcome,
        }
      } catch (error) {
        if (error instanceof ExternalReportIdempotencyConflictError) {
          throw new InboundMessageProcessingError(
            'idempotency-conflict',
            '诊断报告命中既有幂等键但内容或状态不一致',
          )
        }
        if (error instanceof ExternalReportPatientUnmatchedError) {
          throw new InboundMessageProcessingError(
            'patient-unmatched',
            '诊断报告未能匹配到本院唯一患者身份',
          )
        }
        if (error instanceof ExternalReportIngestionError) {
          throw new InboundMessageProcessingError(
            error.code === 'EXTERNAL_REPORT_REVISION_ACTION_MISMATCH' ? 'unsupported-status' : 'handler-error',
            `外部报告入账拒绝（${error.code}）`,
          )
        }
        throw error
      }
    },
  )
}

function assertDeclarationReadPort(
  port: DiseasePackDeclarationReadPort,
): DiseasePackDeclarationReadPort {
  if (
    typeof port !== 'object'
    || port === null
    || typeof port.getDeclaration !== 'function'
    || typeof port.listEnabledDeclarations !== 'function'
    || typeof port.findTriggerCandidates !== 'function'
  ) {
    throw new Error(
      'clinical-evidence module requires a valid packDeclarations (DiseasePackDeclarationReadPort) implementation',
    )
  }
  return port
}

const CLINICAL_EVIDENCE_MODULE_METADATA = {
  id: 'clinical-evidence',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  optionalConsumes: ['cds', 'diagnostics', 'outpatient', 'inpatient'],
  ownedTables: getTablesByOwner('clinical-evidence'),
  providesPorts: [CLINICAL_EVIDENCE_PORT, DISEASE_PACK_DECLARATION_READ_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
  publishesHooks: [
    CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK,
    CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createClinicalEvidenceModule(
  options: CreateClinicalEvidenceModuleOptions,
): ModuleDefinition {
  return {
    ...CLINICAL_EVIDENCE_MODULE_METADATA,
    providesPorts: isInjectedClinicalEvidenceOptions(options) && options.clinicalEvidence.reportedFacts === undefined
      ? CLINICAL_EVIDENCE_MODULE_METADATA.providesPorts
      : [...CLINICAL_EVIDENCE_MODULE_METADATA.providesPorts, CLINICAL_REPORTED_FACTS_PORT,
          ...(isInjectedClinicalEvidenceOptions(options) ? [] : [DISEASE_PACK_DEV_RELOAD_PORT, PREVISIT_CLINICAL_CONTEXT_PORT, VISIT_FACTS_PORT])],
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_PORT)

      let clinicalEvidence: ClinicalEvidencePort
      let selfAssembledService: ClinicalEvidenceService | undefined
      let packInstall: DiseasePackInstallService | undefined
      let convertSubjects: (() => void) | undefined
      let selection: PackSelection | undefined
      let review: PackReview | undefined
      let unregisterFeed: (() => void) | undefined
      let patientPackBindings: PatientPackBindingService | undefined
      let accessRef: import('../identity/ports.ts').AccessJudgmentPort | undefined
      let careTeamRef: import('../identity/ports.ts').CareTeamServicePort | undefined
      let conceptMappingsRef: ConceptMappingPort | undefined
      let outpatientResolverRef: OutpatientSubjectResolverPort | undefined
      let inpatientResolverRef: InpatientSubjectResolverPort | undefined
      let diagnosticsReadRef: ClinicalEvidenceDiagnosticsReadPort | undefined
      let cdsReadRef: ClinicalEvidenceCdsReadPort | undefined
      let outpatientContextRef: ClinicalEvidenceOutpatientContext | undefined
      let materials: ReturnType<typeof patientMaterials> | undefined
      let documentStore: PatientDocumentStore | undefined
      const externalDocumentChangeListeners = new Set<ExternalDocumentEvidenceChangeListener>()
      const notifyExternalDocumentChanged = (payload: ExternalDocumentEvidenceChangedHookPayload) => {
        for (const listener of externalDocumentChangeListeners) {
          listener(payload)
        }
      }

      if (isInjectedClinicalEvidenceOptions(options)) {
        clinicalEvidence = options.clinicalEvidence
      } else {
        if (context.unitOfWork === undefined) {
          throw new Error('clinical-evidence self-assembly requires ModuleHost kernel.unitOfWork')
        }
        const { database, fhir: rootFhir, commands, workspaces, businessClock } = context.unitOfWork
        documentStore = new PatientDocumentStore(database)
        const visitFacts = createVisitFactsPort(context.unitOfWork)
        context.ports.register(VISIT_FACTS_PORT, visitFacts, { providerModuleId: 'clinical-evidence' })
        context.mountRoutes('/', visitFactRoutes(context.unitOfWork, identity, visitFacts, documentStore, (actor, caseId) => {
          if (!outpatientContextRef?.isActiveResponsibleCase?.(actor, caseId)) return undefined
          outpatientContextRef.assertCaseResponsibility(actor, caseId)
          return outpatientResolverRef
        }))
        const channel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
        if (channel) {
          context.mountRoutes('/', doctorDocumentRoutes(context.unitOfWork, identity, documentStore, () => clinicalFactLedger, (actor, caseId) => {
            if (!outpatientContextRef?.isActiveResponsibleCase?.(actor, caseId)) return undefined
            outpatientContextRef.assertCaseResponsibility(actor, caseId)
            const visit = outpatientResolverRef?.resolveOutpatientSubject(actor, caseId)
            return visit?.writable ? visit : undefined
          }, notifyExternalDocumentChanged))
          const policy = () => context.deploymentPolicy?.getPolicy().patientDocuments ?? defaultPatientDocumentPolicy
          materials = patientMaterials(context.unitOfWork, documentStore, policy)
          context.mountRoutes('/', patientDocumentRoutes(context.unitOfWork, identity, channel, documentStore, policy, materials, notifyExternalDocumentChanged))
        }
        const fhir = rootFhir.forModule('clinical-evidence')
        const auditQuery = new AuditQuery(database)
        const evidenceRepo = new ClinicalEvidenceRepository(database)
        const packVersions = new DiseasePackVersionRepository(database)
        const enablements = new DiseasePackEnablementRepository(database)
        const catalogRepo = context.ports.tryResolve(HOSPITAL_CATALOG_REPOSITORY_PORT) as HospitalCatalogRepository | undefined
        const conceptMappings = context.ports.tryResolve(CONCEPT_MAPPING_PORT)
        conceptMappingsRef = conceptMappings
        const referenceData = context.ports.tryResolve(REFERENCE_DATA_PORT) as ReferenceDataService | undefined
        const injectedPrivateOps = context.ports.tryResolve(PRIVATE_CLINICAL_OPERATORS_PORT)
        const mergedPrivateOps = options.privateClinicalOperators ?? injectedPrivateOps
        const now = options.now ?? (() => new Date())

        const outpatientContext: ClinicalEvidenceOutpatientContext = {
          assertRole(actor: ActorContext, roles: readonly string[]) {
            if (outpatientContextRef !== undefined) {
              outpatientContextRef.assertRole(actor, roles)
              return
            }
            if (!roles.includes(actor.roleCode)) {
              throw new ClinicalFactLedgerError(
                'ROLE_NOT_ALLOWED',
                `Role "${actor.roleCode}" is not permitted for this clinical evidence operation`,
                403,
              )
            }
          },
          requireDoctorCase(actor: ActorContext, caseId: string) {
            if (outpatientContextRef === undefined) {
              throw new ModuleDisabledError('clinical-evidence.outpatientContext', 'outpatient')
            }
            outpatientContextRef.requireDoctorCase(actor, caseId)
          },
          assertCaseResponsibility(actor: ActorContext, caseId: string) {
            if (outpatientContextRef === undefined) {
              throw new ModuleDisabledError('clinical-evidence.outpatientContext', 'outpatient')
            }
            outpatientContextRef.assertCaseResponsibility(actor, caseId)
          },
          assertCaseReadable(actor: ActorContext, caseId: string) {
            if (outpatientContextRef === undefined) {
              throw new ModuleDisabledError('clinical-evidence.outpatientContext', 'outpatient')
            }
            if (outpatientContextRef.assertCaseReadable !== undefined) {
              outpatientContextRef.assertCaseReadable(actor, caseId)
            } else {
              outpatientContextRef.assertCaseResponsibility(actor, caseId)
            }
          },
          patientAllergyCodes(actor: ActorContext, patientId: string) {
            if (outpatientContextRef !== undefined) {
              return outpatientContextRef.patientAllergyCodes(actor, patientId)
            }
            return new Set<string>()
          },
          virtualTime(actor: ActorContext) {
            if (outpatientContextRef !== undefined) {
              return outpatientContextRef.virtualTime(actor)
            }
            return businessClock.tryNow({
              workspaceId: actor.workspaceId,
              epoch: actor.epoch,
              scenarioRunId: actor.scenarioRunId,
            }) ?? now().toISOString()
          },
        }

        const factLedgerReadPort: ClinicalFactLedgerReadPort = {
          listMedicationCatalogItems(scope) {
            if (catalogRepo === undefined) return []
            return catalogRepo.listMedicationCatalogItems(scope.workspaceId, scope.epoch).map(row => ({
              item_id: row.item_id,
              name_zh: row.name_zh,
              config_json: row.config_json,
            }))
          },
          findOutpatientCasePatientId(scope, caseId) {
            return outpatientResolverRef?.resolveOutpatientSubject(scope, caseId)?.patientId
          },
          findOutpatientCaseSourceId(scope, caseId) {
            return outpatientResolverRef?.resolveOutpatientSubject(scope, caseId)?.revisitSourceCaseId
          },
          findOutpatientCaseArrivedAt(scope, caseId) {
            return outpatientResolverRef?.resolveOutpatientSubject(scope, caseId)?.arrivedAt
          },
          findInpatientAdmissionSourceCaseId(scope, admissionId) {
            return inpatientResolverRef?.resolveInpatientSubject(scope, admissionId)?.sourceCaseId
          },
          listPatientAllergyHistoryRows(scope, patientId) {
            return fhir.listPatientAllergyHistoryRows(scope, patientId)
          },
          listActivePatientFhirHistoryRows(scope, resourceType, patientId) {
            return fhir.listActivePatientFhirHistoryRows(scope, resourceType, patientId)
          },
          listPatientEcgExaminationReports(scope, patientId) {
            return diagnosticsReadRef?.listPatientEcgExaminationReports?.(scope, patientId) ?? []
          },
          listPatientLaboratoryRequests(scope, patientId) {
            return [...(diagnosticsReadRef?.listPatientLaboratoryRequests(scope, patientId) ?? [])]
          },
          listPatientLaboratoryReportRevisions(scope, patientId) {
            return [...(diagnosticsReadRef?.listPatientLaboratoryReportRevisions(scope, patientId) ?? [])]
          },
          listPatientInpatientVitalRevisions(scope, patientId) {
            return [...(inpatientResolverRef?.listPatientInpatientVitalRevisions?.(scope, patientId) ?? [])]
          },
          listClosedLabServiceRequestIds(scope, patientId, asOf) {
            return [...(diagnosticsReadRef?.listClosedLabServiceRequestIds(scope, patientId, asOf) ?? [])]
          },
          listActiveLaboratoryPanelSnapshots(scope, patientId) {
            return [...(diagnosticsReadRef?.listActiveLaboratoryPanelSnapshots(scope, patientId) ?? [])]
          },
          listPlannedInpatientSurgeries(scope, patientId) {
            return [...(inpatientResolverRef?.listPlannedInpatientSurgeries?.(scope, patientId) ?? [])]
          },
          listEffectiveInpatientDischarges(scope, patientId, asOf) {
            return [...(inpatientResolverRef?.listEffectiveInpatientDischarges?.(scope, patientId, asOf) ?? [])]
          },
          listPatientClinicalRiskAssessments(scope, patientId) {
            if (cdsReadRef === undefined) return []
            const caseIds = new Set<string>(diagnosticsReadRef?.listPatientRequestCaseIds?.(scope, patientId) ?? [])
            for (const item of outpatientResolverRef?.listPatientOutpatientEncounters(scope, patientId) ?? []) {
              caseIds.add(item.case_id)
            }
            for (const item of inpatientResolverRef?.listPatientInpatientVitalRevisions?.(scope, patientId) ?? []) {
              caseIds.add(item.admission_id)
            }
            if (caseIds.size === 0) return []
            return [...cdsReadRef.listClinicalRiskAssessmentsByCaseIds(scope, [...caseIds])]
          },
          listPatientBedsideQuestionnaireAnswers(scope, patientId) {
            return [...(cdsReadRef?.listPatientBedsideQuestionnaireAnswers(scope, patientId) ?? [])]
          },
        }

        const localIngestionReadPort: LocalSourceIngestionReadPort = {
          listActivePatientRecords(scope) {
            return fhir.listActivePatientRecords(scope)
          },
        }

        const diseasePackRuntimeReadPort: DiseasePackRuntimeReadPort = {
          findLatestAuditIdByOperation(scope, operation) {
            return auditQuery.findLatestAuditIdByOperation(scope, operation)
          },
          findOutpatientCasePatientId(scope, caseId) {
            return outpatientResolverRef?.resolveOutpatientSubject(scope, caseId)?.patientId
          },
          findInpatientAdmissionPatientId(scope, admissionId) {
            return inpatientResolverRef?.resolveInpatientSubject(scope, admissionId)?.patientId
          },
          listPatientInpatientDischarges(scope, patientId) {
            return [...(inpatientResolverRef?.listPatientInpatientDischarges(scope, patientId) ?? [])]
          },
          listPatientOutpatientEncounters(scope, patientId) {
            return [...(outpatientResolverRef?.listPatientOutpatientEncounters(scope, patientId) ?? [])]
          },
        }

        const knowledgePipelineReadPort: KnowledgePipelineReadPort = {
          findInpatientAdmissionPatientId(scope, admissionId) {
            return inpatientResolverRef?.resolveInpatientSubject(scope, admissionId)?.patientId
          },
        }

        const injectedExternalEvidenceSource = context.ports.tryResolve(EXTERNAL_EVIDENCE_SOURCE_PORT)
        // 不在注册前提前无 accessLevel 包裹；统一交由 PortRegistry 注册边界按 capabilityBindings 注入 accessLevel 与遥测包装。
        const externalEvidenceSource: ExternalEvidenceSourcePort =
          injectedExternalEvidenceSource
          ?? createInternalExternalEvidenceSourceProvider({
            repository: evidenceRepo,
          })

        const clinicalFactLedger = new ClinicalFactLedgerService({
          commands,
          ...(conceptMappings === undefined ? {} : { conceptMappings }),
          database,
          externalEvidenceSource,
          fhir,
          outpatientContext,
          readPort: factLedgerReadPort,
        })
        const localIngestion = new LocalSourceIngestionService({
          commands,
          database,
          fhir,
          outpatientContext,
          readPort: localIngestionReadPort,
        })
        const externalReports = new ExternalReportIngestionService({
          commands,
          database,
          fhir,
          outpatientContext,
          readPort: localIngestionReadPort,
        })
        const findingLinks = new ClinicalFindingLinkService({
          commands,
          database,
          fhir,
          outpatientContext,
        })
        const combinedDiseasePacks = [
          ...(options.diseasePacks ?? []),
          ...(mergedPrivateOps?.diseasePacks ?? []),
        ]
        const combinedOverlays = [
          ...(options.hospitalOverlays ?? []),
          ...(mergedPrivateOps?.hospitalOverlays ?? []),
        ]
        const diseasePacks: DiseasePackRuntimeService = new DiseasePackRuntimeService({
          demoProfile: context.demoProfile,
          listEnabledEffectivePacks: (scope, range) => enablements.selected(scope.workspaceId, range)
            .filter(row => diseasePacks.registry.startupDemotionReasons(row.packId, row.packVersion) === undefined)
            .map(row => ({ ...diseasePacks.registry.getEffective(row.packId, row.packVersion), effectiveStatus: 'active' as const })),
          resolveDepartmentCode: (scope, departmentId, wardId) => {
            if (wardId === undefined) {
              const code = catalogRepo?.findOutpatientDepartmentCode(scope.workspaceId, scope.epoch, departmentId)
              if (code !== undefined) return code
            }
            const organization = hospitalCatalog.getEpochBoundPack(scope.workspaceId, scope.epoch)?.organization
            return wardId === undefined ? organization?.departments.find(department => department.id === departmentId)?.code
              : organization?.wards.find(ward => ward.id === wardId)?.department
          },
          commands,
          ...(conceptMappings === undefined ? {} : { conceptMappings }),
          database,
          factLedger: clinicalFactLedger,
          fhir,
          now,
          ...(options.operatorSandbox === undefined ? {} : { operatorSandbox: options.operatorSandbox }),
          outpatientContext,
          readPort: diseasePackRuntimeReadPort,
          registry: new DiseasePackRegistry({
            worldMode: workspaces.listWorkspaceWorldModes().some(workspace => workspace.worldMode === 'live') ? 'live' : 'sandbox',
            trustStore: options.diseasePackTrustStore,
            isPersistedBuiltin: artifact => packVersions.isBuiltinArtifact(artifact),
            assertPersistedIdentityAndLocks: candidate => packVersions.assertIdentityAndLocks(candidate),
            ...(options.includeBuiltinDraftDiseasePacks === undefined
              ? {}
              : { includeBuiltinDraftPacks: options.includeBuiltinDraftDiseasePacks }),
            ...(combinedOverlays.length === 0 ? {} : { overlays: combinedOverlays }),
            ...(options.diseasePackDirs === undefined ? {} : { packDirs: options.diseasePackDirs }),
            ...(combinedDiseasePacks.length === 0 ? {} : { packs: combinedDiseasePacks }),
            ...(options.registeredClinicianReviewers === undefined
              ? {}
              : { registeredClinicianReviewers: options.registeredClinicianReviewers }),
          }),
        })
        clinicalFactLedger.setActivePromptsResolver((actorContext, subject, baseLedger, asOf) => {
          if (subject.kind !== 'outpatient' && subject.kind !== 'inpatient') {
            return []
          }
          return diseasePacks
            .activeRuntimeSummaryForSubject(
              actorContext,
              { id: subject.id, kind: subject.kind, patientId: subject.patientId },
              asOf,
              baseLedger,
            )
            .activeQuestionnaireItems
            .map(item => ({
              code: item.code,
              labelZh: item.labelZh,
              ...(item.unit === undefined ? {} : { unit: item.unit }),
            }))
        })
        const resolvedBaselineProvider = options.baselineProvider ?? mergedPrivateOps?.baselineProvider
        const diseasePackExam = new DiseasePackExamService({
          commands,
          ...(resolvedBaselineProvider === undefined ? {} : { baselineProvider: resolvedBaselineProvider }),
          ...(options.createExamHarness === undefined ? {} : { createExamHarness: options.createExamHarness }),
          database,
          diseasePacks,
          now,
          ...(options.diseasePackDirRoot === undefined ? {} : { packDirRoot: options.diseasePackDirRoot }),
          ...(referenceData === undefined ? {} : { referenceData }),
          tokenSecret: options.tokenSecret,
        })
        packInstall = new DiseasePackInstallService({
          database, commands, registry: diseasePacks.registry, exam: options.artifactExam ?? diseasePackExam,
          artifactRoot: options.diseasePackArtifactRoot ?? join(dirname(database.databasePath), 'disease-pack-artifacts'),
          devReload: { directories: options.diseasePackDevDirectories, isDevelopmentMode: options.isDevelopmentMode === true, worldMode: options.worldMode ?? 'live' },
          referenceData, trustStore: options.diseasePackTrustStore, now, guidelines: options.guidelines,
          onEnablementChanged: () => diseasePacks.registry.notifyEnablementChanged(),
          validateDepartment: (scope, code) => {
            const organization = hospitalCatalog.getEpochBoundPack(scope.workspaceId, scope.epoch)?.organization
            return catalogRepo?.hasDepartmentCode(scope.workspaceId, scope.epoch, code) === true
              || organization?.departments.some(department => department.code === code) === true || organization?.wards.some(ward => ward.department === code) === true
          },
        })
        context.ports.register(DISEASE_PACK_DEV_RELOAD_PORT, { isAllowed: workspaceId => packInstall!.isDevReloadAllowed(workspaceId) }, { providerModuleId: 'clinical-evidence' })
        packInstall.restore()
        convertSubjects = () => convertLegacySubjects(database, {
          patient: (scope, kind, id) => kind === 'outpatient'
            ? diseasePackRuntimeReadPort.findOutpatientCasePatientId(scope, id)
            : diseasePackRuntimeReadPort.findInpatientAdmissionPatientId(scope, id),
          snapshots: (scope, kind, id, packId) => cdsReadRef?.listPromptPackVersions?.(scope, kind, id, packId) ?? [],
          artifactHash: (packId, version) => diseasePacks.registry.getArtifact(packId, version).contentHash,
        })
        conceptMappings?.registerStandardDiagnosisConceptChecker?.((code, scope, subject) => {
          const registry = subject === undefined ? diseasePacks.registryForContext(scope) : diseasePacks.registryForSubject(scope, subject)
          return registry.listEffective().some(entry => (
            (entry.pack.conceptVocabulary?.nodes.some(node => node.domain === 'diagnosis' && node.code === code) ?? false)
            || (entry.hospitalOverlay?.conceptVocabulary?.nodes.some(node => node.domain === 'diagnosis' && node.code === code) ?? false)
          ))
        })
        const knowledgeSemantics = new KnowledgeSemanticService({
          commands,
          ...(conceptMappings === undefined ? {} : { conceptMappings }),
          database,
          diseasePacks,
          factLedger: clinicalFactLedger,
          fhir,
          ...(options.guidelineAnchorFingerprints === undefined
            ? {}
            : { guidelineAnchorFingerprints: options.guidelineAnchorFingerprints }),
          ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
          outpatientContext,
        })
        const knowledgePipeline = new KnowledgePipelineService({
          commands,
          database,
          diseasePacks,
          factLedger: clinicalFactLedger,
          ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
          outpatientContext,
          readPort: knowledgePipelineReadPort,
          ...(options.registeredClinicianReviewers === undefined
            ? {}
            : { registeredReviewers: options.registeredClinicianReviewers }),
        })
        const provider = options.packBindingPlanImpact
        if (provider && provider !== 'unavailable') {
          context.ports.register(PACK_BINDING_PLAN_IMPACT_PORT, provider === 'not-installed' ? {
            listCompletePlans: () => ({ status: 'not-installed', plans: [] }),
            assertPlanWrite: () => { throw new DiseasePackRuntimeError('ROLE_NOT_ALLOWED', '计划模块未安装', 403) },
          } : provider, { providerModuleId: 'clinical-evidence' })
        }
        const bindings = new PatientPackBindingService({
          planPatient: (actor, id) => context.ports.tryResolve(LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT)?.resolveSubject(actor, 'care-plan', id)?.patientId,
          planImpact: () => provider === 'unavailable' ? undefined : context.ports.tryResolve(PACK_BINDING_PLAN_IMPACT_PORT),
          declarations: () => clinicalEvidence.packDeclarations,
          commands, repository: new PatientPackBindingRepository(database), fhir, diseasePacks, factLedger: clinicalFactLedger,
          now: actor => businessClock.tryNow(actor) ?? now().toISOString(),
          organizationPacks: (scope, organizationId) => {
            const organization = fhir.tryRead(scope, 'Organization', organizationId)
            if (organization !== undefined && organization.active !== false && organization.partOf === undefined) {
              return diseasePacks.listEnabledEffectivePacks(scope, { kind: 'hospital' })
            }
            const departmentCode = catalogRepo?.findOutpatientDepartmentCode(scope.workspaceId, scope.epoch, organizationId)
              ?? hospitalCatalog.getEpochBoundPack(scope.workspaceId, scope.epoch)?.organization.departments.find(department => department.id === organizationId)?.code
            if (departmentCode === undefined) throw new DiseasePackRuntimeError('PACK_SUBJECT_SCOPE_UNRESOLVED', '患者责任科室不在医院目录中', 409)
            return diseasePacks.listEnabledEffectivePacks(scope, { kind: 'department', departmentCode })
          },
          access: () => accessRef, careTeam: () => careTeamRef,
          outpatient: () => outpatientResolverRef, inpatient: () => inpatientResolverRef,
        })
        patientPackBindings = bindings
        diseasePacks.attachSubjectBindings(bindings)
        selection = new PackSelection(bindings, diseasePacks, externalReports.resolveFeedPatient.bind(externalReports),
          (scope, id) => catalogRepo?.findActiveOutpatientCatalogItem(scope.workspaceId, scope.epoch, id, 'visit-type'))
        review = new PackReview(selection, workspaces, evidenceRepo.verificationPatient.bind(evidenceRepo), (scope, scenarioRunId) => identity.tryResolveSystemActor({
          workspaceId: scope.workspaceId, epoch: scope.epoch, scenarioRunId, actorId: 'actor-system-background',
          operation: 'clinical-evidence.pack-review', resource: 'patient-pack-binding',
        }), options.beforePackReviewCommit)
        context.ports.register(PACK_SELECTION_PORT, {
          registerOrdinaryPatientFeed: selection.registerOrdinaryPatientFeed,
          factsChanged: selection.factsChanged.bind(selection), visitCreated: selection.visitCreated.bind(selection), suggest: review.suggest.bind(review),
        }, { providerModuleId: 'clinical-evidence' })
        context.ports.register(SUBJECT_PACK_TRANSACTION_PORT, { adoptInTransaction: bindings.adoptInTransaction }, { providerModuleId: 'clinical-evidence' })
        selfAssembledService = new ClinicalEvidenceService({
          readSubjectBindings: (scope, key) => ({
            enrollments: bindings.listEnrollments(scope, key.patientId),
            items: bindings.listLocked(scope, key, key.patientId).map(binding => ({ binding, declaration: bindings.declarationFor(binding) })),
          }),
          resolveAsOfForContext: scope => businessClock.tryNow(scope) ?? now().toISOString(),
          diseasePackExam,
          diseasePacks,
          externalEvidenceSource,
          externalReports,
          factLedger: clinicalFactLedger,
          findingLinks,
          knowledgePipeline,
          knowledgeSemantics,
          localIngestion,
          ...(documentStore === undefined ? {} : { collectPatientDocuments: documentStore.collect.bind(documentStore) }),
          ...(mergedPrivateOps?.operators === undefined ? {} : { privateOperators: mergedPrivateOps.operators }),
        })
        const attachments = documentStore
        if (attachments) {
          selfAssembledService.listVisitAttachments = (actor, scope) =>
            attachments.list({ ...actor, patientId: scope.patientId }, scope.visitId).map(row => ({
              documentId: row.document_id, version: row.version,
              status: row.version > 1 ? 'archived' : row.expires_at <= Date.now() ? 'expired'
                : row.verified_by ? 'verified' : 'pending-verification',
              mediaType: row.media_type,
              sizeBytes: row.size,
            }))
        }
        if (materials) {
          selfAssembledService.attachDocumentRecognition = materials.attachRecognition
          selfAssembledService.attachDocumentRecognizer = materials.attachRecognizer
          selfAssembledService.attachPatientMaterialReader = materials.attach
          selfAssembledService.submitMaterial = materials.submit
          selfAssembledService.submittedMaterials = materials.submitted
        }
        selfAssembledService.onExternalDocumentChanged = (listener) => {
          externalDocumentChangeListeners.add(listener)
          return () => { externalDocumentChangeListeners.delete(listener) }
        }
        context.ports.register(
          PREVISIT_CLINICAL_CONTEXT_PORT,
          createPrevisitClinicalContextAdapter({
            packDeclarations: selfAssembledService.packDeclarations,
            fhir,
            externalEvidenceSource: () => selfAssembledService!.externalEvidenceSource,
            outpatientResolver: () => outpatientResolverRef,
            resolveDepartmentCode: (scope, departmentId) => {
              const code = catalogRepo?.findOutpatientDepartmentCode(scope.workspaceId, scope.epoch, departmentId)
              if (code !== undefined) return code
              return hospitalCatalog.getEpochBoundPack(scope.workspaceId, scope.epoch)?.organization.departments.find(
                department => department.id === departmentId,
              )?.code
            },
          }),
          { providerModuleId: 'clinical-evidence' },
        )
        clinicalEvidence = selfAssembledService
      }

      if (clinicalEvidence.reportedFacts !== undefined) {
        context.ports.register(CLINICAL_REPORTED_FACTS_PORT, clinicalEvidence.reportedFacts, { providerModuleId: 'clinical-evidence' })
      }
      context.ports.register(CLINICAL_EVIDENCE_PORT, clinicalEvidence, {
        providerModuleId: 'clinical-evidence',
      })
      context.ports.register(
        DISEASE_PACK_DECLARATION_READ_PORT,
        assertDeclarationReadPort(clinicalEvidence.packDeclarations),
        { providerModuleId: 'clinical-evidence' },
      )

      context.mountRoutes('/', createClinicalEvidenceRouter({
        identity,
        clinicalEvidence,
        ...(context.demoProfile === undefined ? {} : { demoProfile: context.demoProfile }),
        diseasePackTrustStore: options.diseasePackTrustStore,
        packInstall,
        patientPackBindings,
      }))

      let accessJudgmentAttached = false

      return {
        link(linkContext) {
          if (selection) unregisterFeed = linkContext.kernel.inboundReliability?.registerMessageHandler('patient-encounter-feed', selection.ingest)
          if (
            clinicalEvidence.externalEvidenceSource.provider === 'internal' &&
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'external-evidence-source',
            })
          ) {
            linkContext.ports.register(
              EXTERNAL_EVIDENCE_SOURCE_PORT,
              clinicalEvidence.externalEvidenceSource,
              { providerModuleId: 'clinical-evidence' },
            )
          }
          selfAssembledService?.factLedger.attachLongitudinalSubjectResolver(linkContext.ports.tryResolve(LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT))
          outpatientResolverRef = linkContext.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT)
          inpatientResolverRef = linkContext.ports.tryResolve(INPATIENT_SUBJECT_RESOLVER_PORT)
          diagnosticsReadRef = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_DIAGNOSTICS_READ_PORT)
          cdsReadRef = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_CDS_READ_PORT)
          outpatientContextRef = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT)
          const inpatientHost = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_INPATIENT_HOST_PORT)
          if (inpatientHost !== undefined) {
            clinicalEvidence.setInpatientHost?.(inpatientHost)
          }
          clinicalEvidence.attachOutpatientSubjectResolver(outpatientResolverRef)
          clinicalEvidence.attachInpatientSubjectResolver(inpatientResolverRef)
          clinicalEvidence.attachExamScorer(
            linkContext.ports.tryResolve(DISEASE_PACK_EXAM_SCORER_PORT),
          )
          const accessJudgment = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          accessRef = accessJudgment
          careTeamRef = linkContext.ports.tryResolve(CARE_TEAM_SERVICE_PORT)
          if (accessJudgment !== undefined) {
            clinicalEvidence.attachAccessJudgment?.(accessJudgment)
            accessJudgmentAttached = true
          }
          registerDiagnosticReportFeedInboundHandler(linkContext, clinicalEvidence)
        },
        async start(startContext) {
          if (selfAssembledService !== undefined) {
            const resolvedExternalEvidence = startContext.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT)
            if (resolvedExternalEvidence !== selfAssembledService.externalEvidenceSource) {
              selfAssembledService.setExternalEvidenceSource(resolvedExternalEvidence)
            }
          }
          const hasInstallExam = !isInjectedClinicalEvidenceOptions(options) && (
            options.artifactExam !== undefined
            || (options.createExamHarness !== undefined && startContext.ports.has(DISEASE_PACK_EXAM_SCORER_PORT))
          )
          if (hasInstallExam) {
            await packInstall?.preinstallBuiltins()
            await packInstall?.convertLegacyActivations()
          }
          const shouldVerify = isInjectedClinicalEvidenceOptions(options)
            ? options.verifyStartupActivePacks === true
            : (options.verifyStartupActivePacks ?? (options.skipStartupExamVerification !== true))
          if (shouldVerify) {
            clinicalEvidence.verifyStartupActivePacks?.()
          }
          convertSubjects?.()
          review?.start()
        },
        shutdown() {
          externalDocumentChangeListeners.clear()
          unregisterFeed?.()
          review?.close()
          conceptMappingsRef?.registerStandardDiagnosisConceptChecker?.(undefined)
          conceptMappingsRef = undefined
          accessRef = undefined
          careTeamRef = undefined
          outpatientResolverRef = undefined
          inpatientResolverRef = undefined
          diagnosticsReadRef = undefined
          cdsReadRef = undefined
          outpatientContextRef = undefined
          clinicalEvidence.setInpatientHost?.(undefined)
          clinicalEvidence.attachOutpatientSubjectResolver(undefined)
          clinicalEvidence.attachInpatientSubjectResolver(undefined)
          clinicalEvidence.attachExamScorer(undefined)
          clinicalEvidence.attachBaselineProvider?.(undefined)
          if (accessJudgmentAttached) {
            clinicalEvidence.attachAccessJudgment?.(undefined)
            accessJudgmentAttached = false
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'Clinical Evidence module ready',
          details: {
            externalEvidenceProvider: clinicalEvidence.externalEvidenceSource.provider,
            registeredPackCount: clinicalEvidence.diseasePacks.registry.listEffective().length,
          },
        }),
      }
    },
  }
}

export const clinicalEvidenceModule: ModuleDefinition = {
  ...CLINICAL_EVIDENCE_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(CLINICAL_EVIDENCE_PORT)) {
      throw new Error(
        'clinicalEvidenceModule requires createClinicalEvidenceModule(...) to supply a ClinicalEvidencePort implementation',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const clinicalEvidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)
    if (!context.ports.has(DISEASE_PACK_DECLARATION_READ_PORT)) {
      context.ports.register(
        DISEASE_PACK_DECLARATION_READ_PORT,
        assertDeclarationReadPort(clinicalEvidence.packDeclarations),
        { providerModuleId: 'clinical-evidence' },
      )
    }

    context.mountRoutes('/', createClinicalEvidenceRouter({
      identity,
      clinicalEvidence,
      ...(context.demoProfile === undefined ? {} : { demoProfile: context.demoProfile }),
    }))

    return {
      link(linkContext) {
        if (
          clinicalEvidence.externalEvidenceSource.provider === 'internal' &&
          shouldRegisterInternalCapabilityPort({
            ports: linkContext.ports,
            capabilityBindings: linkContext.capabilityBindings,
            portKey: 'external-evidence-source',
          })
        ) {
          linkContext.ports.register(
            EXTERNAL_EVIDENCE_SOURCE_PORT,
            clinicalEvidence.externalEvidenceSource,
            { providerModuleId: 'clinical-evidence' },
          )
        }
        clinicalEvidence.attachOutpatientSubjectResolver(
          linkContext.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT),
        )
        clinicalEvidence.attachInpatientSubjectResolver(
          linkContext.ports.tryResolve(INPATIENT_SUBJECT_RESOLVER_PORT),
        )
        clinicalEvidence.attachExamScorer(
          linkContext.ports.tryResolve(DISEASE_PACK_EXAM_SCORER_PORT),
        )
        clinicalEvidence.attachAccessJudgment?.(
          linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT),
        )
        registerDiagnosticReportFeedInboundHandler(linkContext, clinicalEvidence)
      },
      start(startContext) {
        if (clinicalEvidence instanceof ClinicalEvidenceService) {
          const resolvedExternalEvidence = startContext.ports.resolve(EXTERNAL_EVIDENCE_SOURCE_PORT)
          if (resolvedExternalEvidence !== clinicalEvidence.externalEvidenceSource) {
            clinicalEvidence.setExternalEvidenceSource(resolvedExternalEvidence)
          }
        }
      },
      shutdown() {
        clinicalEvidence.attachOutpatientSubjectResolver(undefined)
        clinicalEvidence.attachInpatientSubjectResolver(undefined)
        clinicalEvidence.attachExamScorer(undefined)
        clinicalEvidence.attachAccessJudgment?.(undefined)
      },
      healthCheck: () => ({
        ok: true,
        message: 'Clinical Evidence module ready',
        details: {
          externalEvidenceProvider: clinicalEvidence.externalEvidenceSource.provider,
          registeredPackCount: clinicalEvidence.diseasePacks.registry.listEffective().length,
        },
      }),
    }
  },
}
