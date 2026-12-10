import { afterEach, describe, expect, it } from 'vitest'
import { normalizeContext, type AssistantMessage, type TranscriptContext } from '@earendil-works/pi-ai'
import type { DiseasePackPreload } from '@clinmesh/contracts/disease-pack-preload'
import { ClinMeshProviderRegistry, INTERNAL_PROVIDER_IDS } from '../src/infrastructure/agents/byok-provider-resolver.ts'

const registries: ClinMeshProviderRegistry[] = []

afterEach(async () => {
  await Promise.all(registries.splice(0).map(registry => registry.close()))
})

function createMock() {
  const registry = new ClinMeshProviderRegistry({ mockTokensPerSecond: 1_000_000 })
  registries.push(registry)
  const model = registry.models.getModel(INTERNAL_PROVIDER_IDS.mock, 'mock-clinmesh-v1')!
  return (context: TranscriptContext) => registry.models.completeSimple(model, context)
}

function ambientContext(patientText = '今天胸口闷痛六小时'): TranscriptContext {
  const meta = { kind: 'ambient-consultation', turnSequenceFrom: 1, turnSequenceTo: 3, roundNumber: 2, previewText: '没有其他不舒服' }
  return normalizeContext({
    messages: [{
      role: 'user', timestamp: 1,
      content: `<!--CLINMESH_AMBIENT_EVENT:${JSON.stringify(meta)}-->\n【伴随模式】\n### 本轮新增医患对话\n[seq=1 id=turn-chest] 患者(合成患者): ${patientText}\n[seq=2 id=turn-question] 医生: 还有其他不舒服吗？\n[seq=3 id=turn-neutral] 患者(合成患者): 没有其他不舒服\n### 当前 12 字段病历草稿现状\n- 过敏史(allergyHistory): 【未填】\n### 候选专病与确定性临床快照（零模型只读）\n- 可用于预加载的线索概念：symptom:chest-pain、symptom:chest-tightness`,
    }],
  })
}

function toolCall(message: AssistantMessage, name: string) {
  return message.content.find(part => part.type === 'toolCall' && part.name === name)
}

function withToolResults(context: TranscriptContext, response: AssistantMessage, payloads: Record<string, unknown>, failedTool?: string): TranscriptContext {
  return {
    ...context,
    messages: [...context.messages, response, ...response.content.flatMap(part => part.type === 'toolCall' ? [{
      role: 'toolResult' as const, toolCallId: part.id, toolName: part.name,
      content: [{ type: 'text' as const, text: JSON.stringify(payloads[part.name] ?? { ok: true }) }],
      isError: part.name === failedTool, timestamp: 2,
    }] : [])],
  }
}

const preload: DiseasePackPreload = {
  packId: 'synthetic-pulmonary', packVersion: '1', titleZh: '合成排查辅助', titleEn: 'Synthetic Workup',
  reasonZh: '当前症状待排', sourceRevision: 3, clueIds: ['clue-chest'], hasConflictingEvidence: false,
  sourceRefs: [{ turnId: 'turn-chest', sequence: 1, speaker: 'patient', quote: '今天胸口闷痛六小时' }],
  questionnaireItems: [{ code: 'synthetic-smoking', labelZh: '近期烟草接触', valueType: 'text' }],
  ruleOutChecklist: [{ id: 'synthetic-checklist', titleZh: '合成排查清单', actionHintZh: '请结合临床核实', checkItems: [{ id: 'synthetic-ecg', labelZh: '合成心电检查', purposeZh: '核实风险', requiredItemCodes: ['SYNTH-ECG'] }] }],
  topicIds: ['acute-chest-pain-acs'], confusablePackIds: [],
}

