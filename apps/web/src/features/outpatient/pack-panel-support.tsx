import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { newIdempotencyKey, verifyClinicalFact } from '../../shell/api-client.ts'
import { doctorClinicalScoresKey, invalidateDiseasePackQueries, packSourceLabel, useClinicalPrompts, useDiseasePacks } from '../cds/index.ts'
import { externalUnverifiedFacts, packSuggestionRows, type ExternalUnverifiedFact, type PackSuggestionRow } from './pack-suggestion-model.ts'

export interface PackPanelSupport {
  /** 当前清单要出的专病包行（排雷项、识别提示）。 */
  rows: PackSuggestionRow[]
  /** 来源标签用的专病包名：取运行态 `titleZh`，读到前退回 null。 */
  packTitle: (packId: string | null | undefined) => string | null
  /** 与这些编码对应的外院事实：待核实的与本页已核实的；展示由 `PackExternalVerify` 负责。 */
  externalFactsFor: (codes: readonly string[]) => { done: ExternalUnverifiedFact[]; pending: ExternalUnverifiedFact[] }
  recognitionWorkupCodes: readonly string[]
  /** 核实外院事实（受审计的现有操作）及其状态。 */
  verify: { error: Error | null; failedFactId: string | undefined; isPending: boolean; run: (fact: ExternalUnverifiedFact) => void }
}

/**
 * 门诊「待开具检验」「待确认诊断」清单的专病包数据：开病历提示卡 + 报告到达提示卡 + 专病包名。
 * 与现有页面一致：打开病历、切换页签或本页写入成功后重取，不轮询；`revision` 随病例资料修订变化。
 */
export function usePackPanelSupport({ caseId, enabled, kind, revision, scope }: {
  caseId: string
  enabled: boolean
  kind: PackSuggestionRow['kind']
  revision?: string | undefined
  scope: unknown
}): PackPanelSupport {
  const target = { caseId, kind: 'outpatient' } as const
  const client = useQueryClient()
  const options = { enabled, revision }
  const opened = useClinicalPrompts(target, scope, { timing: 'encounter-open', includeDismissed: true }, options)
  const reported = useClinicalPrompts(target, scope, { timing: 'report-arrived' }, options)
  const packs = useDiseasePacks(target, scope, options)
  // 带上已不采纳项：逐项不采纳的排雷行要留痕显示，而不是静默消失。
  const cards = opened.data?.cards ?? []
  const rows = packSuggestionRows(kind, cards)
  // 忽略识别提示后，外院报告仍可逐条核实。
  const recognitionWorkupCodes = cards.filter(card => card.category === 'recognition').flatMap(card =>
    card.suggestions.flatMap(suggestion => suggestion.actionKind === 'draft-order' ? suggestion.itemCodes ?? [] : []))
  const [verified, setVerified] = useState<ExternalUnverifiedFact[]>([])
  const verify = useMutation({
    mutationFn: (fact: ExternalUnverifiedFact) => verifyClinicalFact(target, { expectedSourceVersion: fact.recordVersion, factId: fact.factId }, newIdempotencyKey()),
    onSuccess: async (_result, fact) => {
      setVerified(previous => [...previous, fact])
      await Promise.all([
        invalidateDiseasePackQueries(client, scope, target),
        client.invalidateQueries({ queryKey: doctorClinicalScoresKey(scope, caseId) }),
      ])
    },
  })
  const facts = externalUnverifiedFacts(reported.data?.cards ?? []).filter(fact => !verified.some(done => done.factId === fact.factId))
  const covers = (fact: ExternalUnverifiedFact, codes: readonly string[]) => fact.itemCodes.some(code => codes.includes(code))
  return {
    externalFactsFor: codes => ({ done: verified.filter(fact => covers(fact, codes)), pending: facts.filter(fact => covers(fact, codes)) }),
    packTitle: packId => packSourceLabel(packs.data?.packs ?? [], packId),
    recognitionWorkupCodes,
    rows,
    verify: { error: verify.error, failedFactId: verify.isError ? verify.variables?.factId : undefined, isPending: verify.isPending, run: verify.mutate },
  }
}
