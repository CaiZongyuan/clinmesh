export { hasPositiveStDeviationText, hasPositiveStElevationText, isExplicitNormalStLead } from './clinical-ecg-rules.ts'
export { evaluateTroponinElevation } from './clinical-troponin-rules.ts'
import type { ClinicalFact, ClinicalFactSubjectKind } from '@clinmesh/contracts/clinical-fact-ledger'
import { normalizeBedsideItemCode, resolveCanonicalItemCode } from './clinical-fact-ledger.ts'

const encounterReportedRiskCodes = new Set([
  'angina-episodes-24h', 'aspirin-used-last-7-days', 'cardiac-arrest-on-admission',
  'killip-class', 'st-segment-deviation',
])

export function isReportedRiskInSubjectScope(
  fact: Pick<ClinicalFact, 'category' | 'itemCode' | 'provenance'>,
  subject: { kind: ClinicalFactSubjectKind; id: string } | undefined,
): boolean {
  if (fact.provenance.recordType !== 'ClinicalReportedFact' || fact.category !== 'bedside-questionnaire'
    || !encounterReportedRiskCodes.has(normalizeBedsideItemCode(fact.itemCode.code))) return true
  const reported = fact.provenance.reportedFact
  return subject !== undefined && (subject.kind === 'outpatient' || subject.kind === 'inpatient')
    && reported?.subjectKind === subject.kind && reported.subjectId === subject.id
}

export function clinicalScorePresentation(codes: readonly string[], text: string): 'stemi' | 'ua-nstemi' | 'acs' | undefined {
  if (codes.some(code => /^(?:I21\.[0123]|I22\.[0189])/i.test(code))
    || /ST\s*段?抬高型心肌梗死|急性透壁.*心肌梗死|\bSTEMI\b/i.test(text) && !/非\s*ST\s*段?抬高|non[- ]?ST/i.test(text)
      && !/(?:无|否认|排除)\s*(?:ST|急性|STEMI)/i.test(text)) return 'stemi'
  if (codes.some(code => /^(?:I20\.0|I21\.4|I22\.2|I24\.[089])/i.test(code))
    || /不稳定型心绞痛|非\s*ST\s*段?抬高|心内膜下心肌梗死|\bNSTEMI\b|\bUA\b/i.test(text)
      && !/(?:无|否认|排除)\s*(?:不稳定|非\s*ST|心内膜下|NSTEMI|UA)/i.test(text)) return 'ua-nstemi'
  if (codes.some(code => /^(?:I21(?:\.9|$)|I22$|I23|I24\.1|394659003|22298006)/i.test(code))
    || /急性冠脉综合征|急性心肌梗死|acute coronary syndrome/i.test(text)
      && !/(?:无|否认|排除)\s*(?:急性冠脉|急性心肌梗死|acute coronary)/i.test(text)) return 'acs'
  return undefined
}

export const ANTIHYPERTENSIVE_TEXT_PATTERN = /氨氯地平|硝苯地平|非洛地平|培哚普利|依那普利|贝那普利|雷米普利|缬沙坦|氯沙坦|厄贝沙坦|替米沙坦|奥美沙坦|沙库巴曲缬沙坦|美托洛尔|比索洛尔|卡维地洛|呋塞米|托拉塞米|螺内酯|氢氯噻嗪|吲达帕胺|amlodipine|nifedipine|perindopril|valsartan|losartan|irbesartan|telmisartan|metoprolol|bisoprolol|carvedilol|furosemide|spironolactone|hydrochlorothiazide|indapamide/i
export const PURE_ANTIHYPERTENSIVE_TEXT_PATTERN = /氨氯地平|硝苯地平|非洛地平|拉西地平|氢氯噻嗪|吲达帕胺|amlodipine|nifedipine|felodipine|lacidipine|hydrochlorothiazide|indapamide|chlorthalidone/i
export const P2Y12_TEXT_PATTERN = /氯吡格雷|替格瑞洛|普拉格雷|clopidogrel|ticagrelor|prasugrel/i
export const ASPIRIN_TEXT_PATTERN = /阿司匹林|aspirin/i

export const ADMISSION_VITALS_MAX_DELAY_MS = 6 * 60 * 60 * 1000
export const ADMISSION_LAB_MAX_DELAY_MS = 24 * 60 * 60 * 1000
export const EARLY_TROPONIN_WINDOW_MS = 6 * 60 * 60 * 1000

export interface ClinicalScoreTimingGate {
  admissionAnchorMs: number | undefined
  earliestSurgeryMs: number | undefined
  earliestMedExecMs: number | undefined
}

