import type { PrevisitAssistInput, PrevisitAssistResponse, PrevisitIntakeView } from '@clinmesh/contracts/patient-channel'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrevisitContent } from '../src/previsit-content.tsx'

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
  respondent: null,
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
  it('胸痛患者：Agent 按轮次自主下发人体图+时程 → 疼痛滑块+鉴别卡（支持中途插话不丢卡片且无红旗拦截）→ 安全底线 → 提交', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: PrevisitAssistInput): Promise<PrevisitAssistResponse> => {
      if (input.mode !== 'turn') {
        return { mode: input.mode, source: 'rules', redFlags: [] }
      }
      if (input.isInterjection) {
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
        view={INITIAL_CARDIO_VIEW}
      />,
    )

    // 精简顶栏不含红圈噪音项，且独立排队卡片清晰展示候诊号、前方人数与预计时长并支持收起/展开
    expect(screen.getByText('心血管内科')).toBeTruthy()
    const queueCard = screen.getByLabelText('实时候诊排队卡片')
    expect(queueCard.textContent).toContain('006 号')
    expect(queueCard.textContent).toContain('2 人')
    expect(queueCard.textContent).toContain('约 21 分钟')
    fireEvent.click(screen.getByRole('button', { name: '收起排队卡片' }))
    expect(screen.getByRole('button', { name: '展开排队卡片' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开排队卡片' }))
    expect(screen.queryByText('零档案回显')).toBeNull()
    expect(screen.queryByText(/约还需/)).toBeNull()

    // 第 0 轮：选家属代填 + 胸痛，发给 Agent
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    fireEvent.click(screen.getByRole('button', { name: /胸痛 \/ 胸口发紧/ }))
    fireEvent.click(screen.getByRole('button', { name: /告诉 AI 医助/ }))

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
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给 AI 医助/ }))

    // 第 2 轮：Agent 下发 scale_slider + choice_cards
    await waitFor(() => {
      expect(screen.getByLabelText('不适严重程度评分（0到10分）')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('不适严重程度评分（0到10分）'), { target: { value: '7' } })
    fireEvent.click(screen.getByRole('button', { name: /平躺时胸闷加重/ }))
    fireEvent.click(screen.getByRole('button', { name: /伴大汗淋漓/ }))
    expect(screen.queryByRole('alert')).toBeNull()

    // 中途底部对话栏插话 -> 解答并记入病情，且当前卡片不丢失
    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
      target: { value: '什么是压榨感？昨晚出冷汗' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByText(/胸口像压着大石头/)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给 AI 医助/ }))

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

    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
      target: { value: '体检发现血压 156/98，不痛不晕' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '160～179 mmHg' })).toBeTruthy()
    })
    expect(screen.queryByRole('tab', { name: '全身正面' })).toBeNull()
    expect(screen.queryByLabelText('不适严重程度评分（0到10分）')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '160～179 mmHg' }))
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给 AI 医助/ }))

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

    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), { target: { value: '左耳突然听不清' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '突然出现（一觉醒来或某一刻）' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '2 ~ 3 天' }))
    fireEvent.click(screen.getByRole('button', { name: '突然出现（一觉醒来或某一刻）' }))
    fireEvent.click(screen.getByRole('button', { name: /选好了，发给 AI 医助/ }))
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

    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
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

    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
      target: { value: '最近偶发头晕' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '无上述慢病' })).toBeTruthy()
    })

    // 中途在卡片页提问“慢病有哪些” -> 即使离线兜底也返回通俗慢性病释义，不显示“已顺手记入病情摘要”
    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
      target: { value: '慢病有哪些' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByText(/高血压、糖尿病、高血脂、冠心病/)).toBeTruthy()
    })
    expect(screen.queryByText('已顺手记入病情摘要')).toBeNull()
    expect(screen.getByRole('button', { name: '无上述慢病' })).toBeTruthy()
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
    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
      target: { value: '气短是什么意思' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByText(/气不够用、呼吸比平时费力/)).toBeTruthy()
    })
    expect(onAssist).toHaveBeenLastCalledWith(expect.objectContaining({
      isInterjection: true,
      latestUserMessage: '气短是什么意思',
    }))
    expect(screen.queryByRole('button', { name: '确认提交给医生' })).toBeNull()
    expect(screen.getByRole('button', { name: /气短 \/ 喘不上气/ })).toBeTruthy()

    // 2. 选症状发送时若遇网络异常（onAssist 返回 undefined）-> 绝不自动跳到最终摘要提交页
    fireEvent.click(screen.getByRole('button', { name: /气短 \/ 喘不上气/ }))
    fireEvent.click(screen.getByRole('button', { name: /告诉 AI 医助/ }))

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
    fireEvent.click(screen.getByRole('button', { name: '拍照或上传附件' }))
    expect(screen.getByText('外院报告 / 化验单 / PDF')).toBeTruthy()
    expect(screen.queryByText(/患处|皮疹照片/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /外院报告 \/ 化验单 \/ PDF/ }))
    const fileInput = screen.getByLabelText('选择要上传的外院报告、化验单或药盒文件') as HTMLInputElement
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
    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
      target: { value: '最近偶发胸闷' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(screen.getByText(/平时走路或上楼会加重吗/)).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: '确认提交给医生' })).toBeNull()

    fireEvent.change(screen.getByLabelText('向 AI 医助补充病情或提问'), {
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
    }))
    expect(onAssist.mock.calls.at(-1)?.[0]?.isInterjection).toBeUndefined()
  })
})
