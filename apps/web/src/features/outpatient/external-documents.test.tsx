// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ExternalDocuments from './external-documents.tsx'
import { DocumentEntry } from './doctor-history-panel.tsx'
import { clinicalFactLedgerQueryOptions, diseasePackKeys } from '../cds/index.ts'
import { clinicalProposalQueryKeys } from '../clinical-proposal/index.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const DOC_ID = '11111111-1111-4111-8111-111111111111'
const PDF_ID = '22222222-2222-4222-8222-222222222222'
const UPLOADED_AT = '2026-08-24T09:00:00Z'

const ctaReportPayload = {
  patientId: 'patient-962',
  institution: '青川市第二医院（合成）',
  date: '2026-08-20',
  title: '冠脉 CTA 文字报告',
  page: 2,
  finding: '左前降支近段混合斑块，局部管腔中度狭窄。左主干、回旋支及右冠状动脉未见明显狭窄。建议结合症状及功能评估。',
  stenosis: 'moderate' as const,
}

function encodeJsonBytes(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value))
}

describe('#962 ExternalDocuments 模拟报告单排版、2 步核验采信、清理旧补件按钮与浮窗光标恢复', () => {
  it.each([
    { title: '听力报告', finding: '双侧已测。右侧复测。', conclusion: '请复查右耳。', stenosis: undefined },
    { title: '无结论报告', finding: '所见第一行。末句仅为所见。', conclusion: undefined, stenosis: 'moderate' },
    { title: '复核报告', finding: '部分显示欠清。', conclusion: '本次不能判定程度。', stenosis: 'severe' },
  ])('$title 的诊断印象仅展示原件结论或缺失状态', async (source) => {
    const original = { ...ctaReportPayload, ...source }
    const bytes = encodeJsonBytes(original)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/external-documents')
        ? Response.json({ documents: [{
            documentId: DOC_ID, version: 1, patientId: original.patientId,
            institution: original.institution, date: original.date, mediaType: 'application/json',
            source: 'patient-upload', uploadedAt: UPLOADED_AT, supplements: null, size: bytes.length, available: true,
          }] })
        : new Response(bytes)))
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ExternalDocuments caseId="case-962" patientId={original.patientId} scope="scope-962" close={() => {}} canWrite zh />
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: '查看原件' }))
    const heading = await screen.findByText('诊断印象')
    expect(heading.nextElementSibling?.textContent).toBe(source.conclusion ?? '原件未提供结论')
    expect(screen.getByText(source.finding)).toBeTruthy()
    expect(screen.getByText(source.conclusion
      ? '已核对关键检查所见与诊断印象，确认纳入本次临床依据'
      : '已核对关键检查所见，确认纳入本次临床依据')).toBeTruthy()
  })

  it('以仿真医院检查报告单纸面排版展示外院资料，彻底取代原始 JSON 文本框，且不再展示缺页补件待办按钮', async () => {
    const missingBytes = encodeJsonBytes({ ...ctaReportPayload, finding: null, stenosis: undefined })
    const fullBytes = encodeJsonBytes(ctaReportPayload)
    const missingId = '33333333-3333-4333-8333-333333333333'

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/external-documents')) {
        return Response.json({
          documents: [
            {
              documentId: DOC_ID,
              version: 1,
              patientId: 'patient-962',
              institution: ctaReportPayload.institution,
              date: ctaReportPayload.date,
              mediaType: 'application/json',
              source: 'patient-upload',
              uploadedAt: UPLOADED_AT,
              supplements: null,
              size: fullBytes.length,
              available: true,
              viewedByMe: false,
              verifiedByMe: false,
              hasSupplement: false,
              accepted: [],
            },
            {
              documentId: missingId,
              version: 1,
              patientId: 'patient-962',
              institution: ctaReportPayload.institution,
              date: ctaReportPayload.date,
              mediaType: 'application/json',
              source: 'patient-upload',
              uploadedAt: UPLOADED_AT,
              supplements: null,
              size: missingBytes.length,
              available: true,
              viewedByMe: false,
              verifiedByMe: false,
              hasSupplement: false,
              accepted: [],
            },
          ],
        })
      }
      if (url.includes(DOC_ID)) {
        return new Response(fullBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
      }
      return new Response(missingBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ExternalDocuments caseId="case-962" patientId="patient-962" scope="scope-962" close={() => {}} canWrite zh />
      </QueryClientProvider>,
    )

    const viewButtons = await screen.findAllByRole('button', { name: '查看原件' })
    fireEvent.click(viewButtons[0]!)

    const reportSheet = await screen.findByRole('article', { name: '外院检查报告单' })
    expect(reportSheet.textContent).toContain('青川市第二医院（合成）')
    expect(reportSheet.textContent).not.toContain('patient-962')
    expect(reportSheet.textContent).toContain('冠脉 CTA 文字报告')
    expect(reportSheet.textContent).toContain('2026-08-20')
    expect(reportSheet.textContent).toContain('第 2 页')
    expect(reportSheet.textContent).toContain('检查所见')
    expect(reportSheet.textContent).toContain('左前降支近段混合斑块，局部管腔中度狭窄')
    expect(reportSheet.textContent).toContain('诊断印象')
    expect(reportSheet.textContent).toContain('审核署名')
    // 严禁出现原始 JSON 文本框或 JSON 键名
    expect(reportSheet.querySelectorAll('textarea')).toHaveLength(0)
    expect(reportSheet.textContent).not.toContain('"patientId"')
    expect(reportSheet.textContent).not.toContain('"stenosis"')

    // 返回列表打开缺失所见的旧记录，确认不再展示任何缺页补件待办按钮（request-supplement）
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    const updatedButtons = await screen.findAllByRole('button', { name: '查看原件' })
    fireEvent.click(updatedButtons[1]!)
    await screen.findByText(/缺少所见/)
    expect(screen.queryByRole('button', { name: /补件|补传|缺页/ })).toBeNull()
  })

  it('2 步核验采信：打开原件后同屏勾选核对项并单次点击「核实并采信所见」提交 verify-and-adopt 并刷新事实/建议/变更集缓存；支持「忽略所见」', async () => {
    const fullBytes = encodeJsonBytes(ctaReportPayload)
    const reviewRequests: Array<{ body: unknown; idempotencyKey: string | null }> = []
    let adopted = false

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/external-documents')) {
        return Response.json({
          documents: [{
            documentId: DOC_ID,
            version: 1,
            patientId: 'patient-962',
            institution: ctaReportPayload.institution,
            date: ctaReportPayload.date,
            mediaType: 'application/json',
            source: 'patient-upload',
            uploadedAt: UPLOADED_AT,
            supplements: null,
            size: fullBytes.length,
            available: true,
            viewedByMe: true,
            verifiedByMe: adopted,
            hasSupplement: false,
            accepted: adopted ? [{
              factId: '44444444-4444-4444-8444-444444444444',
              metric: 'external-report-finding',
              description: '青川市第二医院（合成） · 2026-08-20 · 第 2 页 · 冠脉 CTA 文字报告 左前降支近段混合斑块',
            }] : [],
          }],
        })
      }
      if (url.includes('/originals/')) {
        return new Response(fullBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
      }
      if (url.endsWith('/external-documents/review')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { input: { decision: string } }
        const headers = new Headers(init?.headers)
        reviewRequests.push({ body: parsed, idempotencyKey: headers.get('idempotency-key') })
        if (parsed.input.decision === 'verify-and-adopt') adopted = true
        return Response.json({
          auditId: '55555555-5555-4555-8555-555555555555',
          requestId: '66666666-6666-4666-8666-666666666666',
          warnings: [],
          data: {
            documentId: DOC_ID,
            version: 1,
            metric: 'external-report-finding',
            decision: parsed.input.decision,
            factId: parsed.input.decision === 'verify-and-adopt' ? '44444444-4444-4444-8444-444444444444' : null,
          },
          effects: [],
        })
      }
      throw new Error(`Unexpected fetch ${url}`)
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const target = { kind: 'outpatient', caseId: 'case-962' } as const
    const ledgerKey = clinicalFactLedgerQueryOptions('scope-962', target).queryKey
    const promptsKey = diseasePackKeys.prompts('scope-962', target, { timing: 'encounter-open' })
    const changesetKey = clinicalProposalQueryKeys.changeset('outpatient', 'case-962')
    client.setQueryData(ledgerKey, 'stale-ledger')
    client.setQueryData(promptsKey, 'stale-prompts')
    client.setQueryData(changesetKey, 'stale-changeset')

    render(
      <QueryClientProvider client={client}>
        <ExternalDocuments caseId="case-962" patientId="patient-962" scope="scope-962" close={() => {}} canWrite zh />
      </QueryClientProvider>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '查看原件' }))
    await screen.findByRole('article', { name: '外院检查报告单' })
    expect(screen.queryByText(/患者编号|同一事务|审计/)).toBeNull()
    expect(screen.getByRole('table', { name: '核对外院资料' })).toBeTruthy()

    const confirmBtn = screen.getByRole('button', { name: '核实并采信所见' }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)
    expect(confirmBtn.hasAttribute('data-agent-confirm')).toBe(true)

    // 先测「忽略所见」可直接提交且不采信
    fireEvent.click(screen.getByRole('button', { name: '忽略所见' }))
    await screen.findByText('已忽略，未采信所见。')
    expect(reviewRequests[0]?.body).toMatchObject({
      input: { decision: 'ignore', metric: 'external-report-finding', page: 2 },
    })

    // 勾选同屏核对项（身份、机构日期、完整性页码、关键所见）后单次确认「核实并采信所见」
    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes.length).toBeGreaterThanOrEqual(4)
    for (const box of checkboxes) fireEvent.click(box)
    expect(confirmBtn.disabled).toBe(false)

    fireEvent.click(confirmBtn)
    await screen.findByText(/已采信 · /)
    expect(reviewRequests[1]?.body).toMatchObject({
      input: {
        patientId: 'patient-962',
        documentId: DOC_ID,
        version: 1,
        metric: 'external-report-finding',
        page: 2,
        decision: 'verify-and-adopt',
      },
    })
    expect(reviewRequests[1]?.idempotencyKey).toBeTruthy()
    await waitFor(() => {
      expect(client.getQueryState(ledgerKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(promptsKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(changesetKey)?.isInvalidated).toBe(true)
    })
  })

  it('PF-03 新版采信一项后可继续核验与更正；原件替换后展示失效提示并禁用采信；PDF 原件预览在换人或隐藏页面时立即撤销并停止展示', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => {
        const next = `blob:synthetic-${createdUrls.length + 1}`
        createdUrls.push(next)
        return next
      }),
      revokeObjectURL: vi.fn((url: string) => {
        revokedUrls.push(url)
      }),
    }))

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/external-documents')) {
        return Response.json({
          documents: [
            {
              documentId: DOC_ID,
              version: 1,
              patientId: 'patient-962',
              institution: '外院体检中心',
              date: '2026-08-20',
              mediaType: 'application/json',
              source: 'patient-upload',
              uploadedAt: UPLOADED_AT,
              supplements: null,
              size: 100,
              available: true,
              hasSupplement: true,
              accepted: [{ factId: '44444444-4444-4444-8444-444444444444', metric: 'external-report-finding', description: '旧所见' }],
            },
            {
              documentId: PDF_ID,
              version: 1,
              patientId: 'patient-962',
              institution: '外院体检中心（更正版）',
              date: '2026-08-22',
              mediaType: 'application/pdf',
              source: 'patient-upload',
              uploadedAt: UPLOADED_AT,
              supplements: DOC_ID,
              size: pdfBytes.length,
              available: true,
              hasSupplement: false,
              accepted: [{ factId: '55555555-5555-4555-8555-555555555555', metric: '13457-7', description: '核对过的指标' }],
            },
          ],
        })
      }
      return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <ExternalDocuments caseId="case-962" patientId="patient-962" scope="scope-962" close={() => {}} canWrite zh />
      </QueryClientProvider>,
    )

    await screen.findByText(/原件已被新版本替换，旧版采信依据已立即失效/)
    const buttons = screen.getAllByRole('button', { name: '查看原件' })
    fireEvent.click(buttons[1]!)
    await waitFor(() => expect(document.querySelector('iframe[title="外院 PDF 原件"]')).toBeTruthy())
    expect(createdUrls).toHaveLength(1)
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: '录入指标' }))
    expect(screen.getByRole('button', { name: '更正已采信项' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '总胆固醇' }))
    expect(screen.getByRole('button', { name: '采信此项' })).toBeTruthy()

    // 切换患者后立即停止展示并撤销 Blob URL
    view.rerender(
      <QueryClientProvider client={client}>
        <ExternalDocuments caseId="case-962" patientId="patient-other" scope="scope-962" close={() => {}} canWrite zh />
      </QueryClientProvider>,
    )
    await screen.findByText('无法确认当前查看权限。')
    expect(document.querySelector('iframe[title="外院 PDF 原件"]')).toBeNull()
    expect(revokedUrls).toEqual(createdUrls)
  })

  it('关闭浮窗后恢复中栏病历编辑光标选区位置，同时保留右侧助手草稿内容', async () => {
    const fullBytes = encodeJsonBytes(ctaReportPayload)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/external-documents')) {
        return Response.json({
          documents: [{
            documentId: DOC_ID,
            version: 1,
            patientId: 'patient-962',
            institution: ctaReportPayload.institution,
            date: ctaReportPayload.date,
            mediaType: 'application/json',
            source: 'patient-upload',
            uploadedAt: UPLOADED_AT,
            supplements: null,
            size: fullBytes.length,
            available: true,
            hasSupplement: false,
            accepted: [],
          }],
        })
      }
      return new Response(fullBytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <div id="doctor-case-section-record">
          <textarea aria-label="现病史" defaultValue="患者活动后胸闷三周，休息后缓解。" />
          <DocumentEntry caseId="case-962" patientId="patient-962" scope="scope-962" count={1} canWrite zh />
        </div>
        <aside aria-label="临床助手">
          <textarea aria-label="助手草稿" defaultValue="请结合外院冠脉 CTA 评估心绞痛风险" />
        </aside>
      </QueryClientProvider>,
    )

    const recordEditor = screen.getByLabelText('现病史') as HTMLTextAreaElement
    const assistantDraft = screen.getByLabelText('助手草稿') as HTMLTextAreaElement
    recordEditor.focus()
    recordEditor.setSelectionRange(6, 10)
    expect(document.activeElement).toBe(recordEditor)

    const trigger = screen.getByRole('button', { name: '外院资料' })
    fireEvent.pointerDown(trigger)
    fireEvent.mouseDown(trigger)
    trigger.focus()
    fireEvent.click(trigger)

    await screen.findByRole('dialog', { name: '外院资料' })
    await screen.findByRole('button', { name: '查看原件' })

    // 关闭浮窗
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '外院资料' })).toBeNull())

    // 中栏光标位置精确恢复，右侧助手草稿完整保留
    expect(document.activeElement).toBe(recordEditor)
    expect(recordEditor.selectionStart).toBe(6)
    expect(recordEditor.selectionEnd).toBe(10)
    expect(assistantDraft.value).toBe('请结合外院冠脉 CTA 评估心绞痛风险')
  })
})

