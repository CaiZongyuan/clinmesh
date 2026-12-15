import { z } from 'zod'
import {
  previsitAssistFollowUpGroupSchema,
  type PrevisitAssistFollowUpGroup,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitIntakeContext,
} from '@clinmesh/contracts/patient-channel'
import {
  explainPrevisitUserQuestion,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitDepartmentBlueprint,
  resolvePrevisitFollowUpGroups,
  resolvePrevisitQualityLabels,
  screenPrevisitFreeTextRedFlags,
} from '@clinmesh/contracts/previsit-visual-catalog'

// Clinical safety red line: patient-facing previsit AI may clarify plain-language terms
// and ask focused follow-up questions, but MUST NEVER diagnose diseases or recommend medications.
const FORBIDDEN_CLINICAL_ADVICE_PATTERN =
  /(?:确诊(?:为|是)?|诊断(?:为|是|考虑)|高度怀疑(?:为|是)?|多考虑(?:为|是)?|建议(?:您|患者)?(?:服用|口服|吃|使用|加用|停用|购买).{0,12}(?:药|片|胶囊|颗粒|滴丸|阿司匹林|硝酸甘油|奥美拉唑|止痛药|抗生素)|开具处方|自行购药)/u

export function containsForbiddenClinicalAdvice(text: string): boolean {
  return FORBIDDEN_CLINICAL_ADVICE_PATTERN.test(text)
}

export const previsitLlmFollowUpOutputSchema = z.strictObject({
  groups: z.array(
    z.strictObject({
      id: z.string().trim().min(1).max(48).regex(/^[a-z0-9_-]+$/i),
      title: z.string().trim().min(2).max(80),
      denyLabel: z.string().trim().min(2).max(32),
      deniedSummary: z.string().trim().min(2).max(120),
      options: z.array(
        z.strictObject({
          id: z.string().trim().min(1).max(48).regex(/^[a-z0-9_-]+$/i),
          title: z.string().trim().min(2).max(60),
          desc: z.string().trim().min(2).max(120),
          redFlag: z.boolean(),
          redFlagLabel: z.string().trim().max(60),
          familyHistory: z.boolean(),
        }),
      ).min(1).max(4),
    }),
  ).min(1).max(2),
})

export const previsitLlmInterjectOutputSchema = z.strictObject({
  explanation: z.string().trim().min(4).max(320),
  capturedNote: z.string().trim().max(160),
})

// OpenAI strict-mode compliant JSON Schema: every property is explicitly listed in `required`.
export const PREVISIT_LLM_FOLLOWUPS_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['groups'],
  properties: {
    groups: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'denyLabel', 'deniedSummary', 'options'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          denyLabel: { type: 'string' },
          deniedSummary: { type: 'string' },
          options: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'title', 'desc', 'redFlag', 'redFlagLabel', 'familyHistory'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                desc: { type: 'string' },
                redFlag: { type: 'boolean' },
                redFlagLabel: { type: 'string' },
                familyHistory: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
  },
}

export const PREVISIT_LLM_INTERJECT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['explanation', 'capturedNote'],
  properties: {
    explanation: { type: 'string' },
    capturedNote: { type: 'string' },
  },
}

export const PREVISIT_FOLLOWUPS_SYSTEM_PROMPT = [
  '你是公立医院诊前预问诊医助，仅负责帮接诊医生提前整理患者自述。',
  '根据脱敏就诊信息（科室、年龄段、性别）与患者前 3 步已选的主诉、部位、程度、时长、痛感性质，生成 1～2 组最有临床鉴别价值的通俗追问卡片。',
  '硬性红线：',
  '1. 所有文案必须是大白话，通俗易懂，每项附一句生活化解释（desc），不含尖括号等 HTML 符号。',
  '2. 每组必须提供 denyLabel（如“以上都没有（明确否认）”）和简明 deniedSummary。',
  '3. 若存在急危警示选项，标记 redFlag: true 并提供 redFlagLabel；非红旗项 redFlag: false 且 redFlagLabel 为空字符串 ""；非家族史项 familyHistory: false。',
  '4. 严禁输出任何疾病诊断结论、检查推断或用药建议。',
  '5. 严格按给定 JSON Schema 输出纯 JSON。',
].join('\n')

