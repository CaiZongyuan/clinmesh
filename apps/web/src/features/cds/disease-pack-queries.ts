import type { ClinicalPromptBundle, ClinicalPromptDismissBody, ClinicalPromptReadQuery } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DiseasePackRuntimeBundle, DiseasePackToggleBody } from '@clinmesh/contracts/disease-pack'
import type { DiseasePackPreloadDismissBody } from '@clinmesh/contracts/consultation-clues'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  dismissClinicalPrompt,
  dismissDiseasePackPreload,
  getClinicalPrompts,
  getDiseasePacks,
  newIdempotencyKey,
  toggleDiseasePack,
  type DiseasePackTarget,
} from '../../shell/api-client.ts'
import { doctorClinicalScoresKey } from './clinical-scores-panel.tsx'

/** `revision` 由调用方给出：门诊传入随等待报告轮询变化的病例修订，报告到达时换 key 重取；本模块不新增轮询。 */
export interface DiseasePackReadOptions {
  enabled?: boolean | undefined
  revision?: string | undefined
}

const subjectId = (target: DiseasePackTarget) => target.kind === 'outpatient' ? target.caseId : target.admissionId
const DISEASE_PACK_ROOT_KEY = 'disease-pack' as const
const DOCTOR_CLINICAL_SCORES_ROOT_KEY = doctorClinicalScoresKey(null, '')[0]
const PROMPTS_SEGMENT = 'prompts' as const
const PROMPTS_PARAMS_INDEX = 5

export const diseasePackKeys = {
  inpatientGuidelineTopicsPrefix: (scope: readonly unknown[], admissionId: string) =>
    [...scope, admissionId, 'guideline-topics'] as const,
  inpatientScoresPrefix: (scope: readonly unknown[], admissionId: string) =>
    [...scope, admissionId, 'clinical-scores'] as const,
  matchesSubject: (
    queryKey: readonly unknown[],
    kind: DiseasePackTarget['kind'],
    id?: string | undefined,
  ): boolean => queryKey[0] === DISEASE_PACK_ROOT_KEY && queryKey[2] === kind && (id === undefined || queryKey[3] === id),
  packs: (scope: unknown, target: DiseasePackTarget, revision?: string) =>
    [...diseasePackKeys.subject(scope, target), 'packs', revision ?? null] as const,
  prompts: (scope: unknown, target: DiseasePackTarget, query: ClinicalPromptReadQuery, revision?: string) =>
    [...diseasePackKeys.subject(scope, target), PROMPTS_SEGMENT, Object.entries(query).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)), revision ?? null] as const,
  promptsIncludeDismissed: (queryKey: readonly unknown[]): boolean => {
    const params = queryKey[4] === PROMPTS_SEGMENT && Array.isArray(queryKey[PROMPTS_PARAMS_INDEX])
      ? queryKey[PROMPTS_PARAMS_INDEX] as ReadonlyArray<readonly [string, unknown]>
      : []
    return params.some(([k, v]) => k === 'includeDismissed' && v === true)
  },
  subject: (scope: unknown, target: DiseasePackTarget) => [DISEASE_PACK_ROOT_KEY, scope, target.kind, subjectId(target)] as const,
}

// 仅修订号变化时保留上一份数据，按钮不闪消；换病例或换查询参数时不沿用。
const withoutRevision = (key: readonly unknown[]) => JSON.stringify(key.slice(0, -1))
const keepOnRevisionChange = (key: readonly unknown[]) => <T,>(previous: T | undefined, previousQuery?: { queryKey: readonly unknown[] }) =>
  previousQuery !== undefined && withoutRevision(previousQuery.queryKey) === withoutRevision(key) ? previous : undefined

// 打开病历或切换页签（组件重新挂载）时重取一次；不设 refetchInterval。
const reopenRefetch = { refetchOnMount: 'always', staleTime: 0 } as const

export function useDiseasePacks(target: DiseasePackTarget, scope: unknown, options: DiseasePackReadOptions = {}) {
  return useQuery({
    enabled: options.enabled ?? true,
    queryFn: ({ signal }) => getDiseasePacks(target, signal),
    queryKey: diseasePackKeys.packs(scope, target, options.revision),
    placeholderData: keepOnRevisionChange(diseasePackKeys.packs(scope, target, options.revision)),
    ...reopenRefetch,
  })
}

export function useClinicalPrompts(target: DiseasePackTarget, scope: unknown, query: ClinicalPromptReadQuery, options: DiseasePackReadOptions = {}) {
  return useQuery({
    enabled: options.enabled ?? true,
    queryFn: ({ signal }) => getClinicalPrompts(target, query, signal),
    queryKey: diseasePackKeys.prompts(scope, target, query, options.revision),
    placeholderData: keepOnRevisionChange(diseasePackKeys.prompts(scope, target, query, options.revision)),
    ...reopenRefetch,
  })
}

