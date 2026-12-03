import type { ClinicalPromptDismissBody, ClinicalPromptReadQuery } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DiseasePackToggleBody } from '@clinmesh/contracts/disease-pack'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  dismissClinicalPrompt,
  getClinicalPrompts,
  getDiseasePacks,
  newIdempotencyKey,
  toggleDiseasePack,
  type DiseasePackTarget,
} from '../../shell/api-client.ts'

/** `revision` 由调用方给出：门诊传入随等待报告轮询变化的病例修订，报告到达时换 key 重取；本模块不新增轮询。 */
export interface DiseasePackReadOptions {
  enabled?: boolean | undefined
  revision?: string | undefined
}

const subjectId = (target: DiseasePackTarget) => target.kind === 'outpatient' ? target.caseId : target.admissionId

export const diseasePackKeys = {
  packs: (scope: unknown, target: DiseasePackTarget, revision?: string) =>
    [...diseasePackKeys.subject(scope, target), 'packs', revision ?? null] as const,
  prompts: (scope: unknown, target: DiseasePackTarget, query: ClinicalPromptReadQuery, revision?: string) =>
    [...diseasePackKeys.subject(scope, target), 'prompts', Object.entries(query).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)), revision ?? null] as const,
  subject: (scope: unknown, target: DiseasePackTarget) => ['disease-pack', scope, target.kind, subjectId(target)] as const,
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

/** 本页写入成功后调用：仅失效该病例或入院的专病包、提示卡与床旁缺项。 */
export function invalidateDiseasePackQueries(client: QueryClient, scope: unknown, target: DiseasePackTarget) {
  return client.invalidateQueries({ queryKey: diseasePackKeys.subject(scope, target) })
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
    onSuccess: () => invalidateDiseasePackQueries(client, scope, target),
  })
}

export function useDismissClinicalPrompt(target: DiseasePackTarget, scope: unknown) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ cardId, ...body }: ClinicalPromptDismissBody & { cardId: string }) =>
      dismissClinicalPrompt(target, cardId, body, newIdempotencyKey()),
    onSuccess: () => invalidateDiseasePackQueries(client, scope, target),
  })
}
