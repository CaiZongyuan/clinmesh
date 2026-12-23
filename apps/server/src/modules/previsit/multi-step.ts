import { createHash } from 'node:crypto'
import { z } from 'zod'
import { recognitionSchema, type DocumentRecognition, type PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import type { PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import type { PrevisitTurn, PrevisitWidget } from '@clinmesh/contracts/previsit-turn'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import {
  CommandConflictError,
  DEFAULT_AI_TIMEOUT_MS,
  type KernelModelExecutionPort,
  type PrevisitMultiStepToolDef,
  type PrevisitMultiStepToolExecutionResult,
} from '../../kernel/index.ts'
import type { DiseasePackDeclarationReadPort } from '../clinical-evidence/ports.ts'
import type { PatientChannelSession } from '../identity/ports.ts'
import { PrevisitCandidateWorkspace } from './candidates.ts'
import { emptyProcessing } from './diagnostics.ts'
import { buildDeterministicFallback } from './deterministic-fallback.ts'
import type { FallbackReason } from './fallback.ts'
import { adaptCrossSpecialtyKnowledge } from './knowledge.ts'
import { guardRule, unsafe } from './output-guard.ts'
import { computeTopicTracking, selectPrevisitSkills, type PrevisitTopicTracking } from './skills.ts'
import type { Suggestion, TurnContext } from './turn.ts'
import { validateAndBuildWidget } from './widgets.ts'

export interface MultiStepSuspectedRiskDraft {
  readonly quote: string
  readonly label: string
}

const SCOPE_DISCLAIMER_REPLY = '我只负责帮您整理诊前情况，诊断、用药和治疗方案需要由接诊医生当面为您判断。请问还有其他想补充给医生的情况吗？'

const MATERIAL_CONTEXT_INSTRUCTION = [
  '[material-recognition-guard] 授权外院资料识别摘录仅作诊前核实参考，必须严格区分来源类别：',
  '- external-report-excerpt（外院报告摘录）：未经接诊医生核对原件，仅作核实参考，不得下诊断或直接当作已确认临床结论。',
  '- medication-box-packaging-unverified（药盒包装待核实）：仅展示包装信息与规格；严禁凭药盒直接调用 stage_visit_fact 暂存任何在用药（med.*）就诊事实，必须先向患者单独核实是否正在服用、服用频率与每次剂量。',
  '- prescription-unverified（外院处方待核实）：处方记录不证明当前实际在用，须先核实实际服用情况。',
  '- 已撤回、无关（irrelevant）或无法识别（unrecognized）的资料不会进入上下文，严禁继续引用或推测其内容。',
].join('\n')

const CONFIRMED_USE_RE = /(?:在吃|正在吃|每天|每日|一次|两次|三次|早晚|服用|吃着|用着|按时吃|续开|继续吃|在用|一直吃|口服|(?:\d|[一二两三四五六半])\s*(?:片|粒|颗|袋|支|滴|mg|毫克))/iu

function parseRecordRecognition(record: Extract<PrevisitRecord, { type: 'document' }>): DocumentRecognition | undefined {
  if (!record.recognitionJson) return undefined
  try {
    return recognitionSchema.safeParse(JSON.parse(record.recognitionJson)).data
  } catch {
    return undefined
  }
}

function isExcludedMaterialRecord(record: PrevisitRecord): boolean {
  if (record.type !== 'document') return false
  const rec = parseRecordRecognition(record)
  const category = rec?.category ?? record.category
  return category === 'irrelevant' || category === 'unrecognized' || rec?.relevant === false
}

function buildAuthorizedMaterialContext(records: readonly PrevisitRecord[]) {
  const filteredRecords = records.filter(record => !isExcludedMaterialRecord(record))
  const materialExcerpts = filteredRecords.flatMap(record => {
    if (record.type !== 'document' || record.origin !== 'external') return []
    const rec = parseRecordRecognition(record)
    const category = rec?.category ?? record.category ?? 'other'
    const summary = rec?.summary ?? record.summary
    const sourceKind = category === 'report'
      ? 'external-report-excerpt' as const
      : category === 'medication-box'
        ? 'medication-box-packaging-unverified' as const
        : category === 'prescription'
          ? 'prescription-unverified' as const
          : 'external-document-unverified' as const
    const usageConstraint = category === 'medication-box'
      ? '仅展示药盒包装信息；严禁直接暂存在用药(med.*)就诊事实，必须先向患者核实是否在用、频率与剂量。'
      : category === 'prescription'
        ? '处方记录不能证明实际在用，须先核实实际服用情况。'
        : '外院资料未经接诊医生核对原件，仅作核实参考，不得下诊断。'
    return [{
      documentId: record.id,
      name: record.name,
      source: record.source,
      date: record.date,
      sourceKind,
      category,
      verificationRequired: true as const,
      usageConstraint,
      ...(summary ? { summary } : {}),
      ...(rec?.reportKind ? { reportKind: rec.reportKind } : {}),
      ...(rec?.reportItems ? { reportItems: rec.reportItems } : {}),
      ...(rec?.medications ? { medications: rec.medications } : {}),
    }]
  })
  return { filteredRecords, materialExcerpts }
}

const stageFactArgsSchema = z.strictObject({
  candidateId: z.string().min(1).max(128).optional(),
  factId: z.string().min(1).max(128).optional(),
  subject: z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative']).optional(),
  concept: z.string().min(1).max(128),
  conceptName: z.string().min(1).max(40).optional(),
  status: z.enum(['present', 'absent', 'unknown', 'not-asked']),
  unknownReason: z.enum(['unsure', 'declined']).optional(),
  q: z.record(z.string(), z.unknown()).optional(),
  clearQ: z.array(z.string()).optional(),
  time: z.string().max(4000).nullable(),
  quote: z.string().min(1).max(4000),
})

const removeCandidateArgsSchema = z.strictObject({
  candidateId: z.string().min(1).max(128),
})

const stageClueArgsSchema = z.strictObject({
  title: z.string().min(1).max(240),
  quote: z.string().min(1).max(4000),
})

const suspectedRiskArgsSchema = z.strictObject({
  quote: z.string().min(1).max(4000),
  label: z.string().trim().min(1).max(120),
})

const readKnowledgeArgsSchema = z.strictObject({
  collections: z.array(z.string().max(128)).max(32).optional(),
})

const selectWidgetArgsSchema = z.strictObject({
  topic: z.string().trim().min(1).max(160).optional(),
  widget: z.unknown().optional(),
  speakingFor: z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative']).optional(),
  chiefComplaint: z.string().trim().min(1).max(240).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
  questions: z.array(z.string().trim().min(1).max(4000)).max(64).optional(),
  departmentMismatch: z.string().trim().min(1).max(400).optional(),
  intents: z.array(z.enum(['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'])).max(5).optional(),
})

const keepQuestionArgsSchema = z.strictObject({
  questions: z.array(z.string().trim().min(1).max(4000)).max(64).optional(),
  intents: z.array(z.enum(['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'])).max(5).optional(),
})

const finishIntakeArgsSchema = z.strictObject({
  closure: z.enum(['clear', 'low-yield', 'declined', 'calling']).optional(),
  chiefComplaint: z.string().trim().min(1).max(240).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
})

const TOOL_DEFS: readonly PrevisitMultiStepToolDef[] = [
  {
    name: 'read_knowledge',
    description: '按当前挂号与患者自述只读检索跨科采集参考，不含专病包名与未授权既往',
    parameters: {
      type: 'object',
      properties: {
        collections: { type: 'array', items: { type: 'string' }, description: '要检索的采集集合标识列表' },
      },
    },
  },
  {
    name: 'stage_visit_fact',
    description: '暂存本轮新增或修订的候选就诊事实（仅在整轮提交事务内正式落库）',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: '修订本轮已有候选事实时填写其编号' },
        factId: { type: 'string', description: '修订既有就诊事实时填写其 UUID' },
        subject: { type: 'string', enum: ['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'], description: '事实归属主体' },
        concept: { type: 'string', description: '标准临床概念键（如 symptom.chest-discomfort）' },
        conceptName: { type: 'string', description: '仅自定义概念填写的中文名称' },
        status: { type: 'string', enum: ['present', 'absent', 'unknown', 'not-asked'], description: '事实状态' },
        unknownReason: { type: 'string', enum: ['unsure', 'declined'], description: '状态为 unknown 时的原因' },
        q: { type: 'object', description: '限定属性键值对象（如 onset、character、trigger、relief 等）' },
        clearQ: { type: 'array', items: { type: 'string' }, description: '需要清空的限定属性键名列表' },
        time: { type: ['string', 'null'], description: '患者原话中的时间表述，无则填 null' },
        quote: { type: 'string', description: '本轮患者原话连续引用片段' },
      },
      required: ['concept', 'status', 'time', 'quote'],
    },
  },
  {
    name: 'remove_candidate_fact',
    description: '撤回本轮误暂存的候选事实',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: '待撤回的候选事实编号' },
      },
      required: ['candidateId'],
    },
  },
  {
    name: 'stage_document_clue',
    description: '暂存患者口头提及但尚未上传的资料线索',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '资料名称' },
        quote: { type: 'string', description: '本轮患者原话连续引用' },
      },
      required: ['title', 'quote'],
    },
  },
  {
    name: 'mark_suspected_risk',
    description: '仅向医生端重点展示的疑似风险及原话引用，不触发患者告警或队列变更',
    parameters: {
      type: 'object',
      properties: {
        quote: { type: 'string', description: '本轮患者原话连续引用' },
        label: { type: 'string', description: '简短风险提示标签' },
      },
      required: ['quote', 'label'],
    },
  },
  {
    name: 'select_question_widget',
    description: '选定下一问主题与受控交互控件，结束工具阶段并输出患者回复',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '下一问主题键（简短英文/点分标识）' },
        widget: {
          type: 'object',
          description: '受控交互控件对象；支持 kind 为 free_text/single_choice/multi_choice/timeline/number/scale/body_atlas/medication/document/conflict，均含 id 与 title，选项类含 options 数组（每项含 id 与 label）',
        },
        speakingFor: { type: 'string', enum: ['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'], description: '如患者明确切换代填主体则填写' },
        chiefComplaint: { type: 'string', description: '面向医生的简短主诉概括' },
        summary: { type: 'string', description: '面向医生的第三人称最新摘要' },
        questions: { type: 'array', items: { type: 'string' }, description: '患者想问医生的原话列表' },
        departmentMismatch: { type: 'string', description: '若症状与挂号科室明显不符则填写提示' },
        intents: { type: 'array', items: { type: 'string', enum: ['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'] }, description: '本轮有效就诊意图列表' },
      },
    },
    terminal: true,
  },
  {
    name: 'keep_question',
    description: '中途答疑或解释填写方式，保留原问题与控件继续问诊',
    parameters: {
      type: 'object',
      properties: {
        questions: { type: 'array', items: { type: 'string' }, description: '患者提问原话列表' },
        intents: { type: 'array', items: { type: 'string', enum: ['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'] }, description: '本轮有效就诊意图列表' },
      },
    },
    terminal: true,
  },
  {
    name: 'finish_intake',
    description: '收尾或应患者要求提前结束，生成 final_review 核对清单',
    parameters: {
      type: 'object',
      properties: {
        closure: { type: 'string', enum: ['clear', 'low-yield', 'declined', 'calling'], description: '收尾原因' },
        chiefComplaint: { type: 'string', description: '面向医生的最终主诉概括' },
        summary: { type: 'string', description: '面向医生的最终第三人称摘要' },
      },
    },
    terminal: true,
  },
]

