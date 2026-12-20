import type { PrevisitAssistInput, PrevisitAssistResponse, PrevisitIntakeView } from '@clinmesh/contracts/patient-channel'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrevisitContent } from '../src/previsit-content.tsx'
import { downsampleToPcm16 } from '../src/previsit-voice.ts'

const INITIAL_CARDIO_VIEW: PrevisitIntakeView = {
  context: {
    departmentId: 'department-cardiology',
    departmentNameZh: '心血管内科',
    departmentNameEn: 'Cardiology',
    visitKind: 'initial',
    ageBand: 'adult',
    sex: 'male',
  },
  queue: {
    stage: 'awaiting-doctor',
    queueNumber: '006 号',
    clinicRoomZh: '门诊 3 诊室',
    aheadCount: 2,
    inConsultationCount: 1,
    totalWaitingCount: 3,
    estimatedWaitMinutes: 21,
    priorityElevated: false,
    updatedAt: '2026-08-24T09:00:00+08:00',
  },
  status: 'active',
  revision: 0,
  respondent: 'self',
  content: null,
  summary: '',
  redFlags: [],
  attachments: [],
  submittedAt: null,
}

const REVISIT_CARDIO_VIEW: PrevisitIntakeView = {
  ...INITIAL_CARDIO_VIEW,
  context: {
    ...INITIAL_CARDIO_VIEW.context,
    visitKind: 'revisit',
  },
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PrevisitContent Agent 自主挑组件动态预问诊', () => {
  const report = {
    attachmentId: '01950000-0000-7000-8000-0000000000aa', kind: 'lab-report' as const,
    mimeType: 'image/png' as const, label: '合成报告.png', uploadedAt: '2026-12-16T01:00:00Z',
  }

  it('填写人由医助在聊天中问一次，先输的症状保留待发送，确认后才允许提前提交', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockResolvedValue({
      mode: 'turn', source: 'rules', action: 'ask', assistantMessage: '什么时候开始的？', redFlags: [],
    })
    const { container } = render(<PrevisitContent view={{ ...INITIAL_CARDIO_VIEW, respondent: null }}
      busy={false} error="" onSubmit={onSubmit} onAssist={onAssist} />)
    const header = container.querySelector('header')!
    expect(header.textContent).not.toMatch(/本人|家属/)
    const progress = screen.getByRole('progressbar', { name: '问诊进度' })
    expect(progress.closest('header')).toBe(header)
    expect(progress.querySelector('.cm-progress-rail-fill')?.getAttribute('data-progress')).toBe('0')
    expect(progress.textContent).toBe('')
    expect(progress.getAttribute('aria-valuetext')).toBe('确认填写人')
    expect(screen.getByText(/是患者本人填写，还是家属代填/)).toBeTruthy()
    expect(screen.queryByRole('group', { name: '常见主诉快捷选项' })).toBeNull()
    const fileInput = screen.getByLabelText(/选择要上传的外院报告/) as HTMLInputElement
    expect(fileInput.disabled).toBe(true)
    const early = screen.getByRole('button', { name: /先提交/ })
    fireEvent.click(early)
    expect(onSubmit).not.toHaveBeenCalled()
    const composer = screen.getByRole('textbox') as HTMLInputElement
    fireEvent.change(composer, { target: { value: '左耳发闷' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(screen.getByRole('alert').textContent).toContain('填写人')
    fireEvent.click(screen.getByRole('button', { name: '本人填写' }))
    expect(screen.getByText('您今天最主要哪里不舒服？')).toBeTruthy()
    expect(fileInput.disabled).toBe(false)
    expect(screen.queryByRole('button', { name: '家属代填' })).toBeNull()
    expect(composer.value).toBe('左耳发闷')
    expect(onAssist).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText('什么时候开始的？')
    expect(onAssist.mock.calls[0]?.[0]).toMatchObject({
      respondent: 'self', turnNumber: 1, freeNote: '左耳发闷', transcript: [{ role: 'user', text: '左耳发闷' }],
    })
    expect(progress.getAttribute('aria-valuenow')).toBe('40')
    fireEvent.click(early)
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      respondent: 'self', content: { submittedEarly: true, freeNote: '左耳发闷' },
    })
  })

  it('复诊可直接回复家属，填写人不写入病情', () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(<PrevisitContent view={{ ...REVISIT_CARDIO_VIEW, respondent: null }}
      busy={false} error="" onSubmit={onSubmit} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '我是家属。' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(screen.getByRole('group', { name: '复诊近期情况' })).toBeTruthy()
    expect(screen.getByText('家属代填').closest('.cm-user-bubble')).toBeTruthy()
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: /先提交/ }))
    expect(onSubmit.mock.calls[0]?.[0].respondent).toBe('family')
    expect(onSubmit.mock.calls[0]?.[0].content.freeNote).toBeUndefined()
  })

  it('恢复会话时旧附件仍可预览，不随下一条文字再次外发', async () => {
    const recognize = vi.fn()
    const onAssist = vi.fn()
    render(<PrevisitContent view={{ ...INITIAL_CARDIO_VIEW, revision: 1, attachments: [report] }}
      busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist}
      onLoadAttachmentPreview={async () => ({ url: 'blob:synthetic', visionAllowed: true })}
      onRecognizeAttachment={recognize} />)
    expect(screen.getByText(report.label).closest('.cm-user-bubble')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), { target: { value: '补充一点' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(onAssist).toHaveBeenCalledOnce())
    expect(recognize).not.toHaveBeenCalled()
  })

  it('报告和药盒共用上传类型，发送后逐张识别并合并问诊', async () => {
    const recognize = vi.fn()
      .mockResolvedValueOnce({ status: 'recognized', text: '报告摘录：血糖 5.4',
        report: { kind: 'lab', items: [{ name: '血糖', value: '5.4', status: 'unknown' }] } })
      .mockResolvedValueOnce({ status: 'recognized', text: '药盒摘录：合成片 10 mg' })
    const onAssist = vi.fn()
    const props = { busy: false, error: '', onSubmit: vi.fn(), onAssist, onRecognizeAttachment: recognize }
    const { rerender } = render(<PrevisitContent {...props} view={INITIAL_CARDIO_VIEW} />)
    const attachments = ['report', 'box'].map(id => ({
      ...report, attachmentId: id, kind: 'report-or-medication' as const, label: id,
    }))
    rerender(<PrevisitContent {...props} view={{ ...INITIAL_CARDIO_VIEW, revision: 2, attachments,
      visionAllowedIds: ['report', 'box'] }} />)
    expect(recognize).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(onAssist).toHaveBeenCalledOnce())
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(onAssist.mock.calls[0]?.[0].imageExcerpts).toEqual(['报告摘录：血糖 5.4', '药盒摘录：合成片 10 mg'])
    expect(screen.queryByText(/AI 摘录待核对/)).toBeNull()
    expect(screen.getByRole('region', { name: '检验报告摘录' }).closest('details')).toBeNull()
    const card = screen.getByRole('region', { name: '药盒摘要' })
    expect(card.closest('details')).toBeNull()
    expect(card.textContent).toContain('合成片 10 mg')
    fireEvent.click(card.querySelector('footer button')!)
    expect(screen.getByRole('dialog', { name: /box/ })).toBeTruthy()
  })

  it('报告摘录先看小结和重点项，可切换全部、展开明细和核对原图', async () => {
    const onAssist = vi.fn().mockResolvedValue({
      source: 'llm', mode: 'turn', action: 'ask', keepCurrentWidgets: true, assistantMessage: '收到，会整理给医生查看。',
    })
    const props = {
      busy: false, error: '', onSubmit: vi.fn(), onAssist,
      onLoadAttachmentPreview: async () => ({ url: 'blob:synthetic', visionAllowed: true }),
      onRecognizeAttachment: vi.fn().mockResolvedValue({
        status: 'recognized', text: '报告摘录：血红蛋白 109 g/L',
        report: {
          kind: 'lab', summary: '整理出 4 项，血红蛋白偏低。',
          items: [
            { name: '白细胞', value: '6.2', status: 'within', reference: '4-10' },
            { name: '血红蛋白', value: '109 g/L', status: 'low', explanation: '低于报告参考下限 115。', reference: '115-150' },
            { name: '血糖', value: '5.1 mmol/L', status: 'unknown' },
            { name: '总胆固醇', value: '4.7 mmol/L', status: 'unknown' },
          ],
        },
      }),
    }
    const { rerender } = render(<PrevisitContent {...props} view={INITIAL_CARDIO_VIEW} />)
    rerender(<PrevisitContent {...props} view={{ ...INITIAL_CARDIO_VIEW, revision: 1, attachments: [report] }} />)
    await screen.findByText(/发送后将由 AI 识别/)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(await screen.findByRole('region', { name: '检验报告摘录' })).toBeTruthy()
    expect(screen.getByText('整理出 4 项，血红蛋白偏低。')).toBeTruthy()
    expect(screen.getByText('↓ 偏低')).toBeTruthy()
    expect(screen.getByText('低于报告参考下限 115。')).toBeTruthy()
    expect(screen.queryByText('白细胞')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '全部 4' }))
    expect(screen.getByText('白细胞')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 项' }))
    expect(screen.getByText('总胆固醇')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重点项 1' }))
    expect(screen.queryByText('总胆固醇')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重新识别' }))
    await waitFor(() => expect(props.onRecognizeAttachment).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('region', { name: '检验报告摘录' }).closest('details')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '核对原图' }))
    expect(screen.getByRole('dialog', { name: /合成报告/ })).toBeTruthy()
    expect(onAssist).toHaveBeenCalledOnce()
    expect(onAssist.mock.calls[0]?.[0].imageExcerpts).toHaveLength(1)
    expect(onAssist.mock.calls[0]?.[0].transcript).toEqual([])
    expect(await screen.findByText('收到，会整理给医生查看。')).toBeTruthy()
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('预览只查看，图片可单独发送一次，识别摘录出现在对话中', async () => {
    const recognize = vi.fn().mockResolvedValue({ status: 'recognized', text: '报告摘录：左耳听阈 45 dB HL' })
    const onAssist = vi.fn().mockResolvedValue({
      source: 'llm', mode: 'turn', action: 'ask', keepCurrentWidgets: true, assistantMessage: '收到，会整理给医生查看。',
    })
    const { rerender } = render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} />)
    rerender(<PrevisitContent view={{ ...INITIAL_CARDIO_VIEW, revision: 1, attachments: [report] }}
      busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist}
      onLoadAttachmentPreview={async () => ({ url: 'blob:synthetic', visionAllowed: true })}
      onRecognizeAttachment={recognize} />)
    await screen.findByText(/发送后将由 AI 识别/)
    fireEvent.click(screen.getByText(report.label))
    expect(screen.queryByRole('button', { name: /识别/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))
    expect(recognize).not.toHaveBeenCalled()
    const send = screen.getByRole('button', { name: '发送' })
    fireEvent.click(send)
    expect(await screen.findByText(/左耳听阈 45 dB HL/)).toBeTruthy()
    expect(recognize).toHaveBeenCalledWith({ attachmentId: report.attachmentId, expectedRevision: 1 }, expect.any(AbortSignal))
    expect(screen.getByText(report.label).closest('.cm-user-bubble')).toBeTruthy()
    expect(onAssist).toHaveBeenCalledOnce()
    expect(onAssist.mock.calls[0]?.[0].imageExcerpts).toHaveLength(1)
    expect(onAssist.mock.calls[0]?.[0].transcript).toEqual([])
    expect(await screen.findByText('收到，会整理给医生查看。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), { target: { value: '左耳听不清' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(onAssist).toHaveBeenCalledTimes(2))
    expect(recognize).toHaveBeenCalledOnce()
  })

  it.each(['', '左耳发闷'])('长报告传递末项，保留原问题时只收录图文中的新自述 %s', async capturedNote => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockResolvedValue({
      mode: 'turn', source: 'llm', action: 'ask', keepCurrentWidgets: true,
      assistantMessage: '收到，会整理给接诊医生查看。', factPatch: { capturedNote },
    })
    const props = {
      busy: false, error: '', onSubmit, onAssist,
      onRecognizeAttachment: vi.fn().mockResolvedValue({
        status: 'recognized', text: '报告摘录：共 24 项，详见报告卡片。',
        report: { kind: 'exam', summary: '共 24 项', items: [
          ...Array.from({ length: 23 }, (_, i) => ({ name: '合成项目' + i, value: '123.45', status: 'unknown' })),
          { name: '左耳听阈', value: '45 dB HL', flag: 'H', status: 'high' },
        ] },
      }),
    }
    const { rerender } = render(<PrevisitContent {...props} view={INITIAL_CARDIO_VIEW} />)
    rerender(<PrevisitContent {...props} view={{ ...INITIAL_CARDIO_VIEW, revision: 1, attachments: [report], visionAllowedIds: [report.attachmentId] }} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: capturedNote + '这是什么意思？' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText('收到，会整理给接诊医生查看。')
    expect(onAssist.mock.calls[0]?.[0].imageExcerpts[0]).toContain('左耳听阈 45 dB HL H')
    fireEvent.click(screen.getByRole('button', { name: /先提交/ }))
    expect(onSubmit.mock.calls[0]?.[0].content.freeNote ?? '').toBe(capturedNote)
  })

  it('文字和图片同时发送，服务已开启时识别，未核对的摘录不会写入患者自述', async () => {
    const recognize = vi.fn().mockResolvedValue({ status: 'recognized', text: '报告摘录：白细胞 6.2' })
    const onAssist = vi.fn().mockResolvedValue({ source: 'rules', mode: 'turn', action: 'ask', assistantMessage: '还有其他不适吗？' })
    const another = { ...report, attachmentId: '01950000-0000-7000-8000-0000000000ab', label: '其他报告.png' }
    const { rerender } = render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} />)
    rerender(<PrevisitContent view={{ ...INITIAL_CARDIO_VIEW, revision: 2, attachments: [report, another] }}
      busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist}
      onLoadAttachmentPreview={async id => ({ url: 'blob:synthetic', visionAllowed: id === report.attachmentId })}
      onRecognizeAttachment={recognize} />)
    await screen.findByText(/发送后将由 AI 识别/)
    const input = screen.getByLabelText('向医助补充病情或提问')
    fireEvent.change(input, { target: { value: '这是我的报告' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(recognize).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText(/还有其他不适吗/)
    expect(screen.getByText(/白细胞 6.2/)).toBeTruthy()
    expect(screen.getByText(/未开启图片识别/)).toBeTruthy()
    expect(recognize).toHaveBeenCalledOnce()
    expect(onAssist.mock.calls[0]?.[0].freeNote).toBe('这是我的报告')
    expect(onAssist.mock.calls[0]?.[0].imageExcerpts).toEqual(['报告摘录：白细胞 6.2'])
    expect(JSON.stringify(onAssist.mock.calls[0]?.[0].transcript)).not.toMatch(/\.png|白细胞/)
  })

  it.each([
    [undefined, /未能可靠识别/],
    ['no-readable-items', /未能核对报告中的项目和结果/],
    ['no-model', /暂未连接可用的视觉模型/],
    ['model-not-found', /模型服务商找不到所选模型/],
    ['length', /模型回复被截断/],
    ['provider', /识别服务暂时不可用/],
  ] as const)('识别失败时明确提示（%s），附件留在对话中', async (reason, expected) => {
    const recognize = vi.fn().mockResolvedValue({ status: 'unavailable', reason })
    const { rerender } = render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} />)
    rerender(<PrevisitContent view={{ ...INITIAL_CARDIO_VIEW, revision: 1, attachments: [report] }}
      busy={false} error="" onSubmit={vi.fn()}
      onLoadAttachmentPreview={async () => ({ url: 'blob:synthetic', visionAllowed: true })}
      onRecognizeAttachment={recognize} />)
    await screen.findByText(/发送后将由 AI 识别/)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(await screen.findByText(expected)).toBeTruthy()
    expect(screen.getByText(report.label).closest('.cm-user-bubble')).toBeTruthy()
    expect(recognize).toHaveBeenCalledOnce()
  })

  it('模型逐轮复述耳鸣病史时只提交患者原话、各张卡的选择和显式否认', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: PrevisitAssistInput) => {
      if (input.mode !== 'turn') throw new Error('Expected turn')
      const turn = input.turnNumber
      const question = turn === 1 ? '哪只耳朵不舒服' : '耳鸣声音像什么'
      const answer = turn === 1 ? '右耳' : '蝉鸣吱吱声'
      return {
        mode: 'turn', source: 'llm', action: turn === 4 ? 'complete' : 'ask', assistantMessage: '请核对',
        widgets: turn === 4 ? [] : [{
          kind: 'choice_cards', id: 'q' + turn, title: question, multi: false,
          options: [{ id: 'answer' + turn, title: answer }, { id: 'other', title: '说不清' }],
          ...(turn === 3 ? { denyLabel: '以上都没有', deniedSummary: '无噪声暴露或外伤' } : {}),
        }],
        factPatch: {
          capturedNote: ['患者耳鸣', '患者右耳耳鸣', '右耳耳鸣伴蝉鸣吱吱声', '右耳耳鸣伴蝉鸣吱吱声，无外伤'][turn - 1],
          positiveFindings: ['耳鸣', '右耳', '右耳耳鸣', '蝉鸣吱吱声'],
          deniedFindings: ['起病时间不确定', '否认噪声、气压变化、外伤'],
        },
      }
    })
    render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={onSubmit} onAssist={onAssist} />)
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), { target: { value: '最近耳鸣' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    for (const name of ['右耳', '蝉鸣吱吱声', '以上都没有']) {
      fireEvent.click(await screen.findByRole('button', { name }))
    }
    const submit = await screen.findByRole('button', { name: '确认提交给医生' })
    expect(screen.queryByText('核对肯定项')).toBeNull()
    expect(screen.queryByText(/起病时间不确定/)).toBeNull()
    fireEvent.click(submit)
    const { content } = onSubmit.mock.calls[0]![0]
    expect(content.freeNote).toBe('最近耳鸣')
    expect(content.agentFindings.map((f: { value: string }) => f.value)).toEqual(['右耳', '蝉鸣吱吱声'])
    expect(content.dynamicFollowUpAnswers).toEqual([])
    expect(content.dynamicDeniedSummaries).toEqual(['无噪声暴露或外伤'])
  })

  it('胸痛患者：Agent 按轮次自主下发人体图+时程 → 疼痛滑块+鉴别卡（支持中途插话不丢卡片且无红旗拦截）→ 安全底线 → 提交', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: PrevisitAssistInput): Promise<PrevisitAssistResponse> => {
      if (input.mode !== 'turn') {
        return { mode: input.mode, source: 'rules', redFlags: [] }
      }
      if (input.latestUserMessage.includes('什么是压榨感')) {
        return {
          mode: 'turn',
          source: 'llm',
          action: 'ask',
          assistantMessage: '「压榨感」指胸口像压着大石头一样的发紧感，已帮您记下昨晚出冷汗。',
          keepCurrentWidgets: true,
          widgets: [],
          factPatch: { capturedNote: '昨晚爬楼出冷汗', positiveFindings: [], deniedFindings: [] },
          redFlags: [],
        }
      }
      if (input.turnNumber === 1) {
        return {
          mode: 'turn',
          source: 'llm',
          action: 'ask',
          clinicalFocus: '胸痛部位与时程定位',
          assistantMessage: '明白，先在图上点一下患者最不舒服的部位和持续时长：',
          widgets: [
            { kind: 'body_atlas', id: 'w_atlas', title: '点选胸口及放射部位', defaultView: 'front' },
            { kind: 'timeline_pills', id: 'w_time', title: '持续多久？', durationOptions: ['刚出现', '2 ~ 3 天', '1 周以上'], timingOptions: ['活动/走路后加重'] },
          ],
          redFlags: [],
        }
      }
      if (input.turnNumber === 2) {
        return {
          mode: 'turn',
          source: 'llm',
          action: 'ask',
          clinicalFocus: '胸痛程度与急危鉴别',
          assistantMessage: '记下了部位。再拉动滑块并核对下面伴随信号：',
          widgets: [
            {
              kind: 'scale_slider',
              id: 'w_pain',
              title: '胸痛程度',
              scaleType: 'pain',
              min: 0,
              max: 10,
              step: 1,
              unit: '分',
              defaultValue: 5,
              ticks: [{ value: 0, label: '0 无痛' }, { value: 10, label: '10 剧痛' }],
            },
            {
              kind: 'choice_cards',
              id: 'w_diff',
              title: '伴随症状排查',
              multi: true,
              layout: 'cards',
              options: [
                { id: 'ai_orthopnea', title: '平躺时胸闷加重', desc: '心功能线索' },
                { id: 'ai_sweat', title: '伴大汗淋漓、恶心或明显不适', desc: '伴随线索' },
              ],
              denyLabel: '以上都没有（明确否认）',
              deniedSummary: '大汗淋漓与平躺加重',
            },
          ],
          redFlags: [],
        }
      }
      if (input.turnNumber === 3) {
        return {
          mode: 'turn',
          source: 'llm',
          action: 'ask',
          clinicalFocus: '用药安全底线核对',
          assistantMessage: '最后核对一下过敏史和既往慢病：',
          widgets: [{ kind: 'safety_confirm', id: 'w_safe', title: '用药安全核对' }],
          redFlags: [],
        }
      }
      return {
        mode: 'turn',
        source: 'llm',
        action: 'complete',
        clinicalFocus: '诊前摘要已就绪',
        assistantMessage: '关键信息已整理好，点击下方提交给接诊医生即可。',
        widgets: [],
        redFlags: [],
      }
    })

    render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={onSubmit}
        view={{ ...INITIAL_CARDIO_VIEW, respondent: null }}
      />,
    )

    // 精简顶栏不含红圈噪音项，且独立排队卡片清晰展示候诊号、前方人数与预计时长并支持收起/展开
    expect(screen.getByText('中山医院诊前助手')).toBeTruthy()
    expect(screen.getByText('耳科')).toBeTruthy()
    expect(screen.getByText(/你好，我是中山医院诊前助手。/)).toBeTruthy()
    const queueCard = screen.getByLabelText('实时候诊排队卡片')
    expect(queueCard.textContent).toContain('006 号')
    expect(queueCard.textContent).toContain('2 人')
    expect(queueCard.textContent).toContain('约 21 分钟')
    fireEvent.click(screen.getByRole('button', { name: '收起排队卡片' }))
    expect(screen.getByRole('button', { name: '展开排队卡片' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开排队卡片' }))
    expect(screen.queryByText('零档案回显')).toBeNull()
    expect(screen.queryByText(/约还需/)).toBeNull()

    // 填写人不占用病情追问轮次。
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    fireEvent.click(screen.getByRole('button', { name: '胸痛 / 胸闷 / 心慌' }))
    expect(onAssist.mock.calls[0]?.[0]).toMatchObject({ respondent: 'family', turnNumber: 1 })

    // 第 1 轮：Agent 下发 body_atlas（含对称左右手与融合腹部九分法）+ timeline_pills
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '右臂 / 右手' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '胸骨后' }))
    fireEvent.click(screen.getByRole('button', { name: '右臂 / 右手' }))
    fireEvent.click(screen.getByRole('button', { name: '上腹部' }))
    fireEvent.click(screen.getByRole('button', { name: /细分腹部九分法/ }))
    fireEvent.click(screen.getByRole('button', { name: '右上腹（肝胆区）' }))
    fireEvent.click(screen.getByRole('button', { name: '2 ~ 3 天' }))
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给医助/ }))

    // 第 2 轮：Agent 下发 scale_slider + choice_cards
    await waitFor(() => {
      expect(screen.getByLabelText('不适严重程度评分（0到10分）')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('不适严重程度评分（0到10分）'), { target: { value: '7' } })
    fireEvent.click(screen.getByRole('button', { name: /平躺时胸闷加重/ }))
    fireEvent.click(screen.getByRole('button', { name: /伴大汗淋漓/ }))
    expect(screen.queryByRole('alert')).toBeNull()

    // 中途底部对话栏插话 -> 解答并记入病情，且当前卡片不丢失
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '什么是压榨感？昨晚出冷汗' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByText(/胸口像压着大石头/)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给医助/ }))

    // 第 3 轮：Agent 下发 safety_confirm
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '无已知药物过敏' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '无已知药物过敏' }))
    fireEvent.click(screen.getByRole('button', { name: '高血压' }))
    fireEvent.click(screen.getByRole('button', { name: '已按时服降压/降脂药' }))
    fireEvent.click(screen.getByRole('button', { name: /确认并生成诊前摘要/ }))

    // 第 4 轮：Agent 收尾 complete -> 点击提交
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认提交给医生' })).toBeTruthy()
    })
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100')
    fireEvent.click(screen.getByRole('button', { name: '确认提交给医生' }))

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const payload = onSubmit.mock.calls[0]?.[0]
    expect(payload.respondent).toBe('family')
    expect(payload.content.selectedBodyParts).toEqual(expect.arrayContaining(['chest_center', 'right_arm', 'ruq']))
    expect(payload.content.severityScore).toBe(7)
    expect(payload.content.allergyStatus).toBe('none-known')
    expect(payload.content.selectedChronic).toEqual(['高血压'])
    expect(payload.content.freeNote).toContain('昨晚爬楼出冷汗')
  })

  it('血压偏高患者直接打字起手：Agent 仅下发血压选项卡，全程绝不弹出人体图和疼痛滑块，且未问过敏绝不脑补', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: PrevisitAssistInput): Promise<PrevisitAssistResponse> => {
      if (input.mode === 'turn' && input.turnNumber === 1) {
        return {
          mode: 'turn',
          source: 'llm',
          action: 'ask',
          clinicalFocus: '血压水平与靶器官预警',
          assistantMessage: '收到，血压偏高不需要做疼痛部位图。选一下最近最高收缩压：',
          widgets: [
            {
              kind: 'choice_cards',
              id: 'bp_range',
              title: '近期最高收缩压大概在？',
              multi: false,
              layout: 'capsules',
              options: [
                { id: 'bp_140', title: '140～159 mmHg' },
                { id: 'bp_160', title: '160～179 mmHg' },
              ],
            },
          ],
          redFlags: [],
        }
      }
      return {
        mode: 'turn',
        source: 'llm',
        action: 'complete',
        assistantMessage: '明白，已整理血压摘要。',
        widgets: [],
        redFlags: [],
      }
    })

    render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={onSubmit}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '体检发现血压 156/98，不痛不晕' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '160～179 mmHg' })).toBeTruthy()
    })
    expect(screen.queryByRole('tab', { name: '全身正面' })).toBeNull()
    expect(screen.queryByLabelText('不适严重程度评分（0到10分）')).toBeNull()
    expect(document.querySelector('.cm-inline-card')).toBeNull()
    expect(screen.queryByRole('button', { name: /选好了，发给医助/ })).toBeNull()

    // 单选小选项框点击直接发送
    fireEvent.click(screen.getByRole('button', { name: '160～179 mmHg' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认提交给医生' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '确认提交给医生' }))

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const payload = onSubmit.mock.calls[0]?.[0]
    expect(payload.content.selectedBodyParts).toEqual([])
    expect(payload.content.severityScore).toBeUndefined()
    expect(payload.content.allergyStatus).toBe('unanswered')
    expect(payload.content.agentFindings).toEqual([{ label: '近期最高收缩压', value: '160～179 mmHg' }])
  })

  it('预问诊打开后工作台恢复语音，按住说话重新检查并采用院内听写', async () => {
    const start = vi.fn()
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException('offline test', 'NotAllowedError'))
    vi.stubGlobal('SpeechRecognition', class { start = start })
    vi.stubGlobal('AudioContext', class { close = vi.fn() })
    const config = vi.fn().mockResolvedValueOnce(Response.json({ available: false }))
      .mockResolvedValueOnce(Response.json({ available: true }))
    vi.stubGlobal('fetch', config)
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} voicePage="test-page" busy={false} error="" onSubmit={vi.fn()} />)
      await waitFor(() => expect(config).toHaveBeenCalledOnce())
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce())
      expect(start).not.toHaveBeenCalled()
      expect(config).toHaveBeenCalledTimes(2)
    } finally {
      Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('检查语音服务时取消，不在检查完成后启动麦克风', async () => {
    const start = vi.fn()
    vi.stubGlobal('SpeechRecognition', class { start = start })
    const getUserMedia = vi.fn()
    vi.stubGlobal('AudioContext', class {})
    let resolve!: (response: Response) => void
    const pending = new Promise<Response>(done => { resolve = done })
    const config = vi.fn().mockResolvedValueOnce(Response.json({ available: false })).mockReturnValue(pending)
    vi.stubGlobal('fetch', config)
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} voicePage="test-page" busy={false} error="" onSubmit={vi.fn()} />)
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      fireEvent.click(screen.getByRole('button', { name: '切换回文字输入' }))
      await act(async () => { resolve(Response.json({ available: true })) })
      expect(getUserMedia).not.toHaveBeenCalled()
      expect(start).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('院内语音结果只追加在输入框中，不自动发送或交卷，停止后释放麦克风', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const stop = vi.fn()
    const postMessage = vi.fn()
    const send = vi.fn()
    const audioPort = { onmessage: undefined, postMessage }
    let ws: WebSocket | undefined
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      readyState = 1
      send = send
      close = vi.fn()
      constructor() { ws = this as unknown as WebSocket }
    })
    vi.stubGlobal('AudioContext', class {
      sampleRate = 16000
      audioWorklet = { addModule: vi.fn() }
      resume = vi.fn()
      close = vi.fn()
      createMediaStreamSource = () => ({ connect: vi.fn() })
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = audioPort
      connect = vi.fn()
      disconnect = vi.fn()
    })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ available: true })))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) },
    })
    const onAssist = vi.fn()
    const onSubmit = vi.fn()
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={onSubmit} onAssist={onAssist} voicePage="test-page" />)
      const field = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
      fireEvent.change(field, { target: { value: '昨天开始' } })

      // 点击麦克风切到「按住说话」语音条并可切回键盘（保留草稿）
      fireEvent.click(await screen.findByRole('button', { name: '语音输入' }))
      expect(screen.queryByLabelText('向医助补充病情或提问')).toBeNull()
      const holdBar = screen.getByRole('button', { name: '按住说话' })
      expect(holdBar.textContent).toBe('按住说话')

      fireEvent.click(screen.getByRole('button', { name: '切换回文字输入' }))
      expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('昨天开始')

      fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await waitFor(() => expect(ws?.onopen).toBeTypeOf('function'))
      ws!.onopen!(new Event('open'))
      ws!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }) }))
      await waitFor(() => expect(audioPort.onmessage).toBeTypeOf('function'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(650)
      })
      fireEvent.pointerUp(screen.getByRole('button', { name: '松开结束语音输入' }), { pointerId: 1, button: 0, clientY: 200 })
      expect(stop).toHaveBeenCalled()
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      ws!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'final', text: '左耳嗡嗡响' }) }))
      await waitFor(() => {
        const returnedField = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
        expect(returnedField.value).toBe('昨天开始，左耳嗡嗡响')
      })
      expect(onAssist).not.toHaveBeenCalled()
      expect(onSubmit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('兼容 48 kHz 采样率设备并实时展示 interim 转写字幕，完成后写入输入框', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const stop = vi.fn()
    const postMessage = vi.fn()
    const send = vi.fn()
    const audioPort = { onmessage: undefined as ((e: MessageEvent) => void) | undefined, postMessage }
    let ws: WebSocket | undefined
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      readyState = 1
      send = send
      close = vi.fn()
      constructor() { ws = this as unknown as WebSocket }
    })
    vi.stubGlobal('AudioContext', class {
      sampleRate = 48_000
      destination = {}
      audioWorklet = { addModule: vi.fn() }
      resume = vi.fn()
      close = vi.fn()
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = audioPort
      connect = vi.fn()
      disconnect = vi.fn()
    })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ available: true })))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) },
    })
    const onAssist = vi.fn()
    const onSubmit = vi.fn()
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={onSubmit} onAssist={onAssist} voicePage="test-page" />)
      await screen.findByRole('button', { name: '按住说话' })
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await waitFor(() => expect(ws?.onopen).toBeTypeOf('function'))
      ws!.onopen!(new Event('open'))
      ws!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }) }))
      ws!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'interim', text: '左耳' }) }))
      await waitFor(() => expect(screen.getByText('左耳')).toBeTruthy())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(650)
      })
      fireEvent.pointerUp(screen.getByRole('button', { name: '松开结束语音输入' }), { pointerId: 1, button: 0, clientY: 200 })
      expect(postMessage).toHaveBeenCalledWith('flush')
      expect(stop).toHaveBeenCalled()
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      ws!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'final', text: '左耳嗡嗡响两天' }) }))
      await waitFor(() => {
        const returnedField = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
        expect(returnedField.value).toBe('左耳嗡嗡响两天')
      })
      expect(onAssist).not.toHaveBeenCalled()
      expect(onSubmit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('支持按住说话（松开结束、上滑取消、过短取消）且不自动发送', async () => {
    vi.useFakeTimers()
    const stop = vi.fn()
    const send = vi.fn()
    const sockets: WebSocket[] = []
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      readyState = 1
      send = send
      close = vi.fn()
      constructor() { sockets.push(this as unknown as WebSocket) }
    })
    vi.stubGlobal('AudioContext', class {
      sampleRate = 48_000
      audioWorklet = { addModule: vi.fn() }
      resume = vi.fn()
      close = vi.fn()
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = { onmessage: undefined, postMessage: vi.fn() }
      connect = vi.fn()
      disconnect = vi.fn()
    })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ available: true })))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) },
    })
    const onAssist = vi.fn()
    const onSubmit = vi.fn()
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={onSubmit} onAssist={onAssist} voicePage="test-page" />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      const holdBar = screen.getByRole('button', { name: '按住说话' })

      // 1. 按住 700ms 后松开 -> 提交并切回文字框展示识别文字（不自动发送）
      fireEvent.pointerDown(holdBar, { pointerId: 1, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(sockets).toHaveLength(1)
      act(() => {
        sockets[0]!.onopen!(new Event('open'))
        sockets[0]!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }) }))
      })
      expect(screen.getByRole('button', { name: '松开结束语音输入' })).toBeTruthy()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700)
      })
      fireEvent.pointerUp(screen.getByRole('button', { name: '松开结束语音输入' }), { pointerId: 1, button: 0, clientY: 200 })
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      act(() => {
        sockets[0]!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'final', text: '晚上比较明显' }) }))
      })
      expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('晚上比较明显')

      // 2. 再进语音模式，按住后上滑 >= 48px 松开 -> 取消发送且保留原稿
      fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
      const holdBar2 = screen.getByRole('button', { name: '按住说话' })
      send.mockClear()
      stop.mockClear()
      fireEvent.pointerDown(holdBar2, { pointerId: 2, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(sockets).toHaveLength(2)
      act(() => {
        sockets[1]!.onopen!(new Event('open'))
        sockets[1]!.onmessage!(new MessageEvent('message', { data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }) }))
      })
      fireEvent.pointerMove(holdBar2, { pointerId: 2, clientY: 140 })
      expect(screen.getByRole('button', { name: '松开取消语音输入' })).toBeTruthy()
      fireEvent.pointerUp(screen.getByRole('button', { name: '松开取消语音输入' }), { pointerId: 2, button: 0, clientY: 140 })
      expect(send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'cancel' }))
      expect(stop).toHaveBeenCalled()
      expect(screen.getByText('上滑已取消本次语音输入。')).toBeTruthy()

      // 3. 按住 400ms (< 600ms) 松开 -> 提示时间过短并忽略
      send.mockClear()
      stop.mockClear()
      const holdBar3 = screen.getByRole('button', { name: '按住说话' })
      fireEvent.pointerDown(holdBar3, { pointerId: 3, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(sockets).toHaveLength(3)
      act(() => {
        sockets[2]!.onopen!(new Event('open'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      })
      fireEvent.pointerUp(holdBar3, { pointerId: 3, button: 0, clientY: 200 })
      expect(send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'cancel' }))
      expect(stop).toHaveBeenCalled()
      expect(screen.getByText('说话时间过短，已忽略（请按住至少 0.6 秒）。')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: '切换回文字输入' }))
      expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('晚上比较明显')
      expect(onAssist).not.toHaveBeenCalled()
      expect(onSubmit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('麦克风权限被拒绝时显示明确的权限提示', async () => {
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      readyState = 1
      send = vi.fn()
      close = vi.fn()
    })
    vi.stubGlobal('AudioContext', class {
      sampleRate = 48_000
      audioWorklet = { addModule: vi.fn() }
      resume = vi.fn()
      close = vi.fn()
      createMediaStreamSource = () => ({ connect: vi.fn() })
    })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ available: true })))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError')) },
    })
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} voicePage="test-page" />)
      await screen.findByRole('button', { name: '按住说话' })
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('麦克风权限未开启'))
    } finally {
      Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('downsampleToPcm16 将 48 kHz 单声道采样正确重采样为 16 kHz PCM16 并钳位溢出', () => {
    const input = new Float32Array(480).fill(0.5)
    const downsampled = downsampleToPcm16(input, 48_000, 16_000)
    expect(downsampled.pcm.length).toBe(160)
    expect(downsampled.pcm[0]).toBeGreaterThanOrEqual(16_380)
    expect(downsampled.pcm[0]).toBeLessThanOrEqual(16_384)
    expect(downsampled.rms).toBeCloseTo(1, 5)

    const extreme = downsampleToPcm16(new Float32Array([1.5, -1.5]), 16_000, 16_000)
    expect(Array.from(extreme.pcm)).toEqual([32_767, -32_768])
    expect(extreme.rms).toBe(1)
  })

  it('耳鸣患者：时间卡带起病方式标签时，起病方式记为专项记录而非加重规律', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: PrevisitAssistInput): Promise<PrevisitAssistResponse> => {
      if (input.mode === 'turn' && input.turnNumber === 1) {
        return {
          mode: 'turn',
          source: 'rules',
          action: 'ask',
          assistantMessage: '先确认一下大概多久了、是怎么出现的：',
          widgets: [
            {
              kind: 'timeline_pills',
              id: 'ear_timeline',
              title: '大概持续多久了？',
              durationOptions: ['2 ~ 3 天', '1 周以上'],
              timingLabel: '起病方式',
              timingOptions: ['突然出现（一觉醒来或某一刻）', '慢慢加重'],
            },
          ],
          redFlags: [],
        }
      }
      return { mode: 'turn', source: 'rules', action: 'complete', assistantMessage: '已整理好。', widgets: [], redFlags: [] }
    })

    render(<PrevisitContent busy={false} error="" onAssist={onAssist} onSubmit={onSubmit} view={INITIAL_CARDIO_VIEW} />)

    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), { target: { value: '左耳突然听不清' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '突然出现（一觉醒来或某一刻）' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '2 ~ 3 天' }))
    fireEvent.click(screen.getByRole('button', { name: '突然出现（一觉醒来或某一刻）' }))
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给医助/ }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认提交给医生' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '确认提交给医生' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const payload = onSubmit.mock.calls[0]?.[0]
    expect(payload.content.duration).toBe('2 ~ 3 天')
    expect(payload.content.timing).toBeUndefined()
    expect(payload.content.agentFindings).toEqual([{ label: '起病方式', value: '突然出现（一觉醒来或某一刻）' }])
  })

  it('发烧腹泻患者：Agent 动态下发体温滑块与大便色卡，且全程不触发红旗警示横幅', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockResolvedValue({
      mode: 'turn',
      source: 'llm',
      action: 'ask',
      clinicalFocus: '体温与大便性状色卡',
      assistantMessage: '请滑动最高体温，并选出大便颜色：',
      widgets: [
        {
          kind: 'scale_slider',
          id: 'w_temp',
          title: '最高体温是多少？',
          scaleType: 'temperature',
          min: 36,
          max: 41,
          step: 0.5,
          unit: '℃',
          defaultValue: 38,
          ticks: [{ value: 36, label: '36℃' }, { value: 40, label: '40℃' }],
        },
        {
          kind: 'swatch_select',
          id: 'w_stool',
          title: '大便颜色最接近哪种？',
          multi: false,
          options: [
            { id: 'sw_brown', title: '黄褐色稀便', swatch: 'brown' },
            { id: 'sw_black', title: '柏油样黑便', desc: '提示上消化道线索', swatch: 'black' },
          ],
        },
      ],
      redFlags: [],
    } satisfies PrevisitAssistResponse)

    render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={onSubmit}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '拉肚子发烧两天' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /柏油样黑便/ })).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('最高体温是多少？'), { target: { value: '39' } })
    fireEvent.click(screen.getByRole('button', { name: /柏油样黑便/ }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('填报中途提问「慢病有哪些」时给出通俗解释且不把问题文本污染进病情摘要', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn()
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: '请顺手核对一下过敏史和既往慢病：',
        widgets: [{ kind: 'safety_confirm', id: 'w_safe', title: '用药安全核对' }],
        redFlags: [],
      } satisfies PrevisitAssistResponse)
      .mockResolvedValueOnce(undefined)

    render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={onSubmit}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '最近偶发头晕' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '无上述慢病' })).toBeTruthy()
    })

    // 中途在卡片页提问“慢病有哪些” -> 即使离线兜底也返回通俗慢性病释义，不显示“已顺手记入病情摘要”
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '慢病有哪些' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByText(/高血压、糖尿病、高血脂、冠心病/)).toBeTruthy()
    })
    expect(onAssist.mock.calls.at(-1)?.[0].isInterjection).toBe(true)
    expect(screen.queryByText('已顺手记入病情摘要')).toBeNull()
    expect(screen.getByRole('button', { name: '无上述慢病' })).toBeTruthy()
  })

  it('浏览器听写断网时保留原稿和已经转出的片段，不自动发送', async () => {
    const recognition = { start: vi.fn(), stop: vi.fn(), onresult: null, onerror: null } as {
      start: () => void; stop: () => void
      onresult: ((event: unknown) => void) | null
      onerror: ((event: unknown) => void) | null
    }
    vi.stubGlobal('SpeechRecognition', class { constructor() { return recognition } })
    try {
      const onAssist = vi.fn()
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist} />)
      fireEvent.click(screen.getByRole('button', { name: '切换回文字输入' }))
      const field = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
      fireEvent.change(field, { target: { value: '两天前' } })
      fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await waitFor(() => expect(recognition.start).toHaveBeenCalled())
      act(() => {
        recognition.onresult?.({ results: [{ 0: { transcript: '左耳发闷' }, isFinal: false }] })
        recognition.onerror?.({ error: 'network' })
      })
      const returnedField = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
      expect(returnedField.value).toBe('两天前，左耳发闷')
      expect(screen.getByText(/语音连接中断/)).toBeTruthy()
      expect(onAssist).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('选完部位提交后等待下一问期间立即隐藏原卡片；失联后恢复同一卡片供修改重发，成功后直接切换不闪回', async () => {
    let resolveFail!: (value: undefined) => void
    let resolveSuccess!: (value: { mode: 'turn'; source: 'rules'; action: 'ask'; assistantMessage: string; widgets: [] }) => void
    const pendingFail = new Promise<undefined>((resolve) => {
      resolveFail = resolve
    })
    const pendingSuccess = new Promise<{ mode: 'turn'; source: 'rules'; action: 'ask'; assistantMessage: string; widgets: [] }>((resolve) => {
      resolveSuccess = resolve
    })

    const onAssist = vi.fn()
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: '请选部位',
        widgets: [{ kind: 'body_atlas', id: 'part', title: '选择不适位置', defaultView: 'front' }],
      })
      .mockImplementationOnce(() => pendingFail)
      .mockImplementationOnce(() => pendingSuccess)

    render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist} />)
    fireEvent.click(screen.getByRole('button', { name: '胸痛 / 胸闷 / 心慌' }))
    fireEvent.click(await screen.findByRole('button', { name: '胸骨后' }))

    const submit = screen.getByRole('button', { name: /选好了，发给医助/ })
    expect(submit.closest('[hidden]')).toBeNull()

    fireEvent.click(submit)
    await waitFor(() => {
      expect(screen.getByText('医助正在结合你的情况思考下一问')).toBeTruthy()
      expect(submit.closest('[hidden]')).not.toBeNull()
    })

    resolveFail(undefined)
    await screen.findByText(/已回到上一问/)
    expect(submit.isConnected).toBe(true)
    expect(submit.closest('[hidden]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '右臂 / 右手' }))
    fireEvent.click(submit)
    await waitFor(() => {
      expect(submit.closest('[hidden]')).not.toBeNull()
    })

    resolveSuccess({ mode: 'turn', source: 'rules', action: 'ask', assistantMessage: '已收到部位并继续', widgets: [] })
    await screen.findByText('已收到部位并继续')
    expect(screen.queryByRole('button', { name: /选好了，发给医助/ })).toBeNull()
  })

  it('失联后自动回到原部位卡片，修改后重发沿用轮次且不保留失败答案', async () => {
    const onAssist = vi.fn()
      .mockResolvedValueOnce({
        mode: 'turn', source: 'rules', action: 'ask', assistantMessage: '请选部位',
        widgets: [{ kind: 'body_atlas', id: 'part', title: '选择不适位置', defaultView: 'front' }],
      })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ mode: 'turn', source: 'rules', action: 'ask', assistantMessage: '收到了', widgets: [] })
    render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist} />)
    fireEvent.click(screen.getByRole('button', { name: '胸痛 / 胸闷 / 心慌' }))
    fireEvent.click(await screen.findByRole('button', { name: '胸骨后' }))
    const submit = screen.getByRole('button', { name: /选好了，发给医助/ })
    fireEvent.click(submit)
    await screen.findByText(/已回到上一问/)
    expect(submit.isConnected).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '右臂 / 右手' }))
    fireEvent.click(submit)
    await screen.findByText('收到了')
    const first = onAssist.mock.calls[1]![0]
    const retried = onAssist.mock.calls[2]![0]
    expect(retried.turnNumber).toBe(first.turnNumber)
    expect(retried.selectedBodyParts).toHaveLength(2)
    expect(retried.transcript).toHaveLength(first.transcript.length)
    expect(JSON.stringify(retried)).not.toContain('网络开小差')
  })

  it('断网保留可编辑文字，重新发送不重复追加自述', async () => {
    const onAssist = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ mode: 'turn', source: 'rules', action: 'ask', assistantMessage: '收到了', widgets: [] })
    render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist} />)
    const field = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
    fireEvent.change(field, { target: { value: '左耳不适' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText(/已恢复输入/)
    expect(field.value).toBe('左耳不适')
    fireEvent.change(field, { target: { value: '左耳发闷两天' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText('收到了')
    expect(onAssist.mock.calls[1]![0]).toMatchObject({ freeNote: '左耳发闷两天', turnNumber: 1 })
    expect(JSON.stringify(onAssist.mock.calls[1])).not.toContain('左耳不适')
  })

  it('首屏直接提问「气短是什么意思」不提前结束对话、保留快捷症状胶囊，且网络中断时绝不自动跳到最终提交页', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockResolvedValue(undefined)

    render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={onSubmit}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    // 1. 首屏问名词“气短是什么意思” -> 走插话问答，直接解释气短，保留首屏快捷胶囊且不跳最终提交页
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '气短是什么意思' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByText(/气不够用、呼吸比平时费力/)).toBeTruthy()
    })
    expect(onAssist).toHaveBeenLastCalledWith(expect.objectContaining({
      latestUserMessage: '气短是什么意思',
    }), expect.any(Function))
    expect(screen.queryByRole('button', { name: '确认提交给医生' })).toBeNull()
    expect(screen.getByRole('button', { name: '耳鸣 / 听力下降' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '胸痛 / 胸闷 / 心慌' })).toBeTruthy()

    // 2. 轻点症状直发遇网络异常（onAssist 返回 undefined）-> 绝不自动跳到最终摘要提交页
    fireEvent.click(screen.getByRole('button', { name: '耳鸣 / 听力下降' }))

    await waitFor(() => {
      expect(screen.getByText(/刚才网络开小差/)).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: '确认提交给医生' })).toBeNull()
  })

  it('慢病复诊支持随时提前提交，且已提交回执可点修改后重新提交并保留已记录说明', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const { rerender } = render(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={onSubmit}
        view={REVISIT_CARDIO_VIEW}
      />,
    )

    expect(screen.getByText('复诊极速')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '先提交，进诊室当面说' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onSubmit.mock.calls[0]?.[0].content.submittedEarly).toBe(true)

    rerender(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={onSubmit}
        view={{
          ...INITIAL_CARDIO_VIEW,
          status: 'submitted',
          revision: 1,
          respondent: 'self',
          content: {
            kind: 'visual-v1',
            selectedComplaints: ['chest_pain'],
            selectedBodyParts: ['chest_center'],
            selectedQualities: [],
            selectedFollowUps: [],
            deniedFollowUpGroups: [],
            dynamicFollowUpAnswers: [],
            dynamicDeniedSummaries: [],
            agentFindings: [],
            matchedDiseasePacks: [],
            allergyStatus: 'none-known',
            selectedAllergies: [],
            chronicStatus: 'unanswered',
            selectedChronic: [],
            revisitNeeds: [],
            revisitRedFlags: [],
            freeNote: '持续胸痛 2 小时',
          },
          summary: '本人填写 · 心血管内科',
          redFlags: [],
          submittedAt: '2026-08-24T09:00:00.000Z',
        }}
      />,
    )

    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '修改后重新提交' }))
    expect(screen.queryByRole('button', { name: '本人填写' })).toBeNull()
    expect(screen.getByText('持续胸痛 2 小时')).toBeTruthy()
  })

  it('支持纯自然对话追问（0 个可视化组件不强制弹卡片）以及拍照/PDF 附件上传与移除', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onUploadAttachment = vi.fn().mockResolvedValue(true)
    const onDeleteAttachment = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: PrevisitAssistInput): Promise<PrevisitAssistResponse> => {
      if (input.mode === 'turn' && input.turnNumber === 1) {
        return {
          mode: 'turn',
          source: 'llm',
          action: 'ask',
          assistantMessage: '收到，这种情况平时走路或上楼会加重吗？直接跟我说就行。',
          widgets: [],
          redFlags: [],
        }
      }
      return {
        mode: 'turn',
        source: 'llm',
        action: 'complete',
        assistantMessage: '明白，已整理完毕，点下方提交给医生。',
        widgets: [],
        redFlags: [],
      }
    })

    const viewWithAttachment: PrevisitIntakeView = {
      ...INITIAL_CARDIO_VIEW,
      attachments: [{
        attachmentId: '01950000-0000-7000-8000-0000000000aa',
        kind: 'medication-box',
        label: '药盒 · med.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 42_000,
        uploadedAt: '2026-08-24T09:01:00+08:00',
      }],
    }

    const { rerender } = render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onDeleteAttachment={onDeleteAttachment}
        onSubmit={onSubmit}
        onUploadAttachment={onUploadAttachment}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    // 打开附件上传面板并选择 PDF 报告（不提供患处/皮疹照片上传入口）
    const add = screen.getByRole('button', { name: '添加附件' })
    fireEvent.click(add)
    expect(screen.getByRole('button', { name: '从相册上传' })).toBeTruthy()
    const camera = screen.getByLabelText('拍摄报告或药盒')
    const capture = vi.spyOn(camera, 'click')
    fireEvent.click(screen.getByRole('button', { name: '拍照' }))
    expect(capture).toHaveBeenCalledOnce()
    expect(camera.getAttribute('capture')).toBe('environment')
    expect(screen.queryByRole('button', { name: '拍照' })).toBeNull()
    fireEvent.click(add)
    fireEvent.click(screen.getByRole('button', { name: '上传 PDF 报告' }))
    const fileInput = screen.getByLabelText('选择要上传的外院报告 PDF') as HTMLInputElement
    const pdfFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'lipid-report.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [pdfFile] } })

    await waitFor(() => {
      expect(onUploadAttachment).toHaveBeenCalledTimes(1)
    })
    expect(onUploadAttachment.mock.calls[0]?.[0].kind).toBe('lab-report')

    // 回显已上传附件并支持删除
    rerender(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onDeleteAttachment={onDeleteAttachment}
        onSubmit={onSubmit}
        onUploadAttachment={onUploadAttachment}
        view={viewWithAttachment}
      />,
    )
    expect(screen.getByText('药盒 · med.jpg')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '移除附件 药盒 · med.jpg' }))
    await waitFor(() => {
      expect(onDeleteAttachment).toHaveBeenCalledWith('01950000-0000-7000-8000-0000000000aa')
    })

    // 纯自然对话轮次：AI 返回 action='ask' 且 widgets=[] -> 不跳去提交页，不弹多余结构化卡片，直接底部回复推进下一轮
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '最近偶发胸闷' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByText(/平时走路或上楼会加重吗/)).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: '确认提交给医生' })).toBeNull()

    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '快走两百米就会发紧' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认提交给医生' })).toBeTruthy()
    })
    expect(onAssist).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: 'turn',
      turnNumber: 2,
      latestUserMessage: '快走两百米就会发紧',
    }), expect.any(Function))
    expect(onAssist.mock.calls.at(-1)?.[0]?.isInterjection).toBeUndefined()
  })

  it('患者端统一显示中山医院诊前助手与耳科、精简首屏仅留耳鸣与胸闷两项且去掉对话内 AI 字样', () => {
    const { container, rerender } = render(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={vi.fn()}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    expect(screen.getByText('中山医院诊前助手')).toBeTruthy()
    expect(screen.getByText('耳科')).toBeTruthy()
    expect(screen.getByText('您今天最主要哪里不舒服？')).toBeTruthy()
    expect(screen.queryByText('心血管内科')).toBeNull()
    expect(screen.queryByText('AI 预问诊')).toBeNull()
    expect(screen.queryByText(/AI 医助/)).toBeNull()

    const starterChipTexts = Array.from(container.querySelectorAll('.cm-quick-reply-btn')).map(el => el.textContent)
    expect(starterChipTexts).toEqual(['耳鸣 / 听力下降', '胸痛 / 胸闷 / 心慌'])
    expect(screen.queryByRole('button', { name: '告诉医助' })).toBeNull()

    rerender(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={vi.fn()}
        view={REVISIT_CARDIO_VIEW}
      />,
    )
    expect(screen.getByText('中山医院诊前助手')).toBeTruthy()
    expect(screen.getByText('耳科')).toBeTruthy()
    expect(screen.getByText('这次复诊，您最近的情况有什么变化？')).toBeTruthy()
    expect(screen.queryByText(/AI 医助/)).toBeNull()
  })

  it('超紧凑单选直发选项可回填部位、病程、慢病与否认摘要，且不渲染外层白卡与提交按钮', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn()
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: '主要集中在哪一处？',
        widgets: [{
          kind: 'choice_cards',
          id: 'chest_loc',
          title: '胸部不适部位',
          multi: false,
          layout: 'capsules',
          options: [
            { id: 'loc_1', title: '胸骨后，放射左臂', bodyParts: ['chest_center', 'left_arm'], duration: '2 ~ 3 天' },
          ],
          denyLabel: '都没有',
          deniedSummary: '放射性痛',
        }],
        redFlags: [],
      })
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: '平时有慢性病吗？',
        widgets: [{
          kind: 'choice_cards',
          id: 'tail_chronic',
          title: '既往慢病史',
          multi: false,
          layout: 'capsules',
          options: [
            { id: 'ch_1', title: '高血压 / 高血脂', chronicStatus: 'reported', chronicItems: ['高血压', '高血脂'] },
          ],
          denyLabel: '没有慢病（跳过）',
          deniedSummary: '未自报常见慢性病',
        }],
        redFlags: [],
      })
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'rules',
        action: 'complete',
        assistantMessage: '已整理好。',
        widgets: [],
        redFlags: [],
      })

    const { container } = render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={onSubmit}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '胸痛 / 胸闷 / 心慌' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '胸骨后，放射左臂' })).toBeTruthy()
    })
    expect(container.querySelector('.cm-inline-card')).toBeNull()
    expect(screen.queryByRole('button', { name: /选好了/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '胸骨后，放射左臂' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '没有慢病（跳过）' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '没有慢病（跳过）' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认提交给医生' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '确认提交给医生' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const payload = onSubmit.mock.calls[0]?.[0]
    expect(payload.content.selectedBodyParts).toEqual(['chest_center', 'left_arm'])
    expect(payload.content.duration).toBe('2 ~ 3 天')
    expect(payload.content.dynamicDeniedSummaries).toContain('未自报常见慢性病')
    expect(payload.content.allergyStatus).toBe('unanswered')
    expect(payload.content.chronicStatus).toBe('unanswered')
  })

  it('单选直发与多选卡自动对重复选项及同名否认项去重（避免「不确定」出现两次）', async () => {
    const onAssist = vi.fn()
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'llm',
        action: 'ask',
        assistantMessage: '请问有早发心血管病家族史吗？',
        widgets: [{
          kind: 'choice_cards',
          id: 'fam_quick',
          title: '家族史确认',
          multi: false,
          layout: 'capsules',
          options: [
            { id: 'y', title: '有' },
            { id: 'n', title: '没有' },
            { id: 'u', title: '不确定' },
            { id: 'n_dup', title: '没有' },
          ],
          denyLabel: '不确定',
          deniedSummary: '早发家族史',
        }],
        redFlags: [],
      })
      .mockResolvedValueOnce({
        mode: 'turn',
        source: 'llm',
        action: 'ask',
        assistantMessage: '伴随表现核对：',
        widgets: [{
          kind: 'choice_cards',
          id: 'multi_dup',
          title: '伴随症状',
          multi: true,
          layout: 'capsules',
          options: [
            { id: 'a', title: '出汗' },
            { id: 'u', title: '不确定' },
          ],
          denyLabel: '不确定',
          deniedSummary: '伴随症状',
        }],
        redFlags: [],
      })

    const { container } = render(
      <PrevisitContent
        busy={false}
        error=""
        onAssist={onAssist}
        onSubmit={vi.fn()}
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '胸痛 / 胸闷 / 心慌' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '有' })).toBeTruthy()
    })
    const quickButtons = Array.from(container.querySelectorAll('.cm-quick-reply-btn')).map(el => el.textContent)
    expect(quickButtons).toEqual(['有', '没有', '不确定'])

    fireEvent.click(screen.getByRole('button', { name: '不确定' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '出汗' })).toBeTruthy()
    })
    const multiCaps = Array.from(container.querySelectorAll('.cm-cap')).map(el => el.textContent)
    expect(multiCaps).toEqual(['出汗', '不确定'])
  })

  function installVoiceEnvironmentStubs(options?: {
    getUserMedia?: () => Promise<MediaStream>
    fetchAvailable?: boolean
  }) {
    const stop = vi.fn()
    const send = vi.fn()
    const sockets: Array<{
      readyState: number
      bufferedAmount: number
      onopen?: ((e: Event) => void) | null
      onmessage?: ((e: MessageEvent) => void) | null
      onerror?: ((e: Event) => void) | null
      onclose?: ((e: CloseEvent) => void) | null
      send: typeof send
      close: ReturnType<typeof vi.fn>
    }> = []
    const ports: Array<{
      onmessage?: ((e: MessageEvent) => void) | null
      postMessage: ReturnType<typeof vi.fn>
    }> = []

    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      readyState = 1
      bufferedAmount = 0
      onopen = null
      onmessage = null
      onerror = null
      onclose = null
      send = send
      close = vi.fn()
      constructor() {
        sockets.push(this)
      }
    })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      sampleRate = 16_000
      audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) }
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    })
    vi.stubGlobal('AudioWorkletNode', class {
      port = { onmessage: null as ((e: MessageEvent) => void) | null, postMessage: vi.fn() }
      connect = vi.fn()
      disconnect = vi.fn()
      constructor() {
        ports.push(this.port)
      }
    })
    const fetchMock = vi.fn().mockImplementation(async () =>
      Response.json({ available: options?.fetchAvailable ?? true }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const getUserMediaMock = options?.getUserMedia
      ? vi.fn(options.getUserMedia)
      : vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaMock },
    })

    return {
      stop,
      send,
      sockets,
      ports,
      fetchMock,
      getUserMediaMock,
      cleanup: () => {
        Reflect.deleteProperty(navigator, 'mediaDevices')
        vi.unstubAllGlobals()
      },
    }
  }

  function makeTestPcmFrame(firstByte: number, rms = 0.4): { pcm: ArrayBuffer; rms: number } {
    const bytes = new Uint8Array(3200)
    bytes[0] = firstByte & 0xff
    return { pcm: bytes.buffer, rms }
  }

  it('松开时语音连接尚未 ready 仍完整缓存并补发 PCM 帧，随后提交识别', async () => {
    vi.useFakeTimers()
    const env = installVoiceEnvironmentStubs()
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} voicePage="voice-early-release" />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(env.sockets).toHaveLength(1)
      expect(env.ports).toHaveLength(1)

      // Connection has NOT opened / become ready yet; feed 3 ordered PCM frames into pre-connect buffer
      act(() => {
        env.ports[0]!.onmessage?.(new MessageEvent('message', { data: makeTestPcmFrame(11) }))
        env.ports[0]!.onmessage?.(new MessageEvent('message', { data: makeTestPcmFrame(22) }))
        env.ports[0]!.onmessage?.(new MessageEvent('message', { data: makeTestPcmFrame(33) }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700)
      })

      // Release finger before ready arrives — must flush audio and keep waiting instead of cancelling
      fireEvent.pointerUp(screen.getByRole('button', { name: '松开结束语音输入' }), { pointerId: 1, button: 0, clientY: 200 })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(env.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'cancel' }))
      expect(env.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))

      // Now server opens and sends ready -> cached frames must flush in order before commit
      act(() => {
        env.sockets[0]!.onopen!(new Event('open'))
        env.sockets[0]!.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }),
        }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80)
      })

      const binaryFrames = env.send.mock.calls
        .map(call => call[0])
        .filter((arg): arg is ArrayBuffer => arg instanceof ArrayBuffer)
      expect(binaryFrames.map(buf => new Uint8Array(buf)[0])).toEqual([11, 22, 33])
      expect(env.send).toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      expect(env.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'cancel' }))

      act(() => {
        env.sockets[0]!.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'final', text: '右耳三天前开始疼痛' }),
        }))
      })
      expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('右耳三天前开始疼痛')
    } finally {
      vi.useRealTimers()
      env.cleanup()
    }
  })

  it('预问诊语音可用性缓存生效，按住说话不再重复请求配置接口并实现并行启动', async () => {
    vi.useFakeTimers()
    const env = installVoiceEnvironmentStubs()
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} voicePage="voice-support-cache" />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(env.fetchMock).toHaveBeenCalledTimes(1)

      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      // Mic initialization and WS opening both start in parallel without re-fetching /voice availability
      expect(env.getUserMediaMock).toHaveBeenCalledTimes(1)
      expect(env.sockets).toHaveLength(1)
      expect(env.fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      env.cleanup()
    }
  })

  it('首次授权弹窗触发失焦时保留权限完成态并提示麦克风已开启，不报错也不提交', async () => {
    vi.useFakeTimers()
    let resolveMic!: (stream: MediaStream) => void
    const stop = vi.fn()
    const env = installVoiceEnvironmentStubs({
      getUserMedia: () => new Promise<MediaStream>((resolve) => { resolveMic = resolve }),
    })
    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} voicePage="voice-perm-blur" />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId: 1, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
      })

      // Simulate iOS system permission sheet causing window blur while getUserMedia is still awaiting user tap
      act(() => {
        window.dispatchEvent(new Event('blur'))
      })
      expect(env.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))

      // User grants mic permission inside system sheet -> show ready hint without error or phantom submission
      resolveMic({ getTracks: () => [{ stop }] } as unknown as MediaStream)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(screen.getByText('麦克风已开启，请按住说话。')).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(env.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))
      expect(stop).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      env.cleanup()
    }
  })

  it('弱网断连自动重试失败后保留内存录音供手动重识，且切后台立即清理录音', async () => {
    vi.useFakeTimers()
    const env = installVoiceEnvironmentStubs()
    let hiddenValue = false
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenValue })

    async function captureAndFailTwice(pointerId: number) {
      fireEvent.pointerDown(screen.getByRole('button', { name: '按住说话' }), { pointerId, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      const firstWs = env.sockets.at(-1)!
      const port = env.ports.at(-1)!
      act(() => {
        firstWs.onopen!(new Event('open'))
        firstWs.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }),
        }))
        port.onmessage?.(new MessageEvent('message', { data: makeTestPcmFrame(1) }))
        port.onmessage?.(new MessageEvent('message', { data: makeTestPcmFrame(2) }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700)
      })
      fireEvent.pointerUp(screen.getByRole('button', { name: '松开结束语音输入' }), { pointerId, button: 0, clientY: 200 })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60)
      })
      // 1st failure schedules single automatic reconnect after 350ms
      const wsBeforeRetryCount = env.sockets.length
      act(() => {
        firstWs.onerror!(new Event('error'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(380)
      })
      expect(env.sockets).toHaveLength(wsBeforeRetryCount + 1)
      // 2nd failure exhausts automatic retry and retains in-memory RecordedVoiceClip
      act(() => {
        env.sockets.at(-1)!.onerror!(new Event('error'))
      })
    }

    try {
      render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} voicePage="voice-retry-clip" />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      await captureAndFailTwice(1)
      expect(screen.getByText(/已保留本次录音（0\.2 秒）/)).toBeTruthy()
      const retryBtn = screen.getByRole('button', { name: '重新识别' })
      expect(screen.getByRole('button', { name: '丢弃' })).toBeTruthy()

      // Click manual retry -> opens new WS, replays retained frames + commit, fills final text
      env.send.mockClear()
      const socketsBeforeManual = env.sockets.length
      fireEvent.click(retryBtn)
      await act(async () => {
        await Promise.resolve()
      })
      expect(env.sockets).toHaveLength(socketsBeforeManual + 1)
      const replayWs = env.sockets.at(-1)!
      act(() => {
        replayWs.onopen!(new Event('open'))
        replayWs.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }),
        }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60)
      })
      const replayedFrames = env.send.mock.calls
        .map(call => call[0])
        .filter((arg): arg is ArrayBuffer => arg instanceof ArrayBuffer)
      expect(replayedFrames.map(buf => new Uint8Array(buf)[0])).toEqual([1, 2])
      expect(env.send).toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))

      act(() => {
        replayWs.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'final', text: '右耳闷堵' }),
        }))
      })
      expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('右耳闷堵')
      expect(screen.queryByRole('button', { name: '重新识别' })).toBeNull()

      // Switch back to voice, retain a clip again, then switch app to background -> clip wiped immediately
      fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
      await captureAndFailTwice(2)
      expect(screen.getByRole('button', { name: '重新识别' })).toBeTruthy()

      act(() => {
        hiddenValue = true
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(screen.queryByRole('button', { name: '重新识别' })).toBeNull()
    } finally {
      if (hiddenDescriptor) {
        Object.defineProperty(document, 'hidden', hiddenDescriptor)
      } else {
        Reflect.deleteProperty(document, 'hidden')
      }
      vi.useRealTimers()
      env.cleanup()
    }
  })

  it('仅支持按住录音、实时音量波形与计时，并支持撤回本次语音追加文字', async () => {
    vi.useFakeTimers()
    const env = installVoiceEnvironmentStubs()
    try {
      const { container } = render(
        <PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={vi.fn()} voicePage="voice-hold-undo" />,
      )
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      fireEvent.click(screen.getByRole('button', { name: '切换回文字输入' }))
      const textInput = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
      fireEvent.change(textInput, { target: { value: '右耳有点堵' } })

      fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
      expect(screen.queryByRole('button', { name: '切换为点击录音' })).toBeNull()
      const hold = screen.getByRole('button', { name: '按住说话' })
      fireEvent.click(hold)
      expect(env.sockets).toHaveLength(0)
      fireEvent.pointerDown(hold, { pointerId: 1, button: 0, clientY: 200 })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(env.sockets).toHaveLength(1)
      expect(env.ports).toHaveLength(1)
      act(() => {
        env.sockets[0]!.onopen!(new Event('open'))
        env.sockets[0]!.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'ready', provider: 'paraformer-realtime-v2', mode: 'hold' }),
        }))
        env.ports[0]!.onmessage?.(new MessageEvent('message', { data: makeTestPcmFrame(5, 0.48) }))
      })

      const waveform = container.querySelector('.cm-voice-waveform')
      expect(waveform).toBeTruthy()
      expect(waveform?.querySelectorAll('.cm-voice-wave-bar')).toHaveLength(5)
      expect(container.querySelector('.cm-voice-timer')?.textContent).toBe('00:00')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(container.querySelector('.cm-voice-timer')?.textContent).toBe('00:01')

      fireEvent.pointerUp(hold, { pointerId: 1, clientY: 200 })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60)
      })
      expect(env.send).toHaveBeenCalledWith(JSON.stringify({ type: 'commit' }))

      act(() => {
        env.sockets[0]!.onmessage!(new MessageEvent('message', {
          data: JSON.stringify({ type: 'final', text: '还有点耳鸣' }),
        }))
      })
      const restoredInput = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
      expect(restoredInput.value).toBe('右耳有点堵，还有点耳鸣')

      const undoBtn = screen.getByRole('button', { name: '撤回' })
      fireEvent.click(undoBtn)
      expect(restoredInput.value).toBe('右耳有点堵')
    } finally {
      vi.useRealTimers()
      env.cleanup()
    }
  })
})

