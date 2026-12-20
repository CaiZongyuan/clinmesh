import {
  conceptVocabularyCatalogQuerySchema,
  conceptVocabularyCatalogResponseSchema,
  type ConceptVocabulary,
  type ConceptVocabularyCatalogResponse,
} from '@clinmesh/contracts/concept-vocabulary'
import {
  diseasePackKnowledgeEvaluationSchema,
  diseasePackKnowledgeReadQuerySchema,
  type DiseasePackKnowledgeEvaluation,
  type DiseasePackKnowledgeReadQuery,
} from '@clinmesh/contracts/knowledge-claims'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import {
  evaluateConceptMappingEligibility,
  expandSearchQueryWithApprovedSynonyms,
  PUBLIC_CONCEPT_VOCABULARY,
  resolveEffectiveConceptVocabulary,
} from '@clinmesh/core/concept-vocabulary'
import {
  compareKnowledgeEvaluations,
  evaluateKnowledgeSnapshotForPatient,
  type KnowledgePassageVerifier,
} from '@clinmesh/core/knowledge-claims'
import { z } from 'zod'
import type { GuidelineCorpus } from '../../../infrastructure/sqlite/guideline-corpus.ts'
import {
  resolvePatientGuidelinePopulation,
  WorkspaceRepository,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { ConceptMappingPort } from '../../hospital-catalog/index.ts'
import { KnowledgeSemanticError } from '../domain/errors.ts'
import type { DsapInpatientHost, DsapOutpatientContext } from '../ports.ts'
import type { ClinicalFactLedgerService } from './clinical-fact-ledger-service.ts'
import type { DiseasePackRuntimeService } from './disease-pack-runtime-service.ts'
import type { GuidelineAnchorFingerprintIndex } from './guideline-anchor-fingerprints.ts'
import { mergePersistedHospitalConceptMappings } from './hospital-concept-mapping-merge.ts'
import {
  createRequestScopedPassageVerifier,
  type RequestGuidelineReadCache,
} from './guideline-anchor-verifier.ts'

export { KnowledgeSemanticError }

const CATALOG_READ_ROLES = [
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
] as const

function parseBooleanQueryFlag(raw: unknown, fieldName: string): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1') return true
    if (normalized === 'false' || normalized === '0') return false
  }
  throw new KnowledgeSemanticError('INVALID_INPUT', `查询参数 ${fieldName} 必须为布尔值`, 400)
}

function parseKnowledgeQuery(rawQuery: unknown): DiseasePackKnowledgeReadQuery {
  const rawRecord = z.record(z.string(), z.unknown()).parse(rawQuery ?? {})
  const parsedFlags: Record<string, unknown> = {}
  if (rawRecord.recheckLatest !== undefined) {
    parsedFlags.recheckLatest = parseBooleanQueryFlag(rawRecord.recheckLatest, 'recheckLatest')
  }
  if (rawRecord.includeRetired !== undefined) {
    parsedFlags.includeRetired = parseBooleanQueryFlag(rawRecord.includeRetired, 'includeRetired')
  }
  return diseasePackKnowledgeReadQuerySchema.parse({
    ...rawRecord,
    ...parsedFlags,
  })
}

function resolveAsOfDate(rawAsOf: string | undefined, fallbackVirtualTime: string): string {
  if (rawAsOf === undefined) {
    return shanghaiBusinessDate(fallbackVirtualTime)
  }
  const trimmed = rawAsOf.trim()
  if (z.iso.date().safeParse(trimmed).success) {
    return trimmed
  }
  if (z.iso.datetime({ offset: true }).safeParse(trimmed).success) {
    return shanghaiBusinessDate(trimmed)
  }
  throw new KnowledgeSemanticError('INVALID_INPUT', `无效的词表评估日期 asOf: ${rawAsOf}`, 400)
}

