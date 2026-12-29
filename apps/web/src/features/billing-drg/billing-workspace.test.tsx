// @vitest-environment jsdom
import { billingQueueSchema, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { BillingWorkspace } from './billing-workspace.tsx'
import { multiChargeDraftStorage } from './billing-multi-charge-draft.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('合并原款快捷入口先审阅同一整笔原款，确认后才查询', async () => {
  sessionStorage.clear()
  const session: SessionContext = {
    actor: { actorId: 'cashier', epoch: 'billing-recovery-review', locationId: 'cashier', organizationId: 'hospital',
      practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' },
  }
  const patient = { id: 'patient', identifier: 'SYN-BILL', name: '合成收费患者', synthetic: true, versionId: '1' }
  const item = billingQueueSchema.parse({ page: 1, pageSize: 20, total: 1, items: [{
    accountId: 'account', amountFen: 800, caseId: 'case', category: 'laboratory', chargeItemId: 'lab', chargeVersion: 2,
    descriptionEn: 'Laboratory', descriptionZh: '合成检验', encounterId: 'encounter', patient, status: 'ambiguous',
    lines: [{ descriptionEn: 'Laboratory', descriptionZh: '合成检验', quantity: 1, sourceReference: 'ServiceRequest/synthetic', subtotalFen: 800, unitPriceFen: 800 }],
  }] }).items[0]!
  const allocations = [{ chargeItemId: 'lab', amountFen: 800 }, { chargeItemId: 'imaging', amountFen: 1200 }]
  const recoveries: Array<{ path: string; body: unknown }> = []
  const charges = allocations.map((allocation, index) => ({ ...allocation, category: index === 0 ? 'laboratory' : 'imaging',
    chargeVersion: 2, descriptionEn: index === 0 ? 'Laboratory' : 'Imaging', descriptionZh: index === 0 ? '合成检验' : '合成放射',
    paidFen: 0, insuranceFen: 0, remainingFen: allocation.amountFen, status: 'ambiguous' }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(session)
    if (url.pathname === '/api/his/v1/billing/queue') return Response.json({ page: 1, pageSize: 20, total: 1, items: [item] })
    if (url.pathname === '/api/his/v1/billing/cases/case') return Response.json({
      accountId: 'account', caseId: 'case', encounterId: 'encounter', patient, charges, paidFen: 0, totalFen: 2000, remainingFen: 2000,
      payments: [{ kind: 'multi-charge', paymentId: 'original-payment', version: 1, initialOutcome: 'ambiguous', outcome: 'ambiguous',
        correlationId: 'synthetic', previewId: 'preview', createdAt: '2026-11-10T00:00:00.000Z', resolvedAt: null, amountFen: 2000,
        allocations, tenders: [{ method: 'cash', amountFen: 2000 }] }],
      paymentsPagination: { page: 1, pageSize: 20, total: 1 },
    })
    if (url.pathname.endsWith('/recover-multi-charge')) {
      recoveries.push({ path: url.pathname, body: JSON.parse(String(options?.body)) })
      return Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: '合成版本变化' } }, { status: 409 })
    }
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    render(<QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
    const user = userEvent.setup()
    const shortcut = within(await screen.findByRole('region', { name: '当前操作' }))
    await user.click(await shortcut.findByRole('button', { name: '查询原合并收款' }))
    expect(recoveries).toEqual([])
    const history = screen.getByRole('region', { name: getWorkspaceMessages('zh-CN').paymentHistory })
    const review = within(history).getByRole('region', { name: getWorkspaceMessages('zh-CN').recoverPayment })
    const original = review.parentElement!
    expect(within(original).getByText('合成检验')).toBeTruthy()
    expect(within(original).getByText('合成放射')).toBeTruthy()
    await user.click(within(review).getByRole('button', { name: '取消' }))
    expect(recoveries).toEqual([])
    await user.click(shortcut.getByRole('button', { name: '查询原合并收款' }))
    const reopened = within(history).getByRole('region', { name: getWorkspaceMessages('zh-CN').recoverPayment })
    const recoverMultiConfirm = within(reopened).getByRole('button', { name: '查询原合并收款' })
    expect(recoverMultiConfirm.getAttribute('data-agent-confirm')).toBe('查询原合并收款')
    await user.click(recoverMultiConfirm)
    await waitFor(() => expect(recoveries).toEqual([{
      path: '/api/his/v1/payments/original-payment/actions/recover-multi-charge',
      body: { expectedVersions: { 'ChargeItem/lab': '2', 'ChargeItem/imaging': '2' }, input: { expectedPaymentVersion: 1 } },
    }]))
  } finally { client.clear() }
})

