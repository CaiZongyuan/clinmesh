import { File as SyntheticFile } from 'node:buffer'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentRecognition } from '@clinmesh/contracts/patient-channel'
import { useAttachments } from '../src/attachments.tsx'
import { GeneralMaterialCard, MedicationBoxMaterialCard, ReportMaterialCard } from '../src/material-cards.tsx'
import { taskSchema } from '../src/task.ts'

function AttachmentsHarness({ page = 'test-page' }: { page?: string }) {
  const { upload, overlay, thread, documents, count } = useAttachments(page, () => {}, 0, 'waiting', [])
  return (
    <div className="patient">
      <div className="app">
        <button type="button" onClick={upload}>打开上传</button>
        <input aria-label="对话输入" placeholder="对话不受阻" />
        <div data-testid="count">{count}</div>
        <div data-testid="thread">{thread.get(0)}</div>
        <div data-testid="docs">{documents}</div>
        {overlay}
      </div>
    </div>
  )
}

function chooseFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, 'files', { configurable: true, get: () => files })
  fireEvent.change(input)
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Wave 4 #1090 患者端资料识别与核对', () => {
  it('三张资料异步保序，一张失败其余可核对，单张重试复用相同 Idempotency-Key', async () => {
    vi.stubGlobal('File', SyntheticFile)
    const docIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    const createdUrls = new Map<string, number>()
    let urlSeq = 0
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL() {
        const value = `blob:mat-${++urlSeq}`
        createdUrls.set(value, urlSeq)
        return value
      }
      static override revokeObjectURL() {}
    })

    const uploadCalls: Array<{ key: string; attempt: number }> = []
    const keyAttempts = new Map<string, number>()
    const pendingRecs = new Map<string, { resolve: (res: Response) => void }>()
    const recRequests: string[] = []

    vi.stubGlobal('XMLHttpRequest', class {
      upload = {}
      headers = new Headers()
      status = 200
      response: unknown = null
      responseType = ''
      onload?: () => void
      onerror?: () => void
      ontimeout?: () => void
      onloadend?: () => void
      open() {}
      abort() {}
      setRequestHeader(name: string, value: string) { this.headers.set(name, value) }
      send() {
        const key = this.headers.get('Idempotency-Key')!
        const attempt = (keyAttempts.get(key) ?? 0) + 1
        keyAttempts.set(key, attempt)
        uploadCalls.push({ key, attempt })
        const idx = [...keyAttempts.keys()].indexOf(key)
        queueMicrotask(() => {
          if (idx === 1 && attempt === 1) {
            this.status = 503
            this.response = {}
            this.onload?.()
          } else {
            this.status = 200
            this.response = { documentId: docIds[idx], version: 1 }
            this.onload?.()
          }
          this.onloadend?.()
        })
      }
    })

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/recognize')) {
        const id = url.split('/').at(-2)!
        recRequests.push(id)
        return new Promise<Response>((resolve) => {
          pendingRecs.set(id, { resolve })
        })
      }
      return Response.json({ verified: false, fileBytes: 1024 * 1024, documents: [] })
    })

    const screen = render(<AttachmentsHarness />)
    fireEvent.click(screen.getByText('打开上传'))
    const fileInput = screen.getByLabelText('文件') as HTMLInputElement
    const files = [
      new File(['%PDF-1.4-first'], 'p1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4-second'], 'p2.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4-third'], 'p3.pdf', { type: 'application/pdf' }),
    ]
    await act(async () => chooseFiles(fileInput, files))

    // 对话输入不受整批识别阻塞
    const composer = screen.getByLabelText('对话输入') as HTMLInputElement
    fireEvent.change(composer, { target: { value: '边传边说' } })
    expect(composer.value).toBe('边传边说')

    await vi.waitFor(() => {
      expect(screen.getByText(/重试第 2 页/)).toBeTruthy()
      expect(recRequests).toEqual(expect.arrayContaining([docIds[0]!, docIds[2]!]))
    })

    // 第 3 张先于第 1 张识别返回，顺序仍保持第 1 张在前
    await act(async () => {
      pendingRecs.get(docIds[2]!)!.resolve(Response.json({
        documentId: docIds[2],
        version: 1,
        status: 'recognized',
        recognition: { name: '第三份检查', source: '外院C', date: '2026-12-03', category: 'report', reportKind: 'exam', relevant: true },
      }))
    })
    await act(async () => {
      pendingRecs.get(docIds[0]!)!.resolve(Response.json({
        documentId: docIds[0],
        version: 1,
        status: 'recognized',
        recognition: { name: '第一份检验', source: '外院A', date: '2026-12-01', category: 'report', reportKind: 'lab', relevant: true },
      }))
    })

    const threadText = screen.getByTestId('thread').textContent ?? ''
    expect(threadText.indexOf('外院第一份检验')).toBeGreaterThan(-1)
    expect(threadText.indexOf('外院第三份检查')).toBeGreaterThan(threadText.indexOf('外院第一份检验'))

    // 点击重试第 2 页：必须复用完全相同的 Idempotency-Key
    const failedKey = uploadCalls[1]!.key
    await act(async () => {
      fireEvent.click(screen.getByText(/重试第 2 页/))
    })
    await vi.waitFor(() => expect(uploadCalls.length).toBe(4))
    expect(uploadCalls[3]!.key).toBe(failedKey)
    await vi.waitFor(() => expect(pendingRecs.has(docIds[1]!)).toBe(true))
    await act(async () => {
      pendingRecs.get(docIds[1]!)!.resolve(Response.json({
        documentId: docIds[1],
        version: 1,
        status: 'recognized',
        recognition: { name: '第二份报告', source: '外院B', date: '2026-12-02', category: 'report', reportKind: 'lab', relevant: true },
      }))
    })
    expect(screen.getByTestId('thread').textContent).toContain('外院第二份报告')
    expect(screen.getByTestId('count').textContent).toBe('3')
  })

  it('撤回后才返回的迟到识别结果必须失效，绝不重新出现在卡片或列表', async () => {
    vi.stubGlobal('File', SyntheticFile)
    const docId = crypto.randomUUID()
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL() { return 'blob:race-1' }
      static override revokeObjectURL() {}
    })
    vi.stubGlobal('XMLHttpRequest', class {
      upload = {}
      status = 200
      response = { documentId: docId, version: 1 }
      responseType = ''
      onload?: () => void
      onloadend?: () => void
      open() {}
      abort() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => {
          this.onload?.()
          this.onloadend?.()
        })
      }
    })

    let resolveLate!: (res: Response) => void
    const withdrawnCalls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/recognize')) {
        return new Promise<Response>((resolve) => { resolveLate = resolve })
      }
      if (url.endsWith('/withdraw')) {
        withdrawnCalls.push(url)
        return Response.json({ documentId: docId, version: 2 })
      }
      return Response.json({ verified: false, fileBytes: 1024 * 1024, documents: [] })
    })

    const screen = render(<AttachmentsHarness />)
    fireEvent.click(screen.getByText('打开上传'))
    await act(async () => chooseFiles(screen.getByLabelText('文件') as HTMLInputElement, [
      new File(['%PDF-1.4-race'], 'late.pdf', { type: 'application/pdf' }),
    ]))
    await vi.waitFor(() => expect(within(screen.getByTestId('thread')).getByText('正在识别资料…')).toBeTruthy())

    // 打开查看器并删除（触发 /withdraw）
    fireEvent.click(within(screen.getByTestId('thread')).getByRole('button', { name: '查看原件' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '删除' }))
    })
    expect(withdrawnCalls).toHaveLength(1)

    // 释放迟到的识别结果：绝不能重新渲染
    await act(async () => {
      resolveLate(Response.json({
        documentId: docId,
        version: 1,
        status: 'recognized',
        recognition: { name: '迟到的秘密报告', source: '外院X', date: '2026-12-08', category: 'report', reportKind: 'lab', relevant: true },
      }))
    })
    expect(screen.queryByText(/迟到的秘密报告/)).toBeNull()
    expect(screen.getByTestId('count').textContent).toBe('0')
  })

  it('报告卡支持筛选重点项、展开明细、纠错、确认、重识别、查看原图及 PDF 链接', () => {
    const recognition: DocumentRecognition = {
      name: '血脂四项',
      source: '市中心医院',
      date: '2026-12-10',
      category: 'report',
      reportKind: 'lab',
      summary: 'LDL-C 与甘油三酯偏高',
      reportItems: [
        { name: 'LDL-C', value: '4.3', unit: 'mmol/L', reference: '<3.4', flag: 'H', status: 'high' },
        { name: '总胆固醇', value: '6.1', unit: 'mmol/L', reference: '<5.2', flag: '↑', status: 'high' },
        { name: '甘油三酯', value: '2.5', unit: 'mmol/L', reference: '<1.7', flag: 'H', status: 'high' },
        { name: 'HDL-C', value: '1.1', unit: 'mmol/L', reference: '>1.0', flag: '↓', status: 'low' },
        { name: '尿酸', value: '320', unit: 'umol/L', reference: '150-420', flag: '正常', status: 'within' },
      ],
      duplicateOf: '12345678-1234-4234-8234-123456789012',
    }
    const onPreview = vi.fn()
    const onReRecognize = vi.fn()
    const onConfirm = vi.fn()
    const onCorrect = vi.fn()

    const screen = render(
      <ReportMaterialCard
        recognition={recognition}
        fileName="lipid.pdf"
        pages={2}
        isPdf={true}
        pdfUrl="blob:lipid-pdf"
        onPreview={onPreview}
        onReRecognize={onReRecognize}
        onConfirm={onConfirm}
        onCorrect={onCorrect}
      />,
    )

    expect(screen.getByText(/内容重复/)).toBeTruthy()
    expect(screen.getByText(/4.3 mmol\/L/)).toBeTruthy()
    expect(screen.queryByText('HDL-C')).toBeNull()
    expect(screen.queryByText('尿酸')).toBeNull()

    // 展开重点项剩余 1 项
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 项' }))
    expect(screen.getByText('HDL-C')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '收起明细' }))
    expect(screen.queryByText('HDL-C')).toBeNull()

    // 切换全部查看正常项
    fireEvent.click(screen.getByRole('button', { name: '全部 5' }))
    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 项' }))
    expect(screen.getByText('尿酸')).toBeTruthy()

    // 纠错、确认、重识别、查看原件与 PDF 下载链接
    fireEvent.click(screen.getByRole('button', { name: '纠错' }))
    fireEvent.change(screen.getByLabelText('纠错说明'), { target: { value: 'HDL-C 单位核对无误' } })
    fireEvent.click(screen.getByRole('button', { name: '保存纠错' }))
    expect(onCorrect).toHaveBeenCalledWith({ source: '市中心医院', date: '2026-12-10', note: 'HDL-C 单位核对无误' })

    fireEvent.click(screen.getByRole('button', { name: '确认摘录' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '重识别' }))
    expect(onReRecognize).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '查看原件' }))
    expect(onPreview).toHaveBeenCalledTimes(1)

    const link = screen.getByRole('link', { name: '下载 PDF 原件' })
    expect(link.getAttribute('href')).toBe('blob:lipid-pdf')
    expect(link.getAttribute('download')).toBe('lipid.pdf')
  })

  it('药盒卡仅展示包装信息并单独核实是否服用、频率与剂量', () => {
    const onVerifyMedication = vi.fn()
    const screen = render(
      <MedicationBoxMaterialCard
        recognition={{
          name: '降压药盒',
          source: '包装识别',
          date: '2026-12-15',
          category: 'medication-box',
          medications: [{ name: '络活喜', genericName: '苯磺酸氨氯地平片', specification: '5mg*7片', manufacturer: '合成药业' }],
        }}
        fileName="box.jpg"
        pages={1}
        isPdf={false}
        onPreview={() => {}}
        onReRecognize={() => {}}
        onVerifyMedication={onVerifyMedication}
      />,
    )

    expect(screen.getByText(/不代表当前正在服用/)).toBeTruthy()
    expect(screen.getByText('5mg*7片')).toBeTruthy()
    // 默认不确定，不展示频率与剂量输入
    expect(screen.queryByLabelText('服用频率')).toBeNull()

    // 选择目前在用后出现频率与剂量输入
    fireEvent.click(screen.getByRole('button', { name: '目前在用' }))
    fireEvent.change(screen.getByLabelText('服用频率'), { target: { value: '每日一次' } })
    fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '5 mg' } })
    fireEvent.click(screen.getByRole('button', { name: '确认用药核实' }))
    expect(onVerifyMedication).toHaveBeenCalledWith({ usage: 'active', frequency: '每日一次', dose: '5 mg' })

    // 切换已停用后隐藏频率与剂量输入
    fireEvent.click(screen.getByRole('button', { name: '已停用或未在用' }))
    expect(screen.queryByLabelText('服用频率')).toBeNull()
  })

  it('无关资料支持删除且处方、其他、无法识别分类提示清晰', () => {
    const onDelete = vi.fn()
    const screen = render(
      <div>
        <GeneralMaterialCard
          recognition={{ name: '风景图', source: '分类', date: '2026-12-01', category: 'irrelevant', relevant: false }}
          fileName="tree.jpg"
          pages={1}
          isPdf={false}
          onPreview={() => {}}
          onReRecognize={() => {}}
          onDelete={onDelete}
        />
        <GeneralMaterialCard
          recognition={{ name: '外院处方', source: '某医院', date: '2026-12-01', category: 'prescription', relevant: true }}
          fileName="rx.pdf"
          pages={1}
          isPdf={true}
          pdfUrl="blob:rx-pdf"
          onPreview={() => {}}
          onReRecognize={() => {}}
        />
      </div>,
    )

    expect(screen.getByText(/似乎与本次就诊无关/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/处方记录不代表当前正在服用/)).toBeTruthy()
    expect(screen.getByRole('link', { name: '下载 PDF 原件' }).getAttribute('href')).toBe('blob:rx-pdf')
  })

  it('刷新后自动回填已上传资料卡，确认药盒用法发回对话，且末轮降级时抽屉仍保留已整理事实', async () => {
    const docId = '11111111-1111-4111-8111-111111111111'
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const pageId = '33333333-3333-4333-8333-333333333333'
    sessionStorage.setItem(`patient-previsit-docs:${pageId}`, '1')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/patient-channel/documents') {
        return Response.json({
          verified: false,
          canVerify: false,
          fileBytes: 5_000_000,
          documents: [{
            documentId: docId,
            version: 1,
            uploadedAt: '2026-12-24T08:00:00.000Z',
            status: 'pending',
            supplements: null,
            recognition: {
              name: '降压药盒',
              source: '患者上传药盒',
              date: '2026-12-24',
              category: 'medication-box',
              medications: [{ name: '苯磺酸氨氯地平片', specification: '5mg' }],
            },
          }],
        })
      }
      return new Response('not found', { status: 404 })
    }))

    const sent: Array<Record<string, unknown>> = []
    const view = taskSchema.parse({
      opened: true,
      organized: false,
      opening: { reply: '您好', guides: [], card: null },
      messages: [{ sessionId, turn: 1, text: '头晕两天', at: '2026-12-24T08:01:00.000Z' }],
      turns: [{
        mode: 'raw',
        reply: '您的情况已先原样记下，还有什么想补充给医生的吗？',
        gap: null,
        guides: [],
        intents: [],
        questions: [],
        needsOnsite: false,
        closure: null,
        changes: [],
      }],
      visitFacts: {
        version: 1,
        facts: [{
          factId: '22222222-2222-4222-8222-222222222222',
          concept: 'symptom.dizziness',
          conceptName: '头晕',
          subject: 'self',
          status: 'present',
          q: {},
          time: '两天',
          version: 1,
          revisions: [],
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '头晕两天' }],
        }],
        clues: [],
      },
      revision: 1,
    })

    const { Previsit } = await import('../src/previsit.tsx')
    const screen = render(
      <Previsit
        view={view}
        page={pageId}
        send={async (payload) => {
          sent.push(payload as Record<string, unknown>)
          return true
        }}
      />,
    )

    // 1) 首屏回填已上传药盒卡、聊天流内含交给医生参考的助手说明，且底部摘要栏保留“1 份资料”与“已整理 1 项”
    await waitFor(() => expect(screen.getByText(/药盒包装信息 · 降压药盒/)).toBeTruthy())
    expect(screen.getByText(/会交给接诊医生参考/)).toBeTruthy()
    expect(screen.getByText(/已整理/)).toBeTruthy()
    expect(screen.getByText(/份资料/)).toBeTruthy()

    // 2) 核实药盒用法直接通过对话发送给预问诊
    fireEvent.click(screen.getByRole('button', { name: '目前在用' }))
    fireEvent.change(screen.getByLabelText('服用频率'), { target: { value: '每日一次' } })
    fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '1 片' } })
    fireEvent.click(screen.getByRole('button', { name: '确认用药核实' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      action: 'message',
      text: '核实上传的药盒（苯磺酸氨氯地平片）：我目前正在服用，频率：每日一次，每次剂量：1 片。',
    })

    // 3) 点开“查看”抽屉，即使 organized=false，有已整理事实时仍显示“整理的情况”与已整理内容
    fireEvent.click(screen.getByRole('button', { name: /已整理/ }))
    const dialog = screen.container.querySelector('dialog')!
    expect(within(dialog).getByText('整理的情况')).toBeTruthy()
    expect(within(dialog).getByText('主要情况')).toBeTruthy()
    expect(within(dialog).getByText(/头晕/)).toBeTruthy()
  })

  it('首诊未核验正式患者刷新页面后仍可通过 ownDocuments 回填本人已上传的资料卡', async () => {
    const pageId = '66666666-6666-4666-8666-666666666666'
    const docId = '77777777-7777-4777-8777-777777777777'
    sessionStorage.setItem(`patient-previsit-docs:${pageId}`, '1')

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/patient-channel/documents')) {
        return Response.json({
          verified: false,
          fileBytes: 5_000_000,
          documents: [],
          ownDocuments: [{
            documentId: docId,
            version: 1,
            uploadedAt: '2026-12-25T08:00:00.000Z',
            status: 'pending',
            supplements: null,
            recognition: {
              name: '血常规检验报告',
              source: '外院检验科',
              date: '2026-12-25',
              category: 'report',
              reportKind: 'lab',
              reportItems: [{ name: '白细胞计数', value: '12.3', unit: '10^9/L', flag: '偏高', status: 'high' }],
            },
          }],
        })
      }
      return new Response('not found', { status: 404 })
    }))

    const view = taskSchema.parse({
      opened: true,
      organized: false,
      opening: { reply: '您好', guides: [], card: null },
      messages: [],
      turns: [],
      visitFacts: { version: 0, facts: [], clues: [] },
      revision: 0,
    })

    const { Previsit } = await import('../src/previsit.tsx')
    const screen = render(<Previsit view={view} page={pageId} send={async () => true} />)
    await waitFor(() => expect(screen.getAllByText(/血常规检验报告/).length).toBeGreaterThan(0))
    expect(screen.getByText('白细胞计数')).toBeTruthy()
  })
})