/** Read-only service for 3-layer concept vocabulary resolution and knowledge snapshot evaluation. */
export class KnowledgeSemanticService {
  readonly #commands: CommandExecutor
  readonly #conceptMappings: Pick<ConceptMappingPort, 'listConceptMappingsForVocabulary'> | undefined
  readonly #diseasePacks: DiseasePackRuntimeService
  readonly #factLedger: ClinicalFactLedgerService
  readonly #fhir: FhirRepository
  readonly #guidelines: GuidelineCorpus | undefined
  readonly #guidelineAnchorFingerprints: GuidelineAnchorFingerprintIndex | undefined
  readonly #outpatient: DsapOutpatientContext
  readonly #workspaces: WorkspaceRepository

  constructor(options: {
    commands: CommandExecutor
    conceptMappings?: Pick<ConceptMappingPort, 'listConceptMappingsForVocabulary'>
    database: ClinMeshDatabase
    diseasePacks: DiseasePackRuntimeService
    factLedger: ClinicalFactLedgerService
    fhir: FhirRepository
    guidelines?: GuidelineCorpus
    guidelineAnchorFingerprints?: GuidelineAnchorFingerprintIndex
    outpatientContext: DsapOutpatientContext
  }) {
    this.#commands = options.commands
    this.#conceptMappings = options.conceptMappings
    this.#diseasePacks = options.diseasePacks
    this.#factLedger = options.factLedger
    this.#fhir = options.fhir
    this.#guidelines = options.guidelines
    this.#guidelineAnchorFingerprints = options.guidelineAnchorFingerprints
    this.#outpatient = options.outpatientContext
    this.#workspaces = new WorkspaceRepository(options.database)
  }