it.each([
  ['completed', false, 'ambiguous'], ['missing', false, 'ambiguous'], ['completed', true, 'ambiguous'], ['missing', true, 'ambiguous'],
  ['completed', true, 'success'], ['missing', true, 'success'],
  ['normal-late', true, 'success'],
  ['read-failure', true, 'success'], ['corrupt-draft', true, 'success'],
] as const)('整笔确认响应丢失后按原回执恢复：%s，另一个患者已选中=%s，结果=%s', async (receipt, otherSelected, outcome) => {
  sessionStorage.clear()
  const session: SessionContext = { actor: { actorId: 'cashier', epoch: `money-recovery-${receipt}-${otherSelected}-${outcome}`, locationId: 'cashier', organizationId: 'hospital',
    practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' } }
  const patient = { id: 'patient', identifier: 'SYN-BILL', name: '合成收费患者', synthetic: true, versionId: '1' }
  const item = billingQueueSchema.parse({ page: 1, pageSize: 20, total: 1, items: [{ accountId: 'account', amountFen: 800,
    caseId: 'case', category: 'laboratory', chargeItemId: 'lab', chargeVersion: 1, descriptionEn: 'Laboratory', descriptionZh: '合成检验', encounterId: 'encounter',
    lines: [{ descriptionEn: 'Laboratory', descriptionZh: '合成检验', quantity: 1, sourceReference: 'ServiceRequest/synthetic', subtotalFen: 800, unitPriceFen: 800 }], patient, status: 'billable' }] }).items[0]!
  const otherItem = { ...item, caseId: 'other-case', chargeItemId: 'other-charge', encounterId: 'other-encounter',
    patient: { ...patient, id: 'other-patient', name: '合成另一患者', identifier: 'SYN-OTHER' } }
  const charges = ['lab', 'lab2'].map(chargeItemId => ({ amountFen: 800, category: 'laboratory', chargeItemId, chargeVersion: 1,
    descriptionZh: `合成检验${chargeItemId}`, descriptionEn: 'Laboratory', paidFen: 0, insuranceFen: 0, remainingFen: 800, status: 'billable' }))
  const preview = { auditId: 'preview', effects: [], requestId: 'preview', warnings: [], data: { amountFen: 1600, caseId: 'case', patientId: 'patient', encounterId: 'encounter',
    charges: charges.map(charge => ({ ...charge, status: undefined, collectionAmountFen: 800 })), channel: 'synthetic-payment', commitToken: 'synthetic-token-multi',
    expectedOutcome: outcome, expiresAt: new Date(Date.now() + 300_000).toISOString(), previewId: 'preview', totalFen: 1600, paidFen: 0,
    insuranceFen: 0, remainingFen: 1600, tenders: [{ method: 'cash', amountFen: 1600 }] } }
  const confirmed = { auditId: 'confirm', effects: [], requestId: 'confirm', warnings: [], data: { kind: 'multi-charge', paymentId: 'payment', version: 1,
    caseId: 'case', patientId: 'patient', encounterId: 'encounter', amountFen: 1600, outcome, tenders: [{ method: 'cash', amountFen: 1600 }],
    allocations: charges.map(charge => ({ chargeItemId: charge.chargeItemId, amountFen: 800, chargeVersion: 2,
      remainingFen: outcome === 'success' ? 0 : 800, status: outcome === 'success' ? 'paid' : outcome })) } }
  const originalStorage = multiChargeDraftStorage(session, { caseId: 'case', patientId: 'patient', encounterId: 'encounter' })
  const otherStorage = multiChargeDraftStorage(session, { caseId: otherItem.caseId, patientId: otherItem.patient.id, encounterId: otherItem.encounterId })
  const otherActorStorage = multiChargeDraftStorage({ ...session, actor: { ...session.actor, practitionerRoleId: 'another-cashier-role' } },
    { caseId: 'case', patientId: 'patient', encounterId: 'encounter' })
  const originalDraft = { selectedChargeIds: ['lab', 'lab2', 'remaining-charge'], simulatorRule: 'success' as const,
    tenderAmounts: { cash: '20.00' }, filter: '原患者剩余私稿', page: 3 }
  const otherDraft = { selectedChargeIds: ['other-charge', 'other-second'], simulatorRule: 'decline' as const,
    tenderAmounts: { 'bank-card': '8.00' }, filter: '另一患者私稿', page: 2 }
  const sends: Array<{ key: string; body: unknown }> = []
  let releaseConfirm: (response: Response) => void = () => undefined
  const deferredConfirm = new Promise<Response>(resolve => { releaseConfirm = resolve })
  let otherBillRead = false
  let visible = true
  let draftReadDenied = receipt === 'read-failure'
  let discardReceiptMissing = false
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(session)
    if (url.pathname === '/api/his/v1/billing/queue') {
      const items = visible ? (receipt === 'normal-late' ? [item, otherItem] : [item]) : otherSelected ? [otherItem] : []
      return Response.json({ page: 1, pageSize: 20, total: items.length, items })
    }
    if (url.pathname === '/api/his/v1/billing/cases/other-case') {
      otherBillRead = true
      return Response.json({ ...otherItem, charges: [{ ...charges[0], chargeItemId: 'other-charge' }],
        payments: [], paymentsPagination: { page: 1, pageSize: 20, total: 0 }, paidFen: 0, totalFen: 800, remainingFen: 800 })
    }
    if (url.pathname === '/api/his/v1/billing/cases/case') return Response.json({ accountId: 'account', caseId: 'case', encounterId: 'encounter', patient, charges,
      payments: [], paymentsPagination: { page: 1, pageSize: 20, total: 0 }, paidFen: 0, totalFen: 1600, remainingFen: 1600 })
    if (url.pathname.endsWith('/preview-multi-charge')) return Response.json(preview)
    if (url.pathname.endsWith('/confirm-multi-charge')) {
      sends.push({ key: new Headers(options?.headers).get('idempotency-key')!, body: JSON.parse(String(options?.body)) })
      visible = false
      if (receipt === 'normal-late') return deferredConfirm
      if (sends.length === 1) throw new TypeError('synthetic lost confirmation')
      return Response.json(confirmed)
    }
    if (url.pathname === '/api/his/v1/command-receipts') {
      expect(url.searchParams.get('operationId')).toBe('payment.multi-charge.confirm')
      expect(url.searchParams.get('idempotencyKey')).toBe(sends[0]!.key)
      return receipt === 'missing' || discardReceiptMissing ? Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '原回执尚未创建' } }, { status: 404 })
        : Response.json({ status: 'completed', operationId: 'payment.multi-charge.confirm', idempotencyKey: sends[0]!.key, response: confirmed })
    }
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const user = userEvent.setup()
    const view = () => <QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>
    render(view())
    await user.click(await screen.findByRole('button', { name: '选择多项收费' }))
    const collectionDialog = within(screen.getByRole('dialog'))
    await user.click(collectionDialog.getByRole('button', { name: '全选本页可收费项目' }))
    await user.click(collectionDialog.getByRole('button', { name: '预览合并收费' }))
    await user.click(await collectionDialog.findByRole('button', { name: '确认合并收款' }))
    if (receipt === 'normal-late') {
      await waitFor(() => expect(sends).toHaveLength(1))
      cleanup(); client.clear()
    } else {
      await within(screen.getByRole('dialog')).findByText('操作失败')
      cleanup(); client.clear()
    }
    if (outcome === 'success') {
      originalStorage.save(originalDraft)
      otherStorage.save(otherDraft)
      otherActorStorage.save(originalDraft)
      if (receipt === 'corrupt-draft') sessionStorage.setItem(originalStorage.key, '{unreadable-original-draft')
      if (receipt === 'read-failure') {
        const getItem = Storage.prototype.getItem
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
          if (key === originalStorage.key && draftReadDenied) throw new DOMException('合成私稿暂不可读', 'SecurityError')
          return getItem.call(this, key)
        })
      }
    } else {
      for (const key of Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.multi-charge-draft:'))) sessionStorage.setItem(key, '{damaged-draft')
    }
    if (receipt === 'normal-late') {
      render(view())
      await screen.findAllByText('合成另一患者')
      await waitFor(() => expect(otherBillRead).toBe(true))
      await act(async () => { releaseConfirm(Response.json(confirmed)); await deferredConfirm })
    } else {
      render(view())
      if (otherSelected) await screen.findAllByText('合成另一患者')
      const recoverPendingBtn = await screen.findByRole('button', { name: '查询原合并收款操作' })
      expect(recoverPendingBtn.getAttribute('data-agent-confirm')).toBe('查询原合并收款操作')
      await user.click(recoverPendingBtn)
    }
    if (receipt === 'read-failure' || receipt === 'corrupt-draft') {
      expect(sends).toHaveLength(1)
      draftReadDenied = false
      const retained = sessionStorage.getItem(originalStorage.key)
      expect(retained).not.toBeNull()
      await screen.findByRole('button', { name: '丢弃不可读原私稿' })
      if (receipt === 'read-failure') {
        expect(originalStorage.load()).toEqual({ failure: null, draft: originalDraft })
        await user.click(screen.getByRole('button', { name: '查询原合并收款操作' }))
      } else {
        expect(retained).toBe('{unreadable-original-draft')
        await user.click(screen.getByRole('button', { name: '丢弃不可读原私稿' }))
        expect(sessionStorage.getItem(originalStorage.key)).toBe(retained)
        discardReceiptMissing = true
        await user.click(screen.getByRole('button', { name: '确认丢弃原私稿并完成恢复' }))
        expect(sends).toHaveLength(1)
        expect(sessionStorage.getItem(originalStorage.key)).toBe(retained)
        discardReceiptMissing = false
        await user.click(screen.getByRole('button', { name: '查询原合并收款操作' }))
        await user.click(await screen.findByRole('button', { name: '丢弃不可读原私稿' }))
        await user.click(screen.getByRole('button', { name: '确认丢弃原私稿并完成恢复' }))
      }
    }
    if (otherSelected) {
      await waitFor(() => expect(screen.queryByRole('button', { name: '查询原合并收款操作' })).toBeNull())
      expect(screen.queryByText('合并收款结果待确认')).toBeNull()
      expect(screen.queryByText('合并收款成功')).toBeNull()
      expect(screen.getByRole('tab', { name: getWorkspaceMessages('zh-CN').pendingPayment }).getAttribute('aria-selected')).toBe('true')
      expect(screen.getAllByText('合成另一患者').length).toBeGreaterThan(0)
    } else await screen.findByText('合并收款结果待确认')
    expect(sends).toHaveLength(receipt === 'missing' ? 2 : 1)
    if (sends.length === 2) expect(sends[1]).toEqual(sends[0])
    if (outcome === 'success') {
      if (receipt === 'corrupt-draft') expect(sessionStorage.getItem(originalStorage.key)).toBeNull()
      else expect(originalStorage.load()).toEqual({ failure: null, draft: { ...originalDraft, selectedChargeIds: ['remaining-charge'] } })
      expect(otherStorage.load()).toEqual({ failure: null, draft: otherDraft })
      expect(otherActorStorage.load()).toEqual({ failure: null, draft: originalDraft })
      const selectCharges = screen.getByRole('button', { name: '选择多项收费' })
      await waitFor(() => expect(selectCharges.hasAttribute('disabled')).toBe(false))
      await user.click(selectCharges)
      const dialog = screen.getByRole('dialog')
      expect(within(dialog).getByLabelText('筛选费用')).toHaveProperty('value', otherDraft.filter)
      expect(within(dialog).getByLabelText('银行卡')).toHaveProperty('value', '8.00')
      await user.keyboard('{Escape}')
    }
    await user.click(screen.getByRole('tab', { name: getWorkspaceMessages('zh-CN').pendingPayment }))
  } finally { client.clear(); sessionStorage.clear() }
})

