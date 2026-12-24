// @vitest-environment jsdom
import type { OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  packs: [] as Array<Record<string, unknown>>,
}))

vi.mock('../cds/index.ts', () => ({
  useDiseasePacks: () => ({
    data: {
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      packs: mockState.packs,
    },
    isError: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useToggleDiseasePack: () => ({
    isPending: false,
    isError: false,
    error: null,
    mutateAsync: vi.fn(),
    reset: vi.fn(),
  }),
}))

vi.mock('./outpatient-changeset-context.tsx', () => ({
  useOutpatientChangeset: () => undefined,
}))

vi.mock('./outpatient-reference-queries.ts', () => ({
  useLaboratoryReferences: () => ({ data: undefined }),
  useExaminationServices: () => ({ data: undefined }),
}))

vi.mock('./advice-reports.tsx', () => ({
  AdviceReports: () => null,
}))

vi.mock('../../shell/clinical-date-time.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../shell/clinical-date-time.ts')>()
  return {
    ...actual,
    useClinicalNow: () => '2026-12-24T10:05:00+08:00',
  }
})

import { AdviceCards } from './advice-cards.tsx'

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

afterEach(() => {
  cleanup()
  mockState.packs = []
})

const AT = '2026-12-24T10:00:00+08:00'

function baseDetail(overrides?: Partial<DoctorCaseDetail>): DoctorCaseDetail {
  return {
    caseId: 'case-1',
    registrationNumber: 'CM-OP-001',
    status: 'in-consultation',
    encounter: {
      id: 'enc-1',
      status: 'in-progress',
      periodStart: AT,
      versionId: '1',
    },
    patient: {
      id: 'patient-1',
      identifier: 'PT-001',
      name: '陈明远',
      gender: 'male',
      birthDate: '1968-05-01',
    },
    allergies: [],
    presentation: {
      chiefComplaint: '劳力性胸闷 3 周',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 78,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
        oxygenSaturationPct: 98,
      },
    },
    clinicalDocument: {
      signed: [{ revisionNumber: 1, content: { chiefComplaint: '劳力性胸闷 3 周' } }],
    } as DoctorCaseDetail['clinicalDocument'],
    diagnosis: {
      confirmation: {
        entries: [{
          catalogItemId: 'dx-1',
          code: 'I20.800',
          display: '劳力性心绞痛',
          role: 'primary',
          verificationStatus: 'provisional',
        }],
      },
    } as DoctorCaseDetail['diagnosis'],
    ...overrides,
  } as DoctorCaseDetail
}

function activeCadPack() {
  return {
    packId: 'coronary-cad',
    version: '1.0.0',
    packType: 'full',
    titleZh: '冠心病门诊路径',
    titleEn: 'Coronary CAD Pathway',
    bindingSource: 'specialist-visit',
    bindingStatus: 'adopted',
    activationStatus: 'active',
    manualOverrideVersion: 1,
    outpatientSelection: {
      state: 'adopted',
      forAdvice: true,
      actions: ['disable'],
    },
  }
}

function makeRevision(overrides?: Partial<OutpatientAdviceRevision>): OutpatientAdviceRevision {
  return {
    patientId: 'patient-1',
    encounterId: 'enc-1',
    packId: 'coronary-cad',
    packVersion: '1.0.0',
    revision: 1,
    recordedAt: AT,
    general: {
      judgment: 'S1 兜底通用判断：劳力性胸闷 3 周。',
      questions: ['静息时是否发作？'],
      missing: ['S1 兜底缺失：尚缺心肺听诊'],
    },
    guidance: {
      title: '冠心病评估',
      explanation: '结合主诉与体征形成建议',
      clause: '冠心病指南',
      limitation: '尚缺心肌标志物',
    },
    evidence: [],
    candidates: [
      {
        id: 'cand-pe',
        kind: 'differential',
        label: '急性肺栓塞（I26.9，待核实）',
        source: 'coronary-cad@1.0.0#cand-pe',
      },
    ],
    factVersion: 2,
    updatedSections: [],
    ...overrides,
  }
}

