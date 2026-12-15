import {
  type PrevisitAgeBand,
  type PrevisitClinicalDraft,
  type PrevisitContent,
  type PrevisitFollowUpItem,
  type PrevisitIntakeContext,
  type PrevisitPatientSex,
  type PrevisitPlaceholderContent,
  type PrevisitRespondent,
  type PrevisitVisualContent,
} from '@clinmesh/contracts/patient-channel'
import {
  findPrevisitComplaintOption,
  findPrevisitFollowUpGroup,
  findPrevisitFollowUpOption,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitDepartmentBlueprint,
  resolvePrevisitFollowUpGroups,
  resolvePrevisitFollowUpLabels,
  resolvePrevisitQualityLabels,
  screenPrevisitFreeTextRedFlags,
} from '@clinmesh/contracts/previsit-visual-catalog'

export const PREVISIT_SELF_REPORTED_PREFIX = '患者诊前自述：'

export class PrevisitConflictError extends Error {
  readonly code = 'PREVISIT_CONFLICT' as const
  readonly status = 409 as const

  constructor(message = '预问诊内容已更新，请刷新后重试') {
    super(message)
    this.name = 'PrevisitConflictError'
  }
}

export class PrevisitAttachmentError extends Error {
  readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'PAYLOAD_TOO_LARGE'
  readonly status: 400 | 404 | 413