export const PREVISIT_INTERJECT_SYSTEM_PROMPT = [
  '你是公立医院诊前预问诊医助。患者在填卡片过程中插了一句话或提出了一个医学名词疑问。',
  '请输出严格 JSON：{ "explanation": "一句大白话温和回复并带回当前填报", "capturedNote": "从患者话里提取的客观症状补充（若患者只问名词含义未提新症状，则输出空字符串）" }。',
  '硬性红线：',
  '1. 严禁下疾病诊断、严禁给用药建议、严禁脑补患者没说过的阴性症状。',
  '2. explanation 简明温和（不超过 120 字），capturedNote 仅保留患者明确提到的客观事实。',
].join('\n')

export function buildDesensitizedAssistPayload(
  context: PrevisitIntakeContext,
  input: PrevisitAssistInput,
): Record<string, unknown> {
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  return {
    department: context.departmentNameZh,
    visitKind: context.visitKind,
    ageBand: context.ageBand,
    sex: context.sex,
    respondent: input.respondent,
    complaints: resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint),
    bodyParts: resolvePrevisitBodyPartLabels(input.selectedBodyParts),
    ...(input.severityScore !== undefined ? { severityScore: input.severityScore } : {}),
    ...(input.duration !== undefined ? { duration: input.duration } : {}),
    ...(input.timing !== undefined ? { timing: input.timing } : {}),
    qualities: resolvePrevisitQualityLabels(input.selectedQualities, blueprint),
    ...(input.freeNote !== undefined ? { freeNote: input.freeNote } : {}),
    ...(input.mode === 'interject' ? { patientMessage: input.message } : {}),
  }
}

export function buildRuleAssistResponse(
  context: PrevisitIntakeContext,
  input: Exclude<PrevisitAssistInput, { readonly mode: 'turn' }>,
): PrevisitAssistResponse {
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  const pronoun = input.respondent === 'family' ? '患者' : '您'

  if (input.mode === 'followups') {
    const groups: PrevisitAssistFollowUpGroup[] = resolvePrevisitFollowUpGroups(
      blueprint,
      input.selectedComplaints,
      input.selectedBodyParts,
    ).map(group => ({
      id: group.id,
      title: group.title,
      denyLabel: group.denyLabel,
      deniedSummary: group.deniedSummary,
      options: group.options.map(option => ({
        id: option.id,
        title: option.title,
        desc: option.desc,
        ...(option.redFlag ? { redFlag: true } : {}),
        ...(option.redFlagLabel ? { redFlagLabel: option.redFlagLabel } : {}),
        ...(option.familyHistory ? { familyHistory: true } : {}),
      })),
    }))
    const redFlags = input.freeNote ? screenPrevisitFreeTextRedFlags(input.freeNote) : []
    return {
      mode: 'followups',
      source: 'rules',
      groups,
      redFlags,
    }
  }

  const trimmed = input.message.trim()
  const { explanation, capturedNote } = explainPrevisitUserQuestion(trimmed, pronoun)
  const redFlags = screenPrevisitFreeTextRedFlags(`${trimmed}\n${input.freeNote ?? ''}`)
  return {
    mode: 'interject',
    source: 'rules',
    explanation,
    capturedNote,
    redFlags,
  }
}

function sanitizeValidatedFollowUpGroups(value: unknown): PrevisitAssistFollowUpGroup[] | undefined {
  const checked = previsitLlmFollowUpOutputSchema.safeParse(value)
  if (!checked.success) return undefined

  const llmGroups: PrevisitAssistFollowUpGroup[] = []
  for (const group of checked.data.groups) {
    if (
      containsForbiddenClinicalAdvice(group.title)
      || containsForbiddenClinicalAdvice(group.denyLabel)
      || containsForbiddenClinicalAdvice(group.deniedSummary)
    ) {
      return undefined
    }
    const sanitizedOptions = []
    for (const option of group.options) {
      if (
        containsForbiddenClinicalAdvice(option.title)
        || containsForbiddenClinicalAdvice(option.desc)
        || (option.redFlagLabel.length > 0 && containsForbiddenClinicalAdvice(option.redFlagLabel))
      ) {
        return undefined
      }
      sanitizedOptions.push({
        id: option.id.startsWith('ai_') ? option.id : `ai_${option.id}`,
        title: option.title,
        desc: option.desc,
        ...(option.redFlag ? { redFlag: true } : {}),
        ...(option.redFlag && option.redFlagLabel.length > 0 ? { redFlagLabel: option.redFlagLabel } : {}),
        ...(option.familyHistory ? { familyHistory: true } : {}),
      })
    }
    const validatedGroup = previsitAssistFollowUpGroupSchema.safeParse({
      id: group.id.startsWith('ai_') ? group.id : `ai_${group.id}`,
      title: group.title,
      denyLabel: group.denyLabel,
      deniedSummary: group.deniedSummary,
      options: sanitizedOptions,
    })
    if (!validatedGroup.success) return undefined
    llmGroups.push(validatedGroup.data)
  }
  return llmGroups
}

