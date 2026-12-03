// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PendingIndicationLine } from './pending-indication-line.tsx'

const bundle = (pendingIndications?: unknown) => ({
  blockedAuditCount: 0, cards: [], evaluatedAt: '2026-11-28T10:00:00+08:00', historicalReplay: null, llmInvocationCount: 0,
  sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient', ...(pendingIndications === undefined ? {} : { pendingIndications }),
})

function setup(body: unknown, target: ComponentProps<typeof PendingIndicationLine>['target'] = { caseId: 'case-1', kind: 'outpatient' }) {
  const fetchMock = vi.fn(async () => Response.json(body))
  vi.stubGlobal('fetch', fetchMock)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><PendingIndicationLine catalogItemId="svc-cta" scope="s" target={target} /></QueryClientProvider>)
  return fetchMock
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('PendingIndicationLine', () => {
  it('reads the order-sign preview for the pending item and shows the server 缺项待补 message without blocking', async () => {
    const fetchMock = setup(bundle([{ catalogItemId: 'svc-cta', messageZh: '缺项待补：先做心电图和肌钙蛋白，再判断冠状动脉 CTA 适应证', missingInputs: ['心电图'], orderDisplay: '冠状动脉 CTA' }]))
    expect((await screen.findByText(/缺项待补：先做心电图和肌钙蛋白/)).closest('[data-pending-indication]')).toBeTruthy()
    const url = String((fetchMock.mock.calls[0] as unknown[])[0])
    expect(url).toContain('/api/his/v1/doctor/cases/case-1/clinical-prompts')
    expect(url).toContain('timing=order-sign')
    expect(url).toContain('catalogItemId=svc-cta')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('reads the same preview for an inpatient admission', async () => {
    const fetchMock = setup(bundle([{ catalogItemId: 'svc-cta', messageZh: '缺项待补：先做心电图', missingInputs: ['心电图'], orderDisplay: '冠状动脉 CTA' }]), { admissionId: 'adm-1', kind: 'inpatient' })
    expect(await screen.findByText(/缺项待补：先做心电图/)).toBeTruthy()
    const url = String((fetchMock.mock.calls[0] as unknown[])[0])
    expect(url).toContain('/api/his/v1/inpatient/admissions/adm-1/clinical-prompts')
    expect(url).toContain('timing=order-sign')
    expect(url).toContain('catalogItemId=svc-cta')
  })

  it('renders nothing when the preview has no pending indication', async () => {
    const fetchMock = setup(bundle())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(document.querySelector('[data-pending-indication]')).toBeNull()
  })
})
