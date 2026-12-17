import type { PrevisitAgeBand } from '@clinmesh/contracts/patient-channel'
import type { PrevisitPackQuestionSpec } from '../ports.ts'
import { stripPrevisitNegations } from './previsit.ts'

interface IntakeProfile {
  packId: string
  titleZh: string
  ageBands: readonly PrevisitAgeBand[]
  terms: readonly string[]
  requiredQuestions: readonly PrevisitPackQuestionSpec[]
}

// Intake-only content. The shared agent decides which unanswered questions to ask and how.
const profiles: readonly IntakeProfile[] = [
  {
    packId: 'hearing-loss-tinnitus',
    titleZh: '耳聋耳鸣中西医结合识别包',
    ageBands: ['adult', 'older-adult'],
    terms: ['耳鸣', '耳聋', '暴聋', '突聋', '渐聋', '久聋', '耳眩晕', '听不清', '听不见', '听力下降', '听力减退', '耳朵嗡嗡响'],
    requiredQuestions: [
      { code: 'ear_onset', labelZh: '哪只耳朵不舒服，什么时候开始，是突然还是逐渐出现？', valueType: 'text' },
      { code: 'ear_sound', labelZh: '如有耳鸣，声音像什么，是否跟心跳同步？', valueType: 'text' },
      { code: 'ear_fluctuation', labelZh: '听力有无波动，是否伴耳闷、眩晕或站不稳？', valueType: 'text' },
      { code: 'ear_exposure', labelZh: '有无噪声、气压变化、外伤或近期用药？', valueType: 'text' },
      { code: 'ear_sleep', labelZh: '睡眠、情绪、劳累或休息与不适有何关系？', valueType: 'text' },
      { code: 'ear_companions', labelZh: '按需了解口苦、心烦、乏力或腰膝酸软等伴随感受。', valueType: 'text' },
    ],
  },
]

export function matchPrevisitQuestionProfiles(ageBand: PrevisitAgeBand, complaint: string) {
  const text = stripPrevisitNegations(complaint)
  return profiles
    .filter(profile => profile.ageBands.includes(ageBand) && profile.terms.some(term => text.includes(term)))
    .map(({ packId, titleZh, requiredQuestions }) => ({ packId, titleZh, requiredQuestions, matchSource: 'chief-complaint' as const }))
}
