// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import { inpatientPaymentsSchema } from '@clinmesh/contracts/inpatient-discharge'
import { InpatientActionOutlet, InpatientActionProvider } from '../../shell/inpatient-workspace-actions.tsx'
import { InpatientChargeList } from './inpatient-charges.tsx'
import { InpatientFunding } from './inpatient-funding.tsx'

afterEach(() => {
  cleanup()
})

describe('InpatientChargeList high-risk confirmation markers', () => {
  it('marks charge reversal button with data-agent-confirm and gates it via agent allow', async () => {
    const mutate = vi.fn()
    const write = {
      blocked: false,
      mutation: { mutate },
    } as unknown as NonNullable<Parameters<typeof InpatientChargeList>[0]['write']>

    render(
      <InpatientChargeList
        locale="zh-CN"
        write={write}
        data={{
          admissionId: 'admission-1',
          financialStatus: 'open',
          chargesFen: 12000,
          charges: [{
            id: 'charge-1',
            kind: 'service',
            sourceId: 'order-1',
            organizationId: 'org-inpatient',
            label: '合成监护费',
            serviceDate: '2026-08-24',
            virtualTime: '2026-08-24T09:00:00+08:00',
            amountFen: 12000,
            version: 1,
          }],
        }}
      />,
    )

    const reverseButton = screen.getByRole('button', { name: '退费' })
    expect(reverseButton.getAttribute('data-agent-confirm')).toBe('退费')

    const prompts: string[] = []
    let allowHighRisk = false
    const agent = createAgent({
      allow: (step) => {
        if (!step.confirm) return true
        prompts.push(step.confirm)
        return allowHighRisk
      },
    })

    const fill = await agent.act({
      steps: [{ ref: '退费理由', action: 'setValue', args: ['错记监护费需冲正'] }],
    })
    expect(fill.ok).toBe(true)

    const denied = await agent.act({
      steps: [{ ref: '退费', action: 'press' }],
    })
    expect(denied.ok).toBe(false)
    expect(prompts).toEqual(['退费'])
    expect(mutate).not.toHaveBeenCalled()

    allowHighRisk = true
    const approved = await agent.act({
      steps: [{ ref: '退费', action: 'press' }],
    })
    expect(approved.ok).toBe(true)
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({
      operation: 'inpatient.charge.reverse',
      input: {
        admissionId: 'admission-1',
        chargeId: 'charge-1',
        expectedChargeVersion: 1,
        reason: '错记监护费需冲正',
      },
    })
  })

  it('marks inpatient payment/refund recovery buttons with data-agent-confirm', () => {
    const admission = inpatientAdmissionSchema.parse({
      id: 'admission-1',
      patientId: 'patient-1',
      patientName: '合成住院患者',
      inpatientNumber: 'ZY-1001',
      admissionRoute: 'direct',
      wardId: 'ward-general',
      organizationId: 'org-inpatient',
      status: 'admitted',
      financialStatus: 'open',
      recordStatus: 'open',
      registeredAt: '2026-08-24T08:00:00+08:00',
      depositFen: 10000,
      chargesFen: 12000,
      versionId: '1',
    })
    const statement = inpatientPaymentsSchema.parse({
      admissionId: 'admission-1',
      depositFen: 10000,
      supplementFen: 0,
      refundedFen: 0,
      remainingFen: 2000,
      pendingCount: 2,
      sources: [],
      payments: [{
        paymentId: 'pay-ambiguous-1',
        admissionId: 'admission-1',
        kind: 'deposit',
        amountFen: 5000,
        tenders: [{ method: 'cash', amountFen: 5000 }],
        initialOutcome: 'ambiguous',
        outcome: 'ambiguous',
        correlationId: 'corr-pay-1',
        resolvedAt: null,
        version: 1,
        createdAt: '2026-08-24T09:00:00+08:00',
      }],
      refunds: [{
        refundId: 'ref-ambiguous-1',
        sourceKind: 'inpatient-deposit',
        sourceId: 'pay-ambiguous-1',
        basisId: 'inpatient-deposit:pay-ambiguous-1',
        ownerKind: 'inpatient',
        ownerId: 'admission-1',
        amountFen: 1000,
        tenders: [{ method: 'cash', amountFen: 1000 }],
        initialOutcome: 'ambiguous',
        outcome: 'ambiguous',
        correlationId: 'corr-ref-1',
        resolvedAt: null,
        version: 1,
        createdAt: '2026-08-24T09:05:00+08:00',
      }],
    })
    const write = {
      blocked: false,
      mutation: { isPending: false, isSuccess: false, data: undefined, error: null, mutate: vi.fn(), reset: vi.fn() },
    } as unknown as Parameters<typeof InpatientFunding>[0]['write']

    render(
      <InpatientActionProvider stage="fees">
        <InpatientFunding admission={admission} statement={statement} locale="zh-CN" write={write} collect={false} stage="fees" />
        <InpatientActionOutlet />
      </InpatientActionProvider>,
    )

    expect(screen.getByRole('button', { name: '查询原收款' }).getAttribute('data-agent-confirm')).toBe('查询原收款')
    expect(screen.getByRole('button', { name: '查询原退款' }).getAttribute('data-agent-confirm')).toBe('查询原退款')
    expect(screen.getByRole('button', { name: '查询原支付结果' }).getAttribute('data-agent-confirm')).toBe('查询原支付结果')
  })
})
