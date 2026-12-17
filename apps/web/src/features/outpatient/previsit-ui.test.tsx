// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrevisitEntry, PrevisitStatusBadge } from './previsit-entry.tsx'
import { PrevisitSummary } from './previsit-summary.tsx'

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('预问诊院内端 UI 组件', () => {
  it('PrevisitStatusBadge 渲染中性预问诊状态标签且不再渲染红旗预警标签', () => {
    render(
      <PrevisitStatusBadge
        locale="zh-CN"
        previsit={{
          status: 'submitted',
          respondent: 'self',
          submittedAt: '2026-08-24T09:00:00.000Z',
          summaryPreview: '本人填写 · 主诉：持续胸痛',
          redFlags: [],
          hasRedFlags: false,
        }}
      />,
    )
    expect(screen.getByText(/预问诊已提交 · 本人/)).toBeTruthy()
    expect(screen.queryByText(/诊前红旗/)).toBeNull()
  })

  it('PrevisitEntry 展示局域网/公网签发链接与二维码并支持重签', async () => {
    const token = 'A'.repeat(43)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        auditId: 'audit-1',
        data: {
          sessionId: '01950000-0000-7000-8000-000000000002',
          expiresAt: '2026-08-25T16:00:00.000Z',
        },
        effects: [],
        entryPath: `/p/previsit#${token}`,
        entryToken: token,
        entryUrl: `http://192.168.1.20:51888/p/previsit#${token}`,
        requestId: 'req-1',
        warnings: [],
      }),
    )

    renderWithQuery(
      <PrevisitEntry
        locale="zh-CN"
        patientName="周明远"
        registrationId="reg-zhou"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '签发预问诊码' }))
    await waitFor(() => {
      expect(screen.getByRole('img', { name: '患者 周明远 诊前预问诊二维码' })).toBeTruthy()
    })
    const input = screen.getByLabelText('一次性预问诊链接') as HTMLInputElement
    expect(input.value).toBe(`http://192.168.1.20:51888/p/previsit#${token}`)
    // 已配置局域网地址时不显示本机 localhost 告警
    expect(screen.queryByText(/当前链接指向本机地址/)).toBeNull()
  })

  it('PrevisitSummary 默认展开展示推荐开场白与待补问清单（无红旗预警），识别预问诊后自动弹出导入确认窗（不保留常驻一键导入按钮），隔离临床助手 DOM 读取，并支持确认导入与撤回', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        sessions: [{
          sessionId: '01950000-0000-7000-8000-000000000003',
          registrationId: 'reg-zhou',
          status: 'bound',
          respondent: 'self',
          summary: '本人填写 · 主诉：持续胸痛 2 小时',
          openingPrompt: '我看候诊时填了「持续胸痛 2 小时」，今天主要是这个情况吗？',
          redFlags: [],
          pendingFollowUps: [
            { id: 'hpi-details', question: '起病时间、诱因缓解及伴随症状', reason: 'submitted-early' },
          ],
          clinicalDraft: {
            chiefComplaint: '患者诊前自述：持续胸痛 2 小时',
          },
          attachments: [],
          content: {
            kind: 'placeholder-v1',
            chiefComplaint: '持续胸痛 2 小时',
            submittedEarly: true,
          },
          submittedAt: '2026-08-24T09:05:00.000Z',
          boundAt: '2026-08-24T09:06:00.000Z',
          updatedAt: '2026-08-24T09:06:00.000Z',
        }],
      }),
    )

    const onImportDraft = vi.fn()
    const onUndoImport = vi.fn()
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canImportDraft
          caseId="case-zhou"
          locale="zh-CN"
          onImportDraft={onImportDraft}
          onUndoImport={onUndoImport}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )

    const dialog = await screen.findByRole('dialog', { name: '发现患者诊前预问诊信息' })
    expect(dialog.textContent).toContain('患者诊前自述：持续胸痛 2 小时')
    expect(screen.getByText(/推荐接诊开场白/)).toBeTruthy()
    expect(screen.queryByText(/候诊自述警示线索/)).toBeNull()
    expect(screen.queryByText(/红旗/)).toBeNull()
    expect(screen.getByText(/起病时间、诱因缓解及伴随症状/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '一键导入病历草稿' })).toBeNull()

    // 未核实的诊前预问诊区域及导入弹窗必须对 @ui-sdk/react/agent 隐藏
    const agent = createAgent()
    expect(agent.snapshot()).toEqual([])

    const confirmButton = screen.getByRole('button', { name: '确认导入病历草稿' })
    expect(confirmButton.getAttribute('data-agent-confirm')).toBeTruthy()
    fireEvent.click(confirmButton)
    expect(onImportDraft).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '发现患者诊前预问诊信息' })).toBeNull()
    })

    // 导入后不渲染常驻导入按钮，仅展示导入状态与撤回按钮
    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canImportDraft
          caseId="case-zhou"
          importFeedback={{
            sessionId: '01950000-0000-7000-8000-000000000003',
            importedFields: ['chiefComplaint'],
            skippedFields: [],
          }}
          locale="zh-CN"
          onImportDraft={onImportDraft}
          onUndoImport={onUndoImport}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )
    expect(screen.getByText(/已导入病历草稿：/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '已导入病历草稿' })).toBeNull()
    expect(screen.queryByRole('button', { name: '一键导入病历草稿' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '撤回导入' }))
    expect(onUndoImport).toHaveBeenCalledTimes(1)

    // 撤回清空反馈后同一病例会话不会再次自动弹窗
    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canImportDraft
          caseId="case-zhou"
          locale="zh-CN"
          onImportDraft={onImportDraft}
          onUndoImport={onUndoImport}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('dialog', { name: '发现患者诊前预问诊信息' })).toBeNull()
  })

  it('PrevisitSummary 弹窗点「暂不导入」后当前病例不再重复弹出，切换新病例再弹出；不可导入时不弹窗', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('case-first')) {
        return Response.json({
          sessions: [{
            sessionId: '01950000-0000-7000-8000-000000000031',
            registrationId: 'reg-first',
            status: 'bound',
            respondent: 'self',
            summary: '本人填写 · 主诉：咽痛 2 天',
            openingPrompt: '',
            redFlags: [],
            pendingFollowUps: [],
            clinicalDraft: { chiefComplaint: '患者诊前自述：咽痛 2 天' },
            attachments: [],
            content: { kind: 'placeholder-v1', chiefComplaint: '咽痛 2 天' },
            submittedAt: '2026-08-24T09:05:00.000Z',
            boundAt: '2026-08-24T09:06:00.000Z',
            updatedAt: '2026-08-24T09:06:00.000Z',
          }],
        })
      }
      return Response.json({
        sessions: [{
          sessionId: '01950000-0000-7000-8000-000000000032',
          registrationId: 'reg-next',
          status: 'bound',
          respondent: 'family',
          summary: '家属代填 · 主诉：耳鸣 3 天',
          openingPrompt: '',
          redFlags: [],
          pendingFollowUps: [],
          clinicalDraft: { chiefComplaint: '患者诊前自述：耳鸣 3 天' },
          attachments: [],
          content: { kind: 'placeholder-v1', chiefComplaint: '耳鸣 3 天' },
          submittedAt: '2026-08-24T09:10:00.000Z',
          boundAt: '2026-08-24T09:11:00.000Z',
          updatedAt: '2026-08-24T09:11:00.000Z',
        }],
      })
    })

    const onImportDraft = vi.fn()
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canImportDraft={false}
          caseId="case-first"
          locale="zh-CN"
          onImportDraft={onImportDraft}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('诊前预问诊小结（待核实）')).toBeTruthy()
    })
    expect(screen.queryByRole('dialog', { name: '发现患者诊前预问诊信息' })).toBeNull()

    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canApplyDraft={() => false}
          canImportDraft
          caseId="case-first"
          locale="zh-CN"
          onImportDraft={onImportDraft}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('dialog', { name: '发现患者诊前预问诊信息' })).toBeNull()

    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canApplyDraft={() => true}
          canImportDraft
          caseId="case-first"
          locale="zh-CN"
          onImportDraft={onImportDraft}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )

    await screen.findByRole('dialog', { name: '发现患者诊前预问诊信息' })
    fireEvent.click(screen.getByRole('button', { name: '暂不导入' }))
    expect(onImportDraft).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '发现患者诊前预问诊信息' })).toBeNull()
    })

    // 切换至另一位有预问诊信息的患者，弹窗自动出现
    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary
          canApplyDraft={() => true}
          canImportDraft
          caseId="case-next"
          locale="zh-CN"
          onImportDraft={onImportDraft}
          scope={['ws-1', 'ep-1']}
        />
      </QueryClientProvider>,
    )

    const nextDialog = await screen.findByRole('dialog', { name: '发现患者诊前预问诊信息' })
    expect(nextDialog.textContent).toContain('患者诊前自述：耳鸣 3 天')
  })

  it('PrevisitSummary 默认展开，支持手动折叠，且切换病例后仍保持默认展开', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('case-normal')) {
        return Response.json({
          sessions: [{
            sessionId: '01950000-0000-7000-8000-000000000010',
            registrationId: 'reg-normal',
            status: 'bound',
            respondent: 'self',
            summary: '本人填写 · 主诉：轻度乏力 2 天',
            openingPrompt: '我看候诊时填了轻度乏力 2 天，今天主要是这个情况吗？',
            redFlags: [],
            pendingFollowUps: [],
            clinicalDraft: { chiefComplaint: '患者诊前自述：轻度乏力 2 天' },
            attachments: [],
            content: { kind: 'placeholder-v1', chiefComplaint: '轻度乏力 2 天' },
            submittedAt: '2026-08-24T09:05:00.000Z',
            boundAt: '2026-08-24T09:06:00.000Z',
            updatedAt: '2026-08-24T09:06:00.000Z',
          }],
        })
      }
      return Response.json({
        sessions: [{
          sessionId: '01950000-0000-7000-8000-000000000011',
          registrationId: 'reg-second',
          status: 'bound',
          respondent: 'self',
          summary: '本人填写 · 主诉：持续胸痛 1 小时',
          openingPrompt: '我看候诊时填了持续胸痛 1 小时，今天主要是这个情况吗？',
          redFlags: [],
          pendingFollowUps: [],
          clinicalDraft: { chiefComplaint: '患者诊前自述：持续胸痛 1 小时' },
          attachments: [],
          content: { kind: 'placeholder-v1', chiefComplaint: '持续胸痛 1 小时' },
          submittedAt: '2026-08-24T09:10:00.000Z',
          boundAt: '2026-08-24T09:11:00.000Z',
          updatedAt: '2026-08-24T09:11:00.000Z',
        }],
      })
    })

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <PrevisitSummary caseId="case-normal" locale="zh-CN" scope={['ws-1', 'ep-1']} />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('诊前预问诊小结（待核实）')).toBeTruthy()
    })
    // 所有病例默认展开
    const triggerA = screen.getByRole('button', { name: /诊前预问诊小结（待核实）/ })
    expect(triggerA.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(triggerA)
    expect(triggerA.getAttribute('aria-expanded')).toBe('false')

    // 切换至另一病例后重新默认展开
    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary caseId="case-second" locale="zh-CN" scope={['ws-1', 'ep-1']} />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('本人填写 · 主诉：持续胸痛 1 小时')).toBeTruthy()
    })
    const triggerB = screen.getByRole('button', { name: /诊前预问诊小结（待核实）/ })
    expect(triggerB.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText(/候诊自述警示线索/)).toBeNull()
  })

  it('医生端 PrevisitSummary 针对 visual-v1 渲染结构化临床分栏卡片而非原始 JSON', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      sessions: [{
        sessionId: '01950000-0000-7000-8000-000000000022',
        registrationId: 'reg-visual',
        status: 'bound',
        respondent: 'family',
        summary: '家属代填 · 心血管内科；主诉线索：胸骨后 / 心前区 胸痛 / 胸口发紧（2 ~ 3 天）',
        openingPrompt: '我看候诊时填了「胸骨后 / 心前区 胸痛 / 胸口发紧」，今天主要是这个情况吗？',
        redFlags: [],
        pendingFollowUps: [],
        clinicalDraft: {
          chiefComplaint: '患者诊前自述：胸骨后 / 心前区 胸痛 / 胸口发紧（2 ~ 3 天）',
          allergyHistory: '患者诊前自述：无已知药物过敏',
        },
        attachments: [
          {
            attachmentId: '01950000-0000-7000-8000-0000000000a1',
            kind: 'lab-report',
            label: '报告 · 血脂化验单.png',
            mimeType: 'image/png',
            sizeBytes: 128_000,
            uploadedAt: '2026-08-24T09:12:00.000Z',
          },
          {
            attachmentId: '01950000-0000-7000-8000-0000000000a2',
            kind: 'medication-box',
            label: '药盒 · 处方单.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 256_000,
            uploadedAt: '2026-08-24T09:13:00.000Z',
          },
        ],
        content: {
          kind: 'visual-v1',
          selectedComplaints: ['chest_pain'],
          selectedBodyParts: ['chest_center', 'right_arm'],
          severityScore: 7,
          duration: '2 ~ 3 天',
          timing: '活动/走路后加重',
          selectedQualities: ['squeezing'],
          selectedFollowUps: ['sweat'],
          deniedFollowUpGroups: ['cardio_trigger'],
          dynamicFollowUpAnswers: [{ id: 'ai_orthopnea', label: '平躺胸闷加重' }],
          dynamicDeniedSummaries: [],
          allergyStatus: 'none-known',
          selectedAllergies: [],
          chronicStatus: 'reported',
          selectedChronic: ['高血压'],
          preVisitMedication: '已按时服降压/降脂药',
          menstrualNote: '月经规律，末次 8 月 10 日',
          revisitNeeds: [],
          revisitRedFlags: [],
          freeNote: '外院血脂升高',
        },
        submittedAt: '2026-08-24T09:15:00.000Z',
        boundAt: '2026-08-24T09:16:00.000Z',
        updatedAt: '2026-08-24T09:16:00.000Z',
      }],
    }))

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <PrevisitSummary caseId="case-visual" locale="zh-CN" scope={['ws-1', 'ep-1']} />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('定位部位')).toBeTruthy()
    })
    expect(screen.getByText('胸骨后 / 心前区、右肩 / 右臂 / 右手')).toBeTruthy()
    expect(screen.getByText('患者明确否认')).toBeTruthy()
    expect(screen.getByText('劳累诱发、向左肩臂放射及静息持续剧痛')).toBeTruthy()
    expect(screen.getByText(/平躺胸闷加重/)).toBeTruthy()
    expect(screen.getByText(/过敏：无已知药物过敏/)).toBeTruthy()
    expect(screen.getByText('月经规律，末次 8 月 10 日')).toBeTruthy()
    expect(screen.getByText('患者上传外院资料（2 份）')).toBeTruthy()
    expect(screen.getByText('外院报告')).toBeTruthy()
    expect(screen.getByText('药盒照片')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '预览' }))
    expect(screen.getByRole('img', { name: '报告 · 血脂化验单.png' }).getAttribute('src')).toBe(
      '/api/his/v1/doctor/cases/case-visual/previsit/attachments/01950000-0000-7000-8000-0000000000a1',
    )
    expect(screen.queryByText(/"kind":\s*"visual-v1"/)).toBeNull()
  })
})
