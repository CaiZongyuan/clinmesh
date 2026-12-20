// @vitest-environment jsdom
import { doctorCaseDetailSchema, type ClinicalDocumentContent } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { PatientBanner, PatientVitals } from './patient-summary.tsx'

afterEach(() => { cleanup() })

const messages = getWorkspaceMessages('zh-CN')
const document: ClinicalDocumentContent = {
  chiefComplaint: '反复头晕一周，近两日加重', historyOfPresentIllness: '反复头晕一周。',
  assessment: '头晕原因待查。', disposition: '进一步问诊。', followUp: '不适随诊。', physicalExamination: '神志清楚。',
}

function birthDateForAge(age: number): string {
  return `${new Date().getUTCFullYear() - age}-01-01`
}

function bannerDetail() {
  return doctorCaseDetailSchema.parse({
    allergies: [
      { code: 'synthetic-penicillin', display: '青霉素过敏' },
      { code: 'synthetic-sulfonamide', display: '磺胺类过敏' },
    ],
    caseId: 'case-compact-1',
    registrationNumber: 'CM-OP-20261020-000123',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-compact-1', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: {
      id: 'patient-compact-1', identifier: 'SYN-COMPACT-1', name: '布局测试',
      gender: 'male', synthetic: true, versionId: '1', birthDate: birthDateForAge(35),
    },
    presentation: {
      chiefComplaint: '发热伴咽痛两天', summary: '发热伴咽痛两天',
      vitalSigns: {
        temperatureC: 38.2, pulseBpm: 102, respirationBpm: 20,
        bloodPressure: { systolicMmHg: 118, diastolicMmHg: 76 }, oxygenSaturationPct: 98,
      },
    },
    priorFacts: [],
    status: 'first-visit',
    taskId: 'task-compact-1', taskVersion: '1',
    triage: {
      acuityCode: 'level-4', chiefComplaint: '发热伴咽痛两天', temperatureC: 38.2,
      pulseBpm: 102, respirationBpm: 20,
      bloodPressure: { systolicMmHg: 118, diastolicMmHg: 76 }, oxygenSaturationPct: 98,
    },
  })
}

function renderBanner() {
  return render(
    <PatientBanner
      assistant={<section aria-label="助手已准备">助手已准备</section>}
      detail={bannerDetail()}
      messages={messages}
      statusText={messages.status_firstVisit}
    />,
  )
}

function commonAncestor(a: Element, b: Element): Element | null {
  const seen = new Set<Element>()
  for (let node: Element | null = a; node !== null; node = node.parentElement) seen.add(node)
  for (let node: Element | null = b; node !== null; node = node.parentElement) {
    if (seen.has(node)) return node
  }
  return null
}

