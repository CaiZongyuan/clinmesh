import {
  extractPackForbiddenDiseaseNameTerms,
  findPreVisitDiseaseNameLeak,
} from '@clinmesh/contracts/disease-pack'
import type { PrevisitClinicalContextSnapshot } from '../clinical-evidence/ports.ts'

/**
 * 临床安全红线：禁止预问诊助手输出诊断结论/猜测、查体推断、临床评分或用药治疗指令。
 */
const FORBIDDEN_CLINICAL_DIRECTIVE_RE =
  /(?:确诊|高度怀疑|考虑为.{0,10}(?:冠心病|心梗|心肌梗死|心绞痛|肺炎|肿瘤|糖尿病|高血压|心衰|脑卒中)|(?:可能|多半|应该|基本)是.{0,8}(?:冠心病|心梗|心绞痛|肺炎|肿瘤|糖尿病|高血压|心衰)|(?:您|患者)(?:得了|患有|属于).{0,10}(?:病|症|梗死|综合征)|(?:听诊|触诊|叩诊|查体)(?:可见|提示|闻及|发现|考虑)|心肺查体|肺部啰音|(?:建议|应该|需要|可以|自行)(?:服用|服药|口服|用药|停药|加量|减量)|该吃哪种药|立即口服|开具处方|(?:临床|HEART|GRACE|TIMI|CHA2DS2|PRECISE-DAPT)\s*评分\s*[:：]?\s*\d+)/i

export function containsForbiddenClinicalDirective(text: string): boolean {
  return FORBIDDEN_CLINICAL_DIRECTIVE_RE.test(text)
}

/**
 * 构建未核验手机端预问诊严禁回显的词项集合：
 * 1. 始终禁止回显匹配专病包 ID、包名及由包名派生的疾病名（无论核验状态）；
 * 2. 未二次身份核验时，禁止回显可见既往诊断原文及派生病名，亦禁止回显患者本轮未主动提及的既往用药与过敏史。
 */
export function buildPrevisitForbiddenTerms(
  snapshot: PrevisitClinicalContextSnapshot | undefined,
  options: {
    readonly verified: boolean
    readonly patientSpokenText?: string | undefined
  },
): readonly string[] {
  if (!snapshot) return []
  const terms = new Set<string>()

  const addTerm = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed.length >= 2) terms.add(trimmed)
  }

  for (const pack of snapshot.matchedPacks) {
    addTerm(pack.packId)
    addTerm(pack.displayNameZh)
    for (const derived of extractPackForbiddenDiseaseNameTerms({
      titleZh: pack.displayNameZh,
      titleEn: '',
    })) {
      addTerm(derived)
    }
  }

  if (!options.verified) {
    const spoken = (options.patientSpokenText ?? '').replace(/\s+/g, '')
    for (const condition of snapshot.visiblePriorConditions) {
      addTerm(condition)
      for (const derived of extractPackForbiddenDiseaseNameTerms({
        titleZh: condition,
        titleEn: '',
      })) {
        addTerm(derived)
      }
    }
    for (const medication of snapshot.visiblePriorMedications) {
      const compact = medication.replace(/\s+/g, '')
      if (compact.length >= 2 && !spoken.includes(compact)) {
        addTerm(medication)
      }
    }
    for (const allergy of snapshot.visibleAllergies) {
      const compact = allergy.replace(/\s+/g, '')
      if (compact.length >= 2 && !spoken.includes(compact)) {
        addTerm(allergy)
      }
    }
  }

  return [...terms].sort((a, b) => b.length - a.length)
}

/**
 * 确定性守卫：检测模型回复正文、快捷选项或 OpenUI 程序中是否泄露匹配专病包名或未核验既往 PHI。
 */
export function findPrevisitPhiOrPackLeak(
  text: string,
  forbiddenTerms: readonly string[],
): string | undefined {
  if (!text.trim() || forbiddenTerms.length === 0) return undefined
  return findPreVisitDiseaseNameLeak(text, forbiddenTerms)
}

const forbidden = /专病包|院内既往|冠状动脉粥样硬化|冠心病|糖尿病|阿司匹林|氯吡格雷|替格瑞洛|他汀|硝酸甘油|单硝酸异山梨酯|美托洛尔|倍他乐克|比索洛尔|地尔硫|曲美他嗪|依折麦布|(?:诊断为|考虑是|得了|患有|怀疑是|可能是|确实是|就是).{0,15}(?:病|炎|症|梗|癌|感染)|(?:建议|可以|应该|需要|先|请).{0,6}(?:服用|吃药|吃点|停用|改用|加药|用药)|已.{0,4}(?:通知|联系|告知).{0,6}(?:护士|工作人员|医生|分诊台)/
export function unsafe(value: string, terms: readonly string[]) {
  const text = value.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '')
  return forbidden.test(text) || containsForbiddenClinicalDirective(text) || !!findPrevisitPhiOrPackLeak(text, terms)
}
