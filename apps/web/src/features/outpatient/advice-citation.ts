import { useClinicalPrompts, useDiseasePacks } from '../cds/index.ts'
import type { OutpatientAdviceCandidate } from '@clinmesh/contracts/clinical-prompt-cards'

export function adviceCategories(zh: boolean) {
  return zh ? { differential: '鉴别', investigation: '检查', management: '处置' }
    : { differential: 'Differential', investigation: 'Investigations', management: 'Management' }
}

export function adviceCitation(pack: { titleZh: string; titleEn: string; version: string }, item: OutpatientAdviceCandidate, zh: boolean) {
  return [zh ? pack.titleZh : pack.titleEn, pack.version, adviceCategories(zh)[item.kind], item.label].join(' · ')
}

// 订阅右栏同一病例的缓存，避免为每条草稿重复请求。旧版依据只匹配原包版本。
export function useAdviceCitations(caseId: string, scope: string, revision: string, zh: boolean) {
  const target = { kind: 'outpatient', caseId } as const
  const options = { enabled: false, revision }
  const packs = useDiseasePacks(target, scope, options)
  const prompts = useClinicalPrompts(target, scope, { timing: 'encounter-open', includeDismissed: true }, options)
  const citations = new Map<string, string>()
  for (const entry of prompts.data?.adviceHistory ?? []) {
    const pack = packs.data?.packs.find(item => item.packId === entry.packId && item.version === entry.packVersion)
    if (!pack) continue
    for (const item of entry.candidates ?? []) {
      if (item.draftId && !citations.has(item.draftId)) citations.set(item.draftId, adviceCitation(pack, item, zh))
    }
  }
  return citations
}
