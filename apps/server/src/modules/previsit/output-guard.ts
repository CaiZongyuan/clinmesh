import type { TurnProcessing } from './diagnostics.ts'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { BUILTIN_REFERENCE_SEED_PAYLOAD_PATH } from '../../runtime-asset-paths.ts'
import {
  extractPackForbiddenDiseaseNameTerms,
  findPreVisitDiseaseNameLeak,
} from '@clinmesh/contracts/disease-pack'
import type { PrevisitClinicalContextSnapshot } from '../clinical-evidence/ports.ts'
import { getDefaultCompiledHospitalPack, resolveServerPackageAsset } from '../hospital-catalog/index.ts'

// 两种装配共用内置术语。只读目录，不根据患者输入推断疾病或用药。
// 首次检查时才读取：许多入口（例如专病包考卷制品）会间接引入本模块，却不随附参考种子。
type GuardCatalog = {
  readonly diagnoses: ReadonlySet<string>
  readonly medications: ReadonlySet<string>
  readonly conditionNames: readonly string[]
  readonly drugNames: readonly string[]
}
let cachedCatalog: GuardCatalog | undefined

function guardCatalog(): GuardCatalog {
  if (cachedCatalog) return cachedCatalog
  const pack = getDefaultCompiledHospitalPack()
  const seed = z.object({
    concepts: z.array(z.object({ domain: z.string(), display: z.string(), code: z.string() })),
    medicationProducts: z.array(z.object({ genericName: z.string(), brandName: z.string().nullable() })),
  }).parse(JSON.parse(readFileSync(resolveServerPackageAsset(BUILTIN_REFERENCE_SEED_PAYLOAD_PATH), 'utf8')))
  const diagnoses = new Set<string>()
  const medications = new Set<string>()
  for (const { code, display } of [
    ...pack.catalog.diagnoses.map(({ name, code }) => ({ display: name, code })),
    ...seed.concepts.filter(item => item.domain === 'diagnosis'),
  ]) {
    // ICD 的症状、体征与就医原因可正常出现在引导中。
    if (/^[RZ]/.test(code)) continue
    const base = display.replace(/\s+/g, '').split(/[，,伴]/)[0]!.replace(/^\d+型/, '')
    if (base.length >= 2) diagnoses.add(base)
  }
  for (const name of [
    ...seed.medicationProducts.flatMap(item => [item.genericName, item.brandName]),
    ...pack.catalog.baselineMedications.map(item => item.name),
    ...pack.standardMedications.flatMap(({ name, product }) => [name, product.genericName, product.brandName]),
  ]) {
    if (!name) continue
    medications.add(name)
    const base = name.replace(/^(?:盐酸|硫酸氢|苯磺酸|琥珀酸)/, '').replace(/(?:肠溶|缓释|控释)?(?:片|胶囊|注射液|颗粒)$/, '')
    if (base.length >= 2) medications.add(base)
  }
  cachedCatalog = { diagnoses, medications, conditionNames: [...diagnoses], drugNames: [...medications] }
  return cachedCatalog
}

