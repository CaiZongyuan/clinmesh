import type { KnowledgeAnchorCitation } from '@clinmesh/contracts/knowledge-claims'
import type { KnowledgePassageVerifier } from '@clinmesh/core/knowledge-claims'
import type { GuidelineCorpus } from '../../../infrastructure/sqlite/guideline-corpus.ts'
import type { PatientGuidelinePopulation } from '../../../kernel/index.ts'

export type RequestGuidelineReadCache = Map<string, ReturnType<GuidelineCorpus['readReferences']>>

/**
 * 构建仅在单次请求生命周期内有效的指南锚点校验器。
 * 同一请求内按 `(population, sourceId, version, sha256, page)` 去重调用 `guidelines.readReferences`，
 * 不跨请求缓存应用层判定结果，确保指南库变更及内存代理撤回模拟即时生效。
 */
export function createRequestScopedPassageVerifier(options: {
  cache?: RequestGuidelineReadCache | undefined
  guidelines: GuidelineCorpus | undefined
  population: PatientGuidelinePopulation
}): KnowledgePassageVerifier {
  const readCache = options.cache ?? new Map<string, ReturnType<GuidelineCorpus['readReferences']>>()
  return (anchor: KnowledgeAnchorCitation) => {
    if (options.guidelines === undefined) {
      return { reason: 'guideline-corpus-unavailable', valid: false }
    }
    const readKey = JSON.stringify([
      options.population,
      anchor.sourceId,
      anchor.version,
      anchor.sha256,
      anchor.page,
    ])
    let read = readCache.get(readKey)
    if (read === undefined) {
      read = options.guidelines.readReferences(
        [{ page: anchor.page, sha256: anchor.sha256, sourceId: anchor.sourceId, version: anchor.version }],
        { population: options.population },
      )
      readCache.set(readKey, read)
    }
    if (read.missing.length > 0) {
      return { reason: read.missing[0]!.reason, valid: false }
    }
    const matched = read.guidelines.filter(item => (
      item.sourceHash === anchor.sha256
      && item.version === anchor.version
      && (
        anchor.locator === undefined
        || item.locator === anchor.locator
        || item.locator.startsWith(`${anchor.locator}；`)
        || item.locator.startsWith(`${anchor.locator};`)
      )
    ))
    if (matched.length === 0) {
      return { reason: 'passage-locator-mismatch', valid: false }
    }
    return {
      passageText: matched.map(item => item.text).join('\n'),
      valid: true,
    }
  }
}
