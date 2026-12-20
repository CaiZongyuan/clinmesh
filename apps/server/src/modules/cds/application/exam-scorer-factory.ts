import { randomUUID } from 'node:crypto'
import { clinicalRiskAssessmentValuesSchema } from '@clinmesh/contracts/clinical-scores'
import { EMPTY_RISK_VALUES, RISK_ASSESSMENT_SYSTEM, buildRiskObservationComponents, mergeQuestionnaireAnswersIntoLegacyFields } from '../domain/clinical-score-helpers.ts'
import type {
  DiseasePackExamScorerPort,
  EphemeralExamScorerDeps,
  EphemeralExamScorer,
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
    createEphemeralScorer(deps: EphemeralExamScorerDeps): EphemeralExamScorer {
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
      const repository = new CdsRepository(deps.database)
      const scoreService = new ClinicalScoreService({
        clinicalData,
        commands: deps.commands,
        factLedger: deps.factLedger,
        fhir: deps.fhir,
        medicationCatalog,
        outpatientData,
        repository,
      })
      return {
        seedBedsideAnswers(context, input) {
          const fields = mergeQuestionnaireAnswersIntoLegacyFields({}, input.answers)
          if (Object.keys(fields).length === 0) return
          const previous = repository.findLatestRiskAssessment(context, input.subjectId)
          const values = clinicalRiskAssessmentValuesSchema.parse({ ...EMPTY_RISK_VALUES, ...previous?.values, ...fields })
          const observation = deps.fhir.create(context, {
            resourceType: 'Observation', id: `obs-exam-risk-${randomUUID()}`, status: 'final',
            code: { coding: [{ code: 'clinical-risk-assessment', system: RISK_ASSESSMENT_SYSTEM }] },
            component: buildRiskObservationComponents(values), effectiveDateTime: input.recordedAt,
            subject: { reference: `Patient/${input.patientId}` }, encounter: { reference: `Encounter/${input.encounterId}` },
          })
          const provenance = deps.fhir.createImmutable(context, {
            resourceType: 'Provenance', id: `prov-exam-risk-${randomUUID()}`, recorded: input.recordedAt,
            target: [{ reference: `Observation/${observation.id}` }],
            agent: [{ who: { reference: `Practitioner/${context.practitionerId}` } }],
          })
          repository.insertRiskAssessment(context, {
            caseId: input.subjectId, revision: (previous?.revision ?? 0) + 1,
            observationId: observation.id, observationVersion: observation.meta?.versionId ?? '1',
            provenanceId: provenance.id, recordedAt: input.recordedAt, recordedBy: context.actorId, values,
          })
        },
        outpatientSnapshot: (context, caseId, referenceCutoffIso, enforceAsOfCutoff) => (
          scoreService.outpatientSnapshot(context, caseId, referenceCutoffIso, enforceAsOfCutoff)
        ),
      }
    },
  }
}