describe('Mock provider consultation preload', () => {
  it('keeps a current patient symptom separate from a historical family condition in the same reply', async () => {
    const result = await createMock()(ambientContext('我今天胸痛，父亲以前心梗'))
    expect(toolCall(result, 'record_consultation_clues')).toMatchObject({ arguments: { clues: [{
      conceptCode: 'symptom:chest-pain', assertion: 'present', subject: 'patient', temporality: 'current', speechAct: 'statement',
      sourceRefs: [{ turnId: 'turn-chest', quote: '我今天胸痛' }],
    }] } })
  })

  it('keeps a family symptom separate from an explicitly denied patient symptom', async () => {
    const result = await createMock()(ambientContext('父亲胸痛，我没有胸痛'))
    expect(toolCall(result, 'record_consultation_clues')).toMatchObject({ arguments: { clues: [
      {
        conceptCode: 'symptom:chest-pain', assertion: 'present', subject: 'family', temporality: 'current',
        sourceRefs: [{ turnId: 'turn-chest', quote: '父亲胸痛' }],
      },
      {
        conceptCode: 'symptom:chest-pain', assertion: 'absent', subject: 'patient', temporality: 'current',
        sourceRefs: [{ turnId: 'turn-chest', quote: '我没有胸痛' }],
      },
    ] } })
  })

  it.each([
    { reply: '我父亲以前心梗，胸痛胸闷', subject: 'family', temporality: 'historical', quote: '胸痛胸闷' },
    { reply: '父亲以前心梗，今天胸痛胸闷', subject: 'family', temporality: 'current', quote: '今天胸痛胸闷' },
    { reply: '父亲以前心梗，我胸痛胸闷', subject: 'patient', temporality: 'current', quote: '我胸痛胸闷' },
    { reply: '我以前不舒服，胸痛胸闷', subject: 'patient', temporality: 'historical', quote: '胸痛胸闷' },
    { reply: '我以前不舒服，现在胸痛胸闷', subject: 'patient', temporality: 'current', quote: '现在胸痛胸闷' },
    { reply: '父亲以前不舒服我今天胸痛胸闷', subject: 'unknown', temporality: 'unknown', quote: '父亲以前不舒服我今天胸痛胸闷' },
  ])('keeps conservative clause context for $reply', async ({ reply, subject, temporality, quote }) => {
    const result = await createMock()(ambientContext(reply))
    expect(toolCall(result, 'record_consultation_clues')).toMatchObject({ arguments: { clues: [
      { conceptCode: 'symptom:chest-pain', assertion: 'present', subject, temporality, sourceRefs: [{ turnId: 'turn-chest', quote }] },
      { conceptCode: 'symptom:chest-tightness', assertion: 'present', subject, temporality, sourceRefs: [{ turnId: 'turn-chest', quote }] },
    ] } })
  })

  it('extracts symptoms from every new patient turn instead of losing an earlier symptom in a coalesced delta', async () => {
    const result = await createMock()(ambientContext())
    expect(toolCall(result, 'record_consultation_clues')).toMatchObject({
      arguments: { clues: expect.arrayContaining([expect.objectContaining({
        conceptCode: 'symptom:chest-pain', assertion: 'present', subject: 'patient', temporality: 'current',
        sourceRefs: [{ turnId: 'turn-chest', quote: '今天胸口闷痛六小时' }],
      })]) },
    })
  })

  it('waits for the clue tool result before emitting clinical suggestions', async () => {
    const result = await createMock()(ambientContext())
    expect(toolCall(result, 'record_consultation_clues')).toBeDefined()
    expect(toolCall(result, 'emit_clinical_suggestions')).toBeUndefined()
  })

  it('uses this turn returned package questions and workup in its next clinical suggestions', async () => {
    const complete = createMock()
    const context = ambientContext()
    const first = await complete(context)
    const second = await complete(withToolResults(context, first, {
      record_consultation_clues: { ok: true, preloads: [preload] },
      macro_clinical_document_patch_draft: { ok: true, appliedLabelsZh: ['现病史'] },
    }))
    const suggestions = toolCall(second, 'emit_clinical_suggestions')
    expect(JSON.stringify(suggestions)).toContain('近期烟草接触')
    expect(JSON.stringify(suggestions)).toContain('合成心电检查')
    expect(JSON.stringify(suggestions)).toContain('待排')
    expect(toolCall(second, 'record_consultation_clues')).toBeUndefined()
  })

  it('finds symptoms on later lines of an actual patient turn and preserves the exact source quote', async () => {
    const context = ambientContext()
    const firstMessage = context.messages[0]!
    if (firstMessage.role !== 'user' || typeof firstMessage.content !== 'string') throw new Error('Expected synthetic user input')
    const result = await createMock()({ ...context, messages: [{ ...firstMessage, content: firstMessage.content.replace('今天胸口闷痛六小时', '没有其他情况。\n今天胸口闷痛六小时') }] })
    expect(toolCall(result, 'record_consultation_clues')).toMatchObject({ arguments: { clues: expect.arrayContaining([expect.objectContaining({ sourceRefs: [{ turnId: 'turn-chest', quote: '今天胸口闷痛六小时' }] })]) } })
  })

  it('keeps the original general suggestions when the current clue result has no candidate', async () => {
    const complete = createMock()
    const context = ambientContext()
    const first = await complete(context)
    const second = await complete(withToolResults(context, first, { record_consultation_clues: { ok: true, preloads: [] } }))
    expect(JSON.stringify(toolCall(second, 'emit_clinical_suggestions'))).toContain('追问药物过敏史')
    expect(JSON.stringify(second)).not.toContain('近期烟草接触')
  })

  it('reports a failed clue save without claiming a successful preload', async () => {
    const complete = createMock()
    const context = ambientContext()
    const first = await complete(context)
    const failedContext = withToolResults(context, first, { record_consultation_clues: { error: 'CONSULTATION_CLUE_SOURCE_INVALID' } }, 'record_consultation_clues')
    const second = await complete(failedContext)
    const final = await complete(withToolResults(failedContext, second, { emit_clinical_suggestions: { ok: true } }))
    const text = final.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
    expect(text).toContain('线索保存未成功')
    expect(text).not.toContain('已预加载')
    expect(toolCall(final, 'record_consultation_clues')).toBeUndefined()
  })

  it('keeps the clue-derived recommendations available even when the independent EMR draft save fails', async () => {
    const complete = createMock()
    const context = ambientContext()
    const first = await complete(context)
    const secondContext = withToolResults(context, first, {
      record_consultation_clues: { ok: true, preloads: [preload] },
      macro_clinical_document_patch_draft: { ok: false, message: 'CLINICAL_DOCUMENT_VERSION_CONFLICT' },
    }, 'macro_clinical_document_patch_draft')
    const second = await complete(secondContext)
    expect(JSON.stringify(toolCall(second, 'emit_clinical_suggestions'))).toContain('近期烟草接触')
    const final = await complete(withToolResults(secondContext, second, { emit_clinical_suggestions: { ok: true } }))
    const text = final.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
    expect(text).toContain('病历草稿保存未成功')
    expect(text).toContain('已预加载待排辅助')
  })
})