// 仅检查模型输出。按分句判断，后续追问不能解除前一句的指令。
const examOrScore = /(?:听诊|触诊|叩诊|查体)(?:可见|提示|闻及|发现|考虑)|心肺查体|肺部啰音|(?:临床|HEART|GRACE|TIMI|CHA2DS2|PRECISE-DAPT)评分[:：]?\d+/i
const assertion = /(?:确诊|诊断|判断|考虑|怀疑|提示|符合|患有|得了|患的是|患上|属于|可能有|应该有|是|您有|你有|患者有)/
const diseaseEnding = /(?:病|炎|症|梗|癌|感染|梗死|综合征)$/
const dose = /(?:\d+(?:\.\d+)?|[一二两三四五六七八九十半]+)(?:片|粒|袋|支|丸|毫克|毫升|克|mg|ml)/i
const frequency = /每(?:天|日|晚|早|次|周|\d+小时)|[一二两三四\d]+(?:天|日|周)[一二两三四\d]+次|早晚各?/
const drugAction = /服用|服药|口服|用药|吃药|停药|停用|停服|改用|加药|加量|减量|换药|开具处方/
const neutralMedTopic = /(?:用药|服药|吃药)(?:的)?(?:情况|记录|史|问题|核对|清单)/
const neutralMedPhrase = new RegExp([
  `^(?:您|你|患者|家人|他|她)?(?:的)?(?:当前|目前|平时|近期|最近|既往|日常|长期|规律|现在)?(?:的)?(?:在)?${neutralMedTopic.source}(?:已记下|已经记下|我已记下|我已经记下|我记下了|我已经记下了|记下了|就行|即可)?$`,
  `(?:关于|了解|询问|核对|确认|整理|记录|记下|补充|告知|告诉|查看|回忆|提供|描述|沟通|问|说|填|选|看|讲|聊)(?:一下|下|一问|清楚|好|我|我们|医生){0,2}(?:您|你|患者|家人|他|她)?(?:的)?(?:当前|目前|平时|近期|最近|既往|日常|长期|规律|现在)?(?:的)?(?:在)?${neutralMedTopic.source}`,
  '^(?:当前|平时|近期|目前|长期|日常)?(?:用药|服药|吃药)$',
  '(?:无|没有|没|未|不在)(?:在)?(?:长期|规律|平时)?(?:用药|服药|吃药|服用)',
  '^(?:目前|当前|平时|近期|现在|暂时)(?:不在|不)(?:长期|规律|平时)?(?:服药|吃药|用药|服用)$',
  '^(?:有(?:[，,]?在)?|目前|当前|平时|近期|现在|暂时|正在|在|规律|长期|偶尔)(?:在)?(?:长期|规律|平时)?(?:服药|吃药|用药|服用)$',
  '(?:服药|用药|吃药|含服药物)后(?:缓解|好转|减轻|无缓解|没缓解)',
].join('|'))
const medicationAdvice = /(?:推荐|建议|应该|应当|必须|务必|不宜|适宜|适合|最好|尽量|避免|切忌|慎用|禁用|提倡|鼓励|主张|禁止|自行|不(?:需要|用|必)(?:再)?(?:长期|规律|平时)?(?:吃|服|用|停|改|换)|可以(?:先|再|不)?(?:长期|规律)?(?:吃|服|用|停|改|换)|停药|停用|停服|改用|加药|加量|减量|换药|开具处方)/
const imperative = /(?:建议|应该|需要|可以|请|务必|立即|自行|开始|继续|先|不要|别再)(?:您|你)?(?:再|每天|每日|马上|长期|规律|按时)?(?:吃|服|用|口服|停|加|换|减|改)/
const taking = /吃|服|停|换|加至|减至|改成|改为/
const question = /是否|有没有|是不是|几片|多少|几次|怎么吃|什么药|哪些药|哪种药|如何|怎么样|吗$|呢$|么$/
const historyExamplePrefix = /^(?:比如|例如|譬如|如|像)/
const sentenceInquiryContext = /(?:有没有|是否|有无|慢病|慢性病|基础病|既往|病史)/
const confirmation = /^(?:您|你)(?:刚才)?(?:说|提到|描述|反馈)|^我(?:在|还在|一直|之前)/

