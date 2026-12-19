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
    terms: ['耳鸣', '耳聋', '暴聋', '突聋', '渐聋', '久聋', '耳眩晕', '听不清', '听不见', '听力下降', '听力减退', '耳朵嗡嗡', '耳堵', '耳痛', '耳闷'],
    requiredQuestions: [
      { code: 'ear_onset', labelZh: '哪只耳朵不舒服？', valueType: 'text' },
      { code: 'ear_sound', labelZh: '如有耳鸣，声音像什么？', valueType: 'text' },
      { code: 'ear_fluctuation', labelZh: '听力有无波动？', valueType: 'text' },
      { code: 'ear_exposure', labelZh: '近期接触过很响的噪声吗？', valueType: 'text' },
      { code: 'ear_sleep', labelZh: '休息后耳部不适会缓解吗？', valueType: 'text' },
      { code: 'ear_companions', labelZh: '有没有伴随耳闷？', valueType: 'text' },
    ],
  },
]

export function matchPrevisitQuestionProfiles(ageBand: PrevisitAgeBand, complaint: string) {
  const text = stripPrevisitNegations(complaint)
  return profiles
    .filter(profile => profile.ageBands.includes(ageBand) && profile.terms.some(term => text.includes(term)))
    .map(({ packId, titleZh, requiredQuestions }) => ({ packId, titleZh, requiredQuestions, matchSource: 'chief-complaint' as const }))
}
