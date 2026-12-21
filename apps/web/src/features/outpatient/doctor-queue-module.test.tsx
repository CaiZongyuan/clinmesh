// @vitest-environment jsdom
import { doctorCaseDetailSchema, doctorQueueSchema, type PatientPayerType } from '@clinmesh/contracts/his'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DoctorQueueModule } from './doctor-queue-module.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const messages = getWorkspaceMessages('zh-CN')

function queuePage(overrides?: {
  arrivedAt?: string
  chiefComplaint?: string
  payerType?: PatientPayerType
  registrationNumber?: string | null
}) {
  const chiefComplaint = overrides?.chiefComplaint ?? '间断胸骨后闷痛 6 小时，伴出汗、轻微气促及左肩背放散痛'
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: overrides?.registrationNumber ?? null,
    allergies: [],
    caseId: 'queue-compact-0',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'queue-encounter-0', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: {
      id: 'queue-patient-0', identifier: 'SYN-QUEUE-0', name: '孙兵',
      gender: 'male', synthetic: true, versionId: '1',
    },
    presentation: {
      chiefComplaint, summary: chiefComplaint,
      vitalSigns: {
        temperatureC: 37, pulseBpm: 92, respirationBpm: 18,
        bloodPressure: { systolicMmHg: 118, diastolicMmHg: 78 }, oxygenSaturationPct: 98,
      },
    },
    priorFacts: [], status: 'first-visit', taskId: 'queue-task-0', taskVersion: '1',
    triage: {
      acuityCode: 'level-2',
      bloodPressure: { systolicMmHg: 118, diastolicMmHg: 78 },
      chiefComplaint,
      oxygenSaturationPct: 98,
      pulseBpm: 92,
      respirationBpm: 18,
      temperatureC: 37,
    },
  })
  return doctorQueueSchema.parse({
    items: [{
      ...detail,
      arrivedAt: overrides?.arrivedAt ?? '2026-08-24T09:05:00+08:00',
      encounterId: detail.encounter.id,
      encounterVersion: '1',
      ...(overrides?.payerType === undefined ? {} : { payerType: overrides.payerType }),
    }],
    page: 1, pageSize: 20, total: 1, hasNextPage: false,
  })
}

function renderQueue(
  onSelectCase = () => {},
  overrides?: Parameters<typeof queuePage>[0],
) {
  const data = queuePage({ registrationNumber: 'CM-OP-20261104-000001', ...overrides })
  return render(
    <DoctorQueueModule
      activeCaseId={data.items[0]!.caseId}
      messages={messages}
      navigation={<div data-testid="queue-navigation">在诊 待诊 完诊</div>}
      onQueuePageChange={() => {}}
      onSelectCase={onSelectCase}
      queueData={{ items: data.items, page: data.page, pageSize: data.pageSize, total: data.total }}
      queueError={null}
      queuePending={false}
      queueView="active"
    />,
  )
}

describe('DoctorQueueModule 简化患者卡片', () => {
  it('付费类型未知时不显示社保或自费标签', () => {
    renderQueue()
    expect(screen.queryByText('社保')).toBeNull()
    expect(screen.queryByText('自费')).toBeNull()
    expect(screen.getByText('首诊')).toBeTruthy()
  })

  it('不再有独立的「在诊 + 计数」标题行', () => {
    renderQueue()
    expect(screen.queryByRole('heading', { name: '在诊', level: 2 })).toBeNull()
  })

  it('队列导航不再重复显示当前队列总数', () => {
    renderQueue()
    expect(screen.getByTestId('queue-navigation')).toBeTruthy()
    expect(screen.queryByLabelText(messages.doctorQueueCount.replace('{count}', '1'))).toBeNull()
  })

  it('病例卡片去掉门诊号与复制按钮，保留按原有可访问名称选人', async () => {
    const user = userEvent.setup()
    const select = vi.fn()
    renderQueue(select)
    expect(screen.queryByText('CM-OP-20261104-000001')).toBeNull()
    expect(screen.queryByRole('button', { name: /复制门诊号/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: '选择病例 孙兵' }))
    expect(select).toHaveBeenCalledWith('queue-compact-0')
  })

  it('首行右侧展示日期时间，第二行展示性别年龄与右侧社保／自费及精简状态「首诊」且不展示急诊分级', () => {
    renderQueue(() => {}, { arrivedAt: '2026-08-24T09:05:00+08:00', payerType: 'social-insurance' })
    const time = screen.getByText('到诊 08-24 09:05')
    expect(time.tagName).toBe('TIME')
    expect(time.getAttribute('dateTime')).toBe('2026-08-24T09:05:00+08:00')
    expect(time.getAttribute('title')).toBe('2026-08-24 09:05')
    expect(screen.getByText('社保')).toBeTruthy()
    expect(screen.getByText('首诊')).toBeTruthy()
    expect(screen.queryByText('首诊中')).toBeNull()
    expect(screen.queryByText(/^[一二三四]级/)).toBeNull()

    const cardButton = screen.getByRole('button', { name: '选择病例 孙兵' })
    const rows = Array.from(cardButton.children)
    expect(rows).toHaveLength(3)
    expect(rows[0]!.textContent).toContain('孙兵')
    expect(rows[0]!.textContent).toContain('08-24 09:05')
    expect(rows[0]!.textContent).not.toContain('社保')
    expect(rows[0]!.textContent).not.toContain('男')
    expect(rows[1]!.textContent).toContain('男')
    expect(rows[1]!.textContent).toContain('社保')
    expect(rows[1]!.textContent).toContain('首诊')

    cleanup()
    renderQueue(() => {}, { arrivedAt: '2026-08-24T14:30:00+08:00', payerType: 'self-pay' })
    expect(screen.getByText('到诊 08-24 14:30')).toBeTruthy()
    expect(screen.getByText('自费')).toBeTruthy()
  })

  it('悬浮主诉显示完整全文且点击主诉仍可选择病例', async () => {
    const user = userEvent.setup()
    const select = vi.fn()
    const longComplaint = '间断胸骨后闷痛 6 小时，伴大汗、轻微气促及向左肩背部放射，含服硝酸甘油未明显缓解'
    renderQueue(select, { chiefComplaint: longComplaint })
    const summary = document.querySelector('[data-chief-complaint-summary]') as HTMLElement
    expect(summary).toBeTruthy()
    expect(summary.tagName).toBe('SPAN')
    await user.hover(summary)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).toContain(longComplaint)
    await user.click(summary)
    expect(select).toHaveBeenCalledWith('queue-compact-0')
  })
})

it('队列直接显示源端主诉，检查筛选只切换列表', async () => {
  const onFilter = vi.fn()
  const select = vi.fn()
  const data = queuePage({ chiefComplaint: '详见本次患者预问诊自述' })
  render(<DoctorQueueModule activeCaseId={data.items[0]!.caseId} messages={messages}
    navigation={null} onQueuePageChange={() => {}} onSelectCase={select} queueData={data}
    queueError={null} queuePending={false} queueView="active" onFilter={onFilter} />)
  expect(document.querySelector('[data-chief-complaint-summary]')?.textContent).toBe('详见本次患者预问诊自述')
  expect(screen.queryByText(/合成分诊体征/)).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: '等检查' }))
  await userEvent.click(screen.getByRole('button', { name: '报告已回' }))
  expect(onFilter.mock.calls).toEqual([['testing'], ['reports-ready']])
  expect(select).not.toHaveBeenCalled()
})