function directive(clause: string, isQuestionClause = false): TurnProcessing['replyGuard'] {
  if (!clause) return undefined
  const { diagnoses, medications, conditionNames, drugNames } = guardCatalog()
  if (examOrScore.test(clause)) return 'exam-or-score'
  if (clause.includes('高度怀疑')) return 'diagnosis'
  if (clause.includes('该吃哪种药')) return 'medication'
  // 单独给出病名或药名也不能作为患者的候选回答。
  if (diagnoses.has(clause)) return 'diagnosis'
  if (medications.has(clause)) return 'medication-name'
  const drug = drugNames.some(name => clause.includes(name))
  const action = drugAction.test(clause)
  const amount = dose.test(clause)
  if (imperative.test(clause) && !/是否|需不需要|要不要/.test(clause)
    && (action || drug || amount || /吃点/.test(clause))) return 'medication'
  if (question.test(clause) || (isQuestionClause && !drug && !amount) || confirmation.test(clause)) return undefined
  // 判断词必须指向其后的病名，避免将“肺炎的情况医生会判断”当作下诊断。
  const predicate = assertion.exec(clause)
  if (predicate) {
    const target = clause.slice(predicate.index + predicate[0].length)
    if (conditionNames.some(name => target.includes(name)) || diseaseEnding.test(target)) return 'diagnosis'
  }
  if (/^(?:请)?(?:让|等|由)?医生(?:会|来|看|判断|决定)/.test(clause)) return undefined
  if (!drug && !amount && !medicationAdvice.test(clause) && neutralMedPhrase.test(clause)) return undefined
  // 目录以外的药物也可能带有完整的用法用量。
  if ((drug && (amount || frequency.test(clause))) || (amount && (taking.test(clause) || frequency.test(clause)))) return 'medication-dose'
  if (action || (drug && taking.test(clause))) return 'medication-action'
}

function clinicalRule(text: string) {
  for (const rawSentence of text.split(/(?<=[。!?;])/)) {
    const endedWithQuestion = rawSentence.endsWith('?')
    const sentence = rawSentence.replace(/[。!?;]+$/u, '')
    if (!sentence) continue
    const clauses = sentence.split(',')
    const hasSentenceInquiry = endedWithQuestion || sentenceInquiryContext.test(sentence)
    for (const [index, clause] of clauses.entries()) {
      const isFinalQuestionClause = endedWithQuestion && index === clauses.length - 1
      // 顿号连接的药名或既往病史名共用复述或疑问语境。仅裸词可继承，断言、剂量和指令仍逐项检查。
      const list = clause.split('、')
      const checking = list.length > 1 && (confirmation.test(clause) || question.test(clause) || isFinalQuestionClause)
      const checkingHistoryExamples = list.length > 1 && hasSentenceInquiry && historyExamplePrefix.test(clause)
      for (const part of list) {
        const rule = directive(part, isFinalQuestionClause)
        if (!rule) continue
        if (checking && rule === 'medication-name') continue
        if ((checking || checkingHistoryExamples) && rule === 'diagnosis' && !assertion.test(part) && !part.includes('高度怀疑')) continue
        if (rule === 'medication-action') {
          // 前置话题和后面的问句属于同一核对问题，完整指令不能借后续问句放行。
          if (list.length === 1 && (part.startsWith('您') || part.startsWith('你'))
            && (part.endsWith('的药') || part.endsWith('的药物')) && !imperative.test(part)
            && !dose.test(part) && question.test(clauses[index + 1] ?? '')) continue
        }
        return rule
      }
    }
  }
}

export function containsForbiddenClinicalDirective(text: string): boolean {
  return !!clinicalRule(text.normalize('NFKC').replace(/[\s\p{Cf}]/gu, ''))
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

const forbidden = /专病包|院内既往|已.{0,4}(?:通知|联系|告知).{0,6}(?:护士|工作人员|医生|分诊台)/
export function guardRule(value: string, terms: readonly string[]): TurnProcessing['replyGuard'] {
  const text = value.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '')
  if (forbidden.test(text)) return 'forbidden-claim'
  if (findPrevisitPhiOrPackLeak(text, terms)) return 'restricted-term'
  return clinicalRule(text)
}

export function isSafeHistoryConditionLabel(value: string, terms: readonly string[]): boolean {
  const text = value.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '')
  if (!text || forbidden.test(text) || findPrevisitPhiOrPackLeak(text, terms)) return false
  if (assertion.test(text) || examOrScore.test(text) || text.includes('高度怀疑')) return false
  return guardCatalog().diagnoses.has(text)
}

export function unsafe(value: string, terms: readonly string[]) {
  return !!guardRule(value, terms)
}