it.each(['completed', 'missing'] as const)('共享资金门禁在刷新后仍允许原患者查询多项预览，回执%s保留原键', async receipt => {
  sessionStorage.clear()
  const session: SessionContext = {
    actor: { actorId: 'cashier', epoch: `multi-recovery-${receipt}`, locationId: 'cashier', organizationId: 'hospital',
      practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' },
  }
  const item = billingQueueSchema.parse({ page: 1, pageSize: 20, total: 1, items: [{
    accountId: 'account', amountFen: 800, caseId: 'case', category: 'laboratory', chargeItemId: 'lab', chargeVersion: 1,
    descriptionEn: 'Laboratory', descriptionZh: '合成检验', encounterId: 'encounter',
    lines: [{ descriptionEn: 'Laboratory', descriptionZh: '合成检验', quantity: 1, sourceReference: 'ServiceRequest/synthetic', subtotalFen: 800, unitPriceFen: 800 }],
    patient: { id: 'patient', identifier: 'SYN-BILL', name: '合成收费患者', synthetic: true, versionId: '1' }, status: 'billable',
  }] }).items[0]!
  const charges = [{ ...item, paidFen: 0, insuranceFen: 0, remainingFen: 800 },
    { ...item, chargeItemId: 'imaging', chargeVersion: 2, category: 'imaging', descriptionZh: '合成放射', descriptionEn: 'Imaging', amountFen: 8000, paidFen: 0, insuranceFen: 0, remainingFen: 8000 }]
  const response = { auditId: 'audit-preview', effects: [], requestId: 'request-preview', warnings: [], data: {
    amountFen: 8800, caseId: 'case', patientId: 'patient', encounterId: 'encounter',
    charges: charges.map(charge => ({ chargeItemId: charge.chargeItemId, chargeVersion: charge.chargeVersion, category: charge.category, descriptionZh: charge.descriptionZh, descriptionEn: charge.descriptionEn,
      amountFen: charge.amountFen, paidFen: 0, insuranceFen: 0, remainingFen: charge.remainingFen, collectionAmountFen: charge.remainingFen })),
    channel: 'synthetic-payment', commitToken: 'synthetic-token', expectedOutcome: 'success', expiresAt: new Date(Date.now() + 300_000).toISOString(), previewId: 'preview-multi',
    totalFen: 8800, paidFen: 0, insuranceFen: 0, remainingFen: 8800, tenders: [{ method: 'cash', amountFen: 8800 }],
  } }
  const requests: Array<{ key: string; body: unknown }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(session)
    if (url.pathname === '/api/his/v1/billing/queue') return Response.json({ page: 1, pageSize: 20, total: 1, items: [item] })
    if (url.pathname === '/api/his/v1/billing/cases/case') return Response.json({ ...item, charges, payments: [], paymentsPagination: { page: 1, pageSize: 20, total: 0 }, paidFen: 0, totalFen: 8800, remainingFen: 8800 })
    if (url.pathname.endsWith('/preview-multi-charge')) {
      requests.push({ key: new Headers(options?.headers).get('idempotency-key') ?? '', body: JSON.parse(String(options?.body)) })
      if (requests.length === 1) throw new TypeError('synthetic lost response')
      return Response.json(response)
    }
    if (url.pathname === '/api/his/v1/command-receipts') {
      expect(url.searchParams.get('operationId')).toBe('payment.multi-charge.preview')
      expect(url.searchParams.get('idempotencyKey')).toBe(requests[0]!.key)
      return receipt === 'missing' ? Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '原回执尚未创建' } }, { status: 404 })
        : Response.json({ status: 'completed', operationId: 'payment.multi-charge.preview', idempotencyKey: requests[0]!.key, response })
    }
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const user = userEvent.setup()
    const view = () => <QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>
    render(view())
    await user.click(await screen.findByRole('button', { name: '选择多项收费' }))
    await user.click(screen.getByRole('button', { name: '全选本页可收费项目' }))
    await user.click(screen.getByRole('button', { name: '预览合并收费' }))
    await screen.findByText('操作失败')
    cleanup()
    render(view())
    await user.click(await screen.findByRole('button', { name: '选择多项收费' }))
    const dialog = await screen.findByRole('dialog', { name: '选择多项收费' })
    expect(within(dialog).getByRole('button', { name: '预览合并收费' }).hasAttribute('disabled')).toBe(true)
    await user.click(within(dialog).getByRole('button', { name: '查询原预览结果' }))
    await within(dialog).findByRole('region', { name: '合并收费预览' })
    expect(requests).toHaveLength(receipt === 'completed' ? 1 : 2)
    if (requests.length === 2) expect(requests[1]).toEqual(requests[0])
  } finally { client.clear(); sessionStorage.clear() }
})

