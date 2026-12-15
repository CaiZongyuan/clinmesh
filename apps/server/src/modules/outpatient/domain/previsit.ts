import {
  previsitClinicalDraftSchema,
  previsitFollowUpItemSchema,
  type PrevisitAgeBand,
  type PrevisitClinicalDraft,
  type PrevisitContent,
  type PrevisitFollowUpItem,
  type PrevisitIntakeContext,
  type PrevisitPatientSex,
  type PrevisitRespondent,
} from '@clinmesh/contracts/patient-channel'

export const PREVISIT_SELF_REPORTED_PREFIX = '患者诊前自述：'

export class PrevisitConflictError extends Error {
  readonly code = 'PREVISIT_CONFLICT' as const
  readonly status = 409 as const

  constructor(message = '预问诊内容已更新，请刷新后重试') {
    super(message)
    this.name = 'PrevisitConflictError'
  }
}

export const FORBIDDEN_SCOPE_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'workspaceId',
  'epoch',
  'scenarioRunId',
  'patientId',
  'registrationId',
  'caseId',
  'sessionId',
  'scopeId',
  'scopeKind',
  'visitId',
  'departmentId',
])

export function containsForbiddenScopeOverride(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(entry => containsForbiddenScopeOverride(entry))
  }
  if (typeof value !== 'object' || value === null) {
    return false
  }
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_SCOPE_OVERRIDE_KEYS.has(key)) return true
    if (containsForbiddenScopeOverride(entry)) return true
  }
  return false
}

const RED_FLAG_KEYWORDS: ReadonlyArray<readonly [keyword: string, label: string]> = [
  ['胸痛', '胸痛'],
  ['胸闷', '胸闷'],
  ['呼吸困难', '呼吸困难'],
  ['喘憋', '呼吸困难'],
  ['晕厥', '晕厥'],
  ['昏迷', '意识障碍'],
  ['意识障碍', '意识障碍'],
  ['意识模糊', '意识障碍'],
  ['呕血', '呕血'],
  ['黑便', '黑便'],
  ['咯血', '咯血'],
  ['抽搐', '抽搐'],
  ['大出血', '大出血'],
  ['吞咽困难', '吞咽困难'],
]

const CLAUSE_SPLIT_PATTERN = /[，。！？；,.!?;:\n\r]+/u
const NEGATION_AND_RESET_CUE_PATTERN = /(不伴(?:有)?|无明显|未出现|未见|未诉|没有|并无|并非|否认|未|无|没|非|\bno\b|\bwithout\b|\bdenies\b|\bdeny\b)|(但是|但|不过|却|伴有|合并|出现|仍有|伴|有|\bbut\b|\bwith\b)/giu

function isNegatedClausePrefix(prefix: string): boolean {
  let negated = false
  for (const match of prefix.matchAll(NEGATION_AND_RESET_CUE_PATTERN)) {
    if (match[1] !== undefined) {
      negated = true
    } else if (match[2] !== undefined) {
      negated = false
    }
  }
  return negated
}

function hasAffirmedKeyword(clauses: readonly string[], keyword: string): boolean {
  for (const clause of clauses) {
    let searchFrom = 0
    while (searchFrom < clause.length) {
      const index = clause.indexOf(keyword, searchFrom)
      if (index === -1) break
      const prefix = clause.slice(0, index)
      if (!isNegatedClausePrefix(prefix)) {
        return true
      }
      searchFrom = index + keyword.length
    }
  }
  return false
}

export function screenPlaceholderRedFlags(content: PrevisitContent): string[] {
  const combined = `${content.chiefComplaint}\n${content.supplementalNotes ?? ''}`
  const clauses = combined
    .split(CLAUSE_SPLIT_PATTERN)
    .map(clause => clause.trim())
    .filter(clause => clause.length > 0)
  const found = new Set<string>()
  for (const [keyword, label] of RED_FLAG_KEYWORDS) {
    if (hasAffirmedKeyword(clauses, keyword)) {
      found.add(label)
    }
  }
  return [...found]
}