describe('附件重新识别', () => {
  const file = {
    attachmentId: '01950000-0000-7000-8000-0000000000aa', kind: 'lab-report' as const,
    mimeType: 'image/png' as const, label: '合成报告.png', uploadedAt: '2026-12-16T01:00:00Z',
  }
  const view = { ...INITIAL_CARDIO_VIEW, revision: 2, attachments: [file], visionAllowedIds: [file.attachmentId] }

  it('服务器已确认资格时无需等预览，失败后只重试该张，双击不重复外发', async () => {
    const recognize = vi.fn().mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValue({ status: 'recognized', text: '报告摘录：左耳听阈 45 dB HL' })
    const props = {
      busy: false, error: '', onSubmit: vi.fn(), onAssist: vi.fn(), onUploadAttachment: vi.fn(),
      onLoadAttachmentPreview: vi.fn(async () => undefined), onRecognizeAttachment: recognize,
    }
    const { rerender } = render(<PrevisitContent {...props} view={INITIAL_CARDIO_VIEW} />)
    rerender(<PrevisitContent {...props} view={view} />)
    expect(screen.getByText(/发送后将由 AI 识别/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText(/未能可靠识别/)
    const retry = screen.getByRole('button', { name: '重新识别' })
    expect(recognize).toHaveBeenCalledOnce()
    rerender(<PrevisitContent {...props} view={{ ...view, revision: 3 }} />)
    fireEvent.click(retry)
    fireEvent.click(retry)
    expect(await screen.findByText(/左耳听阈 45/)).toBeTruthy()
    expect(screen.queryByText(/未能可靠识别/)).toBeNull()
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(recognize).toHaveBeenLastCalledWith({ attachmentId: file.attachmentId, expectedRevision: 3 }, expect.any(AbortSignal))
    expect(props.onUploadAttachment).not.toHaveBeenCalled()
    expect(props.onAssist).toHaveBeenCalledOnce()
    expect(screen.getAllByText(file.label)).toHaveLength(1)
    recognize.mockResolvedValueOnce({ status: 'unavailable' })
    fireEvent.click(screen.getByRole('button', { name: '重新识别' }))
    await screen.findByText(/已保留上次的摘录/)
    expect(screen.getByText(/左耳听阈 45/)).toBeTruthy()
  })

  it('恢复会话可主动识别，服务端禁用或已提交时隐藏入口', () => {
    const recognize = vi.fn()
    const props = { busy: false, error: '', onSubmit: vi.fn(), onRecognizeAttachment: recognize }
    const { rerender } = render(<PrevisitContent {...props} view={view} />)
    expect(screen.getByRole('button', { name: '重新识别' })).toBeTruthy()
    rerender(<PrevisitContent {...props} view={{ ...view, visionAllowedIds: [] }} />)
    expect(screen.queryByRole('button', { name: '重新识别' })).toBeNull()
    rerender(<PrevisitContent {...props} view={{ ...view, status: 'submitted' }} />)
    expect(screen.queryByRole('button', { name: '重新识别' })).toBeNull()
    expect(recognize).not.toHaveBeenCalled()
  })
})

describe('医助消息朗读', () => {
  afterEach(() => vi.unstubAllGlobals())

  function setup(status = 200) {
    const start = vi.fn()
    const close = vi.fn(async () => {})
    const playbackRate = { value: 1 }
    const fetchAudio = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(new Uint8Array(44), { status, headers: { 'Content-Type': 'audio/wav' } }))
    vi.stubGlobal('fetch', fetchAudio)
    vi.stubGlobal('AudioContext', class {
      resume = vi.fn()
      close = close
      decodeAudioData = vi.fn()
      createBufferSource = () => ({ connect: vi.fn(), start, stop: vi.fn(), playbackRate })
    })
    const onAssist = vi.fn().mockResolvedValue({
      mode: 'turn', source: 'rules', action: 'ask', assistantMessage: '什么时候开始的？', redFlags: [],
    })
    render(<PrevisitContent view={INITIAL_CARDIO_VIEW} voicePage="test-page" busy={false} error="" onSubmit={vi.fn()} onAssist={onAssist} />)
    return { fetchAudio, close, start, playbackRate }
  }

  it('主动开启自动朗读后，按共享语速朗读开场与新回复，关闭后停止', async () => {
    const { fetchAudio, start, playbackRate } = setup()
    const auto = screen.getByRole('button', { name: '自动朗读' })
    expect(auto.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(auto)
    await waitFor(() => expect(start).toHaveBeenCalledOnce())
    fireEvent.change(screen.getByLabelText('朗读语速'), { target: { value: '1.5' } })
    expect(playbackRate.value).toBe(1.5)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '左耳发闷' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    expect(fetchAudio.mock.calls[1]?.[1].body).toBe(JSON.stringify({ text: '什么时候开始的？' }))
    fireEvent.click(auto)
    expect(screen.queryByRole('button', { name: '停止朗读' })).toBeNull()
  })

  it('仅点按后合成医助回复，切换消息会撤销上一条请求', async () => {
    const { fetchAudio, close, start } = setup()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '左耳发闷' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText('什么时候开始的？')
    expect(fetchAudio).not.toHaveBeenCalled()
    const buttons = screen.getAllByRole('button', { name: '朗读' })
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[0]!)
    fireEvent.click(buttons[1]!)
    expect(fetchAudio.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    expect(fetchAudio).toHaveBeenLastCalledWith('/api/patient-channel/previsit/voice/tts', expect.objectContaining({
      headers: expect.objectContaining({ 'X-Patient-Page': 'test-page' }),
      body: JSON.stringify({ text: '什么时候开始的？' }),
    }))
    await waitFor(() => expect(start).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: '停止朗读' }))
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('服务不可用时保留文字并提示，不播放音频', async () => {
    const { start } = setup(503)
    fireEvent.click(screen.getByRole('button', { name: '朗读' }))
    expect((await screen.findByRole('alert')).textContent).toContain('院内朗读服务暂不可用')
    expect(start).not.toHaveBeenCalled()
  })
})

it('普通问答返回的安全项写入核对摘要和提交草稿', async () => {
  const safety = {
    allergyStatus: 'none-known', selectedAllergies: [],
    chronicStatus: 'reported', selectedChronic: ['高血压'], preVisitMedication: '吃了阿司匹林',
  }
  const onSubmit = vi.fn().mockResolvedValue(true)
  const onAssist = vi.fn().mockResolvedValue({
    mode: 'turn', action: 'complete', assistantMessage: '请核对。', source: 'llm', redFlags: [],
    factPatch: { positiveFindings: [], deniedFindings: [], safety },
  })
  render(<PrevisitContent view={INITIAL_CARDIO_VIEW} busy={false} error="" onSubmit={onSubmit} onAssist={onAssist} />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '没有药物过敏，我有高血压，吃了阿司匹林' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  const submit = await screen.findByRole('button', { name: '确认提交给医生' })
  expect(screen.getByText('无已知药物过敏')).toBeTruthy()
  expect(screen.getByText('高血压')).toBeTruthy()
  fireEvent.click(submit)
  expect(onSubmit.mock.calls[0]?.[0].content).toMatchObject(safety)
})