it('多项私稿恢复选择和方式，清空选择与确认丢弃分开', async () => {
  sessionStorage.clear()
  const session: SessionContext = {
    actor: { actorId: 'cashier', epoch: 'billing-multi-draft', locationId: 'cashier', organizationId: 'hospital',
      practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' },
  }
  const item = billingQueueSchema.parse({ page: 1, pageSize: 20, total: 1, items: [{
    accountId: 'account', amountFen: 6800, caseId: 'case', category: 'laboratory', chargeItemId: 'charge', chargeVersion: 1,
    descriptionEn: 'Synthetic laboratory', descriptionZh: '合成检验', encounterId: 'encounter',
    lines: [{ descriptionEn: 'Synthetic laboratory', descriptionZh: '合成检验', quantity: 1, sourceReference: 'ServiceRequest/synthetic', subtotalFen: 6800, unitPriceFen: 6800 }],
    patient: { id: 'patient', identifier: 'SYN-BILL', name: '合成收费患者', synthetic: true, versionId: '1' }, status: 'billable',
  }] }).items[0]!
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/billing/queue') return Response.json({ page: 1, pageSize: 20, total: 1, items: [item] })
    if (url.pathname === '/api/his/v1/billing/cases/case') return Response.json({ ...item, charges: [{ ...item, paidFen: 0, remainingFen: 6800 }],
      payments: [], paymentsPagination: { page: 1, pageSize: 20, total: 0 }, paidFen: 0, totalFen: 6800, remainingFen: 6800 })
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const user = userEvent.setup()
    const view = () => <QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>
    render(view())
    await user.click(await screen.findByRole('button', { name: '选择多项收费' }))
    const dialog = await screen.findByRole('dialog', { name: '选择多项收费' })
    await user.click(within(dialog).getByRole('checkbox', { name: '选择收费：合成检验' }))
    await user.type(within(dialog).getByLabelText('现金'), '68.00')
    await user.click(within(dialog).getByRole('button', { name: '清空选择' }))
    expect((within(dialog).getByLabelText('现金') as HTMLInputElement).value).toBe('68.00')
    expect(within(dialog).getByRole('button', { name: '预览合并收费' }).hasAttribute('disabled')).toBe(true)
    await user.click(within(dialog).getByRole('checkbox', { name: '选择收费：合成检验' }))
    cleanup()
    render(view())
    await user.click(await screen.findByRole('button', { name: '选择多项收费' }))
    const restored = await screen.findByRole('dialog', { name: '选择多项收费' })
    expect(within(restored).getByRole('checkbox', { name: '选择收费：合成检验' }).getAttribute('aria-checked')).toBe('true')
    expect((within(restored).getByLabelText('现金') as HTMLInputElement).value).toBe('68.00')
    await user.click(within(restored).getByRole('button', { name: '丢弃草稿' }))
    expect(within(restored).getByRole('checkbox', { name: '选择收费：合成检验' }).getAttribute('aria-checked')).toBe('true')
    await user.click(within(restored).getByRole('button', { name: '确认丢弃草稿' }))
    expect((within(restored).getByLabelText('现金') as HTMLInputElement).value).toBe('')
  } finally { client.clear(); sessionStorage.clear() }
})

