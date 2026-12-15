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
  it('PrevisitStatusBadge 命中红旗时渲染高危预警标签', () => {
    render(
      <PrevisitStatusBadge
        locale="zh-CN"
        previsit={{
          status: 'submitted',
          respondent: 'self',
          submittedAt: '2026-08-24T09:00:00.000Z',
          summaryPreview: '本人填写 · 主诉：持续胸痛',
          redFlags: ['胸痛'],
          hasRedFlags: true,
        }}
      />,
    )
    expect(screen.getByText(/诊前红旗 · 胸痛/)).toBeTruthy()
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

  it('PrevisitSummary 展示红旗预警、推荐开场白、待补问清单，隔离临床助手 DOM 读取，并支持一键导入与撤回', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        sessions: [{
          sessionId: '01950000-0000-7000-8000-000000000003',
          registrationId: 'reg-zhou',
          status: 'bound',
          respondent: 'self',
          summary: '本人填写 · 主诉：持续胸痛 2 小时',
          openingPrompt: '我看候诊时填了「持续胸痛 2 小时」，今天主要是这个情况吗？',
          redFlags: ['胸痛'],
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

    await waitFor(() => {
      expect(screen.getByText(/推荐接诊开场白/)).toBeTruthy()
    })
    expect(screen.getByText(/候诊自述警示线索/)).toBeTruthy()
    expect(screen.getByText(/起病时间、诱因缓解及伴随症状/)).toBeTruthy()

    // 未核实的诊前预问诊区域必须对 @ui-sdk/react/agent 隐藏
    const agent = createAgent()
    expect(agent.snapshot()).toEqual([])

    const importButton = screen.getByRole('button', { name: '一键导入病历草稿' })
    expect(importButton.getAttribute('data-agent-confirm')).toBeTruthy()
    fireEvent.click(importButton)
    expect(onImportDraft).toHaveBeenCalledTimes(1)

    // 导入后主按钮置灰防止二次覆写快照，同时展示撤回按钮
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
    expect((screen.getByRole('button', { name: '已导入病历草稿' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '撤回导入' }))
    expect(onUndoImport).toHaveBeenCalledTimes(1)
  })

  it('PrevisitSummary 非红旗默认折叠，切换至红旗病例时自动展开', async () => {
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
          registrationId: 'reg-redflag',
          status: 'bound',
          respondent: 'self',
          summary: '本人填写 · 主诉：持续胸痛 1 小时',
          openingPrompt: '我看候诊时填了持续胸痛 1 小时，今天主要是这个情况吗？',
          redFlags: ['胸痛'],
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
    // 非红旗病例默认折叠
    const triggerA = screen.getByRole('button', { name: /诊前预问诊小结（待核实）/ })
    expect(triggerA.getAttribute('aria-expanded')).toBe('false')

    // 切换至红旗病例后自动展开
    rerender(
      <QueryClientProvider client={client}>
        <PrevisitSummary caseId="case-redflag" locale="zh-CN" scope={['ws-1', 'ep-1']} />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText(/候诊自述警示线索/)).toBeTruthy()
    })
    const triggerB = screen.getByRole('button', { name: /诊前预问诊小结（待核实）/ })
    expect(triggerB.getAttribute('aria-expanded')).toBe('true')
  })
})