describe('PatientBanner 紧凑布局', () => {
  it('开具住院证等患者操作收在更多入口内，切病例重置折叠', async () => {
    const detail = bannerDetail()
    const props = { messages, statusText: messages.status_firstVisit, patientActions: <Button>开具住院证</Button> }
    const view = render(<PatientBanner {...props} detail={detail} />)
    expect(screen.getByRole('button', { name: '开具住院证' }).closest('details')?.open).toBe(false)
    await userEvent.click(screen.getByText('更多'))
    expect(screen.getByRole('button', { name: '开具住院证' }).closest('details')?.open).toBe(true)
    view.rerender(<PatientBanner {...props} detail={{ ...detail, caseId: 'another-case' }} />)
    expect(screen.getByRole('button', { name: '开具住院证' }).closest('details')?.open).toBe(false)
  })

  it.each([undefined, 'social-insurance', 'self-pay'] as const)('仅显示详情端口提供的付费类型：%s', payerType => {
    const detail = doctorCaseDetailSchema.parse({ ...bannerDetail(), payerType })
    render(<PatientBanner detail={detail} messages={messages} statusText={messages.status_firstVisit} />)
    expect(screen.queryByText(messages.payerSocialInsurance) !== null).toBe(payerType === 'social-insurance')
    expect(screen.queryByText(messages.payerSelfPay) !== null).toBe(payerType === 'self-pay')
  })
  it('签署后按最新修订展示主诉，忽略残留工作稿和签署数组顺序', () => {
    const detail = bannerDetail()
    const signed = (revisionNumber: number) => ({
      bundleId: `bundle-${revisionNumber}`, compositionId: `composition-${revisionNumber}`, compositionVersion: '1',
      documentId: `document-${revisionNumber}`, provenanceId: `provenance-${revisionNumber}`,
      revisionNumber, signedAt: '2026-10-20T09:00:00+08:00',
      content: { ...document, chiefComplaint: `头晕${revisionNumber}周` },
    })
    detail.clinicalDocument = { signed: [signed(3), signed(1), signed(2)] }
    render(<PatientBanner detail={detail} messages={messages} statusText={messages.status_firstVisit}
      workingDocument={{ ...document, chiefComplaint: '旧工作稿' }} />)
    expect(screen.getByText('主诉：头晕3周')).toBeTruthy()
    expect(screen.queryByText(messages.clinicalDocumentDraftUnsavedShort)).toBeNull()
  })

  it('工作稿立即同步并标记未保存，清空与保存后不回退分诊，切换病例不串稿', () => {
    const detail = bannerDetail()
    detail.clinicalDocument = { draft: { ...document, version: 1, updatedAt: '2026-10-20T09:00:00+08:00' }, signed: [] }
    const props = { detail, messages, statusText: messages.status_firstVisit }
    const workingDocument = { ...document, chiefComplaint: '头晕两周' }
    const view = render(<PatientBanner {...props} workingDocument={workingDocument} />)
    expect(screen.getByText('主诉：头晕两周')).toBeTruthy()
    expect(screen.getByText(messages.clinicalDocumentDraftUnsavedShort)).toBeTruthy()
    view.rerender(<PatientBanner {...props} workingDocument={{ ...document, chiefComplaint: '' }} />)
    expect(screen.getByText(`主诉：${messages.clinicalHistoryNotRecorded}`)).toBeTruthy()
    view.rerender(<PatientBanner {...props} detail={{ ...detail, clinicalDocument: {
      draft: { ...detail.clinicalDocument.draft!, chiefComplaint: '' }, signed: [],
    } }} />)
    expect(screen.getByText(`主诉：${messages.clinicalHistoryNotRecorded}`)).toBeTruthy()
    expect(screen.queryByText(messages.clinicalDocumentDraftUnsavedShort)).toBeNull()
    view.rerender(<PatientBanner {...props} detail={bannerDetail()} />)
    expect(screen.getByText('主诉：发热伴咽痛两天')).toBeTruthy()
  })

  it('页头显示已保存病历主诉，保留分诊初记', () => {
    const detail = bannerDetail()
    detail.clinicalDocument = {
      draft: {
        chiefComplaint: '反复头晕一周，近两日加重', historyOfPresentIllness: '',
        assessment: '', disposition: '', followUp: '', physicalExamination: '',
        version: 1, updatedAt: '2026-10-20T09:00:00+08:00',
      },
      signed: [],
    }
    render(<PatientBanner detail={detail} messages={messages} statusText={messages.status_firstVisit} />)
    expect(screen.getByText('主诉：反复头晕一周，近两日加重')).toBeTruthy()
    expect(screen.queryByText('主诉：发热伴咽痛两天')).toBeNull()
    expect(detail.triage?.chiefComplaint).toBe('发热伴咽痛两天')
  })

  it('分诊分级与过敏徽章与患者标题同处身份行，不再有独立徽章行', () => {
    renderBanner()
    const banner = screen.getByRole('region', { name: '当前患者' })
    const heading = within(banner).getByRole('heading', { level: 2 })
    for (const labelText of ['四级 · 非急症', '青霉素过敏', '磺胺类过敏']) {
      const badge = within(banner).getByText(labelText, { exact: false })
      const shared = commonAncestor(heading, badge)
      expect(shared).not.toBeNull()
      expect(shared).not.toBe(banner)
    }
  })

  it('性别与年龄合并为身份行内的一个徽章', () => {
    renderBanner()
    const badge = screen.getByText('男 · 35 岁')
    expect(badge).toBeTruthy()
  })

  it('生命体征五项保留完整标签并保持在单个 dl 中', () => {
    const view = render(<PatientVitals detail={bannerDetail()} messages={messages} />)
    const dl = view.container.querySelector('dl')
    expect(dl).not.toBeNull()
    const vitalLabels = ['体温（°C）', '脉搏（次/分）', '呼吸（次/分）', '血压（mmHg）', '血氧饱和度（%）']
    for (const label of vitalLabels) {
      expect(within(dl!).getByText(label, { exact: false })).toBeTruthy()
    }
    expect(within(dl!).getByText('118/76')).toBeTruthy()
    expect(within(dl!).getByText('98')).toBeTruthy()
  })

  it('门诊号、主诉与病例状态仍然可见，完诊动作不在患者头部', () => {
    renderBanner()
    expect(screen.getByText('CM-OP-20261020-000123')).toBeTruthy()
    expect(screen.queryByText(/门诊号：SYN-COMPACT-1/)).toBeNull()
    expect(screen.getByText(/发热伴咽痛两天/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^完诊/ })).toBeNull()
    expect(screen.getByText('首诊中')).toBeTruthy()
  })

  it('完诊后患者卡保留只读徽章并隐藏过程状态，生命体征仍可单独读取', () => {
    const detail = bannerDetail()
    detail.encounter = { id: 'encounter-compact-1', status: 'completed', versionId: '2' }
    render(
      <><PatientBanner
        detail={detail}
        messages={messages}
        statusText={messages.status_firstVisit}
      /><PatientVitals detail={detail} messages={messages} /></>,
    )
    expect(screen.getByText(messages.encounterReadOnly)).toBeTruthy()
    expect(screen.queryByText(messages.status_firstVisit)).toBeNull()
    expect(screen.getByText('体温（°C）', { exact: false })).toBeTruthy()
  })

  it('就诊进行中时显示状态徽章', () => {
    renderBanner()
    expect(screen.getByText(messages.status_firstVisit)).toBeTruthy()
    expect(screen.queryByText(messages.encounterReadOnly)).toBeNull()
  })

  it.each(['CM-OP-20261020-1234567', 'CM-OP-R12345678-1234-4234-8234-123456789abc-20261020-1234567'])(
    '复制完整的当前门诊号 %s，切换病例后不保留旧号码或成功反馈', async nextNumber => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const { rerender } = renderBanner()
    await user.click(screen.getByRole('button', { name: '复制门诊号 CM-OP-20261020-000123' }))
    expect(write).toHaveBeenLastCalledWith('CM-OP-20261020-000123')
    expect(screen.getByRole('status').textContent).toBe('门诊号已复制')
    rerender(<PatientBanner detail={{ ...bannerDetail(), caseId: 'case-next', registrationNumber: nextNumber }} messages={messages} statusText={messages.status_firstVisit} />)
    expect(screen.queryByText('CM-OP-20261020-000123')).toBeNull()
    expect(screen.queryByText('门诊号已复制')).toBeNull()
    expect(screen.getByText(nextNumber)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: `复制门诊号 ${nextNumber}` }))
    expect(write).toHaveBeenLastCalledWith(nextNumber)
  })

  it('缺少门诊号时显示未记录，复制被拒绝时只显示失败', async () => {
    const user = userEvent.setup()
    const { rerender } = renderBanner()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Denied'))
    await user.click(screen.getByRole('button', { name: /复制门诊号/ }))
    expect(screen.getByRole('alert').textContent).toBe('复制失败，请手动选择门诊号复制')
    expect(screen.queryByText('门诊号已复制')).toBeNull()
    rerender(<PatientBanner detail={{ ...bannerDetail(), registrationNumber: null }} messages={messages} statusText={messages.status_firstVisit} />)
    expect(screen.getByText('未记录')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /复制门诊号/ })).toBeNull()
    expect(screen.queryByText(/SYN-COMPACT-1/)).toBeNull()
  })

  it('患者卡在头部行下方渲染助手行', () => {
    renderBanner()
    const banner = screen.getByRole('region', { name: '当前患者' })
    expect(within(banner).getByRole('region', { name: '助手已准备' })).toBeTruthy()
  })

  it('交班只读期仅在患者头部显示一枚交班只读标记（悬停示截止时间）并隐藏患者头部写入动作', () => {
    const detail = {
      ...bannerDetail(),
      careTeamAccess: {
        canWrite: false,
        handoffReadonly: true,
        readonlyUntil: '2026-10-23T02:30:00Z',
      },
    }
    render(
      <PatientBanner
        detail={detail}
        messages={messages}
        patientActions={<Button type="button">开具住院证</Button>}
        statusText={messages.status_firstVisit}
      />,
    )
    const badges = screen.getAllByText(messages.handoffReadOnly)
    expect(badges).toHaveLength(1)
    expect(badges[0]?.getAttribute('title')).toContain('2026-10-23 10:30')
    expect(screen.queryByText(messages.status_firstVisit)).toBeNull()
    expect(screen.queryByText(messages.encounterReadOnly)).toBeNull()
    expect(screen.queryByRole('button', { name: '开具住院证' })).toBeNull()
  })

  it('待首诊单元池病例（canWrite=false, canClaim=true, handoffReadonly=false）显示待首诊而非已完诊只读，并隐藏需写权的头部动作', () => {
    const detail = {
      ...bannerDetail(),
      status: 'awaiting-doctor' as const,
      careTeamAccess: {
        canClaim: true,
        canWrite: false,
        handoffReadonly: false,
      },
    }
    render(
      <PatientBanner
        detail={detail}
        messages={messages}
        patientActions={<Button type="button">开具住院证</Button>}
        statusText={messages.status_awaitingDoctor}
      />,
    )
    expect(screen.getByText(messages.status_awaitingDoctor)).toBeTruthy()
    expect(screen.queryByText(messages.encounterReadOnly)).toBeNull()
    expect(screen.queryByText(messages.handoffReadOnly)).toBeNull()
    expect(screen.queryByRole('button', { name: '开具住院证' })).toBeNull()
  })

  it('顶部主诉支持传入编辑器当前可见值，待核对时标「待核对」，编辑与清空实时同步', () => {
    const detail = bannerDetail()
    const view = render(
      <PatientBanner
        detail={detail}
        liveChiefComplaint="活动后胸闷 3 周"
        liveChiefComplaintPending
        messages={messages}
        statusText={messages.status_firstVisit}
        workingDocument={document}
      />,
    )
    expect(screen.getByText('主诉：活动后胸闷 3 周')).toBeTruthy()
    expect(screen.getByText('待核对')).toBeTruthy()
    expect(screen.queryByText(messages.clinicalDocumentDraftUnsavedShort)).toBeNull()

    view.rerender(
      <PatientBanner
        detail={detail}
        liveChiefComplaint="医生手写新主诉"
        liveChiefComplaintPending={false}
        messages={messages}
        statusText={messages.status_firstVisit}
        workingDocument={document}
      />,
    )
    expect(screen.getByText('主诉：医生手写新主诉')).toBeTruthy()
    expect(screen.queryByText('待核对')).toBeNull()
    expect(screen.getByText(messages.clinicalDocumentDraftUnsavedShort)).toBeTruthy()

    view.rerender(
      <PatientBanner
        detail={detail}
        liveChiefComplaint=""
        liveChiefComplaintPending={false}
        messages={messages}
        statusText={messages.status_firstVisit}
        workingDocument={document}
      />,
    )
    expect(screen.getByText(`主诉：${messages.clinicalHistoryNotRecorded}`)).toBeTruthy()
  })
})