it('外院原件与就诊患者分别按检查日计算年龄，差异突出且禁止采信', async () => {
  const bytes = encodeJsonBytes({ ...ctaReportPayload, identity: { name: '合成甲', gender: 'female', birthDate: '1980-08-21' } })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/case-962')) return Response.json({
      registrationNumber: null, allergies: [], caseId: 'case-962', encounter: { id: 'encounter', versionId: '1' },
      patient: { id: 'patient-962', identifier: 'SYN-1', name: '合成乙', gender: 'male', birthDate: '1980-08-20', synthetic: true, versionId: '1' },
      presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    })
    if (String(input).endsWith('/external-documents')) return Response.json({ documents: [{
      documentId: DOC_ID, version: 1, patientId: 'patient-962', institution: '另一机构', date: '2026-08-21',
      mediaType: 'application/json', source: 'patient-upload', uploadedAt: UPLOADED_AT, supplements: null, size: bytes.length, available: true,
    }] })
    return new Response(bytes)
  }))
  render(<QueryClientProvider client={new QueryClient()}>
    <ExternalDocuments caseId="case-962" patientId="patient-962" scope="scope" close={() => {}} />
  </QueryClientProvider>)
  fireEvent.click(await screen.findByRole('button', { name: '查看原件' }))
  expect(await screen.findByText('46 岁')).toBeTruthy()
  expect(screen.getByText('45 岁')).toBeTruthy()
  expect(screen.getAllByText(/· 不一致/)).toHaveLength(5)
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
  expect(screen.getByRole('button', { name: '核实并采信所见' }).hasAttribute('disabled')).toBe(true)
})
