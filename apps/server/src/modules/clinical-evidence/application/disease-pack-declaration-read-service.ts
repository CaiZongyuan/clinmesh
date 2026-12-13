import type { ClinicalFactLedger } from '@clinmesh/contracts/clinical-fact-ledger'
import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import { diseasePackTriggerCandidateSchema } from '@clinmesh/contracts/disease-pack-declarations'
import {
  diseasePackDeclarationSchema,
  type DiseasePackDeclaration,
  type EffectiveDiseasePack,
} from '@clinmesh/contracts/disease-pack'
import { evaluateConceptMappingEligibility } from '@clinmesh/core/concept-vocabulary'
import { evaluatePackActivation, resolveEffectivePackStatus } from '@clinmesh/core/disease-pack'
import { isAtOrBeforeCutoff } from '@clinmesh/core/as-of-cutoff'
import { DiseasePackCandidateIndex, expandEligibleExactMappings } from '../domain/disease-pack-candidate-index.ts'
import type {
  ClinicalEvidenceDiseasePackRegistryPort,
  DiseasePackDeclarationContext,
  DiseasePackDeclarationReadPort,
  DiseasePackDeclarationScope,
  DiseasePackTriggerCandidate,
} from '../ports.ts'

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value)
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    deepFreeze(entry)
  }
  return value
}

function buildFrozenDeclaration(effective: EffectiveDiseasePack): DiseasePackDeclaration {
  const declaration = diseasePackDeclarationSchema.parse({
    ...(effective.pack.actionContexts === undefined ? {} : { actionContexts: effective.pack.actionContexts }),
    contentHash: effective.contentHash,
    followUpProtocols: effective.pack.followUpProtocols ?? [],
    manifest: effective.pack.manifest,
    preVisitQuestions: effective.pack.preVisitQuestions ?? [],
    safetyDeclarations: effective.pack.safetyDeclarations ?? [],
    summaryBlocks: effective.pack.summaryBlocks ?? [],
  })
  return deepFreeze(structuredClone(declaration))
}

function eligibleVocabulary(vocabulary: ConceptVocabulary, asOf: string): ConceptVocabulary {
  return expandEligibleExactMappings({
    ...vocabulary,
    mappings: vocabulary.mappings
      .filter(mapping => evaluateConceptMappingEligibility(mapping, { asOf }).eligibleForScoreAndRedLine)
      .map(({ approvedAt: _approvedAt, deprecatedAt: _deprecatedAt, ...mapping }) => ({ ...mapping, reviewStatus: 'approved' })),
  })
}

function evidenceLedger(ledger: ClinicalFactLedger, asOf: string): ClinicalFactLedger {
  return {
    ...ledger,
    facts: ledger.facts.filter(fact => (
      (fact.presence === 'present' || fact.presence === 'absent')
      && (fact.eligibleForScoringAndRedLine || (
        fact.isExpiredAtAsOf
        && fact.ineligibleReasons.length > 0
        && fact.ineligibleReasons.every(reason => reason === 'expired')
      ))
      && fact.relation.supersededByFactId === null
      && fact.recordStatus !== 'entered-in-error'
      && (fact.institutionScope !== 'external' || fact.clinicianVerification.verified)
      && isAtOrBeforeCutoff(fact.ingestedAt, asOf)
      && (fact.effectiveAt === null || isAtOrBeforeCutoff(fact.effectiveAt, asOf))
    )),
  }
}

export interface DiseasePackDeclarationReadServiceOptions {
  readonly readSubjectBindings?: DiseasePackDeclarationReadPort['readSubjectBindings']
  readonly registry: ClinicalEvidenceDiseasePackRegistryPort
  readonly resolveAsOfForContext?: (context: DiseasePackDeclarationContext) => string
  readonly listEnabledEffectivePacks?: (
    context: DiseasePackDeclarationContext,
    scope: DiseasePackDeclarationScope,
  ) => readonly EffectiveDiseasePack[]
  readonly resolvePackVocabularyForContext?: (
    context: DiseasePackDeclarationContext,
    effective: EffectiveDiseasePack,
  ) => ConceptVocabulary
}

