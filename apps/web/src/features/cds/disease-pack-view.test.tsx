// @vitest-environment jsdom
import { clinicalOverrideReasonSchema } from '@clinmesh/contracts/clinical-quality'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PackRowDismissForm, PackSourceTag, packSourceLabel } from './disease-pack-view.tsx'

afterEach(cleanup)

describe('PackSourceTag and packSourceLabel', () => {
  it('shows the pack titleZh from data, with the purpose when given', () => {
    const packs = [{ packId: 'p-1', titleZh: '某专病包' }, { packId: 'p-2', titleZh: '另一个包' }]
    expect(packSourceLabel(packs, 'p-2')).toBe('另一个包')
    expect(packSourceLabel(packs, 'missing')).toBeNull()
    expect(packSourceLabel(packs, null)).toBeNull()
    render(<PackSourceTag purposeZh="排查心梗" titleZh="某专病包" />)
    expect(screen.getByText('某专病包 · 排查心梗')).toBeTruthy()
  })
})

describe('PackRowDismissForm', () => {
  const setup = () => {
    const onSubmit = vi.fn()
    render(<PackRowDismissForm locale="zh-CN" onCancel={() => undefined} onSubmit={onSubmit} />)
    return { onSubmit, submit: screen.getByRole('button', { name: '确认不采纳' }) as HTMLButtonElement }
  }

  it('prefills a default reason and note so clinicians can confirm directly, while still rejecting notes shorter than 4 characters', () => {
    const { onSubmit, submit } = setup()
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    expect(onSubmit).toHaveBeenCalledWith({
      note: '结合当前临床评估，暂不需执行该项',
      reasonCode: 'clinical-judgement',
    })
    onSubmit.mockClear()
    fireEvent.change(screen.getByLabelText(/医学说明/), { target: { value: '太短' } })
    expect(submit.disabled).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('offers the contract override reasons and submits reasonCode plus trimmed note', async () => {
    const user = userEvent.setup()
    const { onSubmit, submit } = setup()
    await user.click(screen.getByLabelText('不采纳原因'))
    expect(await screen.findAllByRole('option')).toHaveLength(clinicalOverrideReasonSchema.options.length)
    await user.click(screen.getAllByRole('option')[4]!)
    fireEvent.change(screen.getByLabelText(/医学说明/), { target: { value: '  患者已外院复查  ' } })
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    expect(onSubmit).toHaveBeenCalledWith({ note: '患者已外院复查', reasonCode: clinicalOverrideReasonSchema.options[4] })
  })

  it('rejects a note longer than 500 characters', async () => {
    const user = userEvent.setup()
    const { submit } = setup()
    await user.click(screen.getByLabelText('不采纳原因'))
    await user.click((await screen.findAllByRole('option'))[0]!)
    fireEvent.change(screen.getByLabelText(/医学说明/), { target: { value: '长'.repeat(501) } })
    expect(submit.disabled).toBe(true)
  })
})
