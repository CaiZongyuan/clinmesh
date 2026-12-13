// @vitest-environment jsdom
import type { InpatientAdmission } from '@clinmesh/contracts/inpatient'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InpatientDoctorPatientList } from './inpatient-doctor-patient-list.tsx'

function admission(overrides: Partial<InpatientAdmission>): InpatientAdmission {
  return {
    id: 'adm-1',
    patientId: 'patient-1',
    patientName: '张伟',
    patientGender: 'male',
    patientBirthDate: '1970-01-01',
    inpatientNumber: 'IP-2026-0001',
    status: 'admitted',
    financialStatus: 'open',
    recordStatus: 'open',
    wardId: 'ward-cardiology',
    bedId: 'bed-1',
    admittedAt: '2026-12-10T01:00:00.000Z',
    depositFen: 0,
    chargesFen: 0,
    outstandingFen: 0,
    versionId: '1',
    ...overrides,
  } as InpatientAdmission
}

afterEach(() => {
  cleanup()
})

describe('InpatientDoctorPatientList', () => {
  it('distinguishes multiple admissions for the same patient with inpatientNumber and data-agent-selection while keeping single-admission label intact', () => {
    const onSelect = vi.fn()
    const first = admission({ id: 'adm-1', inpatientNumber: 'IP-2026-0001', bedId: 'bed-1' })
    const second = admission({ id: 'adm-2', inpatientNumber: 'IP-2026-0002', bedId: 'bed-2' })
    const other = admission({ id: 'adm-3', patientId: 'patient-2', patientName: '李敏', inpatientNumber: 'IP-2026-0003', bedId: 'bed-3' })

    render(
      <InpatientDoctorPatientList
        admissions={[first, second, other]}
        viewedId="adm-1"
        catalog={undefined}
        virtualTime="2026-12-12T01:00:00.000Z"
        locale="zh-CN"
        onSelect={onSelect}
      />,
    )

    const firstBtn = screen.getByRole('button', { name: '查看张伟（IP-2026-0001）' })
    const secondBtn = screen.getByRole('button', { name: '查看张伟（IP-2026-0002）' })
    const otherBtn = screen.getByRole('button', { name: '查看李敏' })

    expect(firstBtn.getAttribute('data-agent-selection')).toBe('adm-1')
    expect(secondBtn.getAttribute('data-agent-selection')).toBe('adm-2')
    expect(otherBtn.getAttribute('data-agent-selection')).toBe('adm-3')
    expect(firstBtn.textContent).toContain('0001')
    expect(secondBtn.textContent).toContain('0002')

    fireEvent.click(secondBtn)
    expect(onSelect).toHaveBeenCalledWith('adm-2')
  })
})
