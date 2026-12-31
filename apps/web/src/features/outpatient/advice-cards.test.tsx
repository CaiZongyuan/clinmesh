// @vitest-environment jsdom
import type { OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantRailContext, type AssistantRailControls } from '../../shell/advice-slot.tsx'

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

import {
  ADVICE_OPEN_CARD_FADE_DELAY_MS,
  ADVICE_OPEN_CARD_FADE_DURATION_MS,
  AdviceCards,
  useAdviceUpdateAckStore,
} from './advice-cards.tsx'

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  mockState.packs = []
  useAdviceUpdateAckStore.getState().reset()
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

describe('AdviceCards 分行呈现 clinicalOverview', () => {
  it('专病态按行渲染 clinicalOverview 内容，且匹配候选的待排鉴别仅渲染一次并携带支持依据与缺乏证据', async () => {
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

    expect(within(screen.getByTestId('advice-summary')).getByText('模型精炼摘要：58岁男性，劳力性胸闷3周，休息缓解。')).toBeTruthy()
    expect(screen.getByTestId('advice-missing-info').textContent).toContain('模型补充缺口：需确认近一周发作频次')

    // 诊断：已录诊断带依据；候选只出现一次；未匹配候选的鉴别单独列出
    const dxRow = screen.getByTestId('advice-row-diagnosis')
    expect(within(dxRow).queryByText(/模型鉴别引导/u)).toBeNull()
    expect(within(dxRow).getByText('典型劳力诱发胸闷、休息数分钟缓解。')).toBeTruthy()
    expect(within(dxRow).getByText('尚缺 12 导联心电图及肌钙蛋白。')).toBeTruthy()
    expect(await within(dxRow).findByText('急性肺栓塞（I26.9，待核实）')).toBeTruthy()
    expect(within(dxRow).getAllByText('急性肺栓塞（I26.9，待核实）')).toHaveLength(1)
    expect(within(dxRow).getByTestId('candidate-rationale').textContent).toContain('胸闷伴血压波动需排查肺血管事件。')
    expect(within(dxRow).getByTestId('candidate-missing-evidence').textContent).toContain('尚缺 D-二聚体与下肢静脉超声。')
    const assessmentBlock = within(dxRow).getByTestId('diagnosis-assessment-items')
    expect(within(assessmentBlock).queryByText(/急性肺栓塞/u)).toBeNull()
    expect(within(assessmentBlock).getByText('主动脉夹层')).toBeTruthy()
    expect(within(assessmentBlock).getByText('高血压病史伴胸闷需警惕主动脉病变。')).toBeTruthy()

    expect(within(screen.getByTestId('advice-row-workup')).getByText(/模型检查目标：尽快排除急性心肌损伤/u)).toBeTruthy()
    const treatmentRow = screen.getByTestId('advice-row-treatment')
    expect(within(treatmentRow).getByText(/模型安全策略：核实阿司匹林耐受性/u)).toBeTruthy()
    expect(within(treatmentRow).getByText('启动他汀前核对基线肝酶')).toBeTruthy()

    // 处置警示默认收起，点开“需排除”才显示原文
    expect(screen.queryByText(/模型危重提醒/u)).toBeNull()
    await user.click(screen.getByTestId('advice-rule-out-toggle'))
    expect(screen.getByText(/模型危重提醒：如出现静息持续胸痛超过 15 分钟/u)).toBeTruthy()
  })

  it('clinicalOverview 局部缺失时回退通用判断，不补模板套话',  () => {
    mockState.packs = [activeCadPack()]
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

    expect(screen.getByText('S1 兜底通用判断：劳力性胸闷 3 周。')).toBeTruthy()
    expect(screen.getByTestId('advice-missing-info').textContent).toContain('S1 兜底缺失：尚缺心肺听诊')
    expect(screen.getByText(/仅定制检查目标/u)).toBeTruthy()
    expect(screen.queryByText(/策略：优先勾选|目标：在确证主诊断/u)).toBeNull()
  })

  it('普通号（未启用专病包）严格隔离渲染，即使 revision 意外携带诊断/检查/治疗字段也不透出', () => {
    mockState.packs = []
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

    expect(screen.getByText('普通号合法摘要：劳力性胸闷 3 周。')).toBeTruthy()
    expect(screen.getByTestId('advice-missing-info').textContent).toContain('普通号合法缺口：待补问发作持续时间')
    expect(screen.queryByText(/绝不应在普通号渲染|绝不应渲染/u)).toBeNull()
    expect(screen.getByText('普通号不提供诊断、检查和用药建议。')).toBeTruthy()
    for (const key of ['diagnosis', 'workup', 'treatment']) expect(screen.queryByTestId(`advice-row-${key}`)).toBeNull()
  })

  it('各行默认展开；手动收起后不因建议刷新或阶段变化重新展开，过敏在收起时仍可见', () => {
    mockState.packs = [activeCadPack()]
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (detail: DoctorCaseDetail, revision: OutpatientAdviceRevision) => (
      <QueryClientProvider client={client}>
        <AdviceCards
          caseId="case-1"
          detail={detail}
          locale="zh-CN"
          onRetry={vi.fn()}
          refreshError={false}
          revision="1"
          revisions={[revision]}
          scope="scope-1"
          updating={false}
        />
      </QueryClientProvider>
    )
    const allergies = [{ code: 'aspirin', display: '阿司匹林' }] as unknown as DoctorCaseDetail['allergies']
    const { rerender } = render(view(baseDetail({ allergies, diagnosis: undefined }), makeRevision()))
    const toggles = () => screen.getAllByTestId(/^advice-row-toggle-/u)
    expect(toggles().map(node => node.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true', 'true'])
    expect(screen.getByTestId('advice-stage').textContent).toBe('待录初步诊断')

    fireEvent.click(screen.getByTestId('advice-row-toggle-treatment'))
    rerender(view(baseDetail({ allergies }), makeRevision({ revision: 2, candidates: [] })))
    expect(screen.getByTestId('advice-stage').textContent).toBe('初诊已录 · 待开检查')
    expect(screen.getByTestId('advice-row-toggle-treatment').getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('advice-row-toggle-treatment').textContent).toContain('过敏：阿司匹林')
    expect(screen.getByTestId('advice-row-toggle-diagnosis').getAttribute('aria-expanded')).toBe('true')
  })

  it('切换中栏页签时滚到对应行，已在目标页时不再显示下一步', () => {
    mockState.packs = [activeCadPack()]
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (activeSection: 'record' | 'laboratory') => (
      <QueryClientProvider client={client}>
        <AdviceCards
          activeSection={activeSection}
          caseId="case-1"
          detail={baseDetail()}
          locale="zh-CN"
          onNavigateSection={vi.fn()}
          onRetry={vi.fn()}
          refreshError={false}
          revision="1"
          revisions={[makeRevision()]}
          scope="scope-1"
          updating={false}
        />
      </QueryClientProvider>
    )
    const { container, rerender } = render(view('record'))
    expect(screen.getByRole('button', { name: '去开检查' })).toBeTruthy()
    const scroller = container.querySelector('.cm-assistant-scroll')!
    vi.spyOn(screen.getByTestId('advice-row-workup'), 'getBoundingClientRect').mockReturnValue({ top: 320 } as DOMRect)
    rerender(view('laboratory'))
    expect(scroller.scrollTop).toBe(320)
    expect(screen.queryByRole('button', { name: '去开检查' })).toBeNull()
  })
})

describe('AdviceCards 有更新提示交互消退模式', () => {
  it('未看到的更新提示不自动消失，点开后立即消退', async () => {
    vi.useFakeTimers()
    mockState.packs = [activeCadPack()]
    const revision = makeRevision({
      revision: 2,
      candidates: [],
      clinicalOverview: { treatment: { dispositionAlert: '静息持续胸痛请立即评估转诊' } },
      updatedSections: ['investigation', 'management'],
    })

    renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail()}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="2"
        revisions={[revision]}
        scope="scope-collapse"
        updating={false}
      />,
    )

    const ruleOut = screen.getByTestId('advice-rule-out')
    expect(within(ruleOut).getByText('新增')).toBeTruthy()
    fireEvent.click(screen.getByTestId('advice-row-toggle-workup'))
    const workupRow = screen.getByTestId('advice-row-workup')
    expect(within(workupRow).queryByText('新增')).toBeNull()
    expect(workupRow.hasAttribute('data-updated')).toBe(false)

    act(() => {
      vi.advanceTimersByTime(ADVICE_OPEN_CARD_FADE_DELAY_MS + ADVICE_OPEN_CARD_FADE_DURATION_MS + 5_000)
    })
    expect(within(ruleOut).getByText('新增')).toBeTruthy()
    fireEvent.click(screen.getByTestId('advice-rule-out-toggle'))
    expect(within(ruleOut).queryByText('新增')).toBeNull()
    expect(ruleOut.hasAttribute('data-updated')).toBe(false)
  })

  it('已展开的行先高亮展示，随后进入平滑淡出并自动清除；同版重挂不复现，新版本重新触发', () => {
    vi.useFakeTimers()
    mockState.packs = [activeCadPack()]
    const rev2 = makeRevision({
      revision: 2,
      updatedSections: ['judgment'],
    })

    const { unmount } = renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail()}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="2"
        revisions={[rev2]}
        scope="scope-fade"
        updating={false}
      />,
    )

    const summary = screen.getByTestId('advice-summary')
    expect(within(summary).getByText('有更新')).toBeTruthy()
    expect(summary.querySelector('[data-updated-fading]')).toBeNull()

    // 到达淡出延迟：进入淡出态但尚未卸载
    act(() => {
      vi.advanceTimersByTime(ADVICE_OPEN_CARD_FADE_DELAY_MS)
    })
    expect(within(summary).getByText('有更新')).toBeTruthy()
    expect(summary.querySelector('[data-updated-fading]')).not.toBeNull()

    // 淡出完成后彻底清除徽章与高亮属性
    act(() => {
      vi.advanceTimersByTime(ADVICE_OPEN_CARD_FADE_DURATION_MS)
    })
    expect(within(summary).queryByText('有更新')).toBeNull()
    expect(summary.hasAttribute('data-updated')).toBe(false)

    // 切换病例返回同一版本（v2）不重复闪烁
    unmount()
    const { rerender } = renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail()}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="2"
        revisions={[rev2]}
        scope="scope-fade"
        updating={false}
      />,
    )
    expect(within(screen.getByTestId('advice-summary')).queryByText('有更新')).toBeNull()

    // 收到新版本（v3）后重新出现提示
    const rev3 = makeRevision({
      revision: 3,
      updatedSections: ['judgment'],
    })
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AdviceCards
          caseId="case-1"
          detail={baseDetail()}
          locale="zh-CN"
          onRetry={vi.fn()}
          refreshError={false}
          revision="3"
          revisions={[rev3, rev2]}
          scope="scope-fade"
          updating={false}
        />
      </QueryClientProvider>,
    )
    expect(within(screen.getByTestId('advice-summary')).getByText('有更新')).toBeTruthy()
  })

  it('在已展开的行内点击交互时立即清除更新提示', async () => {
    mockState.packs = [activeCadPack()]
    const user = userEvent.setup()
    const rev2 = makeRevision({
      revision: 2,
      updatedSections: ['questions'],
    })

    renderWithQuery(
      <AdviceCards
        caseId="case-1"
        detail={baseDetail()}
        locale="zh-CN"
        onRetry={vi.fn()}
        refreshError={false}
        revision="2"
        revisions={[rev2]}
        scope="scope-interact"
        updating={false}
      />,
    )

    const askRow = screen.getByTestId('advice-row-ask')
    expect(within(askRow).getByText('有更新')).toBeTruthy()

    await user.click(within(askRow).getByRole('button', { name: /静息时是否发作/ }))
    expect(within(askRow).queryByText('有更新')).toBeNull()
    expect(askRow.hasAttribute('data-updated')).toBe(false)
  })

  it('侧栏切到对话页签或收起时暂停自动消退，切回诊疗建议后再启动消退计时', () => {
    vi.useFakeTimers()
    mockState.packs = [activeCadPack()]
    const rev2 = makeRevision({
      revision: 2,
      updatedSections: ['judgment'],
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const makeRail = (overrides: Partial<AssistantRailControls>): AssistantRailControls => ({
      open: true,
      mode: 'chat',
      openRail: vi.fn(),
      closeRail: vi.fn(),
      ...overrides,
    })

    const renderWithRail = (rail: AssistantRailControls) => (
      <QueryClientProvider client={client}>
        <AssistantRailContext.Provider value={rail}>
          <AdviceCards
            caseId="case-1"
            detail={baseDetail()}
            locale="zh-CN"
            onRetry={vi.fn()}
            refreshError={false}
            revision="2"
            revisions={[rev2]}
            scope="scope-rail"
            updating={false}
          />
        </AssistantRailContext.Provider>
      </QueryClientProvider>
    )

    const { rerender } = render(renderWithRail(makeRail({ open: true, mode: 'chat' })))
    const summary = screen.getByTestId('advice-summary')
    expect(within(summary).getByText('有更新')).toBeTruthy()

    // 在对话页签下即使超过 10 秒也不自动消退
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(within(summary).getByText('有更新')).toBeTruthy()

    // 切回诊疗建议页签后才开始 6 秒自动消退计时
    rerender(renderWithRail(makeRail({ open: true, mode: 'advice' })))
    expect(within(summary).getByText('有更新')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(ADVICE_OPEN_CARD_FADE_DELAY_MS + ADVICE_OPEN_CARD_FADE_DURATION_MS)
    })
    expect(within(summary).queryByText('有更新')).toBeNull()
  })
})
