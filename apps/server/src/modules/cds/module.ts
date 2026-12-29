import { registerClockCalibration } from './infra/clock-calibration.ts'
import type { GuidelineCorpus } from '../../infrastructure/sqlite/guideline-corpus.ts'
import {
  AuditQuery,
  KERNEL_MODEL_EXECUTION_PORT,
  MEDICATION_LIST_PORT,
  createDisabledPortProxy,
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import {
  VISIT_FACTS_PORT,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  CLINICAL_EVIDENCE_CDS_READ_PORT,
  CLINICAL_EVIDENCE_PORT,
  DISEASE_PACK_EXAM_SCORER_PORT,
  type GuidelineAnchorFingerprintIndex,
} from '../clinical-evidence/ports.ts'
import {
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  getDefaultCompiledHospitalPack,
  getStandardMedicationSafety,
  type HospitalCatalogRepository,
} from '../hospital-catalog/index.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { CdsService } from './application/cds-service.ts'
import { ClinicalPromptCardService } from './application/clinical-prompt-card-service.ts'
import { ClinicalQualityService } from './application/clinical-quality-service.ts'
import { ClinicalScoreService } from './application/clinical-score-service.ts'
import { createCdsExamScorerPort } from './application/exam-scorer-factory.ts'
import { listGuidelineTopicDefinitions } from './application/guideline-topic-service.ts'
import { InpatientGuidelineAdvice } from './application/inpatient-guideline-advice.ts'
import { createCdsRouter } from './http/routes.ts'
import { CdsRepository } from './infra/cds-repository.ts'
import {
  CDS_DIAGNOSTICS_PEER_PORT,
  CDS_GUIDELINE_TOPIC_PORT,
  CDS_INPATIENT_PEER_PORT,
  CDS_OUTPATIENT_PEER_PORT,
  CDS_PHARMACY_PEER_PORT,
  CDS_PORT,
  type CdsClinicalDataPort,
  type CdsDiagnosticsPeerPort,
  type CdsGuidelinePdfStorePort,
  type CdsInpatientDataPort,
  type CdsInpatientPeerPort,
  type CdsMedicationCatalogPort,
  type CdsOutpatientDataPort,
  type CdsOutpatientPeerPort,
  type CdsPharmacyPeerPort,
  type CdsPort,
  type ClinicalPromptCardReadPort,
} from './ports.ts'

export interface CreateCdsInjectedModuleOptions {
  readonly cds: CdsPort
}

export interface CreateCdsSelfAssembleModuleOptions {
  readonly guidelinePdfStore?: CdsGuidelinePdfStorePort | undefined
  readonly guidelines?: GuidelineCorpus | undefined
  readonly guidelineAnchorFingerprints?: GuidelineAnchorFingerprintIndex | undefined
}

export type CreateCdsModuleOptions =
  | CreateCdsInjectedModuleOptions
  | CreateCdsSelfAssembleModuleOptions

function isInjectedCdsOptions(
  options: CreateCdsModuleOptions,
): options is CreateCdsInjectedModuleOptions {
  return 'cds' in options && options.cds !== undefined
}

const CDS_MODULE_METADATA = {
  id: 'cds',
  registerClockCalibration,
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'clinical-evidence'],
  optionalConsumes: ['diagnostics', 'pharmacy', 'outpatient', 'inpatient'],
  ownedTables: getTablesByOwner('cds'),
  providesPorts: [CDS_PORT, CDS_GUIDELINE_TOPIC_PORT, DISEASE_PACK_EXAM_SCORER_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, CLINICAL_EVIDENCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createDisabledCdsPeerProxy<T extends object>(portName: string, moduleId: string): T {
  return createDisabledPortProxy<T>(portName, moduleId)
}

export function createCdsModule(options: CreateCdsModuleOptions = {}): ModuleDefinition {
  return {
    ...CDS_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const clinicalEvidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)

      let cds: CdsPort
      let cdsRepo: CdsRepository | undefined
      let promptCardsRef: ClinicalPromptCardService | undefined
      let diagnosticsPeerRef: CdsDiagnosticsPeerPort | undefined
      let pharmacyPeerRef: CdsPharmacyPeerPort | undefined
      let outpatientPeerRef: CdsOutpatientPeerPort | undefined
      let inpatientPeerRef: CdsInpatientPeerPort | undefined

      if (isInjectedCdsOptions(options)) {
        cds = options.cds
        if (context.unitOfWork !== undefined) {
          cdsRepo = new CdsRepository(context.unitOfWork.database)
        }
      } else {
        if (context.unitOfWork === undefined) {
          throw new Error('cds self-assembly requires ModuleHost kernel.unitOfWork')
        }
        const { database, fhir: rootFhir, commands, businessClock } = context.unitOfWork
        const fhir = rootFhir.forModule('cds')
        const auditQuery = new AuditQuery(database)
        cdsRepo = new CdsRepository(database)
        const catalogRepo = context.ports.tryResolve(HOSPITAL_CATALOG_REPOSITORY_PORT) as HospitalCatalogRepository | undefined

        const medicationCatalog: CdsMedicationCatalogPort = {
          readMedication(scope, catalogItemId, readOpts) {
            const dbEntry = catalogRepo?.readOutpatientMedicationItem(scope.workspaceId, scope.epoch, catalogItemId, readOpts)
            if (dbEntry !== undefined) return dbEntry
            const pack = hospitalCatalog.getEpochBoundPack(scope.workspaceId, scope.epoch)
              ?? hospitalCatalog.getActivePack(scope.workspaceId)
            const baseline = pack.catalog.baselineMedications.find(item => item.id === catalogItemId)
            if (baseline !== undefined) {
              return { code: baseline.code, configJson: '{}', nameZh: baseline.name }
            }
            const standardDef = pack.catalog.standardMedications.definitions.find(
              def => def.id === catalogItemId
                || pack.catalog.standardMedications.idPrefixes.some(prefix => `${prefix}${def.suffix}` === catalogItemId),
            )
            if (standardDef !== undefined) {
              return {
                code: standardDef.suffix.toUpperCase().replaceAll('-', '_'),
                configJson: '{}',
                nameZh: standardDef.name,
              }
            }
            return undefined
          },
          standardMedicationSafety(catalogItemId) {
            return getStandardMedicationSafety(getDefaultCompiledHospitalPack(), catalogItemId)
          },
        }

        const clinicalData: CdsClinicalDataPort = {
          listLaboratoryReportRevisions(scope) {
            return diagnosticsPeerRef?.listLaboratoryReportRevisions(scope) ?? []
          },
          readExaminationReportIssuedAt(scope, diagnosticReportId) {
            return diagnosticsPeerRef?.readExaminationReportIssuedAt(scope, diagnosticReportId)
          },
          listCaseEcgExaminationReports(scope, caseId, readOpts) {
            return diagnosticsPeerRef?.listCaseEcgExaminationReports(scope, caseId, readOpts) ?? []
          },
          listCaseExaminationReports(scope, caseId) {
            return diagnosticsPeerRef?.listCaseExaminationReports(scope, caseId) ?? []
          },
          listCaseActiveLaboratoryReports(scope, caseId) {
            return diagnosticsPeerRef?.listCaseActiveLaboratoryReports(scope, caseId) ?? []
          },
          readOutpatientTriageChiefComplaint(scope, caseId) {
            return outpatientPeerRef?.readOutpatientTriageChiefComplaint(scope, caseId)
          },
          readOutpatientPrescriptionDraftItems(scope, caseId) {
            return pharmacyPeerRef?.readOutpatientPrescriptionDraftItems(scope, caseId) ?? []
          },
          readActiveOutpatientPrescriptionItems(scope, caseId) {
            return pharmacyPeerRef?.readActiveOutpatientPrescriptionItems?.(scope, caseId) ?? []
          },
          readLocalPrescriptionMetaByMedicationRequestId(scope) {
            return pharmacyPeerRef?.readLocalPrescriptionMetaByMedicationRequestId(scope) ?? new Map()
          },
          listWithdrawnPrescriptionMedicationRequestIds(scope) {
            return pharmacyPeerRef?.listWithdrawnPrescriptionMedicationRequestIds(scope) ?? new Set()
          },
          listCompletedInpatientMedicationExecutions(scope, admissionId) {
            return pharmacyPeerRef?.listCompletedInpatientMedicationExecutions(scope, admissionId) ?? []
          },
          listActiveExecutedInpatientMedicationOrders(scope, admissionId) {
            return pharmacyPeerRef?.listActiveExecutedInpatientMedicationOrders(scope, admissionId) ?? []
          },
          listPatientInpatientMedicationOrdersWithExecutions(scope, patientId) {
            if (pharmacyPeerRef === undefined || inpatientPeerRef === undefined) return []
            const admissionIds = inpatientPeerRef.listAdmissionIdsForPatient(scope, patientId)
            if (admissionIds.length === 0) return []
            return pharmacyPeerRef.listInpatientMedicationOrdersWithExecutionsByAdmissionIds(scope, admissionIds)
          },
          listActiveLongTermInpatientMedicationsAtDischarge(scope, admissionId, cutoff, issueEventId) {
            if (pharmacyPeerRef === undefined) return []
            const rows = pharmacyPeerRef.listLongTermInpatientMedicationsBeforeCutoff(
              scope,
              admissionId,
              cutoff,
              issueEventId !== undefined,
            )
            const issueSeq = issueEventId === undefined
              ? null
              : auditQuery.findLatestSuccessTraceSequence(
                  scope,
                  ['inpatient.discharge.issue'],
                  `"InpatientDischargeEvent/${issueEventId}"`,
                )
            const cutoffMs = Date.parse(cutoff)
            return rows
              .filter((row) => {
                if (row.stoppedAt === null) return true
                if (issueEventId === undefined) return false
                if (Date.parse(row.stoppedAt) > cutoffMs) return true
                if (issueSeq === null) return false
                const stopSeq = auditQuery.findLatestSuccessTraceSequence(
                  scope,
                  [
                    'inpatient.order.request-stop',
                    'inpatient.surgery.complete',
                    'inpatient.surgery.execute',
                    'inpatient.surgery.finalize-standby',
                  ],
                  `"MedicationRequest/${row.orderId}"`,
                )
                return stopSeq !== null && stopSeq > issueSeq
              })
              .map(row => ({
                catalogItemId: row.catalogItemId,
                orderId: row.orderId,
              }))
          },
          readInpatientVitalSigns(scope, admissionId, direction, requiredField) {
            return inpatientPeerRef?.readVitalSigns(scope, admissionId, direction, requiredField)
          },
        }

        const disabledOutpatient = createDisabledCdsPeerProxy<CdsOutpatientDataPort>('cds.outpatientData', 'outpatient')
        const outpatientData: CdsOutpatientDataPort = new Proxy({} as CdsOutpatientDataPort, {
          get(_target, prop) {
            if (prop === 'virtualTime' && outpatientPeerRef === undefined) {
              return (actor: { workspaceId: string; epoch: string; scenarioRunId: string }) => (
                businessClock.now({ workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId })
              )
            }
            const target = outpatientPeerRef ?? disabledOutpatient
            const value: unknown = Reflect.get(target, prop, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })

        const disabledInpatient = createDisabledCdsPeerProxy<CdsInpatientDataPort>('cds.inpatientData', 'inpatient')
        const inpatientData: CdsInpatientDataPort = new Proxy({} as CdsInpatientDataPort, {
          get(_target, prop) {
            if (prop === 'commands') return commands
            const target = inpatientPeerRef ?? disabledInpatient
            const value: unknown = Reflect.get(target, prop, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })

        const clinicalScores = new ClinicalScoreService({
          clinicalData,
          commands,
          factLedger: clinicalEvidence.factLedger,
          fhir,
          ...(options.guidelinePdfStore === undefined ? {} : { guidelinePdfStore: options.guidelinePdfStore }),
          ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
          medicationCatalog,
          outpatientData,
          repository: cdsRepo,
        })
        clinicalScores.setDiseasePacks(clinicalEvidence.diseasePacks)

        const clinicalQuality = new ClinicalQualityService({
          clinicalData,
          commands,
          factLedger: clinicalEvidence.factLedger,
          fhir,
          medicationCatalog,
          outpatientData,
          repository: cdsRepo,
          scores: clinicalScores,
        })
        clinicalQuality.setDiseasePacks(clinicalEvidence.diseasePacks)

        const guidelineAdvice = new InpatientGuidelineAdvice({
          clinicalData,
          commands,
          fhir,
          ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
          inpatientData,
          repository: cdsRepo,
          scores: clinicalScores,
        })
        guidelineAdvice.setDiseasePacks(clinicalEvidence.diseasePacks)

        const promptCardReadPort: ClinicalPromptCardReadPort = {
          findOutpatientCaseByEncounter(scope, encounterId) {
            return outpatientPeerRef?.findOutpatientCaseByEncounter(scope, encounterId)
          },
          adviceFacts(actor, caseId) {
            const visit = context.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT)?.resolveOutpatientSubject(actor, caseId)
            if (!visit?.registrationId || !visit.writable) return
            return context.ports.tryResolve(VISIT_FACTS_PORT)?.read(actor, {
              visitId: visit.registrationId, patientId: visit.patientId,
            }) ?? { version: 0, facts: [], clues: [] }
          },
          readBoundComplaint(actor, caseId, concept) {
            return outpatientPeerRef?.readBoundComplaint?.(actor, caseId, concept)
          },
          findOutpatientCaseById(scope, caseId) {
            return outpatientPeerRef?.findOutpatientCaseById(scope, caseId)
          },
          findInpatientAdmissionBasic(scope, admissionId) {
            return inpatientPeerRef?.findInpatientAdmissionBasic(scope, admissionId)
          },
          listActiveMedicationCatalogItems(scope) {
            return catalogRepo?.listMedicationCatalogItems(scope.workspaceId, scope.epoch, { activeOnly: true }) ?? []
          },
          listActiveHospitalServiceCatalogItems(scope) {
            return catalogRepo?.listActiveHospitalServiceCatalogItems(scope.workspaceId, scope.epoch) ?? []
          },
          listActiveOutpatientOrderCatalogItems(scope) {
            return catalogRepo?.listActiveOutpatientOrderCatalogItems(scope.workspaceId, scope.epoch) ?? []
          },
          findActiveHospitalServiceCatalogItem(scope, serviceId) {
            return catalogRepo?.findActiveHospitalServiceCatalogItemBasic(scope.workspaceId, scope.epoch, serviceId)
          },
          findActiveOutpatientCatalogItem(scope, itemId) {
            return catalogRepo?.findActiveOutpatientCatalogItemBasic(scope.workspaceId, scope.epoch, itemId)
          },
          findMedicationRequestCompletedAt(scope, orderId) {
            return fhir.findMedicationRequestCompletedAt(scope, orderId)
          },
        }

        const promptCards = new ClinicalPromptCardService({
          clinicalQuality,
          clinicalScores,
          commands,
          database,
          diseasePacks: clinicalEvidence.diseasePacks,
          factLedger: clinicalEvidence.factLedger,
          fhir,
          guidelineAnchorFingerprints: options.guidelineAnchorFingerprints,
          ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
          outpatientContext: {
            assertRole: (actor, roles) => outpatientData.assertRole(actor, roles),
            requireDoctorCase: (actor, caseId) => outpatientData.requireDoctorCase(actor, caseId),
            assertCaseResponsibility: (actor, caseId) => outpatientData.assertCaseResponsibility(actor, caseId),
            assertCaseReadable: (actor, caseId) => (
              outpatientData.assertCaseReadable !== undefined
                ? outpatientData.assertCaseReadable(actor, caseId)
                : outpatientData.assertCaseResponsibility(actor, caseId)
            ),
            patientAllergyCodes: (actor, patientId) => new Set(outpatientData.patientAllergyCodes(actor, patientId)),
            virtualTime: actor => outpatientData.virtualTime(actor),
          },
          readPort: promptCardReadPort,
        })
        promptCardsRef = promptCards

        cds = new CdsService({
          clinicalData,
          clinicalQuality,
          clinicalScores,
          diseasePacks: clinicalEvidence.diseasePacks,
          fhir,
          guidelineAdvice,
          ...(options.guidelines === undefined ? {} : { guidelines: options.guidelines }),
          inpatientData,
          promptCards,
        })
      }

      context.ports.register(CDS_PORT, cds, { providerModuleId: 'cds' })
      context.ports.register(CDS_GUIDELINE_TOPIC_PORT, cds.guidelineTopics, {
        providerModuleId: 'cds',
      })
      context.ports.register(DISEASE_PACK_EXAM_SCORER_PORT, createCdsExamScorerPort(cds), {
        providerModuleId: 'cds',
      })
      if (cdsRepo !== undefined) {
        const repo = cdsRepo
        context.ports.register(
          CLINICAL_EVIDENCE_CDS_READ_PORT,
          {
            listPromptPackVersions: (scope, kind, id, packId) => repo.listPromptPackVersions(scope, kind, id, packId),
            listClinicalRiskAssessmentsByCaseIds: (scope, caseIds) => (
              repo.listClinicalRiskAssessmentsByCaseIds(scope, caseIds)
            ),
            listPatientBedsideQuestionnaireAnswers: (scope, patientId) => (
              repo.listPatientBedsideQuestionnaireAnswers(scope, patientId)
            ),
          },
          { providerModuleId: 'cds' },
        )
      }

      context.mountRoutes('/', createCdsRouter({
        identity,
        cds,
      }))

      return {
        link(linkContext) {
          diagnosticsPeerRef = linkContext.ports.tryResolve(CDS_DIAGNOSTICS_PEER_PORT)
          pharmacyPeerRef = linkContext.ports.tryResolve(CDS_PHARMACY_PEER_PORT)
          outpatientPeerRef = linkContext.ports.tryResolve(CDS_OUTPATIENT_PEER_PORT)
          inpatientPeerRef = linkContext.ports.tryResolve(CDS_INPATIENT_PEER_PORT)
          if (promptCardsRef !== undefined && inpatientPeerRef?.promptCardsHost !== undefined) {
            promptCardsRef.setInpatient(inpatientPeerRef.promptCardsHost)
          }
          promptCardsRef?.setMedicationListPort(linkContext.ports.tryResolve(MEDICATION_LIST_PORT))
          promptCardsRef?.setModelExecution(linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT))
        },
        start(startContext) {
          promptCardsRef?.setMedicationListPort(startContext.ports.tryResolve(MEDICATION_LIST_PORT))
          promptCardsRef?.setModelExecution(startContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT))
        },
        shutdown() {
          promptCardsRef?.setInpatient(undefined)
          promptCardsRef?.setMedicationListPort(undefined)
          promptCardsRef?.setModelExecution(undefined)
          diagnosticsPeerRef = undefined
          pharmacyPeerRef = undefined
          outpatientPeerRef = undefined
          inpatientPeerRef = undefined
        },
        healthCheck: () => ({
          ok: true,
          message: 'Clinical Decision Support module ready',
          details: {
            guidelineTopicCount: listGuidelineTopicDefinitions(clinicalEvidence.diseasePacks.registry).length,
          },
        }),
      }
    },
  }
}

export const cdsModule: ModuleDefinition = {
  ...CDS_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(CDS_PORT)) {
      throw new Error('cdsModule requires createCdsModule(...) to supply a CdsPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const clinicalEvidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)
    const cds = context.ports.resolve(CDS_PORT)
    if (!context.ports.has(DISEASE_PACK_EXAM_SCORER_PORT)) {
      context.ports.register(DISEASE_PACK_EXAM_SCORER_PORT, createCdsExamScorerPort(cds), {
        providerModuleId: 'cds',
      })
    }
    context.mountRoutes('/', createCdsRouter({ identity, cds }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Clinical Decision Support module ready',
        details: {
          guidelineTopicCount: listGuidelineTopicDefinitions(clinicalEvidence.diseasePacks.registry).length,
        },
      }),
    }
  },
}
