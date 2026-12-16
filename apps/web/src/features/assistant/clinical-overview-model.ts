import type {
  ClinicalOverview,
  ClinicalOverviewTone,
} from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { CenterDraftSnapshot } from '../../shell/clinical-suggestions-bridge.ts'
import type { AssistantSpecialtyContextData } from './assistant-specialty-dock.tsx'
import type {
  OutpatientWorkflowStage,
  UnifiedSuggestionRow,
} from './clinical-suggestions-pane.tsx'

export type OverviewCardKey = 'keyInfo' | 'diagnosis' | 'workup' | 'treatment'

export interface LiveClinicalOverviewDiagnosisEntry {
  readonly name: string
  readonly code?: string | undefined
  readonly badge: string
  readonly tone: ClinicalOverviewTone
  readonly rationale: string
  readonly missingEvidence?: string | undefined
}

export interface LiveClinicalOverviewPlanEntry {
  readonly name: string
  readonly status: string
  readonly tone: ClinicalOverviewTone
  readonly description: string
}

export interface LiveClinicalOverviewModel {
  readonly liveMeta: string
  readonly defaultOpen: Readonly<Record<OverviewCardKey, boolean>>
  readonly keyInfo: {
    readonly collapsedHint: string
    readonly summary: string
    readonly missingInfo: string | null
  }
  readonly diagnosis: {
    readonly collapsedHint: string
    readonly intro: string
    readonly items: readonly LiveClinicalOverviewDiagnosisEntry[]
  }
  readonly workup: {
    readonly collapsedHint: string
    readonly goal: string
    readonly strategy: string
    readonly items: readonly LiveClinicalOverviewPlanEntry[]
  }
  readonly treatment: {
    readonly collapsedHint: string
    readonly goal: string
    readonly strategy: string
    readonly items: readonly LiveClinicalOverviewPlanEntry[]
  }
}

export interface DeriveLiveClinicalOverviewInput {
  readonly caseDetail: DoctorCaseDetail | undefined
  readonly centerDraft: CenterDraftSnapshot | undefined
  readonly stage: OutpatientWorkflowStage
  readonly rows: readonly UnifiedSuggestionRow[]
  readonly specialtyContext: AssistantSpecialtyContextData
  readonly aiOverview: ClinicalOverview | null | undefined
  readonly returnedSummaries: readonly string[]
  readonly zh: boolean
}

const SEVERE_DIAGNOSIS_PREFIXES = ['I20', 'I21', 'I22', 'I26', 'I50', 'I60', 'I61', 'I63', 'J96', 'R57', 'A41'] as const

function normalizeKey(text: string): string {
  return text
    .trim()
    .toLocaleLowerCase()
    .replace(/[\s·\-—_:：,，.。/（）()「」【】]+/g, '')
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim().replace(/\s+/g, ' ')
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function computeAgeYears(birthDate: string | undefined): number | null {
  if (!birthDate) return null
  const parsed = Date.parse(birthDate)
  if (!Number.isFinite(parsed)) return null
  const birth = new Date(parsed)
  const now = new Date()
  let age = now.getUTCFullYear() - birth.getUTCFullYear()
  const monthDiff = now.getUTCMonth() - birth.getUTCMonth()
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < birth.getUTCDate())) {
    age -= 1
  }
  return age >= 0 && age <= 130 ? age : null
}

function formatGenderZh(gender: string | undefined, zh: boolean): string {
  if (gender === 'male') return zh ? '男性' : 'Male'
  if (gender === 'female') return zh ? '女性' : 'Female'
  return ''
}

function formatVitalsSnippet(caseDetail: DoctorCaseDetail, zh: boolean): string | null {
  const vitals = caseDetail.presentation?.vitalSigns
  if (vitals === undefined) return null
  const parts: string[] = []
  if (vitals.bloodPressure !== undefined) {
    parts.push(`BP ${vitals.bloodPressure.systolicMmHg}/${vitals.bloodPressure.diastolicMmHg} mmHg`)
  }
  parts.push(zh ? `P ${vitals.pulseBpm} 次/分` : `HR ${vitals.pulseBpm} bpm`)
  parts.push(`SpO₂ ${vitals.oxygenSaturationPct}%`)
  if (vitals.temperatureC >= 37.3 || vitals.temperatureC <= 35.5) {
    parts.push(`T ${vitals.temperatureC}℃`)
  }
  return parts.join('，')
}

function isSevereCase(caseDetail: DoctorCaseDetail | undefined): boolean {
  if (caseDetail === undefined) return false
  const acuity = caseDetail.triage?.acuityCode
  if (acuity === 'level-1' || acuity === 'level-2') return true
  const entries = caseDetail.diagnosis?.confirmation?.entries ?? []
  if (entries.some(e => e.verificationStatus !== 'refuted' && SEVERE_DIAGNOSIS_PREFIXES.some(p => e.code.toUpperCase().startsWith(p)))) {
    return true
  }
  return (caseDetail.laboratoryRequests?.requests ?? []).some(
    req => req.status !== 'cancelled' && req.report !== undefined && /危急值|心肌梗死|急性冠脉|肺栓塞|休克/.test(req.report.conclusion),
  )
}

