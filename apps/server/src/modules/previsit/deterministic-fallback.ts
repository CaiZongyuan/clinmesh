import type { PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import type { PrevisitWidget } from '@clinmesh/contracts/previsit-turn'
import type { FallbackReason } from './fallback.ts'
import type { PrevisitTopicTracking } from './skills.ts'
import { validateAndBuildWidget } from './widgets.ts'

export interface DeterministicFallbackInput {
  readonly text: string
  readonly view: PrevisitTaskView
  readonly tracking: PrevisitTopicTracking
  readonly reason: FallbackReason
  readonly forbiddenTerms: readonly string[]
}

export interface DeterministicFallbackOutput {
  readonly reply: string
  readonly widget: PrevisitWidget | null
  readonly gap: string | null
}

export function buildDeterministicFallback(input: DeterministicFallbackInput): DeterministicFallbackOutput {
  const safe = (reply: string, rawWidget: PrevisitWidget | null, gap: string | null): DeterministicFallbackOutput => {
    if (!rawWidget) return { reply, widget: null, gap }
    const checked = validateAndBuildWidget(rawWidget, {
      forbiddenTerms: input.forbiddenTerms,
      authorizedRecords: [],
      visibleFactIds: new Set(input.view.visitFacts.facts.map(fact => fact.factId)),
    })
    return { reply, widget: checked.ok ? checked.widget : null, gap }
  }

  const pending = input.tracking.pendingTopics
  if (pending.includes('symptom.tinnitus.location')) {
    return safe(
      '您的情况已先原样记下。请问是哪只耳朵不舒服？',
      {
        kind: 'single_choice',
        id: 'fallback_ear_side',
        title: '患耳侧别',
        options: [
          { id: 'left', label: '左耳' },
          { id: 'right', label: '右耳' },
          { id: 'both', label: '双耳' },
          { id: 'unknown', label: '说不清', role: 'unknown' },
        ],
      },
      'symptom.tinnitus.location',
    )
  }
  if (pending.includes('symptom.tinnitus.onset')) {
    return safe(
      '您的情况已先原样记下。请问大约是从什么时候开始的？',
      {
        kind: 'timeline',
        id: 'fallback_onset',
        title: '起病时间',
        options: [
          { id: 'today', label: '今天' },
          { id: 'yesterday', label: '昨天' },
          { id: 'days', label: '几天前' },
          { id: 'earlier', label: '更早' },
        ],
      },
      'symptom.tinnitus.onset',
    )
  }

  return safe(
    '刚才网络稍有波动，您的情况我已先原样记下。请继续补充刚才的话题，或直接告诉我平时用药、过敏史等其他想让医生了解的情况。',
    null,
    null,
  )
}