export class DiseasePackDeclarationReadService implements DiseasePackDeclarationReadPort {
  readonly #registry: ClinicalEvidenceDiseasePackRegistryPort
  readonly #options: DiseasePackDeclarationReadServiceOptions
  readonly #indexes = new Map<string, { readonly identity: string; readonly index: DiseasePackCandidateIndex }>()

  constructor(options: DiseasePackDeclarationReadServiceOptions) {
    this.#registry = options.registry
    this.#options = options
  }

  #projectDeclaration(effective: EffectiveDiseasePack): DiseasePackDeclaration {
    return this.#registry.getOrComputeDerived?.('pack-declaration', effective, buildFrozenDeclaration)
      ?? buildFrozenDeclaration(effective)
  }

  #listEnabledEffectivePacks(context: DiseasePackDeclarationContext, scope: DiseasePackDeclarationScope): readonly EffectiveDiseasePack[] {
    return this.#options.listEnabledEffectivePacks?.(context, scope)
      ?? this.#registry.listEffective().filter(entry => resolveEffectivePackStatus(entry) === 'active')
  }

  #candidateIndex(context: DiseasePackDeclarationContext, scope: DiseasePackDeclarationScope, asOf: string): DiseasePackCandidateIndex {
    const entries = this.#listEnabledEffectivePacks(context, scope).map(effective => ({
      effective,
      vocabulary: eligibleVocabulary(this.#options.resolvePackVocabularyForContext?.(context, effective)
        ?? this.#registry.resolvePackVocabulary(effective), asOf),
      packVocabulary: effective.pack.conceptVocabulary === undefined ? undefined : eligibleVocabulary(effective.pack.conceptVocabulary, asOf),
    })).sort((left, right) => left.effective.pack.manifest.id.localeCompare(right.effective.pack.manifest.id)
      || left.effective.pack.manifest.version.localeCompare(right.effective.pack.manifest.version))
    const key = JSON.stringify([context.workspaceId, context.epoch, scope.kind, scope.kind === 'department' ? scope.departmentCode : null])
    const identity = JSON.stringify(entries.map(({ effective, vocabulary, packVocabulary }) => [
      effective.pack.manifest.id, effective.pack.manifest.version, effective.contentHash, resolveEffectivePackStatus(effective),
      effective.pack.triggers, vocabulary, packVocabulary,
    ]))
    const cached = this.#indexes.get(key)
    if (cached?.identity === identity) return cached.index
    const index = new DiseasePackCandidateIndex(deepFreeze(structuredClone(entries)))
    if (this.#indexes.size >= 64) {
      const oldest = this.#indexes.keys().next().value
      if (oldest !== undefined) this.#indexes.delete(oldest)
    }
    this.#indexes.set(key, { identity, index })
    return index
  }

  readSubjectBindings(...args: Parameters<NonNullable<DiseasePackDeclarationReadPort['readSubjectBindings']>>) {
    if (!this.#options.readSubjectBindings) throw new Error('主体绑定读取未装配')
    return this.#options.readSubjectBindings(...args)
  }

  getDeclaration(packId: string, version: string): DiseasePackDeclaration | undefined {
    if (!this.#registry.hasPack(packId, version)) {
      return undefined
    }
    const effective = this.#registry.getEffective(packId, version)
    return this.#projectDeclaration(effective)
  }

  listEnabledDeclarations(
    context: DiseasePackDeclarationContext,
    scope: DiseasePackDeclarationScope,
  ): readonly DiseasePackDeclaration[] {
    const declarations = this.#listEnabledEffectivePacks(context, scope).map(entry =>
      this.#projectDeclaration(entry),
    )
    return Object.freeze(declarations)
  }

  findTriggerCandidates(input: Parameters<DiseasePackDeclarationReadPort['findTriggerCandidates']>[0]): readonly DiseasePackTriggerCandidate[] {
    const asOf = input.asOf ?? input.ledger?.trace.evaluatedAsOf ?? this.#options.resolveAsOfForContext?.(input.context) ?? new Date().toISOString()
    if (input.ledger !== undefined && Date.parse(asOf) !== Date.parse(input.ledger.trace.evaluatedAsOf)) {
      throw new RangeError('Candidate asOf must match ledger.trace.evaluatedAsOf')
    }
    const ledger = input.ledger === undefined ? undefined : evidenceLedger(input.ledger, asOf)
    const codes = [
      ...(input.conceptCodes ?? []).map(code => ({ code: code.trim() })),
      ...(ledger?.facts.map(fact => ({ code: fact.itemCode.code, factId: fact.factId })) ?? []),
    ].filter(entry => entry.code.length > 0)
    if (codes.length === 0 && !input.chiefComplaintText?.trim()) return Object.freeze([])
    const index = this.#candidateIndex(input.context, input.scope, asOf)
    const recalled = index.recall(codes, input.chiefComplaintText ?? '')
    const candidates: DiseasePackTriggerCandidate[] = []
    for (const [entryIndex, basis] of [...recalled].sort(([left], [right]) => left - right)) {
      const { effective, vocabulary } = index.entries[entryIndex]!
      const activation = ledger === undefined ? undefined : evaluatePackActivation(effective, ledger, {
        asOf,
        vocabulary,
        encounterIdByFactId: Object.fromEntries(ledger.facts.flatMap(fact => fact.sourceContext?.encounterId
          ? [[fact.factId, fact.sourceContext.encounterId]] : [])),
      })
      const references = (ids: readonly string[]) => ledger?.facts.filter(fact => ids.includes(fact.factId)).map(fact => ({
        factId: fact.factId,
        recordId: fact.provenance.recordId,
        recordType: fact.provenance.recordType,
        recordVersion: fact.provenance.recordVersion,
        sourceSystemId: fact.provenance.sourceSystemId,
      })) ?? []
      const projectMatch = (match: { id: string; descriptionZh: string; matchedFactIds: string[] }) => ({
        id: match.id, descriptionZh: match.descriptionZh, basedOnFactVersions: references(match.matchedFactIds),
      })
      candidates.push(deepFreeze(diseasePackTriggerCandidateSchema.parse({
        packId: effective.pack.manifest.id,
        version: effective.pack.manifest.version,
        contentHash: effective.contentHash,
        matchedTriggerIds: effective.pack.triggers.filter(trigger => basis.some(item => item.triggerId === trigger.id)).map(trigger => trigger.id),
        basis,
        evaluation: {
          status: activation === undefined ? 'candidate-only' : activation.activationStatus === 'active' ? 'applicable'
            : activation.activationStatus === 'inapplicable' ? 'inapplicable' : 'not-triggered',
          evaluatedAsOf: asOf,
          subject: ledger === undefined ? null : { patientId: ledger.patientId, subjectId: ledger.subjectId, subjectKind: ledger.subjectKind },
          matchedTriggerIds: activation?.matchedTriggerIds ?? [],
          matchedInapplicableIds: activation?.matchedInapplicableIds ?? [],
          matchedTriggers: activation?.matchedTriggers.map(projectMatch) ?? [],
          matchedInapplicables: activation?.matchedInapplicables.map(projectMatch) ?? [],
          basedOnFactVersions: references([...new Set([...(activation?.matchedTriggers ?? []), ...(activation?.matchedInapplicables ?? [])].flatMap(match => match.matchedFactIds))]),
        },
      })))
    }
    return Object.freeze(candidates)
  }
}

export function createDiseasePackDeclarationReadPort(options: DiseasePackDeclarationReadServiceOptions): DiseasePackDeclarationReadPort {
  return new DiseasePackDeclarationReadService(options)
}