function readLatestEmrField(
  caseDetail: DoctorCaseDetail | undefined,
  centerDraft: CenterDraftSnapshot | undefined,
  field: string,
): string {
  const fromCenter = centerDraft?.emrFields?.[field as keyof NonNullable<CenterDraftSnapshot['emrFields']>]
  if (typeof fromCenter === 'string' && fromCenter.trim().length > 0) return fromCenter.trim()
  const fromDraft = (caseDetail?.clinicalDocument?.draft as Record<string, unknown> | undefined)?.[field]
  if (typeof fromDraft === 'string' && fromDraft.trim().length > 0) return fromDraft.trim()
  const latestSigned = (caseDetail?.clinicalDocument?.signed ?? [])
    .toSorted((left, right) => right.revisionNumber - left.revisionNumber)[0]
  const fromSigned = (latestSigned?.content as Record<string, unknown> | undefined)?.[field]
  if (typeof fromSigned === 'string' && fromSigned.trim().length > 0) return fromSigned.trim()
  return ''
}

export function getDefaultOverviewOpenForStage(
  stage: OutpatientWorkflowStage,
): Readonly<Record<OverviewCardKey, boolean>> {
  if (stage === 'treatment-or-referral' || stage === 'complete-encounter') {
    return { keyInfo: true, diagnosis: true, workup: false, treatment: true }
  }
  if (stage === 'confirm-diagnosis' || stage === 'revise-emr') {
    return { keyInfo: true, diagnosis: true, workup: true, treatment: true }
  }
  return { keyInfo: true, diagnosis: true, workup: true, treatment: false }
}

/**
 * Dual-track live clinical overview synthesizer:
 * Combines zero-latency deterministic HIS state (`caseDetail`, `centerDraft`, `rows`, `specialtyContext`)
 * with incremental AI semantic synthesis (`aiOverview`) into 4 structured collapsible cards.
 * Never reads hidden Case Truth and never outputs TCM/Western diagnostic labels.
 */
