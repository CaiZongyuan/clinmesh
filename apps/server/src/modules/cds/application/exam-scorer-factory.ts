import type {
  DiseasePackExamScorerPort,
  EphemeralExamScorerDeps,
  EphemeralExamScorerInstance,
} from '../../clinical-evidence/ports.ts'
import { CdsRepository } from '../infra/cds-repository.ts'
import type {
  CdsClinicalDataPort,
  CdsMedicationCatalogPort,
  CdsOutpatientDataPort,
  CdsPort,
} from '../ports.ts'
import { ClinicalScoreService } from './clinical-score-service.ts'

/**
 * Creates the `DISEASE_PACK_EXAM_SCORER_PORT` implementation provided by `cds`
 * for `clinical-evidence`. Exposes both live outpatient score snapshots and a
 * factory for ephemeral in-memory exam harness scorers so the harness never
 * instantiates `ClinicalScoreService` or `CdsRepository` directly.
 */
export function createCdsExamScorerPort(
  cds: Pick<CdsPort, 'outpatientClinicalScoreSnapshot'>,
): DiseasePackExamScorerPort {
  return {
    outpatientSnapshot: (actor, caseId, referenceCutoffIso, enforceAsOfCutoff) => (
      cds.outpatientClinicalScoreSnapshot(actor, caseId, referenceCutoffIso, enforceAsOfCutoff)
    ),
    createEphemeralScorer(deps: EphemeralExamScorerDeps): EphemeralExamScorerInstance {
      const outpatientData: CdsOutpatientDataPort = {
        assertRole: (context, roles) => deps.outpatientContext.assertRole(context, roles),
        assertCaseResponsibility: (context, caseId) => deps.outpatientContext.assertCaseResponsibility(context, caseId),
        assertExpectedVersions: () => undefined,
        requireDoctorCase: (context, caseId) => deps.outpatientContext.requireDoctorCase(context, caseId),
        caseByEncounter: (context, encounterId) => deps.outpatientContext.caseByEncounter(context, encounterId),
        readCaseSnapshotFacts: (context, caseId) => deps.readOutpatientCaseSnapshot(context, caseId),
        patientAllergyCodes: (context, patientId) => deps.outpatientContext.patientAllergyCodes(context, patientId),
        confirmedDiagnosisCodes: () => [],
        virtualTime: context => deps.outpatientContext.virtualTime(context),
        createConflictError: (code, message) => deps.outpatientContext.createConflictError(code, message),
      }
      const clinicalData: CdsClinicalDataPort = {
        listLaboratoryReportRevisions: () => [],
        readExaminationReportIssuedAt: () => undefined,
        listCaseEcgExaminationReports: () => [],
        listCaseExaminationReports: () => [],
        listCaseActiveLaboratoryReports: () => [],
        readOutpatientTriageChiefComplaint: (context, caseId) => (
          deps.readOutpatientTriageChiefComplaint(context, caseId)
        ),
        readOutpatientPrescriptionDraftItems: () => [],
        readLocalPrescriptionMetaByMedicationRequestId: () => new Map(),
        listWithdrawnPrescriptionMedicationRequestIds: () => new Set(),
        listCompletedInpatientMedicationExecutions: () => [],
        listActiveExecutedInpatientMedicationOrders: () => [],
        listPatientInpatientMedicationOrdersWithExecutions: () => [],
        listActiveLongTermInpatientMedicationsAtDischarge: () => [],
      }
      const medicationCatalog: CdsMedicationCatalogPort = {
        readMedication: (context, catalogItemId, options) => deps.readMedication(context, catalogItemId, options),
        standardMedicationSafety: catalogItemId => deps.standardMedicationSafety(catalogItemId),
      }
      const scoreService = new ClinicalScoreService({
        clinicalData,
        commands: deps.commands,
        factLedger: deps.factLedger,
        fhir: deps.fhir,
        medicationCatalog,
        outpatientData,
        repository: new CdsRepository(deps.database),
      })
      return {
        outpatientSnapshot: (context, caseId, referenceCutoffIso, enforceAsOfCutoff) => (
          scoreService.outpatientSnapshot(context, caseId, referenceCutoffIso, enforceAsOfCutoff)
        ),
      }
    },
  }
}