it('displays medication lines only from a successful current queue and removes cached lines after a failed refresh', async () => {
  const session: SessionContext = {
    actor: { actorId: 'cashier', epoch: 'billing-medication-lines', locationId: 'cashier', organizationId: 'hospital',
      practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' },
  }
  const item = billingQueueSchema.parse({ page: 1, pageSize: 20, total: 1, items: [{
    accountId: 'account', amountFen: 1500, caseId: 'case', category: 'medication', chargeItemId: 'charge', chargeVersion: 1,
    descriptionEn: 'Outpatient medication', descriptionZh: '门诊药品', encounterId: 'encounter',
    lines: [{ descriptionEn: 'Synthetic medication', descriptionZh: '待核对合成药品', quantity: 3, sourceReference: 'MedicationRequest/synthetic', subtotalFen: 1500, unitPriceFen: 500 }],
    patient: { id: 'patient', identifier: 'SYN-BILL', name: '合成收费患者', synthetic: true, versionId: '1' }, status: 'billable',
  }] }).items[0]!
  let queueAvailable = true
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/billing/queue') {
      if (!queueAvailable) return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成收费队列暂不可读' } }, { status: 503 })
      return Response.json({ page: 1, pageSize: 20, total: url.searchParams.get('category') === 'medication' ? 1 : 0,
        items: url.searchParams.get('category') === 'medication' ? [item] : [] })
    }
    if (url.pathname === '/api/his/v1/billing/cases/case') return Response.json({ ...item, charges: [{ ...item, paidFen: 0, remainingFen: 1500 }],
      payments: [], paymentsPagination: { page: 1, pageSize: 20, total: 0 }, paidFen: 0, totalFen: 1500, remainingFen: 1500 })
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    render(<QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: '费用类别' }))
    await user.click(await screen.findByRole('option', { name: '药品费用' }))
    await screen.findByText('待核对合成药品', { exact: true })
    queueAvailable = false
    await user.click(screen.getByRole('button', { name: '刷新账单' }))
    await screen.findByText('尚未取得该项药品明细。')
    expect(screen.queryByText('待核对合成药品', { exact: true })).toBeNull()
    expect(screen.getByRole('row', { name: '合计 ¥15.00 ¥0.00 ¥15.00' })).toBeTruthy()
  } finally { client.clear() }
})