export function deriveLiveClinicalOverview(
  input: DeriveLiveClinicalOverviewInput,
): LiveClinicalOverviewModel {
  const { caseDetail, centerDraft, stage, rows, specialtyContext, aiOverview, returnedSummaries, zh } = input
  const defaultOpen = getDefaultOverviewOpenForStage(stage)
  const severe = isSevereCase(caseDetail)
  const signedDocs = caseDetail?.clinicalDocument?.signed ?? []
  const turnCount = caseDetail?.consultation?.turns.length ?? 0
  const roundCount = Math.ceil(turnCount / 2)
  const hasReturned = returnedSummaries.length > 0
  const safetyBlockerRows = rows.filter(
    r => r.item.safetyBlocker !== undefined && r.reconciled.status === 'pending',
  )

  const liveMeta = (() => {
    if (caseDetail === undefined) {
      return aiOverview?.roundNumber
        ? (zh ? `AI 总览 · 第 ${aiOverview.roundNumber} 轮` : `AI overview · R${aiOverview.roundNumber}`)
        : (zh ? '实时同步' : 'Live')
    }
    if (stage === 'complete-encounter') return zh ? '处置已完成 · 待完诊' : 'Ready to complete'
    if (stage === 'treatment-or-referral') {
      return signedDocs.length >= 2
        ? (zh ? '主诊断确诊 · v2 病历已签' : 'Dx confirmed · v2 signed')
        : (zh ? '主诊断已确诊 · 治疗阶段' : 'Dx confirmed · Treatment')
    }
    if (stage === 'revise-emr') return zh ? `主诊断确诊 · 待签 v2 病历` : 'Confirmed · Revise v2 EMR'
    if (stage === 'confirm-diagnosis') {
      return zh
        ? `${returnedSummaries.length} 份报告已回报${severe ? ' · 高危关注' : ''}`
        : `${returnedSummaries.length} report(s) ready`
    }
    if (stage === 'awaiting-reports') return zh ? '检查已开 · 等待回报' : 'Orders placed · Awaiting reports'
    if (stage === 'order-investigations') return zh ? '初步诊断已录 · 待开检查' : 'Prelim Dx · Order workup'
    if (stage === 'preliminary-diagnosis') return zh ? '首版病历已签 · 待录初诊' : 'v1 signed · Prelim Dx'
    if (roundCount > 0) return zh ? `随问诊实时更新 · 第 ${roundCount} 轮` : `Live sync · Round ${roundCount}`
    return zh ? '等待问诊同步' : 'Awaiting consultation'
  })()

  // ─── 1. Key Info Card ───
  const deterministicKeyInfoSummary = (() => {
    if (caseDetail === undefined) {
      return zh
        ? '已绑定当前病例，开始问诊或生成智能建议后将在此实时提炼患者核心病史、体征与关键进展。'
        : 'Case bound. Key demographics, clinical progression, vitals, and report highlights will appear here live.'
    }
    const parts: string[] = []
    const age = computeAgeYears(caseDetail.patient.birthDate)
    const gender = formatGenderZh(caseDetail.patient.gender, zh)
    const demo = [age !== null ? (zh ? `${age} 岁` : `${age}yo`) : '', gender].filter(Boolean).join(zh ? '' : ' ')
    const chiefComplaint = readLatestEmrField(caseDetail, centerDraft, 'chiefComplaint')
      || caseDetail.presentation?.chiefComplaint?.trim()
      || ''
    if (demo || chiefComplaint) {
      parts.push(
        zh
          ? `${demo}${demo && chiefComplaint ? '，' : ''}${chiefComplaint || '待补充主诉'}`
          : `${demo}${demo && chiefComplaint ? ', ' : ''}${chiefComplaint || 'Chief complaint pending'}`,
      )
    }

    const hpi = readLatestEmrField(caseDetail, centerDraft, 'historyOfPresentIllness')
    if (hpi && hpi !== chiefComplaint) {
      parts.push(truncateText(hpi, 110))
    }

    const vitals = formatVitalsSnippet(caseDetail, zh)
    if (vitals) {
      const acuity = caseDetail.triage?.acuityCode === 'level-1'
        ? (zh ? '一级危重 · ' : 'Acuity L1 · ')
        : caseDetail.triage?.acuityCode === 'level-2'
          ? (zh ? '二级危重 · ' : 'Acuity L2 · ')
          : ''
      parts.push(`${acuity}${vitals}`)
    }

    const allergyText = (caseDetail.allergies ?? [])
      .map(a => a.display || a.code)
      .filter(Boolean)
      .join('、')
    const priorHistory = readLatestEmrField(caseDetail, centerDraft, 'priorMedicalHistory')
    if (allergyText) {
      parts.push(zh ? `过敏史：${allergyText}` : `Allergies: ${allergyText}`)
    } else if (priorHistory && priorHistory !== '系统未记录既往病史。') {
      parts.push(zh ? `既往史：${truncateText(priorHistory, 60)}` : `PMH: ${truncateText(priorHistory, 60)}`)
    }

    if (returnedSummaries.length > 0) {
      parts.push(
        zh
          ? `最新检查回报：${truncateText(returnedSummaries.slice(0, 2).join('；'), 130)}`
          : `Latest reports: ${truncateText(returnedSummaries.slice(0, 2).join('; '), 130)}`,
      )
    }

    if (signedDocs.length >= 2) {
      parts.push(zh ? `已签署第 ${signedDocs.length} 版门诊病历。` : `Signed EMR revision v${signedDocs.length}.`)
    } else if (signedDocs.length === 1) {
      parts.push(zh ? '首版病历（v1）已正式签署。' : 'First EMR (v1) signed.')
    }

    return parts.join(zh ? '；' : '; ')
  })()

  const deterministicMissingInfo = ((): string | null => {
    if (safetyBlockerRows.length > 0) {
      return zh
        ? `安全提醒：当前检出 ${safetyBlockerRows.length} 项安全拦截（未自动入草稿），请在下方草稿明细核查处理。`
        : `Safety alert: ${safetyBlockerRows.length} blocked item(s) held for review below.`
    }
    if (caseDetail === undefined) return null
    if (stage === 'awaiting-consultation') {
      return zh
        ? '尚未记录诊室问诊信息；可先向患者了解起病诱因、症状特征、既往病史及药物过敏史。'
        : 'Consultation not yet recorded; ask about symptom characteristics, PMH, and allergies.'
    }
    if (stage === 'sign-first-emr') {
      const gaps: string[] = []
      if (!readLatestEmrField(caseDetail, centerDraft, 'allergyHistory') && caseDetail.allergies.length === 0) {
        gaps.push(zh ? '药物过敏史' : 'allergy history')
      }
      if (!readLatestEmrField(caseDetail, centerDraft, 'physicalExamination')) {
        gaps.push(zh ? '体格检查' : 'physical exam')
      }
      return gaps.length > 0
        ? (zh ? `当前缺口：尚未核实${gaps.join('、')}；核对首版病历并签署后可进入初步诊断与检查开具。` : `Pending: ${gaps.join(', ')}; sign 1st EMR to proceed.`)
        : (zh ? '首版病历草稿已记录，请核对无误后签署以解锁初步诊断与检查开具。' : '1st EMR draft ready for review and signing.')
    }
    if (stage === 'confirm-diagnosis') {
      return zh
        ? '关键节点：检查报告已回报，请先在中间诊断页核对并确证主诊断，随后系统将自动衔接第二版病历修订与处方评估。'
        : 'Key milestone: reports returned. Confirm primary diagnosis first to trigger 2nd EMR revision & treatment.'
    }
    if (stage === 'revise-emr') {
      return zh
        ? '主诊断已确诊，请结合已回填的检查结果补充评估、处置与随访并提交第二版病历修订签名。'
        : 'Primary Dx confirmed. Complete assessment/disposition/follow-up and sign 2nd EMR revision.'
    }
    if (stage === 'treatment-or-referral' && severe) {
      return zh
        ? '危重病例提示：本例符合高危/急重症指征，在核对处方草稿的同时建议评估是否开具住院证或安排转院。'
        : 'High-acuity case: evaluate inpatient admission referral alongside medication orders.'
    }
    return null
  })()

  const keyInfoSummary = aiOverview?.keyInfo?.summary ?? deterministicKeyInfoSummary
  const keyInfoMissing = safetyBlockerRows.length > 0
    ? deterministicMissingInfo
    : (aiOverview?.keyInfo?.missingInfo ?? deterministicMissingInfo)
  const keyInfoCollapsedHint = truncateText(
    readLatestEmrField(caseDetail, centerDraft, 'chiefComplaint')
    || caseDetail?.presentation?.chiefComplaint
    || keyInfoSummary,
    24,
  )

  // ─── 2. Clinical Diagnosis & Differential Card (NO TCM/Western labels) ───
  const aiDxByCode = new Map<string, NonNullable<ClinicalOverview['diagnosis']>['items'][number]>()
  const aiDxByName = new Map<string, NonNullable<ClinicalOverview['diagnosis']>['items'][number]>()
  for (const aiItem of aiOverview?.diagnosis?.items ?? []) {
    if (aiItem.code) aiDxByCode.set(aiItem.code.trim().toUpperCase(), aiItem)
    aiDxByName.set(normalizeKey(aiItem.name), aiItem)
  }

  const diagnosisEntries: LiveClinicalOverviewDiagnosisEntry[] = []
  const seenDxKeys = new Set<string>()
  const seenDxCodes = new Set<string>()

  const pushDxEntry = (entry: LiveClinicalOverviewDiagnosisEntry, dedupeKey: string) => {
    const codeKey = entry.code?.trim().toUpperCase()
    if (seenDxKeys.has(dedupeKey) || (codeKey !== undefined && codeKey.length > 0 && seenDxCodes.has(codeKey))) return
    seenDxKeys.add(dedupeKey)
    if (codeKey !== undefined && codeKey.length > 0) seenDxCodes.add(codeKey)
    diagnosisEntries.push(entry)
  }

  const liveDraftDxEntries = centerDraft?.diagnosisEntries ?? caseDetail?.diagnosis?.draft?.entries
  const stagedConfirmedPrimary = liveDraftDxEntries?.find(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )

  const pushDiagnosisSuggestionRow = (row: UnifiedSuggestionRow) => {
    if (row.item.domain !== 'diagnosis') return
    if (row.reconciled.status === 'dismissed' || row.reconciled.status === 'committed') return
    const dx = row.item
    const nameKey = normalizeKey(dx.display)
    const aiMatch = (dx.code ? aiDxByCode.get(dx.code.trim().toUpperCase()) : undefined) ?? aiDxByName.get(nameKey)
    const isUpgradeToConfirmed = dx.role === 'primary' && dx.verificationStatus === 'confirmed'
    const isSevereDx = dx.code !== undefined && SEVERE_DIAGNOSIS_PREFIXES.some(p => dx.code!.toUpperCase().startsWith(p))
    const isReverted = row.reconciled.status === 'reverted'
    const isStaged = row.reconciled.status === 'accepted' || row.reconciled.status === 'modified'
    const badge = isReverted
      ? (zh ? '已撤回' : 'Reverted')
      : isUpgradeToConfirmed
        ? (isStaged ? (zh ? '主诊断 · 建议确诊（已入草稿）' : 'Primary · Confirm (Draft)') : (zh ? '主诊断 · 建议确诊' : 'Primary · Confirm'))
        : dx.role === 'primary'
          ? (zh ? '主诊断 · 已入草稿' : 'Primary · Draft')
          : (zh ? '次诊断 · 已入草稿' : 'Secondary · Draft')
    const tone: ClinicalOverviewTone = isReverted
      ? 'plain'
      : isUpgradeToConfirmed && isSevereDx
        ? 'danger'
        : isStaged
          ? 'success'
          : 'info'
    pushDxEntry({
      name: dx.display,
      ...(dx.code ? { code: dx.code } : {}),
      badge,
      tone,
      rationale: aiMatch?.rationale ?? dx.rationale ?? dx.note ?? (zh ? '已写入诊断草稿，待医生核对确认。' : 'Staged in diagnosis draft for clinician review.'),
      ...(aiMatch?.missingEvidence ? { missingEvidence: aiMatch.missingEvidence } : {}),
    }, nameKey)
  }

  // 2a-pre. If a post-report confirmed primary diagnosis is actively replacing an earlier
  // preliminary primary in the revision draft, surface the new confirmed primary first.
  type ConfirmedDiagnosisEntry = NonNullable<
    NonNullable<DoctorCaseDetail['diagnosis']>['confirmation']
  >['entries'][number]
  const supersededPrelimEntries: ConfirmedDiagnosisEntry[] = []
  if (stagedConfirmedPrimary !== undefined) {
    for (const row of rows) {
      if (
        row.item.domain === 'diagnosis'
        && row.item.catalogItemId === stagedConfirmedPrimary.catalogItemId
        && row.item.role === 'primary'
        && row.item.verificationStatus === 'confirmed'
      ) {
        pushDiagnosisSuggestionRow(row)
      }
    }
  }

  // 2a. Confirmed/recorded HIS diagnoses first (authoritative)
  for (const entry of caseDetail?.diagnosis?.confirmation?.entries ?? []) {
    const isSupersededPreliminaryPrimary =
      entry.role === 'primary'
      && entry.verificationStatus !== 'confirmed'
      && stagedConfirmedPrimary !== undefined
      && stagedConfirmedPrimary.catalogItemId !== entry.catalogItemId
      && liveDraftDxEntries !== undefined
      && !liveDraftDxEntries.some(draftItem => draftItem.catalogItemId === entry.catalogItemId)
    if (isSupersededPreliminaryPrimary) {
      supersededPrelimEntries.push(entry)
      continue
    }
    const codeKey = entry.code.trim().toUpperCase()
    const nameKey = normalizeKey(entry.display)
    const aiMatch = aiDxByCode.get(codeKey) ?? aiDxByName.get(nameKey)
    const isPrimary = entry.role === 'primary'
    const isConfirmed = entry.verificationStatus === 'confirmed'
    const isRefuted = entry.verificationStatus === 'refuted'
    const badge = isRefuted
      ? (zh ? '已排除' : 'Refuted')
      : isPrimary
        ? (isConfirmed ? (zh ? '主诊断 · 已确诊 ✓' : 'Primary · Confirmed ✓') : (zh ? '主诊断 · 初步' : 'Primary · Prelim'))
        : (isConfirmed ? (zh ? '次诊断 · 已确诊 ✓' : 'Secondary · Confirmed ✓') : (zh ? '次诊断 · 初步' : 'Secondary · Prelim'))
    const tone: ClinicalOverviewTone = isRefuted
      ? 'plain'
      : isConfirmed
        ? 'success'
        : 'info'
    pushDxEntry({
      name: entry.display,
      code: entry.code,
      badge,
      tone,
      rationale: aiMatch?.rationale
        ?? entry.note
        ?? (isConfirmed
          ? (zh ? '已结合临床病史与客观依据正式确诊。' : 'Formally confirmed based on clinical evidence.')
          : (zh ? '当前作为初步诊断建档，待结合辅助检查回报进一步明确。' : 'Recorded as preliminary diagnosis pending workup.')),
      ...(aiMatch?.missingEvidence && !isConfirmed ? { missingEvidence: aiMatch.missingEvidence } : {}),
    }, nameKey)
  }

  // 2b. Active diagnosis suggestion rows / staged drafts not yet formally confirmed
  for (const row of rows) {
    pushDiagnosisSuggestionRow(row)
  }

  // 2b-post. Keep superseded preliminary primary visible at the bottom with explicit replacement badge until revision is confirmed
  for (const entry of supersededPrelimEntries) {
    const nameKey = normalizeKey(entry.display)
    pushDxEntry({
      name: entry.display,
      code: entry.code,
      badge: zh ? '原初步诊断 · 已由确诊主诊断替代' : 'Prior Prelim · Replaced in Draft',
      tone: 'plain',
      rationale: entry.note ?? (zh ? '已从本次修订草稿移出，确认修订诊断后保留在历史版本记录中。' : 'Removed from current revision draft; preserved in prior version history.'),
    }, nameKey)
  }

  // 2c. AI differential / candidate diagnoses not already listed
  for (const aiItem of aiOverview?.diagnosis?.items ?? []) {
    const nameKey = normalizeKey(aiItem.name)
    pushDxEntry({
      name: aiItem.name,
      ...(aiItem.code ? { code: aiItem.code } : {}),
      badge: aiItem.roleLabel ?? (zh ? '鉴别诊断' : 'Differential'),
      tone: aiItem.tone ?? 'warning',
      rationale: aiItem.rationale,
      ...(aiItem.missingEvidence ? { missingEvidence: aiItem.missingEvidence } : {}),
    }, nameKey)
  }

  // 2d. Fallback to specialty pack / chief-complaint guidance if still empty
  if (diagnosisEntries.length === 0) {
    const activePack = specialtyContext.summary.activePills[0]
    if (activePack !== undefined) {
      diagnosisEntries.push({
        name: zh ? activePack.titleZh : activePack.titleEn,
        badge: activePack.phase === 'active' ? (zh ? '专病路径激活' : 'Pathway active') : (zh ? '候选关注' : 'Candidate'),
        tone: 'warning',
        rationale: zh
          ? '已匹配对应专病诊疗路径，请结合问诊核心症状与客观检查进行针对性鉴别与排雷。'
          : 'Matched specialty clinical pathway; verify against consultation findings and objective workup.',
        missingEvidence: zh ? '尚待完成首版病历签署并完善针对性检查。' : 'Pending 1st EMR signature and targeted workup.',
      })
    }
  }

  const diagnosisIntro = aiOverview?.diagnosis?.summary ?? (() => {
    if (stage === 'confirm-diagnosis') {
      return zh
        ? '检验/检查报告已回报，请结合客观结果判断是否升级并正式确证主诊断。'
        : 'Investigation reports returned; verify and confirm the primary diagnosis.'
    }
    if (stage === 'treatment-or-referral' || stage === 'complete-encounter') {
      return zh
        ? '主诊断与核心合并症均已明确，当前聚焦规范治疗方案与随访/收治决策。'
        : 'Primary diagnosis confirmed; focused on treatment plan and disposition.'
    }
    if (diagnosisEntries.length > 0) {
      return zh
        ? '结合当前可见主诉、体征与病史综合研判；待客观测评与检验检查结果回报后进一步收窄鉴别诊断。'
        : 'Clinical synthesis from visible findings; narrow differential as workup returns.'
    }
    return zh
      ? '待收集完整问诊病史并签署首版病历后，将在此实时汇总主诊断、次诊断及需排除的高危鉴别诊断。'
      : 'Primary, secondary, and rule-out differentials will synthesize here as consultation progresses.'
  })()

  const diagnosisCollapsedHint = diagnosisEntries.length > 0
    ? `${diagnosisEntries[0]!.name}${diagnosisEntries.length > 1 ? (zh ? ` 等 ${diagnosisEntries.length} 项` : ` +${diagnosisEntries.length - 1}`) : ''}`
    : (zh ? '待形成初步诊断' : 'Pending preliminary Dx')

  // ─── 3. Workup / Investigation Recommendations Card ───
  const workupEntries: LiveClinicalOverviewPlanEntry[] = []
  const seenWorkupKeys = new Set<string>()
  let returnedWorkupCount = 0
  let abnormalWorkupCount = 0
  let orderedWorkupCount = 0
  let draftedWorkupCount = 0

  const pushWorkup = (entry: LiveClinicalOverviewPlanEntry, key: string) => {
    if (seenWorkupKeys.has(key)) return
    seenWorkupKeys.add(key)
    workupEntries.push(entry)
  }

  for (const req of caseDetail?.laboratoryRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const name = req.laboratoryService?.nameZh ?? req.referenceConcept?.display ?? req.catalogItemId ?? (zh ? '检验项目' : 'Lab')
    if (req.report !== undefined) {
      returnedWorkupCount += 1
      const hasAbnormal = req.report.results.some(r => r.interpretation !== 'normal')
      if (hasAbnormal) abnormalWorkupCount += 1
      pushWorkup({
        name,
        status: hasAbnormal ? (zh ? '已回报 · 异常' : 'Reported · Abnormal') : (zh ? '已回报 · 正常' : 'Reported · Normal'),
        tone: hasAbnormal ? 'danger' : 'success',
        description: truncateText(req.report.conclusion, 110),
      }, normalizeKey(name))
    } else {
      orderedWorkupCount += 1
      pushWorkup({
        name,
        status: zh ? '已开 · 待回报' : 'Ordered · Pending',
        tone: 'warning',
        description: zh ? '检验申请已开具，等待结果回报。' : 'Laboratory order active, awaiting results.',
      }, normalizeKey(name))
    }
  }

  for (const req of caseDetail?.imagingRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const name = req.service.name
    if (req.report !== undefined) {
      returnedWorkupCount += 1
      const abnormal = !/未见明显异常|正常/.test(req.report.impression)
      if (abnormal) abnormalWorkupCount += 1
      pushWorkup({
        name,
        status: abnormal ? (zh ? '已回报 · 关注' : 'Reported · Notable') : (zh ? '已回报 · 正常' : 'Reported · Normal'),
        tone: abnormal ? 'warning' : 'success',
        description: truncateText(req.report.impression, 110),
      }, normalizeKey(name))
    } else {
      orderedWorkupCount += 1
      pushWorkup({
        name,
        status: zh ? '已开 · 待回报' : 'Ordered · Pending',
        tone: 'warning',
        description: zh ? '影像检查已开具，等待影像报告。' : 'Imaging request active, awaiting report.',
      }, normalizeKey(name))
    }
  }

  for (const req of caseDetail?.examinationRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const name = req.service.name
    if (req.report !== undefined) {
      returnedWorkupCount += 1
      const abnormal = !/未见明显异常|正常心电图|正常/.test(req.report.impression)
      if (abnormal) abnormalWorkupCount += 1
      pushWorkup({
        name,
        status: abnormal ? (zh ? '已回报 · 异常' : 'Reported · Abnormal') : (zh ? '已回报 · 正常' : 'Reported · Normal'),
        tone: abnormal ? 'danger' : 'success',
        description: truncateText(req.report.impression, 110),
      }, normalizeKey(name))
    } else {
      orderedWorkupCount += 1
      pushWorkup({
        name,
        status: zh ? '已开 · 待回报' : 'Ordered · Pending',
        tone: 'warning',
        description: zh ? '功能检查已开具，等待检查报告。' : 'Functional exam active, awaiting report.',
      }, normalizeKey(name))
    }
  }

  for (const req of caseDetail?.pathologyRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const name = req.service.name
    if (req.report !== undefined) {
      returnedWorkupCount += 1
      pushWorkup({
        name,
        status: zh ? '已回报' : 'Reported',
        tone: 'info',
        description: truncateText(req.report.diagnosis, 110),
      }, normalizeKey(name))
    } else {
      orderedWorkupCount += 1
      pushWorkup({
        name,
        status: zh ? '已开 · 待回报' : 'Ordered · Pending',
        tone: 'warning',
        description: zh ? '病理会诊已开具，等待病理结论。' : 'Pathology request active, awaiting report.',
      }, normalizeKey(name))
    }
  }

  for (const row of rows) {
    if (row.item.domain !== 'investigation') continue
    if (row.reconciled.status === 'dismissed' || row.reconciled.status === 'committed') continue
    const inv = row.item
    const key = normalizeKey(inv.display || inv.title)
    if (seenWorkupKeys.has(key)) continue
    const isUnavailable = inv.actionable === false
    const isBlocked = inv.safetyBlocker !== undefined
    const isStaged = row.reconciled.status === 'accepted' || row.reconciled.status === 'modified'
    const isReverted = row.reconciled.status === 'reverted'
    if (isStaged && !isUnavailable && !isBlocked) {
      draftedWorkupCount += 1
    }
    const status = isBlocked
      ? (zh ? '安全拦截' : 'Blocked')
      : isUnavailable
        ? (zh ? '本院目录暂不可开' : 'Not in catalog')
        : isStaged
          ? (zh ? '待开 · 已入清单' : 'In pending list')
          : isReverted
            ? (zh ? '已撤回' : 'Reverted')
            : (zh ? '同步至清单中' : 'Staging to list')
    const tone: ClinicalOverviewTone = isBlocked
      ? 'danger'
      : isUnavailable
        ? 'warning'
        : isStaged
          ? 'success'
          : isReverted
            ? 'plain'
            : 'info'
    const baseDesc = inv.rationale || inv.indication || inv.purpose || (zh ? '建议完善此项检查。' : 'Recommended workup.')
    const description = isUnavailable && inv.unavailableReason && !baseDesc.includes(inv.unavailableReason)
      ? truncateText(`${baseDesc}（${inv.unavailableReason}）`, 140)
      : truncateText(baseDesc, 110)
    pushWorkup({
      name: inv.display || inv.title,
      status,
      tone,
      description,
    }, key)
  }

  for (const aiItem of aiOverview?.workup?.items ?? []) {
    pushWorkup({
      name: aiItem.name,
      status: aiItem.statusLabel ?? (zh ? '建议完善' : 'Recommended'),
      tone: aiItem.tone ?? 'plain',
      description: aiItem.purpose,
    }, normalizeKey(aiItem.name))
  }

  const workupGoal = aiOverview?.workup?.goal ?? (() => {
    if (returnedWorkupCount > 0) {
      return zh
        ? (abnormalWorkupCount > 0
            ? `已回报 ${returnedWorkupCount} 项检查（含 ${abnormalWorkupCount} 项异常/关注结果）`
            : `已回报 ${returnedWorkupCount} 项检查结果，可供确诊与修订病历参考`)
        : `${returnedWorkupCount} investigation report(s) returned`
    }
    if (orderedWorkupCount > 0) {
      return zh ? `已开具 ${orderedWorkupCount} 项检验检查，等待回报` : `${orderedWorkupCount} order(s) pending results`
    }
    if (draftedWorkupCount > 0) {
      return zh ? `已备好 ${draftedWorkupCount} 项待开检验检查清单` : `${draftedWorkupCount} investigation(s) staged`
    }
    return zh ? '完善关键辅助检查以明确诊断并排除高危病因' : 'Targeted workup to confirm diagnosis and rule out critical etiologies'
  })()

  const workupStrategy = aiOverview?.workup?.strategy ?? (() => {
    if (stage === 'awaiting-consultation' || stage === 'sign-first-emr' || stage === 'preliminary-diagnosis') {
      return zh
        ? '签署首版病历并录入初步诊断后，将按专病路径自动填充针对性检验与检查清单。'
        : 'Targeted investigations will populate automatically after 1st EMR sign-off and preliminary diagnosis.'
    }
    if (draftedWorkupCount > 0) {
      return zh
        ? '推荐项目已写入中间「检验检查」待开清单，请核对后勾选开具。'
        : 'Recommended workup is staged in the Investigations workspace for clinician confirmation.'
    }
    if (returnedWorkupCount > 0) {
      return zh
        ? '请结合关键异常指标完成主诊断确证与第二版病历修订。'
        : 'Use returned findings to confirm primary diagnosis and complete the 2nd EMR revision.'
    }
    return zh ? '按临床优先级合理选择针对性检验、影像与功能检查。' : 'Select targeted labs, imaging, and functional exams by clinical priority.'
  })()

  const workupCollapsedHint = (() => {
    if (returnedWorkupCount > 0) {
      return zh
        ? `已回报 ${returnedWorkupCount} 项${abnormalWorkupCount > 0 ? ` · ${abnormalWorkupCount} 项异常` : ''}`
        : `${returnedWorkupCount} reported${abnormalWorkupCount > 0 ? ` · ${abnormalWorkupCount} abnormal` : ''}`
    }
    if (orderedWorkupCount > 0) return zh ? `已开 ${orderedWorkupCount} 项待回报` : `${orderedWorkupCount} ordered`
    if (draftedWorkupCount > 0) return zh ? `待开 ${draftedWorkupCount} 项` : `${draftedWorkupCount} staged`
    if (workupEntries.length > 0) return zh ? `拟查 ${workupEntries.length} 项` : `${workupEntries.length} planned`
    return zh ? '待确认初诊后开具' : 'Pending prelim Dx'
  })()

  // ─── 4. Treatment & Prescription Recommendations Card ───
  const treatmentEntries: LiveClinicalOverviewPlanEntry[] = []
  const seenTreatmentKeys = new Set<string>()
  let stagedRxCount = 0
  let issuedRxCount = 0

  const pushTreatment = (entry: LiveClinicalOverviewPlanEntry, key: string) => {
    if (seenTreatmentKeys.has(key)) return
    seenTreatmentKeys.add(key)
    treatmentEntries.push(entry)
  }

  const formalRx = caseDetail?.medicationConclusion?.prescription
  if (formalRx !== undefined && formalRx.status !== 'withdrawn') {
    for (const item of formalRx.items) {
      issuedRxCount += 1
      const name = item.display || item.referenceProduct?.genericName || item.catalogItemId
      pushTreatment({
        name,
        status: zh ? '已签发 ✓' : 'Issued ✓',
        tone: 'success',
        description: `${item.doseText} · ${item.frequencyCode} · ${item.routeCode} · ${item.courseDays}${zh ? '天' : 'd'}`,
      }, normalizeKey(name))
    }
  } else if (caseDetail?.medicationConclusion?.noMedication !== undefined) {
    pushTreatment({
      name: zh ? '无需开具门诊处方' : 'No outpatient medication needed',
      status: zh ? '已确认 ✓' : 'Confirmed ✓',
      tone: 'success',
      description: zh ? '医生已正式确认本次就诊无需开具门诊处方。' : 'No-medication conclusion formally confirmed.',
    }, 'no-medication')
  }

  for (const row of rows) {
    if (row.item.domain !== 'prescription') continue
    if (row.reconciled.status === 'dismissed' || row.reconciled.status === 'committed') continue
    const rx = row.item
    const key = normalizeKey(rx.display || rx.title)
    if (seenTreatmentKeys.has(key)) continue
    const isBlocked = rx.safetyBlocker !== undefined
    const isTrackConflict = row.reconciled.trackConflictReason !== undefined
    const isNoMedicationDraft = row.reconciled.trackConflictReason?.includes('无需用药草稿') === true
    const isStaged = row.reconciled.status === 'accepted' || row.reconciled.status === 'modified'
    const isReverted = row.reconciled.status === 'reverted'
    if (isStaged && !isBlocked) stagedRxCount += 1
    pushTreatment({
      name: `${rx.display || rx.title} ${rx.doseText} ${rx.frequencyCode}`,
      status: isBlocked
        ? (zh ? '安全拦截' : 'Blocked')
        : isNoMedicationDraft
          ? (zh ? '无需用药草稿' : 'No-medication draft')
          : isTrackConflict
            ? (zh ? '轨道冲突' : 'Track conflict')
            : isStaged
              ? (zh ? '已入处方草稿' : 'In Rx draft')
              : isReverted
                ? (zh ? '已撤回' : 'Reverted')
                : (zh ? '同步至处方草稿中' : 'Staging to Rx'),
      tone: isBlocked ? 'danger' : isTrackConflict ? 'warning' : isStaged ? 'success' : isReverted ? 'plain' : 'info',
      description: isBlocked
        ? rx.safetyBlocker!
        : isTrackConflict
          ? row.reconciled.trackConflictReason!
          : truncateText(rx.rationale || rx.instructions || `${rx.routeCode} · ${rx.courseDays}${zh ? '天' : 'd'} · ${rx.quantity}${zh ? '（整包装）' : ''}`, 110),
    }, key)
  }

  for (const aiItem of aiOverview?.treatment?.items ?? []) {
    pushTreatment({
      name: aiItem.name,
      status: aiItem.statusLabel ?? (zh ? '治疗建议' : 'Suggested'),
      tone: aiItem.tone ?? 'plain',
      description: aiItem.purpose,
    }, normalizeKey(aiItem.name))
  }

  if (severe && !seenTreatmentKeys.has('inpatient-referral')) {
    pushTreatment({
      name: zh ? '住院收治 / 转院评估' : 'Inpatient admission / referral evaluation',
      status: zh ? '危重建议' : 'High-acuity',
      tone: 'warning',
      description: zh
        ? '当前病例存在危重/急症指征，请结合检查结论评估是否点击顶部「开具住院证」安排住院监护或绿色通道转诊。'
        : 'High-acuity indicators present; evaluate opening an inpatient admission referral.',
    }, 'inpatient-referral')
  }

  const treatmentGoal = aiOverview?.treatment?.goal ?? (() => {
    if (issuedRxCount > 0) {
      return zh ? `已正式签发 ${issuedRxCount} 项门诊处方用药` : `${issuedRxCount} medication(s) formally issued`
    }
    if (stagedRxCount > 0) {
      return zh
        ? `已准备 ${stagedRxCount} 项本院合规处方草稿${safetyBlockerRows.length > 0 ? `（拦截 ${safetyBlockerRows.length} 项禁忌）` : ''}`
        : `${stagedRxCount} safe Rx item(s) staged in draft`
    }
    if (stage === 'treatment-or-referral') {
      return zh
        ? '主诊断已确诊，可结合过敏史与肝肾功能制定本院合规处方或评估住院收治'
        : 'Primary Dx confirmed; formulate safe prescription or evaluate admission'
    }
    return zh
      ? '待确证主诊断并评估过敏史、出血及肾功能安全红线后生成正式处方方案'
      : 'Formal Rx deferred until primary diagnosis and safety checks are confirmed'
  })()

  const treatmentStrategy = aiOverview?.treatment?.strategy ?? (() => {
    const allergyList = (caseDetail?.allergies ?? []).map(a => a.display || a.code).filter(Boolean)
    if (allergyList.length > 0) {
      return zh
        ? `安全红线：患者存在「${allergyList.join('、')}」过敏史，开方时系统将自动核验禁忌与重复用药风险。`
        : `Safety line: documented allergy to ${allergyList.join(', ')}.`
    }
    if (stage === 'treatment-or-referral' || stage === 'complete-encounter') {
      return zh
        ? '优先选用本院药房整包装药品，确认无过敏、肾功能受限及同类药物重复联用风险后签发。'
        : 'Prefer hospital formulary full-pack medications after verifying allergy, renal, and duplication guards.'
    }
    return zh
      ? '明确诊断与基础检查前不提前开具正式长期处方；如需急症对症支持请先排除禁忌。'
      : 'Defer definitive prescriptions until diagnosis and baseline organ function are clarified.'
  })()

  const treatmentCollapsedHint = (() => {
    if (issuedRxCount > 0) return zh ? `已签发 ${issuedRxCount} 项处方` : `${issuedRxCount} issued`
    if (safetyBlockerRows.length > 0) {
      return zh
        ? `${stagedRxCount} 项草稿 · ${safetyBlockerRows.length} 项安全拦截`
        : `${stagedRxCount} drafted · ${safetyBlockerRows.length} blocked`
    }
    if (stagedRxCount > 0) return zh ? `${stagedRxCount} 项已入处方草稿` : `${stagedRxCount} in Rx draft`
    if (severe && hasReturned) return zh ? '待拟定方案 · 建议评估住院证' : 'Plan pending · Eval admission'
    if (treatmentEntries.length > 0) return zh ? `治疗要点 ${treatmentEntries.length} 项` : `${treatmentEntries.length} plan item(s)`
    return zh ? '待确证主诊断后生成处方方案' : 'Pending confirmed Dx'
  })()

  return {
    liveMeta,
    defaultOpen,
    keyInfo: {
      collapsedHint: keyInfoCollapsedHint,
      summary: keyInfoSummary,
      missingInfo: keyInfoMissing,
    },
    diagnosis: {
      collapsedHint: diagnosisCollapsedHint,
      intro: diagnosisIntro,
      items: diagnosisEntries,
    },
    workup: {
      collapsedHint: workupCollapsedHint,
      goal: workupGoal,
      strategy: workupStrategy,
      items: workupEntries,
    },
    treatment: {
      collapsedHint: treatmentCollapsedHint,
      goal: treatmentGoal,
      strategy: treatmentStrategy,
      items: treatmentEntries,
    },
  }
}
