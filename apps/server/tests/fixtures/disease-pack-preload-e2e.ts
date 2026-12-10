import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { diseasePackSchema } from '@clinmesh/contracts/disease-pack'
import { diseasePackPreloadSchema } from '@clinmesh/contracts/disease-pack-preload'
import { fauxAssistantMessage, fauxText, fauxToolCall, getSystemMessageText } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { CustomMockResponder } from '../../src/infrastructure/agents/byok-provider-resolver.ts'
import { GuidelineCorpus } from '../../src/infrastructure/sqlite/guideline-corpus.ts'
import { computeDiseasePackFingerprint, DiseasePackRegistry } from '../../src/modules/case-simulation/index.ts'
import type { GuidelineDocument } from '../../src/modules/cds/index.ts'
import type { CreateClinMeshRuntimeOptions } from '../../src/runtime.ts'

export const SYNTHETIC_PRELOAD_PACK_ID = 'synthetic-test-syndrome'
export const PRELOAD_E2E_PATIENT_REPLY = '今天胸骨后闷痛六小时，伴出汗，之前没有这种情况。'

/** Builds explicit synthetic source metadata while retaining the real source validation path. */
export async function createDiseasePackPreloadTestOptions(): Promise<{
  options: Pick<CreateClinMeshRuntimeOptions,
    | 'diseasePackDirs'
    | 'diseasePacks'
    | 'diseasePackVerifyFingerprint'
    | 'registeredClinicianReviewers'
    | 'skipStartupExamVerification'
    | 'guidelineDatabasePath'
  >
  close(): Promise<void>
}> {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-preload-synthetic-'))
  try {
    const registeredClinicianReviewers: NonNullable<CreateClinMeshRuntimeOptions['registeredClinicianReviewers']> = [{
      licenseVerified: true, nameZh: '合成审核人', reviewerId: 'reviewer-syn-cardio-01', specialty: 'cardiology',
    }]
    const base = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      packDirs: [resolve(import.meta.dirname, 'disease-packs/synthetic-test-syndrome-pack')],
      registeredClinicianReviewers,
    }).getEffective(SYNTHETIC_PRELOAD_PACK_ID).pack
    const topicId = 'synthetic-syndrome-baseline-guidance'
    const sourceId = 'synthetic-preload-guideline-not-clinical'
    const title = 'SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL · 合成胸痛问诊资料'
    const text = 'SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL：此文本为自动化测试原创的合成资料，不代表临床指南。合成问诊出现胸痛线索时，仅展示待核实的问题、来源原话和排查资料；不得据此确认诊断、生成治疗方案或自动开立检查与处方。'
    const sha256 = createHash('sha256').update(text).digest('hex')
    const pack = diseasePackSchema.parse({
      ...base,
      manifest: { ...base.manifest, titleEn: 'Synthetic Chest Pain Review Aid', titleZh: '合成胸痛排查辅助' },
      knowledgeSnapshots: [],
      guidelineTopics: [{
        conclusionKinds: ['synthetic-question', 'synthetic-source', 'synthetic-limitation'],
        generationRule: 'SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL：仅核对合成问诊资料，不生成临床建议。',
        id: topicId,
        limitations: ['SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL：仅供自动化验收，不可用于临床决策。'],
        matchTerms: ['合成胸痛', '胸痛'],
        navigation: '核对合成患者的症状时间与原话；所有资料均仅供自动化验收。',
        references: [{ fragments: [text], page: 1, sha256, sourceId, title, version: 'synthetic-1' }],
        specialty: 'synthetic-medicine',
        titleEn: 'Synthetic Chest Pain Dialogue Review',
        titleZh: '合成胸痛问诊资料（仅供自动化测试）',
        version: '1.0.0',
      }],
      preloadProfile: {
        questionnaireItemCodes: ['smoking-status'],
        ruleOutChecklistIds: ['rule-out-check'],
        rules: [{
          assertions: ['present', 'uncertain'], conceptCodes: ['symptom:chest-pain', 'symptom:chest-tightness'],
          id: 'synthetic-chest-symptoms', reasonZh: '本轮患者原话出现胸部不适线索，预加载合成资料供继续追问核实。',
        }],
        topicIds: [topicId],
      },
      ruleOutChecklist: (base.ruleOutChecklist ?? []).map(item => ({
        ...item, actionHintZh: '核对合成问诊原话，不据此确认诊断。', titleZh: '合成胸部不适核对',
        checkItems: [{
          id: 'synthetic-timing', labelZh: '核实不适的起始时间',
          purposeZh: '仅验证待排资料的展示，不代表临床排查建议。',
        }],
      })),
      stages: base.stages.map(stage => ({ ...stage, topicIds: [topicId] })),
    })
    pack.manifest.fingerprint = computeDiseasePackFingerprint(pack)
    const guidelineDatabasePath = join(directory, 'guidelines.sqlite')
    const document: GuidelineDocument = {
      passages: [{ locator: 'PDF 物理第 1 页', text }],
      source: {
        documentType: 'guideline', format: 'text', id: sourceId,
        license: { id: 'CC0', url: 'https://example.test/synthetic-test-license', usage: 'open' },
        population: 'adult', publisher: 'ClinMesh 合成测试夹具', scope: 'SYNTHETIC_TEST_GUIDELINE_NOT_CLINICAL',
        sha256, specialty: 'synthetic-medicine', status: 'active', title,
        topics: [], url: 'https://example.test/synthetic-preload-guideline', version: 'synthetic-1',
      },
    }
    const writer = new GuidelineCorpus({ databasePath: guidelineDatabasePath })
    try { writer.importDocuments([document]) }
    finally { writer.close() }
    return {
      options: {
        diseasePackDirs: [], diseasePacks: [pack], diseasePackVerifyFingerprint: true,
        registeredClinicianReviewers, skipStartupExamVerification: true, guidelineDatabasePath,
      },
      // Call after the owning runtime/server has released its database handles.
      close: () => rm(directory, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

/** Exercises real source validation and package matching; only replaces external model responses. */
export function createDiseasePackPreloadE2eResponder(): CustomMockResponder {
  return context => {
    if (context.messages.some(message => message.role === 'system' && getSystemMessageText(message).includes('扮演患者本人'))) {
      return fauxAssistantMessage([fauxText(JSON.stringify({ reply: PRELOAD_E2E_PATIENT_REPLY }))])
    }
    const last = context.messages.findLast(message => message.role !== 'system')
    if (last?.role === 'user') {
      const body = typeof last.content === 'string' ? last.content : last.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      if (body.includes('<!--CLINMESH_AMBIENT_EVENT:')) {
        const source = [...body.matchAll(/^\[seq=\d+ id=([^\]]+)\] 患者\([^\n]*?\): (.+)$/gmu)].at(-1)
        const sourceTurnId = source?.[1]
        const quote = source?.[2]
        const concept = body.match(/可用于预加载的线索概念：([^\n]+)/u)?.[1]?.split('、').find(code => code.includes('chest-pain'))
        const clues = sourceTurnId !== undefined && concept !== undefined && quote === PRELOAD_E2E_PATIENT_REPLY ? [{
          assertion: 'present', conceptCode: concept, sourceRefs: [{ quote, turnId: sourceTurnId }],
          speechAct: 'statement', subject: 'patient', temporality: 'current',
        }] : []
        return fauxAssistantMessage([fauxToolCall('record_consultation_clues', { clues })], { stopReason: 'toolUse' })
      }
    }
    if (last?.role === 'toolResult' && last.toolName === 'record_consultation_clues') {
      const text = last.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      const result = z.object({ ok: z.literal(true), preloads: z.array(diseasePackPreloadSchema) }).parse(JSON.parse(text))
      return fauxAssistantMessage([fauxText(result.preloads.length > 0
        ? `已根据本轮患者原话预加载${result.preloads.map(item => item.titleZh).join('、')}，供继续追问和核实。`
        : '本轮线索已核对，继续按当前问诊资料评估。')])
    }
    return fauxAssistantMessage([fauxText('请继续问诊。')])
  }
}