describe('AdviceCards 四卡 clinicalOverview 组件渲染', () => {
  it('专病态渲染 clinicalOverview 四卡内容，且匹配候选的待排鉴别仅渲染一次并携带支持依据与缺乏证据', async () => {
    mockState.packs = [activeCadPack()]
    const user = userEvent.setup()
    const revision = makeRevision({
      clinicalOverview: {
        keyInfo: {
          summary: '模型精炼摘要：58岁男性，劳力性胸闷3周，休息缓解。',
          infoGaps: ['模型补充缺口：需确认近一周发作频次'],
        },
        diagnosis: {
          intro: '模型鉴别引导：优先评估劳力性心肌缺血，同时排查急性肺栓塞与主动脉夹层。',
          items: [
            {
              code: 'I20.800',
              label: '劳力性心绞痛',
              rationale: '典型劳力诱发胸闷、休息数分钟缓解。',
              missingEvidence: '尚缺 12 导联心电图及肌钙蛋白。',
            },
            {
              candidateId: 'cand-pe',
              code: 'I26.9',
              label: '急性肺栓塞',
              rationale: '胸闷伴血压波动需排查肺血管事件。',
              missingEvidence: '尚缺 D-二聚体与下肢静脉超声。',
            },
            {
              code: 'I71.0',
              label: '主动脉夹层',
              rationale: '高血压病史伴胸闷需警惕主动脉病变。',
              missingEvidence: '尚缺双侧血压对比。',
            },
          ],
        },
        workup: {
          goal: '模型检查目标：尽快排除急性心肌损伤并评估冠脉缺血。',
          strategy: '模型排查策略：优先 12 导联心电图与高敏肌钙蛋白。',
        },
        treatment: {
          goal: '模型治疗目标：确诊后缓解心肌缺血并启动二级预防。',
          strategy: '模型安全策略：核实阿司匹林耐受性与出血风险后再拟定抗血小板方案。',
          medicationNotes: ['启动他汀前核对基线肝酶', '未除外急性冠脉综合征前避免负荷活动'],
          dispositionAlert: '模型危重提醒：如出现静息持续胸痛超过 15 分钟，请立即评估急诊转运或住院收治。',
        },
      },
    })

    renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail()}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="1"
        revisions={[revision]}
        scope="scope-1"
        updating={false}
      />,
    )

    // 卡 1：关键信息分析
    const keyInfoCard = screen.getByTestId('overview-card-keyInfo')
    expect(within(keyInfoCard).getByText('模型精炼摘要：58岁男性，劳力性胸闷3周，休息缓解。')).toBeTruthy()
    expect(within(keyInfoCard).getByText('模型补充缺口：需确认近一周发作频次')).toBeTruthy()

    // 卡 2：临床诊断与评估（已录诊断依据 + 候选仅出现一次且带依据/缺证 + 未匹配鉴别在 assessmentItems）
    const dxCard = screen.getByTestId('overview-card-diagnosis')
    expect(within(dxCard).getByText('模型鉴别引导：优先评估劳力性心肌缺血，同时排查急性肺栓塞与主动脉夹层。')).toBeTruthy()
    expect(within(dxCard).getByText('典型劳力诱发胸闷、休息数分钟缓解。')).toBeTruthy()
    expect(within(dxCard).getByText('尚缺 12 导联心电图及肌钙蛋白。')).toBeTruthy()
    // 急性肺栓塞仅在候选列表出现一次，不重复出现在 assessmentItems
    expect(await within(dxCard).findByText('急性肺栓塞（I26.9，待核实）')).toBeTruthy()
    expect(within(dxCard).getAllByText('急性肺栓塞（I26.9，待核实）')).toHaveLength(1)
    expect(within(dxCard).getByTestId('candidate-rationale').textContent).toContain('胸闷伴血压波动需排查肺血管事件。')
    expect(within(dxCard).getByTestId('candidate-missing-evidence').textContent).toContain('尚缺 D-二聚体与下肢静脉超声。')
    // 未匹配候选的主动脉夹层出现在只读 assessmentItems，已匹配候选的急性肺栓塞不重复出现在 assessmentItems
    const assessmentBlock = within(dxCard).getByTestId('diagnosis-assessment-items')
    expect(within(assessmentBlock).queryByText(/急性肺栓塞/u)).toBeNull()
    expect(within(assessmentBlock).getByText(/主动脉夹层/u)).toBeTruthy()
    expect(within(assessmentBlock).getByText('高血压病史伴胸闷需警惕主动脉病变。')).toBeTruthy()

    // 卡 3：展开检查建议，验证模型目标与策略
    await user.click(screen.getByTestId('overview-toggle-workup'))
    const workupCard = screen.getByTestId('overview-card-workup')
    expect(within(workupCard).getByText('模型检查目标：尽快排除急性心肌损伤并评估冠脉缺血。')).toBeTruthy()
    expect(within(workupCard).getByText('模型排查策略：优先 12 导联心电图与高敏肌钙蛋白。')).toBeTruthy()

    // 卡 4：治疗与处方建议（已因 medicationNotes/dispositionAlert 自动展开）
    const treatmentCard = screen.getByTestId('overview-card-treatment')
    expect(within(treatmentCard).getByText('模型治疗目标：确诊后缓解心肌缺血并启动二级预防。')).toBeTruthy()
    expect(within(treatmentCard).getByText('模型安全策略：核实阿司匹林耐受性与出血风险后再拟定抗血小板方案。')).toBeTruthy()
    expect(within(treatmentCard).getByText('启动他汀前核对基线肝酶')).toBeTruthy()
    expect(within(treatmentCard).getByText('模型危重提醒：如出现静息持续胸痛超过 15 分钟，请立即评估急诊转运或住院收治。')).toBeTruthy()
  })

  it('clinicalOverview 局部缺失时平滑回退 S1 确定性模板', async () => {
    mockState.packs = [activeCadPack()]
    const user = userEvent.setup()
    const revision = makeRevision({
      candidates: [],
      clinicalOverview: {
        workup: { goal: '仅定制检查目标' },
      },
    })

    renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail({ diagnosis: undefined })}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="1"
        revisions={[revision]}
        scope="scope-1"
        updating={false}
      />,
    )

    // 卡 1 回退 general.judgment 与 general.missing
    expect(screen.getByText('S1 兜底通用判断：劳力性胸闷 3 周。')).toBeTruthy()
    expect(screen.getByText('S1 兜底缺失：尚缺心肺听诊')).toBeTruthy()

    // 展开卡 2、卡 3、卡 4 验证回退
    await user.click(screen.getByTestId('overview-toggle-all'))
    expect(screen.getByText(/首版病历已签，可结合主诉与体征形成初步诊断/u)).toBeTruthy()
    expect(screen.getByText('仅定制检查目标')).toBeTruthy()
    expect(screen.getByText(/策略：优先勾选本院可开立的核心检验与功能检查/u)).toBeTruthy()
    expect(screen.getByText(/目标：在确证主诊断与核实过敏\/禁忌后拟定安全用药/u)).toBeTruthy()
  })

  it('普通号（未启用专病包）严格隔离渲染，即使 revision 意外携带诊断/检查/治疗字段也不透出', async () => {
    mockState.packs = []
    const user = userEvent.setup()
    const revision = makeRevision({
      packId: undefined,
      packVersion: undefined,
      candidates: [],
      clinicalOverview: {
        keyInfo: {
          summary: '普通号合法摘要：劳力性胸闷 3 周。',
          infoGaps: ['普通号合法缺口：待补问发作持续时间'],
        },
        diagnosis: {
          intro: '绝不应在普通号渲染的鉴别引导',
          items: [{ label: '绝不应渲染的鉴别诊断', rationale: '绝不应渲染的依据' }],
        },
        workup: {
          goal: '绝不应在普通号渲染的检查目标',
          strategy: '绝不应在普通号渲染的排查策略',
        },
        treatment: {
          goal: '绝不应在普通号渲染的治疗目标',
          strategy: '绝不应在普通号渲染的安全策略',
          medicationNotes: ['绝不应在普通号渲染的用药要点'],
          dispositionAlert: '绝不应在普通号渲染的危重提醒',
        },
      },
    })

    renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail({ clinicalDocument: undefined, diagnosis: undefined })}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="1"
        revisions={[revision]}
        scope="scope-1"
        updating={false}
      />,
    )

    // 即使全部展开四卡，普通号也只显示卡 1 的合法摘要/缺口，零诊断/检查/治疗模型内容泄露
    await user.click(screen.getByTestId('overview-toggle-all'))
    expect(screen.getByText('普通号合法摘要：劳力性胸闷 3 周。')).toBeTruthy()
    expect(screen.getByText('普通号合法缺口：待补问发作持续时间')).toBeTruthy()
    expect(screen.queryByText(/绝不应在普通号渲染|绝不应渲染/u)).toBeNull()
    expect(screen.getByText(/通用层不输出疾病诊断或鉴别建议/u)).toBeTruthy()
  })
})