  #mergePersistedHospitalMappings(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    baseHospitalLayer: ConceptVocabulary | undefined,
    packLayer: ConceptVocabulary | undefined,
    hospitalId?: string,
  ): ConceptVocabulary | undefined {
    const knownNodeCodes = new Set<string>([
      ...PUBLIC_CONCEPT_VOCABULARY.nodes.map(node => node.code),
      ...(packLayer?.nodes.map(node => node.code) ?? []),
      ...(baseHospitalLayer?.nodes.map(node => node.code) ?? []),
    ])
    return mergePersistedHospitalConceptMappings({
      baseHospitalLayer,
      conceptMappings: this.#conceptMappings,
      context,
      ...(hospitalId === undefined ? {} : { hospitalId }),
      knownNodeCodes,
    }).hospitalLayer
  }

  readConceptVocabularyCatalog(
    context: ActorContext,
    rawQuery: unknown,
  ): ConceptVocabularyCatalogResponse {
    const auditInput: Record<string, unknown> = {}
    try {
      if (!(CATALOG_READ_ROLES as readonly string[]).includes(context.roleCode)) {
        throw new KnowledgeSemanticError('ROLE_NOT_ALLOWED', '当前岗位无权读取概念词表目录', 403)
      }
      this.#workspaces.assertCurrent(context, context.scenarioRunId)
      const query = conceptVocabularyCatalogQuerySchema.parse(rawQuery ?? {})
      if (query.packId !== undefined) auditInput.packId = query.packId
      if (query.hospitalId !== undefined) auditInput.hospitalId = query.hospitalId
      if (query.query !== undefined) auditInput.query = query.query

      const rawAsOf = query.asOf ?? this.#outpatient.virtualTime(context)
      const asOfDate = resolveAsOfDate(query.asOf, this.#outpatient.virtualTime(context))
      auditInput.asOfDate = asOfDate

      const selectedEntries = query.packId === undefined
        ? this.#diseasePacks.registryForContext(context).listEffective()
        : [this.#diseasePacks.registryForContext(context).getEffective(query.packId)]

      const packLayers = selectedEntries
        .filter(entry => entry.pack.conceptVocabulary !== undefined)
        .map(entry => ({
          packId: entry.pack.manifest.id,
          vocabulary: entry.pack.conceptVocabulary!,
        }))

      const hospitalLayers = selectedEntries.filter(entry => (
        entry.hospitalOverlay?.conceptVocabulary !== undefined
        && (query.hospitalId === undefined || entry.hospitalOverlay.hospitalId === query.hospitalId)
      ))

      const combinedPackLayer: ConceptVocabulary | undefined = packLayers.length === 0
        ? undefined
        : {
            mappings: packLayers.flatMap(item => item.vocabulary.mappings),
            nodes: packLayers.flatMap(item => item.vocabulary.nodes),
            version: [...new Set(packLayers.map(item => `${item.packId}@${item.vocabulary.version}`))].join('+'),
          }

      const combinedHospitalLayer = this.#mergePersistedHospitalMappings(
        context,
        hospitalLayers.length === 0
          ? undefined
          : {
              mappings: hospitalLayers.flatMap(item => item.hospitalOverlay!.conceptVocabulary!.mappings),
              nodes: hospitalLayers.flatMap(item => item.hospitalOverlay!.conceptVocabulary!.nodes),
              version: [...new Set(hospitalLayers.map(item => `${item.hospitalOverlay!.hospitalId}@${item.hospitalOverlay!.conceptVocabulary!.version}`))].join('+'),
            },
        combinedPackLayer,
        query.hospitalId,
      )

      const mergedVocabulary = resolveEffectiveConceptVocabulary({
        ...(combinedHospitalLayer === undefined ? {} : { hospitalLayer: combinedHospitalLayer }),
        ...(combinedPackLayer === undefined ? {} : { packLayer: combinedPackLayer }),
      })

      const mappingEligibility = mergedVocabulary.mappings.map(mapping => (
        evaluateConceptMappingEligibility(mapping, { asOfDate: rawAsOf })
      ))
      const expandedQueryTerms = query.query === undefined
        ? undefined
        : expandSearchQueryWithApprovedSynonyms(query.query, mergedVocabulary, { asOfDate: rawAsOf })

      const response = conceptVocabularyCatalogResponseSchema.parse({
        asOfDate,
        ...(expandedQueryTerms === undefined ? {} : { expandedQueryTerms }),
        ...(query.hospitalId === undefined ? {} : { hospitalId: query.hospitalId }),
        mappingEligibility,
        packIds: packLayers.map(item => item.packId),
        vocabulary: mergedVocabulary,
      })
      this.#commands.auditRead(context, 'catalog.concept-vocabulary.read', auditInput, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'catalog.concept-vocabulary.read', auditInput, 'failed')
      } catch {
        // preserve original error
      }
      throw error
    }
  }

  readOutpatientKnowledge(
    context: ActorContext,
    caseId: string,
    packId: string,
    rawQuery: unknown,
  ): DiseasePackKnowledgeEvaluation {
    const auditInput: Record<string, unknown> = { caseId, packId }
    try {
      this.#outpatient.requireDoctorCase(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const query = parseKnowledgeQuery(rawQuery)
      if (query.asOf !== undefined) auditInput.asOf = query.asOf
      if (query.recheckLatest !== undefined) auditInput.recheckLatest = query.recheckLatest

      const patientId = this.#diseasePacks.readOutpatientPatientId(context, caseId)
      const virtualNow = this.#outpatient.virtualTime(context)
      const evaluation = this.#evaluateKnowledgeForSubject({
        context,
        packId,
        query,
        subject: { id: caseId, kind: 'outpatient', patientId },
        virtualNow,
      })
      this.#commands.auditRead(context, 'doctor.case.disease-pack-knowledge.read', auditInput, 'success')
      return evaluation
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'doctor.case.disease-pack-knowledge.read', auditInput, 'failed')
      } catch {
        // preserve original error
      }
      throw error
    }
  }

  readInpatientKnowledge(
    inpatient: DsapInpatientHost,
    context: ActorContext,
    admissionId: string,
    packId: string,
    rawQuery: unknown,
  ): DiseasePackKnowledgeEvaluation {
    const auditInput: Record<string, unknown> = { admissionId, packId }
    try {
      inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      const query = parseKnowledgeQuery(rawQuery)
      if (query.asOf !== undefined) auditInput.asOf = query.asOf
      if (query.recheckLatest !== undefined) auditInput.recheckLatest = query.recheckLatest

      const binding = inpatient.readAdmissionBinding(context, admissionId)
      const virtualNow = inpatient.virtualTime(context)
      const evaluation = this.#evaluateKnowledgeForSubject({
        context,
        packId,
        query,
        subject: { id: admissionId, kind: 'inpatient', patientId: binding.patientId },
        virtualNow,
      })
      inpatient.commands.auditRead(context, 'inpatient.disease-pack-knowledge.read', auditInput, 'success')
      return evaluation
    } catch (error) {
      try {
        inpatient.commands.auditRead(context, 'inpatient.disease-pack-knowledge.read', auditInput, 'failed')
      } catch {
        // preserve original error
      }
      throw error
    }
  }

  #evaluateKnowledgeForSubject(input: {
    context: ActorContext
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string }
    packId: string
    query: DiseasePackKnowledgeReadQuery
    virtualNow: string
  }): DiseasePackKnowledgeEvaluation {
    const effective = this.#diseasePacks.registryForSubject(input.context, input.subject, input.query.asOf).getEffective(input.packId)
    const patient = this.#fhir.read(input.context, 'Patient', input.subject.patientId)
    const birthDate = patient.resourceType === 'Patient' && typeof patient.birthDate === 'string'
      ? patient.birthDate
      : undefined

    const ledgerAsOf = input.query.asOf ?? input.virtualNow
    const ledger = this.#factLedger.buildInternalLedger(input.context, input.subject, {
      asOf: ledgerAsOf,
      includeSuperseded: false,
    })
    const encounterMap = this.#diseasePacks.resolvePatientEncounterMap(input.context, input.subject.patientId)
    const effectiveHospitalLayer = this.#mergePersistedHospitalMappings(
      input.context,
      effective.hospitalOverlay?.conceptVocabulary,
      effective.pack.conceptVocabulary,
    )
    const vocabulary = resolveEffectiveConceptVocabulary({
      ...(effectiveHospitalLayer === undefined
        ? {}
        : { hospitalLayer: effectiveHospitalLayer }),
      ...(effective.pack.conceptVocabulary === undefined
        ? {}
        : { packLayer: effective.pack.conceptVocabulary }),
    })

    const verificationCache: RequestGuidelineReadCache = new Map()
    const createSourceVerifier = (referenceIso: string): KnowledgePassageVerifier => {
      const population = resolvePatientGuidelinePopulation(birthDate, referenceIso)
      const verify = createRequestScopedPassageVerifier({
        cache: verificationCache,
        fingerprints: this.#guidelineAnchorFingerprints,
        guidelines: this.#guidelines,
        population,
      })
      return anchor => verify(anchor, effective)
    }

    const snapshots = effective.pack.knowledgeSnapshots ?? []
    const baselineEval = evaluateKnowledgeSnapshotForPatient({
      ...(input.query.asOf === undefined ? {} : { asOf: input.query.asOf }),
      encounterIdByRecordId: encounterMap,
      ...(input.query.includeRetired === undefined ? {} : { includeRetired: input.query.includeRetired }),
      ledger,
      packId: effective.pack.manifest.id,
      packVersion: effective.pack.manifest.version,
      snapshots,
      verifySourcePassage: createSourceVerifier(ledgerAsOf),
      vocabulary,
    })

    if (input.query.recheckLatest !== true) {
      return diseasePackKnowledgeEvaluationSchema.parse(baselineEval)
    }

    const latestLedger = input.query.asOf === undefined
      ? ledger
      : this.#factLedger.buildInternalLedger(input.context, input.subject, {
          asOf: input.virtualNow,
          includeSuperseded: false,
        })
    const latestEval = evaluateKnowledgeSnapshotForPatient({
      encounterIdByRecordId: encounterMap,
      ...(input.query.includeRetired === undefined ? {} : { includeRetired: input.query.includeRetired }),
      ledger: latestLedger,
      packId: effective.pack.manifest.id,
      packVersion: effective.pack.manifest.version,
      snapshots,
      verifySourcePassage: createSourceVerifier(input.virtualNow),
      vocabulary,
    })
    const latestComparison = compareKnowledgeEvaluations(baselineEval, latestEval)

    return diseasePackKnowledgeEvaluationSchema.parse({
      ...baselineEval,
      latestComparison,
    })
  }
}