export function classifyPrevisitAgeBand(
  birthDate: string | undefined,
  referenceDate: string,
): PrevisitAgeBand {
  if (birthDate === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return 'unknown'
  const birthYear = Number(birthDate.slice(0, 4))
  const birthMonth = Number(birthDate.slice(5, 7))
  const birthDay = Number(birthDate.slice(8, 10))
  const refYear = Number(referenceDate.slice(0, 4))
  const refMonth = Number(referenceDate.slice(5, 7))
  const refDay = Number(referenceDate.slice(8, 10))
  if (Number.isNaN(birthYear) || Number.isNaN(refYear)) return 'unknown'
  let age = refYear - birthYear
  if (refMonth < birthMonth || (refMonth === birthMonth && refDay < birthDay)) {
    age -= 1
  }
  if (age < 0 || age > 130) return 'unknown'
  if (age < 14) return 'child'
  if (age < 18) return 'adolescent'
  if (age < 65) return 'adult'
  return 'older-adult'
}

export function normalizePrevisitSex(gender: unknown): PrevisitPatientSex {
  if (gender === 'male' || gender === 'female' || gender === 'other') return gender
  return 'unknown'
}

export interface BuiltPrevisitArtifacts {
  readonly summary: string
  readonly openingPrompt: string
  readonly redFlags: readonly string[]
  readonly pendingFollowUps: readonly PrevisitFollowUpItem[]
  readonly clinicalDraft: PrevisitClinicalDraft
}

export function buildPrevisitArtifacts(
  respondent: PrevisitRespondent,
  content: PrevisitContent,
  context: PrevisitIntakeContext,
): BuiltPrevisitArtifacts {
  const rolePrefix = respondent === 'family' ? '家属代填' : '本人填写'
  const subjectPronoun = respondent === 'family' ? '患者' : '您'
  const chiefComplaint = content.chiefComplaint.trim()
  const notes = content.supplementalNotes?.trim() ?? ''
  const submittedEarly = content.submittedEarly === true
  const redFlags = screenPlaceholderRedFlags(content)

  const summary = chiefComplaint.length === 0
    ? `${rolePrefix} · 患者选择进诊室当面说明${notes.length > 0 ? `；补充：${notes}` : ''}`
    : notes.length > 0
      ? `${rolePrefix} · 主诉：${chiefComplaint}；补充：${notes}`
      : `${rolePrefix} · 主诉：${chiefComplaint}${submittedEarly ? '（患者已提前提交，余项待当面补充）' : ''}`

  const openingPrompt = chiefComplaint.length === 0
    ? `我看到${respondent === 'family' ? '家属' : '您'}选择了进诊室当面说明，请问${subjectPronoun}今天最不舒服的是哪里？`
    : notes.length > 0
      ? `我看候诊时已经填了「${chiefComplaint}」，也补充了相关情况，今天主要是这些不适吗？我们重点再核实一下细节。`
      : `我看候诊时填了「${chiefComplaint}」，今天主要是这个情况吗？我们再具体了解下起病时间和伴随症状。`

  const pendingFollowUps: PrevisitFollowUpItem[] = []
  if (chiefComplaint.length === 0) {
    pendingFollowUps.push(previsitFollowUpItemSchema.parse({
      id: 'chief-complaint',
      question: '本次就诊最主要的不适与部位',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    }))
  }
  if (notes.length === 0) {
    pendingFollowUps.push(previsitFollowUpItemSchema.parse({
      id: 'hpi-details',
      question: '起病时间、发作规律、诱因／缓解因素及伴随症状',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    }))
  }
  pendingFollowUps.push(previsitFollowUpItemSchema.parse({
    id: 'allergy-history-meds',
    question: '药物过敏史、既往慢病史及来院前自行用药情况',
    reason: submittedEarly ? 'submitted-early' : 'not-asked',
  }))
  if (context.sex === 'female' && (context.ageBand === 'adult' || context.ageBand === 'adolescent')) {
    pendingFollowUps.push(previsitFollowUpItemSchema.parse({
      id: 'menstrual-obstetric',
      question: '月经史与婚育／孕产史（视本次主诉与专科需要核实）',
      reason: 'not-asked',
    }))
  }

  // Strictly 7-field whitelist, tagged as patient self-reported, ZERO fabricated negatives.
  const draftRecord: PrevisitClinicalDraft = {}
  if (chiefComplaint.length > 0) {
    draftRecord.chiefComplaint = `${PREVISIT_SELF_REPORTED_PREFIX}${chiefComplaint}`.slice(0, 500)
  }
  if (notes.length > 0) {
    const hpiBody = chiefComplaint.length > 0
      ? `${PREVISIT_SELF_REPORTED_PREFIX}${chiefComplaint}；${notes}`
      : `${PREVISIT_SELF_REPORTED_PREFIX}${notes}`
    draftRecord.historyOfPresentIllness = hpiBody.slice(0, 2000)
  }

  return {
    summary,
    openingPrompt,
    redFlags,
    pendingFollowUps,
    clinicalDraft: previsitClinicalDraftSchema.parse(draftRecord),
  }
}
