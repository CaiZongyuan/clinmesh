// @vitest-environment jsdom
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ReportTimeNotice } from './report-time-notice.tsx'

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

function buildDetail(
  caseId: string,
  timeAdvances: Array<{ calibration?: boolean; minutes: number; occurredAt: string; title: string }>,
) {
  return doctorCaseDetailSchema.parse({
    registrationNumber: null,
    caseId,
    allergies: [],
    priorFacts: [],
    presentation: null,
    status: 'first-visit',
    taskId: 'task-clock',
    taskVersion: '1',
    patient: {
      id: 'patient-clock',
      identifier: 'SYN-CLOCK',
      name: '合成时钟患者',
      gender: 'male',
      birthDate: '1970-01-01',
      synthetic: true,
      versionId: '1',
    },
    encounter: { id: 'encounter-clock', status: 'in-progress', versionId: '1' },
    consultation: { version: 1, turns: [] },
    timeAdvances,
  })
}

describe('ReportTimeNotice 报告快进提示', () => {
  it('并行等待仅写入两条快进记录（15、165 分钟）时只说明快进时长与报告已回传，不推算报告份数', () => {
    const detail = buildDetail('case-parallel-notice', [
      {
        minutes: 15,
        occurredAt: '2026-12-21T04:15:00.000Z',
        title: '时间快进：等待常规十二导联心电图回报',
      },
      {
        minutes: 165,
        occurredAt: '2026-12-21T07:00:00.000Z',
        title: '时间快进：等待白细胞计数回报',
      },
    ])
    render(<ReportTimeNotice detail={detail} />)
    const status = screen.getByRole('status')
    expect(status.textContent).toBe('时间已快进约 3 小时 · 检查报告已回传')
    expect(status.textContent).not.toMatch(/\d+\s*份/)
  })

  it('仅提示未读的非校准快进，单条 15 分钟显示分钟数且重复挂载不重复提示', () => {
    const calibrationOnly = buildDetail('case-calibration-notice', [
      {
        calibration: true,
        minutes: 30,
        occurredAt: '2026-12-21T04:30:00.000Z',
        title: '业务时间校准',
      },
    ])
    const { unmount } = render(<ReportTimeNotice detail={calibrationOnly} />)
    expect(screen.queryByRole('status')).toBeNull()
    unmount()

    const single = buildDetail('case-single-notice', [
      {
        minutes: 15,
        occurredAt: '2026-12-21T04:15:00.000Z',
        title: '时间快进：等待常规十二导联心电图回报',
      },
    ])
    const first = render(<ReportTimeNotice detail={single} />)
    expect(screen.getByRole('status').textContent).toBe('时间已快进约 15 分钟 · 检查报告已回传')
    first.unmount()

    render(<ReportTimeNotice detail={single} />)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
