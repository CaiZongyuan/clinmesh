// @vitest-environment jsdom
import { orderSetDraftBundleSchema, type OrderSetDraftBundle } from '@clinmesh/contracts/order-set-templates'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OrderSetFeedbackBanner,
  OrderSetQuickChips,
  useOrderSetApplier,
  type OrderSetOption,
} from './order-set-selector.tsx'

const sha = 'b'.repeat(64)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function bundleFor(id: string, titleZh: string, extraFlagged = false): OrderSetDraftBundle {
  return orderSetDraftBundleSchema.parse({
    drafts: [{
      counts: { excluded: extraFlagged ? 1 : 0, needsReview: 0, ready: 1, unavailable: 0 },
      fingerprint: sha,
      items: [
        {
          candidate: {
            catalogItemId: 'hospital-lab-hs-ctni',
            catalogVersion: 1,
            display: '高敏心肌肌钙蛋白I测定',
            indicationCode: 'clinical-evaluation',
            indicationCodes: ['clinical-evaluation'],
            kind: 'laboratory',
            outpatientBilling: {
              currency: 'CNY',
              effectiveOn: '2026-08-24',
              id: 'outpatient-charge-hs-ctni',
              priceFen: 8000,
              source: 'synthetic-outpatient-investigation-2026-10-26-v1',
              unit: '项目',
              version: 1,
            },
            priceFen: 8000,
          },
          disposition: 'ready',
          key: 'hs-ctni',
          kind: 'laboratory',
          matchedCatalogId: 'hospital-lab-hs-ctni',
          reasons: [],
          titleZh: '高敏心肌肌钙蛋白 I',
        },
        ...(extraFlagged ? [{
          candidate: null,
          disposition: 'excluded' as const,
          key: 'beta-blocker',
          kind: 'medication' as const,
          matchedCatalogId: null,
          reasons: [{
            code: 'pulse-below-threshold' as const,
            messageZh: '心率 46 次/分 低于 50 次/分',
            observedValue: 46,
            severity: 'exclude' as const,
            sourceReference: null,
            threshold: 50,
          }],
          titleZh: '琥珀酸美托洛尔缓释片',
        }] : []),
      ],
      template: {
        descriptionZh: `${titleZh}说明`,
        fingerprint: sha,
        id,
        scopes: ['outpatient'],
        titleEn: titleZh,
        titleZh,
        version: '2026-12-25.r1',
      },
    }],
    evaluatedAt: '2026-12-25T10:00:00+08:00',
    patientFacts: {
      allergies: [],
      egfr: { missingInputs: ['serumCreatinine'], status: 'missing' },
      vitalSigns: { source: 'triage', status: 'missing' },
      weight: { status: 'missing' },
    },
    target: { caseId: 'synthetic-case', encounterId: 'enc-1', encounterVersion: '1', scope: 'outpatient' },
  })
}

function Harness({
  caseId = 'synthetic-case',
  onApply,
  options,
}: {
  caseId?: string | undefined
  onApply: (id: string) => { addedCount: number; reviewCount: number }
  options?: readonly OrderSetOption[] | undefined
}) {
  const applier = useOrderSetApplier({
    itemKinds: ['laboratory', 'examination', 'medication'],
    locale: 'zh-CN',
    onApply: draft => onApply(draft.template.id),
    options,
    target: { caseId, scope: 'outpatient' },
  })
  return (
    <div>
      <OrderSetQuickChips applier={applier} />
      <OrderSetFeedbackBanner applier={applier} />
    </div>
  )
}

