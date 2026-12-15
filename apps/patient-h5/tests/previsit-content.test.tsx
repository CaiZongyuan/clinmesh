import type { PrevisitIntakeView } from '@clinmesh/contracts/patient-channel'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrevisitContent } from '../src/previsit-content.tsx'

const BASE_VIEW: PrevisitIntakeView = {
  context: {
    departmentId: 'department-cardiology',
    departmentNameZh: '心血管内科',
    departmentNameEn: 'Cardiology',
    visitKind: 'revisit',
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

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PrevisitContent 一期占位内容与交互边界', () => {
  it('展示复诊标签、支持切换家属称呼并允许空主诉直接提前交卷', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={onSubmit}
        view={BASE_VIEW}
      />,
    )

    expect(screen.getByText('心血管内科')).toBeTruthy()
    expect(screen.getByText('复诊')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    expect(screen.getByLabelText('患者最主要的不适（必填）')).toBeTruthy()

    // 允许不填主诉直接点击「先提交，进诊室当面说」
    fireEvent.click(screen.getByRole('button', { name: '先提交，进诊室当面说' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onSubmit).toHaveBeenCalledWith({
      action: 'submit',
      expectedRevision: 0,
      respondent: 'family',
      content: {
        kind: 'placeholder-v1',
        chiefComplaint: '',
        submittedEarly: true,
      },
    })
  })

  it('已提交并命中红旗时展示紧急就医警示与完成回执，支持点击修改后重新提交', () => {
    render(
      <PrevisitContent
        busy={false}
        error=""
        onSubmit={vi.fn().mockResolvedValue(true)}
        view={{
          ...BASE_VIEW,
          status: 'submitted',
          revision: 1,
          respondent: 'self',
          content: {
            kind: 'placeholder-v1',
            chiefComplaint: '持续胸痛 2 小时',
            supplementalNotes: '伴大汗',
          },
          summary: '本人填写 · 主诉：持续胸痛 2 小时',
          redFlags: ['胸痛'],
          submittedAt: '2026-08-24T09:00:00.000Z',
        }}
      />,
    )

    expect(screen.getByRole('alert').textContent).toContain('请立即前往分诊台或急诊就医')
    expect(screen.getByText('已提交给接诊医生')).toBeTruthy()
    expect(screen.getByText('本人填写 · 主诉：持续胸痛 2 小时')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '修改后重新提交' }))
    expect((screen.getByLabelText('您最主要的不适（必填）') as HTMLTextAreaElement).value).toBe('持续胸痛 2 小时')
  })
})