  constructor(
    code: 'INVALID_INPUT' | 'NOT_FOUND' | 'PAYLOAD_TOO_LARGE',
    message: string,
  ) {
    super(message)
    this.name = 'PrevisitAttachmentError'
    this.code = code
    this.status = code === 'NOT_FOUND' ? 404 : code === 'PAYLOAD_TOO_LARGE' ? 413 : 400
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

export function screenVisualRedFlags(content: PrevisitVisualContent): string[] {
  const found = new Set<string>()
  for (const id of content.selectedComplaints) {
    const option = findPrevisitComplaintOption(id)
    if (option?.redFlag === true) {
      found.add(option.redFlagLabel ?? option.title)
    }
  }
  for (const id of [...content.selectedFollowUps, ...content.revisitRedFlags]) {
    const option = findPrevisitFollowUpOption(id)
    if (option?.redFlag === true) {
      found.add(option.redFlagLabel ?? option.title)
    }
  }
  for (const dynamicAnswer of content.dynamicFollowUpAnswers) {
    if (dynamicAnswer.redFlag === true) {
      found.add(dynamicAnswer.label)
    }
    for (const keywordLabel of screenPrevisitFreeTextRedFlags(dynamicAnswer.label)) {
      found.add(keywordLabel)
    }
  }
  for (const finding of content.agentFindings ?? []) {
    if (finding.redFlag === true) {
      found.add(`${finding.label}：${finding.value}`.slice(0, 80))
    }
    for (const keywordLabel of screenPrevisitFreeTextRedFlags(`${finding.label} ${finding.value}`)) {
      found.add(keywordLabel)
    }
  }
  if (content.severityScore !== undefined && content.severityScore >= 9) {
    found.add('极剧烈疼痛（≥9/10分）')
  }
  if (content.freeNote !== undefined && content.freeNote.trim().length > 0) {
    for (const label of screenPrevisitFreeTextRedFlags(content.freeNote)) {
      found.add(label)
    }
  }
  return [...found]
}

export function screenPlaceholderRedFlags(content: PrevisitContent): string[] {
  if (content.kind === 'visual-v1') {
    return screenVisualRedFlags(content)
  }
  return screenPrevisitFreeTextRedFlags(`${content.chiefComplaint}\n${content.supplementalNotes ?? ''}`)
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

function buildPlaceholderPrevisitArtifacts(
  respondent: PrevisitRespondent,
  content: PrevisitPlaceholderContent,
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
    pendingFollowUps.push({
      id: 'chief-complaint',
      question: '本次就诊最主要的不适与部位',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  if (notes.length === 0) {
    pendingFollowUps.push({
      id: 'hpi-details',
      question: '起病时间、发作规律、诱因／缓解因素及伴随症状',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  pendingFollowUps.push({
    id: 'allergy-history-meds',
    question: '药物过敏史、既往慢病史及来院前自行用药情况',
    reason: submittedEarly ? 'submitted-early' : 'not-asked',
  })
  if (context.sex === 'female' && (context.ageBand === 'adult' || context.ageBand === 'adolescent')) {
    pendingFollowUps.push({
      id: 'menstrual-obstetric',
      question: '月经史与婚育／孕产史（视本次主诉与专科需要核实）',
      reason: 'not-asked',
    })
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
    clinicalDraft: draftRecord,
  }
}

function buildVisualPrevisitArtifacts(
  respondent: PrevisitRespondent,
  content: PrevisitVisualContent,
  context: PrevisitIntakeContext,
): BuiltPrevisitArtifacts {
  const rolePrefix = respondent === 'family' ? '家属代填' : '本人填写'
  const subjectPronoun = respondent === 'family' ? '患者' : '您'
  const submittedEarly = content.submittedEarly === true
  const redFlags = screenVisualRedFlags(content)
  const freeNote = content.freeNote?.trim() ?? ''

  const hasRevisitInput = (
    context.visitKind === 'revisit'
    && content.selectedComplaints.length === 0
    && content.selectedBodyParts.length === 0
  )

  if (hasRevisitInput) {
    const revisitRedFlagLabels = resolvePrevisitFollowUpLabels(content.revisitRedFlags)
    const summaryParts: string[] = [`${rolePrefix} · ${context.departmentNameZh}（复诊极速）`]
    if (content.revisitChange) summaryParts.push(`近期变化：${content.revisitChange}`)
    if (content.revisitAdherence) summaryParts.push(`服药情况：${content.revisitAdherence}`)
    if (content.revisitNeeds.length > 0) summaryParts.push(`本次诉求：${content.revisitNeeds.join('、')}`)
    if (revisitRedFlagLabels.length > 0) summaryParts.push(`新发警示：${revisitRedFlagLabels.join('、')}`)
    if (freeNote.length > 0) summaryParts.push(`补充：${freeNote}`)

    const mainCue = content.revisitChange ?? content.revisitNeeds.join('、')
    const openingPrompt = mainCue.length > 0
      ? `我看${respondent === 'family' ? '家属' : '您'}复诊前填了「${mainCue}」${content.revisitAdherence ? `，平时${content.revisitAdherence}` : ''}，今天主要想重点核对哪一块？`
      : `我看到${respondent === 'family' ? '家属' : '您'}选择了进诊室当面沟通复诊情况，请问${subjectPronoun}近期症状和服药都还稳定吗？`

    const pendingFollowUps: PrevisitFollowUpItem[] = []
    if (redFlags.length > 0) {
      pendingFollowUps.push({
        id: 'red-flag-verify',
        question: `高危红旗优先核实：${redFlags.join('、')}`,
        reason: 'not-asked',
      })
    }
    if (!content.revisitChange) {
      pendingFollowUps.push({
        id: 'revisit-change',
        question: '近期症状控制与血压／血糖等居家监测变化',
        reason: submittedEarly ? 'submitted-early' : 'not-asked',
      })
    }
    if (!content.revisitAdherence) {
      pendingFollowUps.push({
        id: 'revisit-adherence',
        question: '当前用药规律性与有无不良反应',
        reason: submittedEarly ? 'submitted-early' : 'not-asked',
      })
    }

    const draftRecord: PrevisitClinicalDraft = {}
    if (content.revisitNeeds.length > 0 || content.revisitChange) {
      const cc = content.revisitNeeds.length > 0
        ? `慢病复诊（${content.revisitNeeds.join('、')}）`
        : `慢病复诊（${content.revisitChange}）`
      draftRecord.chiefComplaint = `${PREVISIT_SELF_REPORTED_PREFIX}${cc}`.slice(0, 500)
    }
    const hpiClauses: string[] = []
    if (content.revisitChange) hpiClauses.push(`近期症状变化：${content.revisitChange}`)
    if (content.revisitAdherence) hpiClauses.push(`用药依从性：${content.revisitAdherence}`)
    if (content.revisitNeeds.length > 0) hpiClauses.push(`复诊诉求：${content.revisitNeeds.join('、')}`)
    if (revisitRedFlagLabels.length > 0) hpiClauses.push(`新发警示：${revisitRedFlagLabels.join('、')}`)
    if (freeNote.length > 0) hpiClauses.push(`补充说明：${freeNote}`)
    if (hpiClauses.length > 0) {
      draftRecord.historyOfPresentIllness = `${PREVISIT_SELF_REPORTED_PREFIX}${hpiClauses.join('；')}`.slice(0, 2000)
    }

    return {
      summary: summaryParts.join(' · '),
      openingPrompt,
      redFlags,
      pendingFollowUps,
      clinicalDraft: draftRecord,
    }
  }

  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  const complaintLabels = resolvePrevisitComplaintLabels(content.selectedComplaints, blueprint)
  const partLabels = resolvePrevisitBodyPartLabels(content.selectedBodyParts)
  const qualityUnsure = content.selectedQualities.includes('unsure')
  const qualityLabels = resolvePrevisitQualityLabels(
    content.selectedQualities.filter(item => item !== 'unsure'),
    blueprint,
  )
  const familyHistoryIds = content.selectedFollowUps.filter(
    id => findPrevisitFollowUpOption(id)?.familyHistory === true,
  )
  const hpiFollowUpIds = content.selectedFollowUps.filter(
    id => findPrevisitFollowUpOption(id)?.familyHistory !== true,
  )
  const dynamicHpiLabels = content.dynamicFollowUpAnswers
    .filter(item => item.familyHistory !== true)
    .map(item => item.label)
  const dynamicFamilyLabels = content.dynamicFollowUpAnswers
    .filter(item => item.familyHistory === true)
    .map(item => item.label)
  const hpiFollowUpLabels = [...new Set([...resolvePrevisitFollowUpLabels(hpiFollowUpIds), ...dynamicHpiLabels])]
  const familyHistoryLabels = [...new Set([...resolvePrevisitFollowUpLabels(familyHistoryIds), ...dynamicFamilyLabels])]
  const deniedSummaries = [
    ...new Set([
      ...content.deniedFollowUpGroups
        .map(groupId => findPrevisitFollowUpGroup(groupId)?.deniedSummary)
        .filter((entry): entry is string => entry !== undefined && entry.length > 0),
      ...content.dynamicDeniedSummaries,
    ]),
  ]

  const headlineParts = [
    partLabels.join('、'),
    complaintLabels.join('、'),
  ].filter(item => item.length > 0)
  const headline = headlineParts.join(' ')
  const chiefComplaintText = headline.length > 0
    ? `${headline}${content.duration ? `（${content.duration}）` : ''}`
    : freeNote.length > 0
      ? freeNote.slice(0, 120)
      : ''

  const agentFindingClauses = (content.agentFindings ?? []).map(item => `${item.label}：${item.value}`)

  const summarySegments: string[] = [`${rolePrefix} · ${context.departmentNameZh}`]
  if (chiefComplaintText.length > 0) {
    summarySegments.push(`主诉线索：${chiefComplaintText}`)
  } else if (agentFindingClauses.length > 0) {
    summarySegments.push(`诊前线索：${agentFindingClauses[0]}`)
  } else {
    summarySegments.push('患者选择进诊室当面说明')
  }
  if (content.severityScore !== undefined) summarySegments.push(`自评程度 ${content.severityScore}/10 分`)
  if (qualityLabels.length > 0) summarySegments.push(`性质：${qualityLabels.join('、')}`)
  if (content.timing) summarySegments.push(`规律：${content.timing}`)
  if (agentFindingClauses.length > 0) summarySegments.push(`专项记录：${agentFindingClauses.join('；')}`)
  if ((content.matchedDiseasePacks ?? []).length > 0) {
    summarySegments.push(`协同专病包：${(content.matchedDiseasePacks ?? []).map(p => p.titleZh).join('、')}`)
  }
  if (hpiFollowUpLabels.length > 0) summarySegments.push(`伴随/诱因：${hpiFollowUpLabels.join('、')}`)
  if (deniedSummaries.length > 0) summarySegments.push(`明确否认：${deniedSummaries.join('、')}`)
  if (content.menstrualNote) summarySegments.push(`月经史：${content.menstrualNote}`)
  if (content.obstetricNote) summarySegments.push(`孕产史：${content.obstetricNote}`)
  if (freeNote.length > 0 && chiefComplaintText !== freeNote.slice(0, 120)) {
    summarySegments.push(`补充：${freeNote}`)
  }
  if (submittedEarly) {
    summarySegments.push('（患者提前提交，余项待当面补问）')
  }

  const openingPrompt = chiefComplaintText.length === 0
    ? `我看到${respondent === 'family' ? '家属' : '您'}选择了进诊室当面说明，请问${subjectPronoun}今天最不舒服的是哪里？`
    : redFlags.length > 0
      ? `我看候诊时填了「${chiefComplaintText}」，还提到「${redFlags[0]}」，我们先重点核实一下这些症状，现在还难受吗？`
      : `我看候诊时填了「${chiefComplaintText}」${content.timing ? `、${content.timing}` : ''}，今天主要是这个情况吗？`

  const followUpGroups = resolvePrevisitFollowUpGroups(
    blueprint,
    content.selectedComplaints,
    content.selectedBodyParts,
  )
  const selectedFollowUpSet = new Set(content.selectedFollowUps)
  const deniedGroupSet = new Set(content.deniedFollowUpGroups)
  const ruleRedFlagOptionIds = followUpGroups.flatMap(group => (
    group.options.filter(opt => opt.redFlag === true).map(opt => opt.id)
  ))
  const redFlagScreeningAddressed = ruleRedFlagOptionIds.length === 0
    || ruleRedFlagOptionIds.some(id => selectedFollowUpSet.has(id))
    || deniedGroupSet.has('rule_redflag_guard')
    || followUpGroups
      .filter(group => group.options.some(opt => opt.redFlag === true))
      .every(group => deniedGroupSet.has(group.id) || group.options.some(opt => selectedFollowUpSet.has(opt.id)))
  const hasAnyDynamicResponse = content.dynamicFollowUpAnswers.length > 0
    || content.dynamicDeniedSummaries.length > 0
    || (content.agentFindings ?? []).length > 0
  const hasLocalizedSymptomHint = /(?:痛|疼|发紧|压迫|闷|皮疹|肿|麻)/u.test(
    `${complaintLabels.join(' ')} ${freeNote}`,
  )
  const unansweredFollowUpGroup = !redFlagScreeningAddressed || (
    !hasAnyDynamicResponse
    && followUpGroups.some(group => (
      !deniedGroupSet.has(group.id)
      && !group.options.some(opt => selectedFollowUpSet.has(opt.id))
    ))
  )

  const pendingFollowUps: PrevisitFollowUpItem[] = []
  if (redFlags.length > 0) {
    pendingFollowUps.push({
      id: 'red-flag-verify',
      question: `高危红旗优先核实：${redFlags.join('、')}`,
      reason: 'not-asked',
    })
  }
  if (complaintLabels.length === 0 && freeNote.length === 0 && agentFindingClauses.length === 0) {
    pendingFollowUps.push({
      id: 'chief-complaint',
      question: '本次就诊最主要的不适与起因',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  if (content.bodyPartUnsure === true) {
    pendingFollowUps.push({
      id: 'body-part',
      question: '具体不适部位需当面查体确认（患者自报位置不固定）',
      reason: 'uncertain',
    })
  } else if (partLabels.length === 0 && (hasLocalizedSymptomHint || agentFindingClauses.length === 0)) {
    pendingFollowUps.push({
      id: 'body-part',
      question: '具体不适部位与放射范围',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  if (qualityUnsure || !content.duration) {
    pendingFollowUps.push({
      id: 'course-quality',
      question: '起病时长、发作规律与不适性质核实',
      reason: qualityUnsure ? 'uncertain' : (submittedEarly ? 'submitted-early' : 'not-asked'),
    })
  }
  if (unansweredFollowUpGroup) {
    pendingFollowUps.push({
      id: 'diff-followups',
      question: '关键鉴别诱因与高危伴随症状核实',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  if (content.allergyStatus === 'unanswered') {
    pendingFollowUps.push({
      id: 'allergy-history',
      question: '药物过敏史确认（未完成作答，严禁默认无过敏）',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  if (content.chronicStatus === 'unanswered' || !content.preVisitMedication) {
    pendingFollowUps.push({
      id: 'chronic-meds',
      question: '既往慢病史及来院前自行服药情况',
      reason: submittedEarly ? 'submitted-early' : 'not-asked',
    })
  }
  if (
    context.sex === 'female'
    && (context.ageBand === 'adult' || context.ageBand === 'adolescent')
    && !content.menstrualNote
    && !content.obstetricNote
  ) {
    pendingFollowUps.push({
      id: 'menstrual-obstetric',
      question: '月经史与婚育／孕产史（视本次主诉与专科需要核实）',
      reason: 'not-asked',
    })
  }

  // Strictly 7-field whitelist, tagged as patient self-reported, ZERO fabricated negatives.
  const draftRecord: PrevisitClinicalDraft = {}
  if (chiefComplaintText.length > 0) {
    draftRecord.chiefComplaint = `${PREVISIT_SELF_REPORTED_PREFIX}${chiefComplaintText}`.slice(0, 500)
  }

  const hpiClauses: string[] = []
  if (partLabels.length > 0) {
    hpiClauses.push(`部位：${partLabels.join('、')}`)
  } else if (content.bodyPartUnsure === true) {
    hpiClauses.push('部位：患者自报位置不固定')
  }
  if (complaintLabels.length > 0) hpiClauses.push(`主要不适：${complaintLabels.join('、')}`)
  if (content.severityScore !== undefined) hpiClauses.push(`自评程度：${content.severityScore}/10 分`)
  if (content.duration) hpiClauses.push(`持续时间：${content.duration}`)
  if (content.timing) hpiClauses.push(`诱发/加重规律：${content.timing}`)
  if (qualityLabels.length > 0) hpiClauses.push(`不适性质：${qualityLabels.join('、')}`)
  if (agentFindingClauses.length > 0) hpiClauses.push(`专项记录：${agentFindingClauses.join('；')}`)
  if (hpiFollowUpLabels.length > 0) hpiClauses.push(`伴随与诱因：${hpiFollowUpLabels.join('、')}`)
  if (deniedSummaries.length > 0) hpiClauses.push(`明确否认：${deniedSummaries.join('、')}`)
  if (freeNote.length > 0) hpiClauses.push(`补充说明：${freeNote}`)
  if (hpiClauses.length > 0) {
    draftRecord.historyOfPresentIllness = `${PREVISIT_SELF_REPORTED_PREFIX}${hpiClauses.join('；')}`.slice(0, 2000)
  }

  const priorClauses: string[] = []
  if (content.chronicStatus === 'reported' && content.selectedChronic.length > 0) {
    priorClauses.push(`既往慢病史：${content.selectedChronic.join('、')}`)
  } else if (content.chronicStatus === 'none') {
    priorClauses.push('否认常见慢性病史')
  }
  if (content.preVisitMedication) {
    priorClauses.push(`来院前用药：${content.preVisitMedication}`)
  }
  if (priorClauses.length > 0) {
    draftRecord.priorMedicalHistory = `${PREVISIT_SELF_REPORTED_PREFIX}${priorClauses.join('；')}`.slice(0, 1000)
  }

  if (content.allergyStatus === 'reported' && content.selectedAllergies.length > 0) {
    draftRecord.allergyHistory = `${PREVISIT_SELF_REPORTED_PREFIX}对${content.selectedAllergies.join('、')}过敏`.slice(0, 1000)
  } else if (content.allergyStatus === 'none-known') {
    draftRecord.allergyHistory = `${PREVISIT_SELF_REPORTED_PREFIX}无已知药物过敏`
  }

  if (familyHistoryLabels.length > 0) {
    draftRecord.familyHistory = `${PREVISIT_SELF_REPORTED_PREFIX}${familyHistoryLabels.join('；')}`.slice(0, 1000)
  }
  if (content.menstrualNote) {
    draftRecord.menstrualHistory = `${PREVISIT_SELF_REPORTED_PREFIX}${content.menstrualNote}`.slice(0, 500)
  }
  if (content.obstetricNote) {
    draftRecord.obstetricHistory = `${PREVISIT_SELF_REPORTED_PREFIX}${content.obstetricNote}`.slice(0, 500)
  }

  return {
    summary: summarySegments.join('；'),
    openingPrompt,
    redFlags,
    pendingFollowUps,
    clinicalDraft: draftRecord,
  }
}

export function buildPrevisitArtifacts(
  respondent: PrevisitRespondent,
  content: PrevisitContent,
  context: PrevisitIntakeContext,
): BuiltPrevisitArtifacts {
  if (content.kind === 'visual-v1') {
    return buildVisualPrevisitArtifacts(respondent, content, context)
  }
  return buildPlaceholderPrevisitArtifacts(respondent, content, context)
}