export function qualifiesClinicalScoreMeasurement(
  timestampMs: number | undefined,
  gate: ClinicalScoreTimingGate | undefined,
  role: 'admission-vital' | 'admission-lab' | 'baseline',
): boolean {
  if (gate === undefined) return true
  if (timestampMs === undefined) return false
  const maxDelay = role === 'admission-vital' ? ADMISSION_VITALS_MAX_DELAY_MS : ADMISSION_LAB_MAX_DELAY_MS
  if ((role !== 'baseline' || gate.earliestSurgeryMs === undefined)
    && gate.admissionAnchorMs !== undefined && timestampMs - gate.admissionAnchorMs > maxDelay) return false
  return (gate.earliestSurgeryMs === undefined || timestampMs <= gate.earliestSurgeryMs)
    && (gate.earliestMedExecMs === undefined || timestampMs <= gate.earliestMedExecMs)
}

export function matchesCoronaryStent(codes: readonly string[], text: string): boolean {
  return codes.some(code => /^(?:36\.0[67]|00\.66)/i.test(code))
    || /冠脉支架|冠状动脉.*支架|药物洗脱支架|经皮冠状动脉介入|\bPCI\b|coronary stent/i.test(text) && !/(?:无|否认|排除)/i.test(text)
}

export function matchesCoronaryRevascularization(codes: readonly string[], text: string): boolean {
  return matchesCoronaryStent(codes, text) || codes.some(code => code.startsWith('36.1'))
    || /经皮冠状动脉|冠脉搭桥|冠状动脉旁路|\bCABG\b|coronary angioplasty|coronary bypass/i.test(text) && !/(?:无|否认|排除)/i.test(text)
}

export function clinicalScoreDiagnosisCodes(codes: readonly string[], text: string): string[] {
  const effective = [...codes]
  if (codes.some(code => /^[A-Z]\d/i.test(code))) return effective
  if (codes.some(code => ['44054006', '73211009'].includes(code)) || /糖尿病|diabetes/i.test(text)) effective.push('E11')
  if (codes.includes('709044004') || /慢性肾脏病|慢性肾功能不全|慢性肾衰竭|糖尿病肾病|chronic kidney disease/i.test(text)
    && !/(?:无|否认|排除|非)\s*(?:慢性肾|糖尿病肾|chronic kidney)/i.test(text)) effective.push('N18')
  if (codes.includes('14669001') || /急性肾损伤|急性肾衰竭|acute kidney (?:injury|failure)/i.test(text)
    && !/(?:无|否认|排除|非)\s*(?:急性肾|acute kidney)/i.test(text)) effective.push('N17')
  if (codes.some(code => ['38341003', '59621000'].includes(code)) || /高血压|hypertension/i.test(text)) effective.push('I10')
  if (codes.some(code => ['370992007', '13644009'].includes(code)) || /高脂血症|血脂异常|高胆固醇血症|dyslipidemia|hyperlipidemia/i.test(text)) effective.push('E78')
  if (codes.includes('22298006') || /急性冠脉|急性心肌梗死|不稳定型心绞痛|STEMI|NSTEMI|myocardial infarction/i.test(text)) effective.push('I21')
  else if (codes.includes('230690007') || /脑梗死|缺血性卒中|ischemic stroke/i.test(text)) effective.push('I63')
  else if (codes.includes('53741008') || /冠心病|冠状动脉粥样硬化|心绞痛|coronary/i.test(text)) effective.push('I25')
  return effective
}

export function clinicalScoreLabCode(codes: readonly string[], text: string): string | undefined {
  for (const code of codes) {
    const canonical = resolveCanonicalItemCode(code)
    if (['2160-0', '89579-7', '10839-9', '6597-9', '6690-2', '718-7', '2093-3', '2085-9', '13457-7'].includes(canonical)) return canonical
  }
  if (/^(?:血?肌酐|血清肌酐)/i.test(text)) return '2160-0'
  if (/肌钙蛋白|troponin/i.test(text)) return /常规|conventional/i.test(text) ? '10839-9' : /肌钙蛋白T|troponin T/i.test(text) ? '6597-9' : '89579-7'
  if (/白细胞计数/i.test(text)) return '6690-2'
  if (/^(?:血红蛋白|hemoglobin)(?:\s+(?:血红蛋白|hemoglobin))*$/i.test(text.trim())) return '718-7'
  if (/^(?:总胆固醇|total cholesterol)/i.test(text)) return '2093-3'
  if (/高密度脂蛋白胆固醇|HDL/i.test(text)) return '2085-9'
  if (/低密度脂蛋白胆固醇|LDL/i.test(text)) return '13457-7'
  return undefined
}