describe('OrderSetQuickChips & OrderSetFeedbackBanner', () => {
  it('门诊 ≤3 个组套直接露出可点胶囊且无需展开/收起，点击后原地展示可关闭预筛回执', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(bundleFor('chest-pain-stat-workup', '胸痛首诊急查', true))))
    const applied: string[] = []
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Harness
          onApply={(id) => {
            applied.push(id)
            return { addedCount: 2, reviewCount: 0 }
          }}
        />
      </QueryClientProvider>,
    )

    expect(screen.queryByRole('button', { name: '套用组套' })).toBeNull()
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()

    const chip = screen.getByRole('button', { name: '套用组套 胸痛首诊急查' })
    expect(chip.hasAttribute('data-agent-responsibility')).toBe(true)

    const user = userEvent.setup()
    await user.click(chip)

    const status = await screen.findByRole('status')
    expect(applied).toEqual(['chest-pain-stat-workup'])
    expect(within(status).getByText(/已套用「胸痛首诊急查」：加入待开清单 2 项/)).toBeTruthy()
    expect(within(status).getByText('已按禁忌剔除')).toBeTruthy()
    expect(within(status).getByText(/心率 46 次\/分 低于 50 次\/分/)).toBeTruthy()

    await user.click(within(status).getByRole('button', { name: '关闭组套提示' }))
    expect(screen.queryByRole('status')).toBeNull()

    // 再次点击组套胶囊时重新展示最新预筛回执。
    await user.click(chip)
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
    client.clear()
  })

  it('组套超过 3 个时保留前 2 个直出胶囊，余项收入点即关轻弹层并保持人工责任锁', async () => {
    const customOptions: OrderSetOption[] = [
      { id: 'chest-pain-stat-workup', itemKinds: ['laboratory'], scopes: ['outpatient'], titleEn: 'Set 1', titleZh: '组套一' },
      { id: 'cad-admission-baseline', itemKinds: ['laboratory'], scopes: ['outpatient'], titleEn: 'Set 2', titleZh: '组套二' },
      { id: 'cin-perioperative-hydration', itemKinds: ['laboratory'], scopes: ['outpatient'], titleEn: 'Set 3', titleZh: '组套三' },
      { id: 'cad-pci-secondary-prevention', itemKinds: ['laboratory'], scopes: ['outpatient'], titleEn: 'Set 4', titleZh: '组套四' },
    ]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('cad-pci-secondary-prevention')) return Response.json(bundleFor('cad-pci-secondary-prevention', '组套四'))
      return Response.json(bundleFor('chest-pain-stat-workup', '组套一'))
    }))
    const applied: string[] = []
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Harness
          onApply={(id) => {
            applied.push(id)
            return { addedCount: 1, reviewCount: 0 }
          }}
          options={customOptions}
        />
      </QueryClientProvider>,
    )

    expect(screen.getByRole('button', { name: '套用组套 组套一' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '套用组套 组套二' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '套用组套 组套三' })).toBeNull()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '更多组套 (2)' }))
    const overflowBtn = await screen.findByRole('button', { name: '套用组套 组套四' })
    expect(overflowBtn.hasAttribute('data-agent-responsibility')).toBe(true)

    await user.click(overflowBtn)
    await waitFor(() => expect(applied).toEqual(['cad-pci-secondary-prevention']))
    await waitFor(() => expect(screen.queryByRole('button', { name: '套用组套 组套四' })).toBeNull())
    expect(await screen.findByRole('status')).toBeTruthy()
    client.clear()
  })

  it('预筛读取失败时以内联告警条呈现并支持手动关闭', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'INTERNAL_ERROR', message: '服务暂不可用' }), { status: 500 })))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Harness onApply={() => ({ addedCount: 0, reviewCount: 0 })} />
      </QueryClientProvider>,
    )

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '套用组套 胸痛首诊急查' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('组套预筛读取失败')

    await user.click(within(alert).getByRole('button', { name: '关闭组套提示' }))
    expect(screen.queryByRole('alert')).toBeNull()
    client.clear()
  })

  it('切换病例后清空旧回执且切回原病例不再重现历史回执', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(bundleFor('chest-pain-stat-workup', '胸痛首诊急查'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const onApply = () => ({ addedCount: 1, reviewCount: 0 })
    const view = render(
      <QueryClientProvider client={client}>
        <Harness caseId="case-a" onApply={onApply} />
      </QueryClientProvider>,
    )

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '套用组套 胸痛首诊急查' }))
    expect(await screen.findByRole('status')).toBeTruthy()

    view.rerender(
      <QueryClientProvider client={client}>
        <Harness caseId="case-b" onApply={onApply} />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())

    view.rerender(
      <QueryClientProvider client={client}>
        <Harness caseId="case-a" onApply={onApply} />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('status')).toBeNull()
    client.clear()
  })
})
