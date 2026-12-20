import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import type { RepositoryContext } from '../../../kernel/index.ts'
import type { ConceptMappingPort } from '../../hospital-catalog/index.ts'

export type ConceptMappingsVocabularyReader = Pick<
  ConceptMappingPort,
  'listConceptMappingsForVocabulary'
>

/**
 * 将 `hospital_concept_mapping` 表中持久化的院内术语映射合并到医院覆盖层词表，
 * 仅合并目标标准概念已存在于已知概念节点集合中的映射，按 `mapping.id` 去重覆盖。
 */
export function mergePersistedHospitalConceptMappings(input: {
  readonly baseHospitalLayer: ConceptVocabulary | undefined
  readonly conceptMappings: ConceptMappingsVocabularyReader | undefined
  readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
  readonly hospitalId?: string | undefined
  readonly knownNodeCodes: ReadonlySet<string>
}): { readonly changed: boolean; readonly hospitalLayer: ConceptVocabulary | undefined } {
  const { baseHospitalLayer, conceptMappings, context, hospitalId, knownNodeCodes } = input
  if (conceptMappings === undefined) {
    return { changed: false, hospitalLayer: baseHospitalLayer }
  }
  const persisted = conceptMappings.listConceptMappingsForVocabulary(
    context,
    hospitalId === undefined ? undefined : { hospitalId },
  )
  if (persisted.length === 0) {
    return { changed: false, hospitalLayer: baseHospitalLayer }
  }
  const applicable = persisted.filter(mapping => knownNodeCodes.has(mapping.targetConceptCode))
  if (applicable.length === 0) {
    return { changed: false, hospitalLayer: baseHospitalLayer }
  }
  const byId = new Map((baseHospitalLayer?.mappings ?? []).map(mapping => [mapping.id, mapping]))
  for (const mapping of applicable) {
    byId.set(mapping.id, mapping)
  }
  return {
    changed: true,
    hospitalLayer: {
      mappings: [...byId.values()],
      nodes: baseHospitalLayer?.nodes ?? [],
      version: baseHospitalLayer?.version ?? 'hospital-db@v1',
    },
  }
}
