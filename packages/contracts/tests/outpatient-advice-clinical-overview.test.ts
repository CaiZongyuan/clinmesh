import { describe, expect, it } from 'vitest'
import {
  outpatientAdviceClinicalOverviewSchema,
  outpatientAdviceRevisionSchema,
  outpatientAdviceSchema,
} from '../src/clinical-prompt-cards.ts'

const BASE_ADVICE = {
  patientId: 'patient-1',
  encounterId: 'enc-1',
  general: {
    judgment: '劳力性胸闷 3 周，血压偏高。',
    questions: ['静息时是否发作？'],
    missing: ['尚未记录心肺听诊'],
  },
  guidance: {
    title: '劳力性胸闷评估',
    explanation: '结合主诉与体征形成初步建议。',
    clause: '本次就诊事实',
    limitation: '缺少心肌酶与心电图客观依据',
  },
  evidence: [],
}

describe('outpatientAdviceSchema · clinicalOverview 四卡契约', () => {
  it('旧版不含 clinicalOverview 的 OutpatientAdviceRevision 历史快照保持无损解析', () => {
    const legacy = outpatientAdviceRevisionSchema.parse({
      ...BASE_ADVICE,
      revision: 1,
      recordedAt: '2026-12-23T14:15:00+08:00',
    })
    expect(legacy.clinicalOverview).toBeUndefined()
    expect(legacy.revision).toBe(1)
  })

  it('合法的四卡 clinicalOverview 通过严格校验', () => {
    const parsed = outpatientAdviceSchema.parse({
      ...BASE_ADVICE,
      clinicalOverview: {
        keyInfo: {
          summary: '58岁男性，劳力性胸闷3周，休息数分钟缓解，分诊血压 146/88 mmHg。',
          infoGaps: ['未明确近期发作频率变化', '尚缺本次心肺听诊记录'],
        },
        diagnosis: {
          intro: '优先评估劳力性心肌缺血，同时排查非心源性胸痛。',
          items: [
            {
              candidateId: 'manifest/applicability/autoActivateOn/confirmedDiagnosisCodePrefixes/I20/I20.800',
              code: 'I20.800',
              label: '劳力性心绞痛',
              rationale: '典型劳力诱发胸闷、休息缓解，合并血压升高。',
              missingEvidence: '尚缺 12 导联心电图及肌钙蛋白客观结果。',
            },
          ],
        },
        workup: {
          goal: '排除急性心肌损伤并评估心肌缺血与血脂风险。',
          strategy: '优先行 12 导联心电图与高敏肌钙蛋白，再完善空腹血脂与肝肾功能。',
        },
        treatment: {
          goal: '明确诊断后控制心肌缺血症状并启动二级预防。',
          strategy: '核实阿司匹林耐受性与出血史后再拟定抗血小板方案。',
          medicationNotes: ['未除外急性冠脉综合征前谨慎评估负荷活动', '开具他汀前核对基线肝酶'],
          dispositionAlert: '如出现静息持续胸痛超过 15 分钟或伴大汗低血压，请立即评估急诊转运或住院收治。',
        },
      },
    })

    expect(parsed.clinicalOverview?.keyInfo?.summary).toContain('58岁男性')
    expect(parsed.clinicalOverview?.diagnosis?.items?.[0]?.code).toBe('I20.800')
    expect(parsed.clinicalOverview?.treatment?.medicationNotes).toHaveLength(2)
  })

  it('拒绝未知额外字段、超长文本与超数组上限', () => {
    // 顶层与子卡未知字段均应被 strict 拒绝
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      extraField: 'not-allowed',
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      keyInfo: { summary: '合法摘要', unknownKey: true },
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      diagnosis: { items: [{ label: '冠心病', autoConfirm: true }] },
    }).success).toBe(false)

    // 超长文本拒绝
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      keyInfo: { summary: '摘'.repeat(321) },
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      diagnosis: { intro: '引'.repeat(241) },
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      workup: { goal: '目'.repeat(201) },
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      treatment: { dispositionAlert: '警'.repeat(241) },
    }).success).toBe(false)

    // 超数组上限拒绝
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      keyInfo: { infoGaps: ['1', '2', '3', '4', '5', '6', '7'] },
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      diagnosis: {
        items: Array.from({ length: 7 }, (_, idx) => ({ label: `鉴别-${idx + 1}` })),
      },
    }).success).toBe(false)
    expect(outpatientAdviceClinicalOverviewSchema.safeParse({
      treatment: { medicationNotes: ['1', '2', '3', '4', '5'] },
    }).success).toBe(false)
  })
})
