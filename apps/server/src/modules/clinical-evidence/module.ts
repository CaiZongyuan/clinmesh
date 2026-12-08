import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createClinicalEvidenceRouter } from './http/routes.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  DISEASE_PACK_EXAM_SCORER_PORT,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  INPATIENT_SUBJECT_RESOLVER_PORT,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  type ClinicalEvidencePort,
} from './ports.ts'

export interface CreateClinicalEvidenceModuleOptions {
  readonly clinicalEvidence: ClinicalEvidencePort
  readonly verifyStartupActivePacks?: boolean | undefined
}

const CLINICAL_EVIDENCE_MODULE_METADATA = {
  id: 'clinical-evidence',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  optionalConsumes: ['cds', 'outpatient', 'inpatient'],
  ownedTables: getTablesByOwner('clinical-evidence'),
  providesPorts: [CLINICAL_EVIDENCE_PORT, EXTERNAL_EVIDENCE_SOURCE_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createClinicalEvidenceModule(
  options: CreateClinicalEvidenceModuleOptions,
): ModuleDefinition {
  return {
    ...CLINICAL_EVIDENCE_MODULE_METADATA,
    register(context) {
      context.ports.register(CLINICAL_EVIDENCE_PORT, options.clinicalEvidence, {
        providerModuleId: 'clinical-evidence',
      })
      context.ports.register(
        EXTERNAL_EVIDENCE_SOURCE_PORT,
        options.clinicalEvidence.externalEvidenceSource,
        { providerModuleId: 'clinical-evidence' },
      )

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      context.mountRoutes('/', createClinicalEvidenceRouter({
        identity,
        clinicalEvidence: options.clinicalEvidence,
      }))

      return {
        link(linkContext) {
          options.clinicalEvidence.attachOutpatientSubjectResolver(
            linkContext.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT),
          )
          options.clinicalEvidence.attachInpatientSubjectResolver(
            linkContext.ports.tryResolve(INPATIENT_SUBJECT_RESOLVER_PORT),
          )
          options.clinicalEvidence.attachExamScorer(
            linkContext.ports.tryResolve(DISEASE_PACK_EXAM_SCORER_PORT),
          )
        },
        start() {
          if (options.verifyStartupActivePacks === true) {
            options.clinicalEvidence.verifyStartupActivePacks?.()
          }
        },
        shutdown() {
          options.clinicalEvidence.attachOutpatientSubjectResolver(undefined)
          options.clinicalEvidence.attachInpatientSubjectResolver(undefined)
          options.clinicalEvidence.attachExamScorer(undefined)
        },
        healthCheck: () => ({
          ok: true,
          message: 'Clinical Evidence module ready',
          details: {
            externalEvidenceProvider: options.clinicalEvidence.externalEvidenceSource.provider,
            registeredPackCount: options.clinicalEvidence.diseasePacks.registry.listEffective().length,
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
        'clinicalEvidenceModule requires createClinicalEvidenceModule({ clinicalEvidence }) to supply a ClinicalEvidencePort implementation',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const clinicalEvidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)
    if (!context.ports.has(EXTERNAL_EVIDENCE_SOURCE_PORT)) {
      context.ports.register(
        EXTERNAL_EVIDENCE_SOURCE_PORT,
        clinicalEvidence.externalEvidenceSource,
        { providerModuleId: 'clinical-evidence' },
      )
    }

    context.mountRoutes('/', createClinicalEvidenceRouter({
      identity,
      clinicalEvidence,
    }))

    return {
      link(linkContext) {
        clinicalEvidence.attachOutpatientSubjectResolver(
          linkContext.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT),
        )
        clinicalEvidence.attachInpatientSubjectResolver(
          linkContext.ports.tryResolve(INPATIENT_SUBJECT_RESOLVER_PORT),
        )
        clinicalEvidence.attachExamScorer(
          linkContext.ports.tryResolve(DISEASE_PACK_EXAM_SCORER_PORT),
        )
      },
      shutdown() {
        clinicalEvidence.attachOutpatientSubjectResolver(undefined)
        clinicalEvidence.attachInpatientSubjectResolver(undefined)
        clinicalEvidence.attachExamScorer(undefined)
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