/** 本页写入成功后调用：失效该病例或入院的专病包、提示卡、床旁缺项及主区关联临床评分与指南专题缓存。 */
export function invalidateDiseasePackQueries(client: QueryClient, scope: unknown, target: DiseasePackTarget) {
  const tasks: Array<Promise<void>> = [
    client.invalidateQueries({ queryKey: diseasePackKeys.subject(scope, target) }),
  ]
  if (target.kind === 'outpatient') {
    tasks.push(client.invalidateQueries({ queryKey: doctorClinicalScoresKey(scope, target.caseId) }))
  } else if (Array.isArray(scope)) {
    tasks.push(
      client.invalidateQueries({ queryKey: diseasePackKeys.inpatientScoresPrefix(scope, target.admissionId) }),
      client.invalidateQueries({ queryKey: diseasePackKeys.inpatientGuidelineTopicsPrefix(scope, target.admissionId) }),
    )
  }
  return Promise.all(tasks).then(() => undefined)
}

/** 工作台常规刷新联动：不依赖调用方 `scope` 形态，按主体类型（及可选病例/入院 ID）失效专病包与门诊评分缓存。 */
export function invalidateDiseasePackSubjectQueries(
  client: QueryClient,
  target: { kind: 'outpatient'; caseId?: string | undefined } | { kind: 'inpatient'; admissionId?: string | undefined },
) {
  const targetId = target.kind === 'outpatient' ? target.caseId : target.admissionId
  return client.invalidateQueries({
    predicate: query => diseasePackKeys.matchesSubject(query.queryKey, target.kind, targetId)
      || (target.kind === 'outpatient'
        && query.queryKey[0] === DOCTOR_CLINICAL_SCORES_ROOT_KEY
        && (targetId === undefined || query.queryKey[2] === targetId)),
  })
}

/** 页签或阶段切换时重取一次：头部的专病包按钮不随页签重新挂载，需显式失效。 */
export function useRefetchDiseasePacksOnChange(target: DiseasePackTarget, scope: unknown, tab: string) {
  const client = useQueryClient()
  const previous = useRef(tab)
  useEffect(() => {
    if (previous.current === tab) return
    previous.current = tab
    void invalidateDiseasePackQueries(client, scope, target)
  }, [client, scope, tab, target])
}

export function useToggleDiseasePack(target: DiseasePackTarget, scope: unknown) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ packId, ...body }: DiseasePackToggleBody & { packId: string }) =>
      toggleDiseasePack(target, packId, body, newIdempotencyKey()),
    onSuccess: response => {
      const entry = response.data
      client.setQueriesData<DiseasePackRuntimeBundle>(
        { queryKey: [...diseasePackKeys.subject(scope, target), 'packs'] },
        current => current === undefined
          ? current
          : {
              ...current,
              packs: current.packs.map(item => item.packId === entry.packId ? entry : item),
            },
      )
      // 不返回失效 Promise：按钮与表单在 toggle 返回后立即解阻收起，慢查询在后台非阻塞重拉。
      void invalidateDiseasePackQueries(client, scope, target)
    },
  })
}

export function useDismissDiseasePackPreload(target: DiseasePackTarget, scope: unknown) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ packId, ...body }: DiseasePackPreloadDismissBody & { packId: string }) => {
      if (target.kind !== 'outpatient') throw new Error('Preload dismissal requires an outpatient case')
      return dismissDiseasePackPreload(target.caseId, packId, body, newIdempotencyKey())
    },
    onSuccess: (response, variables) => {
      client.setQueriesData<DiseasePackRuntimeBundle>(
        { queryKey: [...diseasePackKeys.subject(scope, target), 'packs'] },
        current => current === undefined ? current : {
          ...current,
          consultationCluesVersion: Math.max(current.consultationCluesVersion ?? 0, response.data.consultationCluesVersion ?? 0),
          preloads: (current.preloads ?? []).filter(item => item.packId !== variables.packId),
        },
      )
      void invalidateDiseasePackQueries(client, scope, target)
    },
  })
}

export function useDismissClinicalPrompt(target: DiseasePackTarget, scope: unknown) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ cardId, ...body }: ClinicalPromptDismissBody & { cardId: string }) =>
      dismissClinicalPrompt(target, cardId, body, newIdempotencyKey()),
    onSuccess: (response, variables) => {
      const updated = response.data
      const promptsPrefix = [...diseasePackKeys.subject(scope, target), PROMPTS_SEGMENT] as const
      for (const query of client.getQueryCache().findAll({ queryKey: promptsPrefix })) {
        const includeDismissed = diseasePackKeys.promptsIncludeDismissed(query.queryKey)
        client.setQueryData<ClinicalPromptBundle>(query.queryKey, current => {
          if (current === undefined) return current
          if (!current.cards.some(card => card.cardId === updated.cardId)) return current
          const nextCards = current.cards.flatMap(card => {
            if (card.cardId !== updated.cardId) return [card]
            if (includeDismissed) return [updated]
            if (updated.status === 'dismissed') return []
            if (variables.ruleOutItemId !== undefined) {
              return [{
                ...updated,
                ruleOutItems: updated.ruleOutItems.filter(item => item.dismissal == null),
              }]
            }
            return []
          })
          return { ...current, cards: nextCards }
        })
      }
      // 不返回失效 Promise：不采纳表单立即收起，相关查询在后台非阻塞重拉。
      void invalidateDiseasePackQueries(client, scope, target)
    },
  })
}