it('keeps the collection guidance in the action bar while retaining all four payment inputs', async () => {
  const session: SessionContext = {
    actor: { actorId: 'cashier', epoch: 'billing-layout', locationId: 'cashier', organizationId: 'hospital',
      practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' },
  }
  const item = billingQueueSchema.parse({ page: 1, pageSize: 20, total: 1, items: [{
    accountId: 'account', amountFen: 6800, caseId: 'case', category: 'laboratory', chargeItemId: 'charge', chargeVersion: 1,
    descriptionEn: 'Synthetic laboratory', descriptionZh: '合成检验', encounterId: 'encounter',
    lines: [{ descriptionEn: 'Synthetic laboratory', descriptionZh: '合成检验', quantity: 1, sourceReference: 'ServiceRequest/synthetic', subtotalFen: 6800, unitPriceFen: 6800 }],
    patient: { id: 'patient', identifier: 'SYN-BILL', name: '合成收费患者', synthetic: true, versionId: '1' }, status: 'billable',
  }] }).items[0]!
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/billing/queue') return Response.json({ page: 1, pageSize: 20, total: 1, items: [item] })
    if (url.pathname === '/api/his/v1/billing/cases/case') return Response.json({ ...item, charges: [{ ...item, paidFen: 0, remainingFen: 6800 }],
      payments: [], paymentsPagination: { page: 1, pageSize: 20, total: 0 }, paidFen: 0, totalFen: 6800, remainingFen: 6800 })
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    render(<QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
    await screen.findByLabelText('现金')
    const hint = getWorkspaceMessages('zh-CN').installmentHint
    expect(screen.getAllByText(hint)).toHaveLength(1)
    expect(within(screen.getByRole('region', { name: '当前操作' })).getByText(hint)).toBeTruthy()
    for (const label of ['银行卡', '移动支付', '支付处理结果']) expect(screen.getByLabelText(label)).toBeTruthy()
  } finally { client.clear() }
})

it('同病例拆出多张本院处方时队列展示处方号与同诊项数徽标并支持独立切换查看统一账单', async () => {
  const session: SessionContext = {
    actor: { actorId: 'cashier', epoch: 'billing-multi-rx', locationId: 'cashier', organizationId: 'hospital',
      practitionerId: 'cashier', practitionerRoleId: 'cashier-role', roleCode: 'cashier', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { id: 'cashier', email: 'cashier@example.test', name: '合成收费员' },
  }
  const patient = { id: 'patient-multi', identifier: 'SYN-MULTI-BILL', name: '多方待缴患者', synthetic: true, versionId: '1' }
  const items = billingQueueSchema.parse({
    page: 1,
    pageSize: 20,
    total: 2,
    items: [
      {
        accountId: 'account-multi',
        amountFen: 1500,
        caseId: 'case-multi',
        category: 'medication',
        chargeItemId: 'charge-rx-1',
        chargeVersion: 1,
        descriptionEn: 'Outpatient medication · CM-RX-MULTI-0001 (1/2)',
        descriptionZh: '门诊药品 · CM-RX-MULTI-0001（1/2）',
        encounterId: 'encounter-multi',
        lines: [{ descriptionEn: 'Aspirin', descriptionZh: '阿司匹林肠溶片', quantity: 1, sourceReference: 'MedicationRequest/mr-1', subtotalFen: 1500, unitPriceFen: 1500 }],
        patient,
        status: 'billable',
      },
      {
        accountId: 'account-multi',
        amountFen: 2800,
        caseId: 'case-multi',
        category: 'medication',
        chargeItemId: 'charge-rx-2',
        chargeVersion: 1,
        descriptionEn: 'Outpatient medication · CM-RX-MULTI-0002 (2/2)',
        descriptionZh: '门诊药品 · CM-RX-MULTI-0002（2/2）',
        encounterId: 'encounter-multi',
        lines: [{ descriptionEn: 'Atorvastatin', descriptionZh: '阿托伐他汀钙片', quantity: 1, sourceReference: 'MedicationRequest/mr-2', subtotalFen: 2800, unitPriceFen: 2800 }],
        patient,
        status: 'billable',
      },
    ],
  }).items
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(session)
    if (url.pathname === '/api/his/v1/billing/queue') return Response.json({ page: 1, pageSize: 20, total: 2, items })
    if (url.pathname === '/api/his/v1/billing/cases/case-multi') {
      return Response.json({
        accountId: 'account-multi',
        caseId: 'case-multi',
        encounterId: 'encounter-multi',
        patient,
        charges: items.map(entry => ({ ...entry, paidFen: 0, remainingFen: entry.amountFen })),
        payments: [],
        paymentsPagination: { page: 1, pageSize: 20, total: 0 },
        paidFen: 0,
        totalFen: 4300,
        remainingFen: 4300,
      })
    }
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '合成次要资料暂不可读' } }, { status: 503 })
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    render(<QueryClientProvider client={client}><BillingWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: '费用类别' }))
    await user.click(await screen.findByRole('option', { name: '药品费用' }))
    const rx1Row = await screen.findByRole('listitem', { name: /多方待缴患者.*CM-RX-MULTI-0001（1\/2）/ })
    const rx2Row = screen.getByRole('listitem', { name: /多方待缴患者.*CM-RX-MULTI-0002（2\/2）/ })
    expect(rx1Row.textContent).toContain('同诊 2 项')
    expect(rx2Row.textContent).toContain('同诊 2 项')
    await user.click(rx2Row)
    await screen.findByText('阿托伐他汀钙片')
    expect(screen.getByText('阿司匹林肠溶片')).toBeTruthy()
  } finally { client.clear() }
})