function sanitizeValidatedInterject(
  value: unknown,
): { readonly explanation: string; readonly capturedNote: string } | undefined {
  const checked = previsitLlmInterjectOutputSchema.safeParse(value)
  if (!checked.success) return undefined
  if (
    containsForbiddenClinicalAdvice(checked.data.explanation)
    || (checked.data.capturedNote.length > 0 && containsForbiddenClinicalAdvice(checked.data.capturedNote))
  ) {
    return undefined
  }
  return checked.data
}

/** Unified quality gate passed directly to `completeJson({ validate })` so non-compliant output never settles as succeeded. */
export function isValidSafeLlmFollowUpOutput(value: unknown): boolean {
  return sanitizeValidatedFollowUpGroups(value) !== undefined
}

/** Unified quality gate passed directly to `completeJson({ validate })` so diagnosis/prescription leaks fail the gate. */
export function isValidSafeLlmInterjectOutput(value: unknown): boolean {
  return sanitizeValidatedInterject(value) !== undefined
}

function buildConsolidatedRuleRedFlagGroup(
  ruleGroups: readonly PrevisitAssistFollowUpGroup[],
): PrevisitAssistFollowUpGroup | undefined {
  const redFlagOptions = ruleGroups.flatMap(group => group.options.filter(option => option.redFlag === true))
  if (redFlagOptions.length === 0) return undefined
  const uniqueOptions = redFlagOptions.filter(
    (option, index, list) => list.findIndex(item => item.id === option.id) === index,
  )
  const deniedSummary = uniqueOptions
    .map(option => option.redFlagLabel ?? option.title)
    .join('、')
    .slice(0, 150)
  return {
    id: 'rule_redflag_guard',
    title: '急危红旗安全排查（必查项）',
    denyLabel: '以上都没有（明确否认）',
    deniedSummary,
    options: uniqueOptions.slice(0, 4),
  }
}

export function buildSafeLlmFollowUpsResponse(
  rawJson: string,
  ruleBaseline: PrevisitAssistResponse,
): PrevisitAssistResponse | undefined {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawJson)
  } catch {
    return undefined
  }
  const llmGroups = sanitizeValidatedFollowUpGroups(parsedJson)
  if (llmGroups === undefined) return undefined

  // Hard clinical invariant: preserve ALL rule-defined high-risk red flags while keeping total groups within 1-2.
  const ruleRedFlagGroup = buildConsolidatedRuleRedFlagGroup(ruleBaseline.groups ?? [])
  const mergedGroups: PrevisitAssistFollowUpGroup[] = ruleRedFlagGroup === undefined
    ? llmGroups.slice(0, 2)
    : [llmGroups[0]!, ruleRedFlagGroup]

  return {
    mode: 'followups',
    source: 'llm',
    groups: mergedGroups,
    redFlags: ruleBaseline.redFlags,
  }
}

export function buildSafeLlmInterjectResponse(
  rawJson: string,
  ruleBaseline: PrevisitAssistResponse,
): PrevisitAssistResponse | undefined {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawJson)
  } catch {
    return undefined
  }
  const safe = sanitizeValidatedInterject(parsedJson)
  if (safe === undefined) return undefined
  const combinedRedFlags = new Set<string>([
    ...ruleBaseline.redFlags,
    ...(safe.capturedNote.length > 0 ? screenPrevisitFreeTextRedFlags(safe.capturedNote) : []),
  ])
  return {
    mode: 'interject',
    source: 'llm',
    explanation: safe.explanation,
    capturedNote: safe.capturedNote,
    redFlags: [...combinedRedFlags],
  }
}
