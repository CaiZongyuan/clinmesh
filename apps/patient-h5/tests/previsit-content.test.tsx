import type { PrevisitIntakeView } from '@clinmesh/contracts/patient-channel'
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

describe('PrevisitContent 可视化 5 步预问诊与复诊极速路径', () => {
  it('初诊支持 5 步可视化点选（含左右对称人体部位图谱、腹部九分法无缝热区、动态 AI 追问、插话解释与安全底线）', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: { mode: string }) => {
      if (input.mode === 'followups') {
        return {
          mode: 'followups',
          source: 'llm',
          groups: [
            {
              id: 'ai_cardio_extra',
              title: 'AI 动态追问：胸闷发作细节',
              denyLabel: '以上都没有（明确否认）',
              deniedSummary: '平卧加重或夜间憋醒',
              options: [
                {
                  id: 'ai_orthopnea',
                  title: '平躺时胸闷加重，垫高枕头好一些',
                  desc: '帮助医生判断是否需要排查心功能线索',
                },
              ],
            },
            {
              id: 'cardio_assoc',
              title: '急危伴随症状排查',
              denyLabel: '以上都没有（明确否认）',
              deniedSummary: '大汗淋漓、晕厥及呼吸困难',
              options: [
                {
                  id: 'sweat',
                  title: '伴大汗淋漓、恶心或濒死感',
                  desc: '需立即心电图优先评估',
                  redFlag: true,
                  redFlagLabel: '伴大汗淋漓/恶心或濒死感',
                },
              ],
            },
          ],
          redFlags: [],
        }
      }
      return {
        mode: 'interject',
        source: 'llm',
        explanation: '「压榨感」是指胸口像压着大石头一样的发紧感，已帮您记下昨晚出冷汗。',
        capturedNote: '昨晚爬楼出冷汗',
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

    // 第 1 步：身份切换 + 心内科前置主诉卡片
    expect(screen.getByText('心血管内科')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    expect(screen.getByText('患者今天最主要的不适？（可多选）')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /胸痛 \/ 胸口发紧/ }))
    fireEvent.click(screen.getByRole('button', { name: /下一步：点选不适部位/ }))

    // 第 2 步：全身正面包含对称的「右臂 / 右手」与「左臂 / 左手」，并可切到融合版腹部九分法
    expect(screen.getByRole('button', { name: '右臂 / 右手' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '左臂 / 左手' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '胸骨后' }))
    fireEvent.click(screen.getByRole('button', { name: '右臂 / 右手' }))
    fireEvent.click(screen.getByRole('button', { name: '上腹部' }))
    fireEvent.click(screen.getByRole('button', { name: /细分腹部九分法/ }))
    fireEvent.click(screen.getByRole('button', { name: '右上腹（肝胆区）' }))
    fireEvent.click(screen.getByRole('button', { name: /确定部位，下一步/ }))

    // 第 3 步：0-10 滑块、时程与性质
    fireEvent.change(screen.getByLabelText('不适严重程度评分（0到10分）'), { target: { value: '7' } })
    fireEvent.click(screen.getByRole('button', { name: '2 ~ 3 天' }))
    fireEvent.click(screen.getByRole('button', { name: /压榨 \/ 发紧/ }))
    fireEvent.click(screen.getByRole('button', { name: /下一步：关键鉴别追问/ }))

    // 第 4 步：AI 动态出题生效 + 插话解释 + 红旗即时熔断提示
    await waitFor(() => {
      expect(screen.getByText('AI 动态出题')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /平躺时胸闷加重/ }))
    fireEvent.click(screen.getByRole('button', { name: /伴大汗淋漓/ }))
    expect(screen.getByRole('alert').textContent).toContain('急危红旗熔断')

    fireEvent.change(screen.getByLabelText('提问医学词汇或补充病情'), {
      target: { value: '什么是压榨感？昨晚出冷汗' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByText(/胸口像压着大石头/)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: /最后一步：安全底线/ }))

    // 第 5 步：安全底线确认与提交
    fireEvent.click(screen.getByRole('button', { name: '无已知药物过敏' }))
    fireEvent.click(screen.getByRole('button', { name: '高血压' }))
    fireEvent.click(screen.getByRole('button', { name: '已按时服降压/降脂药' }))
    fireEvent.click(screen.getByRole('button', { name: '确认提交给医生' }))

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const payload = onSubmit.mock.calls[0]?.[0]
    expect(payload.respondent).toBe('family')
    expect(payload.content.kind).toBe('visual-v1')
    expect(payload.content.selectedBodyParts).toEqual(expect.arrayContaining(['chest_center', 'right_arm', 'ruq']))
    expect(payload.content.severityScore).toBe(7)
    expect(payload.content.dynamicFollowUpAnswers).toEqual([
      { id: 'ai_orthopnea', label: '平躺时胸闷加重，垫高枕头好一些' },
    ])
    expect(payload.content.allergyStatus).toBe('none-known')
    expect(payload.content.chronicStatus).toBe('reported')
    expect(payload.content.selectedChronic).toEqual(['高血压'])
    expect(payload.content.freeNote).toContain('昨晚爬楼出冷汗')
  })

  it('慢病复诊自动进入 20 秒极速单屏并支持空填提前提交', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={onSubmit}
        view={REVISIT_CARDIO_VIEW}
      />,
    )

    expect(screen.getByText('复诊极速')).toBeTruthy()
    expect(screen.getByText('复诊快速核对')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '先提交，进诊室当面说' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onSubmit.mock.calls[0]?.[0].content.submittedEarly).toBe(true)
    expect(onSubmit.mock.calls[0]?.[0].content.allergyStatus).toBe('unanswered')
  })

  it('已提交并命中红旗时展示紧急就医警示与完成回执，支持点击修改后重新提交', () => {
    render(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={vi.fn().mockResolvedValue(true)}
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
            selectedFollowUps: ['sweat'],
            deniedFollowUpGroups: [],
            dynamicFollowUpAnswers: [],
            dynamicDeniedSummaries: [],
            allergyStatus: 'none-known',
            selectedAllergies: [],
            chronicStatus: 'unanswered',
            selectedChronic: [],
            revisitNeeds: [],
            revisitRedFlags: [],
            freeNote: '持续胸痛 2 小时',
          },
          summary: '本人填写 · 心血管内科；主诉线索：胸骨后 / 心前区 胸痛 / 胸口发紧',
          redFlags: ['伴大汗淋漓/恶心或濒死感'],
          submittedAt: '2026-08-24T09:00:00.000Z',
        }}
      />,
    )

    expect(screen.getByRole('alert').textContent).toContain('请立即前往分诊台或急诊就医')
    expect(screen.getByText('已提交给接诊医生', { selector: 'h1' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '修改后重新提交' }))
    expect((screen.getByLabelText('补充说明（选填）') as HTMLTextAreaElement).value).toBe('持续胸痛 2 小时')
  })

  it('第 3 步剧痛触发实时红旗、纯术语提问不污染补充说明，且第 5 步未点选过敏史绝不脑补为无过敏', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onAssist = vi.fn().mockImplementation(async (input: { mode: string }) => {
      if (input.mode === 'interject') {
        return {
          mode: 'interject',
          source: 'llm',
          explanation: '「压榨感」就是胸口像压着石头一样发紧，可继续点选卡片。',
          capturedNote: '',
          redFlags: [],
        }
      }
      return { mode: 'followups', source: 'rules', groups: [], redFlags: [] }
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

    fireEvent.click(screen.getByRole('button', { name: /胸痛 \/ 胸口发紧/ }))
    fireEvent.click(screen.getByRole('button', { name: /下一步：点选不适部位/ }))
    fireEvent.click(screen.getByRole('button', { name: /确定部位，下一步/ }))

    // 第 3 步拖至 9 分即刻触发红旗熔断横幅
    fireEvent.change(screen.getByLabelText('不适严重程度评分（0到10分）'), { target: { value: '9' } })
    expect(screen.getByRole('alert').textContent).toContain('极剧烈疼痛')

    fireEvent.click(screen.getByRole('button', { name: /下一步：关键鉴别追问/ }))

    // 第 4 步纯名词提问返回空 capturedNote -> 不污染 freeNote
    fireEvent.change(screen.getByLabelText('提问医学词汇或补充病情'), { target: { value: '什么是压榨感？' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByText(/胸口像压着石头一样发紧/)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: /最后一步：安全底线/ }))
    // 第 5 步不点任何过敏选项直接提交 -> allergyStatus 必须保持 unanswered，绝不脑补 none-known
    fireEvent.click(screen.getByRole('button', { name: '确认提交给医生' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    const payload = onSubmit.mock.calls[0]?.[0]
    expect(payload.content.allergyStatus).toBe('unanswered')
    expect(payload.content.freeNote).toBeUndefined()
  })
})