function hashKey(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

export interface MultiStepContext extends TurnContext {
  readonly previousTracking?: PrevisitTopicTracking | undefined
}

export async function suggestMultiStep(
  runtime: KernelModelExecutionPort,
  declarations: DiseasePackDeclarationReadPort,
  session: PatientChannelSession,
  view: PrevisitTaskView,
  text: string,
  respondent: 'self' | 'family',
  context: MultiStepContext = {},
): Promise<Suggestion> {
  const rejected: string[] = []
  const baseResult = { rejected, revision: view.revision, expectedVersion: view.visitFacts.version }
  const initialTracking = computeTopicTracking(view, context.previousTracking, [], text)
  const { skillIds, instructions } = selectPrevisitSkills({
    departmentCode: context.departmentCode,
    departmentName: context.registration?.department,
    revisit: context.revisit,
    latestText: text,
    view,
    tracking: initialTracking,
  })
  const knowledgeBase = adaptCrossSpecialtyKnowledge(
    declarations,
    session,
    {
      registration: context.registration ?? view.registration,
      departmentCode: context.departmentCode,
      clinicCode: context.clinicCode,
      ...(context.revisit !== undefined ? { revisit: context.revisit } : {}),
    },
    [],
    text,
  )
  const forbiddenTerms = [...new Set([...(context.forbiddenTerms ?? []), ...knowledgeBase.forbiddenTerms])]
  const { filteredRecords: authorizedRecords, materialExcerpts } = buildAuthorizedMaterialContext(context.records ?? [])
  const hasMedicationBox = materialExcerpts.some(item => item.sourceKind === 'medication-box-packaging-unverified')
  const fullInstructions = `${instructions}\n${MATERIAL_CONTEXT_INSTRUCTION}`
  const visibleFactIds = new Set(view.visitFacts.facts.map(fact => fact.factId))

  const turnNumber = 1 + view.messages.filter(message => message.sessionId === session.sessionId).length
  const workspace = new PrevisitCandidateWorkspace({
    sessionId: session.sessionId,
    turn: turnNumber,
    text,
    expectedFactsVersion: view.visitFacts.version,
    baseFacts: view.visitFacts.facts,
    baseClues: view.visitFacts.clues,
    defaultSubject: view.speakingFor ?? (respondent === 'family' ? 'relative' : 'self'),
  })

  const suspectedRisks: MultiStepSuspectedRiskDraft[] = []
  let selectedTerminal: 'select_question_widget' | 'keep_question' | 'finish_intake' | undefined
  let selectedWidget: PrevisitWidget | null = view.latestTurn?.widget ?? null
  let selectedGap: string | null = view.latestTurn?.nextTarget ?? null
  let closure: PrevisitTurn['closure'] = null
  let speakingFor: VisitFact['subject'] | undefined
  let chiefComplaint: string | undefined
  let summary: string | undefined
  let questions: string[] = []
  let departmentMismatch: string | undefined
  let intents: PrevisitTurn['intents'] = []
  const extraAskedTopics: string[] = []

  const safeText = (value: string | undefined) => {
    if (!value) return undefined
    if (unsafe(value, forbiddenTerms)) {
      rejected.push('summary')
      return undefined
    }
    return value
  }

  const executeTool = (name: string, args: unknown): PrevisitMultiStepToolExecutionResult => {
    if (name === 'read_knowledge') {
      const parsed = readKnowledgeArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'read_knowledge 参数无效' } }
      const adapted = adaptCrossSpecialtyKnowledge(
        declarations,
        session,
        {
          registration: context.registration ?? view.registration,
          departmentCode: context.departmentCode,
          clinicCode: context.clinicCode,
          ...(context.revisit !== undefined ? { revisit: context.revisit } : {}),
        },
        parsed.data.collections ?? [],
        [text, ...view.messages.map(item => item.text)].join(' '),
      )
      return {
        result: {
          matched: adapted.matched,
          conceptHints: adapted.conceptHints,
          guidance: adapted.guidance,
        },
      }
    }

    if (name === 'stage_visit_fact') {
      const parsed = stageFactArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'stage_visit_fact 参数无效' } }
      if (
        hasMedicationBox
        && parsed.data.concept.startsWith('med.')
        && parsed.data.status === 'present'
        && !CONFIRMED_USE_RE.test(parsed.data.quote)
      ) {
        rejected.push('change')
        return {
          error: true,
          result: {
            ok: false,
            code: 'MEDICATION_BOX_UNVERIFIED',
            message: '仅凭药盒包装或上传照片不能暂存在用药事实，请先向患者核实是否正在服用、频率与剂量',
          },
        }
      }
      const receipt = workspace.stageChange({
        ...parsed.data,
        q: parsed.data.q as VisitFact['q'] | undefined,
        clearQ: parsed.data.clearQ as readonly (keyof VisitFact['q'])[] | undefined,
      })
      if (!receipt.ok) {
        rejected.push('change')
        return { error: true, result: receipt }
      }
      const snap = workspace.snapshot()
      const updatedView: PrevisitTaskView = {
        ...view,
        visitFacts: {
          version: snap.expectedFactsVersion,
          facts: [...snap.previewFacts],
          clues: [...snap.clues],
        },
      }
      const nextTracking = computeTopicTracking(updatedView, initialTracking, extraAskedTopics, text)
      return {
        result: {
          ...receipt,
          previewFacts: snap.previewFacts,
          pendingTopics: nextTracking.pendingTopics,
        },
      }
    }

    if (name === 'remove_candidate_fact') {
      const parsed = removeCandidateArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'remove_candidate_fact 参数无效' } }
      const receipt = workspace.removeCandidate(parsed.data.candidateId)
      return receipt.ok ? { result: receipt } : { error: true, result: receipt }
    }

    if (name === 'stage_document_clue') {
      const parsed = stageClueArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'stage_document_clue 参数无效' } }
      const receipt = workspace.stageClue(parsed.data)
      if (!receipt.ok) {
        rejected.push('clue')
        return { error: true, result: receipt }
      }
      return { result: receipt }
    }

    if (name === 'mark_suspected_risk') {
      const parsed = suspectedRiskArgsSchema.safeParse(args)
      if (!parsed.success || !text.includes(parsed.data.quote) || unsafe(parsed.data.label, forbiddenTerms)) {
        rejected.push('risk')
        return { error: true, result: { error: '疑似风险引用必须来自本轮原话且标签合规' } }
      }
      if (suspectedRisks.length >= 32) {
        return { error: true, result: { error: '本轮疑似风险数量已达上限' } }
      }
      suspectedRisks.push({ quote: parsed.data.quote, label: parsed.data.label })
      return { result: { ok: true, recordedForDoctorOnly: true } }
    }

    if (name === 'select_question_widget') {
      const parsed = selectWidgetArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'select_question_widget 参数无效' } }
      let builtWidget: PrevisitWidget | null = null
      if (parsed.data.widget !== undefined && parsed.data.widget !== null) {
        const snap = workspace.snapshot()
        const previewIds = new Set([...visibleFactIds, ...snap.previewFacts.map(item => item.factId)])
        const checked = validateAndBuildWidget(parsed.data.widget, {
          forbiddenTerms,
          authorizedRecords,
          visibleFactIds: previewIds,
        })
        if (!checked.ok) {
          rejected.push('widget')
          return { error: true, result: { error: `控件校验失败：${checked.reason}` } }
        }
        builtWidget = checked.widget
      }
      selectedTerminal = 'select_question_widget'
      selectedWidget = builtWidget
      selectedGap = parsed.data.topic && !unsafe(parsed.data.topic, forbiddenTerms) ? parsed.data.topic : null
      if (selectedGap) extraAskedTopics.push(selectedGap)
      speakingFor = parsed.data.speakingFor
      chiefComplaint = safeText(parsed.data.chiefComplaint)
      summary = safeText(parsed.data.summary)
      departmentMismatch = safeText(parsed.data.departmentMismatch)
      questions = (parsed.data.questions ?? []).filter(q => text.includes(q))
      intents = parsed.data.intents ?? []
      return {
        terminal: true,
        result: { selected: name, topic: selectedGap, widgetKind: builtWidget?.kind ?? null },
      }
    }

    if (name === 'keep_question') {
      const parsed = keepQuestionArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'keep_question 参数无效' } }
      selectedTerminal = 'keep_question'
      selectedWidget = view.latestTurn?.widget ?? null
      selectedGap = view.latestTurn?.nextTarget ?? null
      questions = (parsed.data.questions ?? []).filter(q => text.includes(q))
      intents = parsed.data.intents ?? ['intent.question']
      return {
        terminal: true,
        result: { selected: name, keptWidgetKind: selectedWidget?.kind ?? null },
      }
    }

    if (name === 'finish_intake') {
      const parsed = finishIntakeArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'finish_intake 参数无效' } }
      selectedTerminal = 'finish_intake'
      closure = parsed.data.closure ?? 'clear'
      selectedGap = null
      selectedWidget = {
        kind: 'final_review',
        id: 'final_review',
        title: '核对诊前记录',
        prompt: '请核对以下自述内容，确认无误后提交给接诊医生，也可以继续补充。',
      }
      chiefComplaint = safeText(parsed.data.chiefComplaint)
      summary = safeText(parsed.data.summary)
      return {
        terminal: true,
        result: { selected: name, closure },
      }
    }

    return { error: true, result: { error: `未知工具: ${name}` } }
  }

  const taskKey = hashKey([session.workspaceId, session.epoch, session.scopeId, session.patientId])
  const requestId = hashKey([taskKey, view.revision, view.visitFacts.version, session.sessionId, text])
  const budgetMs = 2 * (runtime.aiTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS)
  const timeoutSignal = runtime.createGenerationSignal?.(budgetMs) ?? AbortSignal.timeout(budgetMs)
  const signal = context.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal

  const payload = JSON.stringify({
    text,
    respondent,
    speakingFor: view.speakingFor,
    registration: context.registration ?? view.registration,
    records: authorizedRecords,
    materialExcerpts,
    visitFacts: view.visitFacts,
    tracking: initialTracking,
    messages: view.messages.slice(-14).map((msg, idx) => ({
      turn: msg.turn,
      text: msg.text,
      reply: view.turns[idx]?.reply,
      gap: view.turns[idx]?.gap,
    })),
  })

  const outcome = await runtime.executePrevisitMultiStepTurn!({
    taskKey,
    requestId,
    workspaceId: session.workspaceId,
    epoch: session.epoch,
    sessionId: session.sessionId,
    instructions: fullInstructions,
    userPayload: payload,
    tools: TOOL_DEFS,
    executeTool,
    signal,
    maxSteps: 6,
    maxToolCalls: 12,
    skills: skillIds,
    onProgress: context.onProgress,
    onPreview: context.onPreview,
    validatePreview: preview => !unsafe(preview, forbiddenTerms),
    validateFinalReply: reply => !unsafe(reply, forbiddenTerms),
  })

  if (outcome.status === 'preview_mismatch') {
    throw new CommandConflictError('回复预览与最终结果不一致，已保留输入请重试')
  }
  if (outcome.status === 'aborted') {
    if (outcome.previewEmitted) {
      throw new CommandConflictError('生成已中断，已保留输入请重试')
    }
    return { ...baseResult, rejected: [...rejected, 'unavailable'], fallbackReason: { category: 'cancelled' } }
  }
  if (outcome.status !== 'completed') {
    // 仅在首段预览前启用确定性降级。若已发预览则中断提交，绝不拼接第二套回答。
    if (outcome.previewEmitted) {
      throw new CommandConflictError('生成中断，已保留输入请重试')
    }
    // 最终文案触发安全守卫但未发出预览时，若已选定终端工具则替换为职责声明而非丢弃本轮事实。
    if (outcome.status === 'invalid_format' && outcome.reason === 'final_reply_guard' && selectedTerminal) {
      rejected.push('reply')
      const candidateWrite = workspace.buildCommitWrite()
      const processing = emptyProcessing()
      processing.candidates = workspace.snapshot().candidates.length
      processing.accepted = processing.candidates
      processing.replyGuard = 'diagnosis'
      const trackingPatch = computeTopicTracking(
        {
          ...view,
          visitFacts: {
            version: view.visitFacts.version,
            facts: [...workspace.snapshot().previewFacts],
            clues: [...workspace.snapshot().clues],
          },
        },
        initialTracking,
        extraAskedTopics,
        text,
      )
      return {
        ...baseResult,
        processing,
        candidateWrite,
        widget: selectedWidget,
        suspectedRisks,
        trackingPatch,
        output: {
          reply: SCOPE_DISCLAIMER_REPLY,
          gap: selectedGap,
          guides: [],
          card: null,
          intents,
          changes: [],
          needsOnsite: false,
          closure,
          ...(speakingFor !== undefined ? { speakingFor } : {}),
          ...(chiefComplaint !== undefined ? { chiefComplaint } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(questions.length > 0 ? { questions } : {}),
          ...(departmentMismatch !== undefined ? { departmentMismatch } : {}),
        },
      }
    }

    const fallbackReason: FallbackReason = outcome.status === 'budget_exhausted'
      ? { category: 'agent' }
      : outcome.status === 'invalid_format'
        ? { category: 'invalid-response' }
        : { category: 'provider' }
    const fallback = buildDeterministicFallback({
      text,
      view,
      tracking: initialTracking,
      reason: fallbackReason,
      forbiddenTerms,
    })
    return {
      ...baseResult,
      rejected: [...rejected, 'unavailable'],
      fallbackReason,
      fallbackTurn: {
        reply: fallback.reply,
        widget: fallback.widget,
        gap: fallback.gap,
      },
      trackingPatch: computeTopicTracking(view, initialTracking, fallback.gap ? [fallback.gap] : [], text),
    }
  }

  const guardHit = guardRule(outcome.reply, forbiddenTerms)
  const finalReply = guardHit ? SCOPE_DISCLAIMER_REPLY : outcome.reply
  if (guardHit) rejected.push('reply')
  const candidateWrite = workspace.buildCommitWrite()
  const processing = emptyProcessing()
  processing.candidates = workspace.snapshot().candidates.length
  processing.accepted = processing.candidates
  if (guardHit) processing.replyGuard = guardHit

  const trackingPatch = computeTopicTracking(
    {
      ...view,
      visitFacts: {
        version: view.visitFacts.version,
        facts: [...workspace.snapshot().previewFacts],
        clues: [...workspace.snapshot().clues],
      },
    },
    initialTracking,
    extraAskedTopics,
    text,
  )

  return {
    ...baseResult,
    processing,
    candidateWrite,
    widget: selectedWidget,
    suspectedRisks,
    trackingPatch,
    output: {
      reply: finalReply,
      gap: selectedGap,
      guides: [],
      card: null,
      intents,
      changes: [],
      needsOnsite: false,
      closure,
      ...(speakingFor !== undefined ? { speakingFor } : {}),
      ...(chiefComplaint !== undefined ? { chiefComplaint } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(questions.length > 0 ? { questions } : {}),
      ...(departmentMismatch !== undefined ? { departmentMismatch } : {}),
    },
  }
}
