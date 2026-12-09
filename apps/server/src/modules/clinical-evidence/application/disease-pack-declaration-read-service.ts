import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import {
  diseasePackDeclarationSchema,
  type DiseasePackDeclaration,
  type EffectiveDiseasePack,
} from '@clinmesh/contracts/disease-pack'
import { resolveEffectivePackStatus } from '@clinmesh/core/disease-pack'
import type {
  ClinicalEvidenceDiseasePackRegistryPort,
  DiseasePackDeclarationContext,
  DiseasePackDeclarationReadPort,
  DiseasePackDeclarationScope,
  DiseasePackTriggerCandidate,
} from '../ports.ts'

const ASCII_ONLY_RE = /^[A-Za-z0-9][A-Za-z0-9\s/_.-]*$/

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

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
    contentHash: effective.contentHash,
    followUpProtocols: effective.pack.followUpProtocols ?? [],
    manifest: effective.pack.manifest,
    preVisitQuestions: effective.pack.preVisitQuestions ?? [],
    safetyDeclarations: effective.pack.safetyDeclarations ?? [],
    summaryBlocks: effective.pack.summaryBlocks ?? [],
  })
  return deepFreeze(structuredClone(declaration))
}

function textMatchesTerm(rawText: string, compactText: string, term: string): boolean {
  const trimmed = term.trim()
  if (trimmed.length < 2) return false
  if (ASCII_ONLY_RE.test(trimmed)) {
    const boundaryRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegexLiteral(trimmed)}(?![A-Za-z0-9])`, 'i')
    return boundaryRe.test(rawText)
  }
  const lowerTerm = trimmed.toLowerCase()
  const compactTerm = lowerTerm.replace(/\s+/g, '')
  return rawText.includes(lowerTerm) || compactText.includes(compactTerm)
}

function collectPackScopedVocabularies(effective: EffectiveDiseasePack): readonly ConceptVocabulary[] {
  const result: ConceptVocabulary[] = []
  if (effective.pack.conceptVocabulary !== undefined) {
    result.push(effective.pack.conceptVocabulary)
  }
  if (effective.hospitalOverlay?.conceptVocabulary !== undefined) {
    result.push(effective.hospitalOverlay.conceptVocabulary)
  }
  return result
}

function expandConceptCodesWithApprovedExactMappings(
  rawCodes: readonly string[],
  vocabulary: ConceptVocabulary,
): Set<string> {
  const codes = new Set<string>()
  for (const raw of rawCodes) {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      codes.add(trimmed)
    }
  }
  if (codes.size === 0) return codes

  for (const mapping of vocabulary.mappings) {
    if (mapping.reviewStatus !== 'approved' || mapping.relation !== 'exact') {
      continue
    }
    if (codes.has(mapping.sourceCode)) {
      codes.add(mapping.targetConceptCode)
    } else if (codes.has(mapping.targetConceptCode)) {
      codes.add(mapping.sourceCode)
    }
  }
  return codes
}

function matchChiefComplaintAgainstPackVocabulary(
  chiefComplaintText: string,
  packVocabularies: readonly ConceptVocabulary[],
): Set<string> {
  const matchedCodes = new Set<string>()
  const trimmedText = chiefComplaintText.trim()
  if (trimmedText.length === 0) return matchedCodes

  const lowerText = trimmedText.toLowerCase()
  const compactText = lowerText.replace(/\s+/g, '')

  for (const vocab of packVocabularies) {
    const approvedExactSourceCodesByTarget = new Map<string, string[]>()
    for (const mapping of vocab.mappings) {
      if (mapping.reviewStatus !== 'approved' || mapping.relation !== 'exact') continue
      const existing = approvedExactSourceCodesByTarget.get(mapping.targetConceptCode)
      if (existing === undefined) {
        approvedExactSourceCodesByTarget.set(mapping.targetConceptCode, [mapping.sourceCode])
      } else {
        existing.push(mapping.sourceCode)
      }
    }

    for (const node of vocab.nodes) {
      const candidateTerms: string[] = [
        node.displayZh,
        ...(node.displayEn === undefined ? [] : [node.displayEn]),
        ...node.synonyms,
      ]
      const hit = candidateTerms.some(term => textMatchesTerm(lowerText, compactText, term))
      if (!hit) continue

      matchedCodes.add(node.code)
      for (const sourceCode of approvedExactSourceCodesByTarget.get(node.code) ?? []) {
        matchedCodes.add(sourceCode)
      }
    }
  }

  return matchedCodes
}

function matchesTriggerAnchors(
  candidateCodes: ReadonlySet<string>,
  anchors: EffectiveDiseasePack['pack']['triggers'][number]['anchors'],
): boolean {
  if (candidateCodes.size === 0 || anchors === undefined || anchors.length === 0) {
    return false
  }
  for (const anchor of anchors) {
    if (anchor.conceptCodes !== undefined) {
      for (const code of anchor.conceptCodes) {
        if (candidateCodes.has(code)) return true
      }
    }
    if (anchor.codePrefixes !== undefined) {
      for (const prefix of anchor.codePrefixes) {
        for (const code of candidateCodes) {
          if (code === prefix || code.startsWith(prefix)) {
            return true
          }
        }
      }
    }
  }
  return false
}

export interface DiseasePackDeclarationReadServiceOptions {
  readonly registry: ClinicalEvidenceDiseasePackRegistryPort
}

/**
 * 专病包声明只读服务：实现 `DiseasePackDeclarationReadPort`，
 * 对外仅返回深度冻结的不可变声明快照，不写库、不调用模型。
 */
export class DiseasePackDeclarationReadService implements DiseasePackDeclarationReadPort {
  readonly #registry: ClinicalEvidenceDiseasePackRegistryPort

  constructor(options: DiseasePackDeclarationReadServiceOptions) {
    this.#registry = options.registry
  }

  #projectDeclaration(effective: EffectiveDiseasePack): DiseasePackDeclaration {
    if (this.#registry.getOrComputeDerived !== undefined) {
      return this.#registry.getOrComputeDerived(
        'pack-declaration',
        effective,
        buildFrozenDeclaration,
      )
    }
    return buildFrozenDeclaration(effective)
  }

  #listEnabledEffectivePacks(
    _context: DiseasePackDeclarationContext,
    _scope: DiseasePackDeclarationScope,
  ): readonly EffectiveDiseasePack[] {
    // W5-3 启用表落地前，“已启用”取现有激活机制下状态为 active 的包，科室范围与全院相同。
    return this.#registry.listEffective().filter(entry => resolveEffectivePackStatus(entry) === 'active')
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

  findTriggerCandidates(input: {
    readonly context: DiseasePackDeclarationContext
    readonly scope: DiseasePackDeclarationScope
    readonly conceptCodes?: readonly string[]
    readonly chiefComplaintText?: string
  }): readonly DiseasePackTriggerCandidate[] {
    const rawConceptCodes = (input.conceptCodes ?? []).map(code => code.trim()).filter(code => code.length > 0)
    const trimmedComplaint = input.chiefComplaintText?.trim() ?? ''
    if (rawConceptCodes.length === 0 && trimmedComplaint.length === 0) {
      return Object.freeze([])
    }

    const enabledPacks = this.#listEnabledEffectivePacks(input.context, input.scope)
    const candidates: DiseasePackTriggerCandidate[] = []

    for (const effective of enabledPacks) {
      const candidateCodes = new Set<string>()
      if (rawConceptCodes.length > 0) {
        const effectiveVocab = this.#registry.resolvePackVocabulary(effective)
        for (const expanded of expandConceptCodesWithApprovedExactMappings(rawConceptCodes, effectiveVocab)) {
          candidateCodes.add(expanded)
        }
      }
      if (trimmedComplaint.length > 0) {
        const packVocabs = collectPackScopedVocabularies(effective)
        for (const matched of matchChiefComplaintAgainstPackVocabulary(trimmedComplaint, packVocabs)) {
          candidateCodes.add(matched)
        }
      }
      if (candidateCodes.size === 0) continue

      const matchedTriggerIds: string[] = []
      for (const trigger of effective.pack.triggers) {
        if (matchesTriggerAnchors(candidateCodes, trigger.anchors)) {
          matchedTriggerIds.push(trigger.id)
        }
      }
      if (matchedTriggerIds.length > 0) {
        candidates.push(Object.freeze({
          matchedTriggerIds: Object.freeze(matchedTriggerIds),
          packId: effective.pack.manifest.id,
          version: effective.pack.manifest.version,
        }))
      }
    }

    return Object.freeze(candidates)
  }
}

export function createDiseasePackDeclarationReadPort(
  options: DiseasePackDeclarationReadServiceOptions,
): DiseasePackDeclarationReadPort {
  return new DiseasePackDeclarationReadService(options)
}
