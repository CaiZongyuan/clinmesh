// @vitest-environment jsdom
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearInvestigationDrafts } from './investigation-draft-storage.ts'
import { ExaminationPage } from './examination-page.tsx'
import { examinationFixture } from './examination.test-support.ts'

const promptBundle = (pendingIndications?: unknown, cards: unknown[] = []) => ({
  blockedAuditCount: 0, cards, evaluatedAt: '2026-11-28T10:00:00+08:00', historicalReplay: null, llmInvocationCount: 0,
  sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient', ...(pendingIndications === undefined ? {} : { pendingIndications }),
})

const emptyDiseasePacks = (subjectId = 'case-1') => ({
  evaluatedAt: '2026-11-28T10:00:00+08:00',
  packs: [],
  subjectId,
  subjectKind: 'outpatient',
})

beforeEach(() => {
  window.sessionStorage.clear()
  clearInvestigationDrafts()
})

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  clearInvestigationDrafts()
  vi.unstubAllGlobals()
})

it('移除服务端已保存的功能检查草稿须预览具体患者、项目和指征，保留不写入且确认后才删除', async () => {
  const request = examinationFixture()
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-delete',
    encounter: { id: 'encounter-delete', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-delete', identifier: 'SYN-DELETE', name: '合成删除患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'case-task',
    taskVersion: '1',
    examinationRequests: {
      draftVersion: 2,
      requests: [],
      draft: { service: request.service, indication: '胸部不适评估' },
    },
  })
  const writes: RequestInit[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/examination-services'))
        return Response.json({ items: [{ service: request.service, available: true }] })
      if (path.includes('/disease-packs')) return Response.json(emptyDiseasePacks('case-delete'))
      if (path.includes('/clinical-prompts')) return Response.json(promptBundle())
      writes.push(init!)
      return Response.json({
        auditId: 'audit-delete',
        requestId: 'command-delete',
        effects: [],
        warnings: [],
        data: { caseId: detail.caseId, draftVersion: 3 },
      })
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ExaminationPage
        detail={detail}
        locale="zh-CN"
        readOnly={false}
        active
        elementId="examination"
        actionContext={undefined}
        onSelectRequest={() => undefined}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  const pendingRegion = await screen.findByRole('region', { name: '待开具功能检查' })
  await user.click(await within(pendingRegion).findByRole('button', { name: '移除' }))
  const dialog = await screen.findByRole('dialog', { name: '删除功能检查草稿' })
  expect(dialog.textContent).toContain('合成删除患者')
  expect(dialog.textContent).toContain(request.service.name)
  expect(dialog.textContent).toContain('胸部不适评估')
  await user.click(screen.getByRole('button', { name: '保留草稿' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除功能检查草稿' })).toBeNull())
  expect(writes).toHaveLength(0)
  await user.click(within(pendingRegion).getByRole('button', { name: '移除' }))
  await user.click(await screen.findByRole('button', { name: '确认删除草稿' }))
  await vi.waitFor(() => expect(writes).toHaveLength(1))
  expect(writes[0]!.method).toBe('DELETE')
  expect(JSON.parse(String(writes[0]!.body))).toEqual({
    expectedVersions: { 'Encounter/encounter-delete': '3' },
    input: { expectedDraftVersion: 2 },
  })
  client.clear()
})

it('通过统一目录弹窗加入待开具功能检查清单，勾选开具时自动顺序保存草稿并开立', async () => {
  const request = examinationFixture()
  const service = request.service
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-1',
    encounter: { id: 'encounter-1', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'case-task',
    taskVersion: '1',
    examinationRequests: { draftVersion: 0, requests: [] },
  })
  const writes: { path: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service }] })
      if (path.includes('/disease-packs')) return Response.json(emptyDiseasePacks())
      if (path.includes('/clinical-prompts')) return Response.json(promptBundle())
      const body = JSON.parse(String(init?.body))
      writes.push({ path, body })
      if (path.endsWith('/draft')) {
        return Response.json({
          auditId: 'audit-save',
          requestId: 'command-save',
          effects: [],
          warnings: [],
          data: { caseId: detail.caseId, draftVersion: 1 },
        })
      }
      if (path.endsWith('/actions/issue')) {
        return Response.json({
          auditId: 'audit-issue',
          requestId: 'command-issue',
          effects: [],
          warnings: [],
          data: {
            caseId: detail.caseId,
            draftVersion: 2,
            request: { ...request, status: 'issued', report: undefined },
          },
        })
      }
      throw new Error(`Unexpected ${path}`)
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ExaminationPage
        detail={detail}
        locale="zh-CN"
        readOnly={false}
        active
        elementId="examination"
        actionContext={undefined}
        onSelectRequest={() => undefined}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '添加功能检查' }))
  const dialog = await screen.findByRole('dialog', { name: '选择功能检查' })
  await user.click(within(dialog).getByRole('button', { name: new RegExp(service.name) }))
  await user.type(within(dialog).getByLabelText('检查指征'), '胸部不适评估')
  await user.click(within(dialog).getByRole('button', { name: '加入功能检查' }))
  await user.click(within(dialog).getByRole('button', { name: '关闭' }))

  const pendingRegion = screen.getByRole('region', { name: '待开具功能检查' })
  expect(within(pendingRegion).getByText(service.name)).toBeTruthy()
  expect(within(pendingRegion).getByText('胸部不适评估')).toBeTruthy()

  await user.click(within(pendingRegion).getByRole('button', { name: '开具选中项目（1）' }))
  await vi.waitFor(() => expect(writes).toHaveLength(2))
  expect(writes[0]!.body).toEqual({
    expectedVersions: { 'Encounter/encounter-1': '3' },
    input: { serviceId: service.id, indication: '胸部不适评估', expectedDraftVersion: 0 },
  })
  expect(writes[1]!.body).toEqual({
    expectedVersions: { 'Encounter/encounter-1': '3' },
    input: { expectedDraftVersion: 1 },
  })
  client.clear()
})

it('开立遇无指征黄牌时以需要／已查到／判断显示，填写 Clinical Override 后重试开立成功', async () => {
  const request = examinationFixture()
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null, allergies: [], caseId: 'case-1',
    encounter: { id: 'encounter-1', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    examinationRequests: { draftVersion: 1, requests: [], draft: { service: request.service, indication: '胸部不适评估' } },
  })
  const issues: { body: { input: Record<string, unknown> } }[] = []
  const prompts: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/examination-services')) return Response.json({ items: [{ service: request.service, available: true }] })
    if (path.includes('/disease-packs')) return Response.json(emptyDiseasePacks())
    if (path.includes('/clinical-prompts')) {
      prompts.push(path)
      return Response.json(promptBundle([{ catalogItemId: request.service.id, messageZh: '缺项待补：先做心电图和肌钙蛋白', missingInputs: ['心电图'], orderDisplay: request.service.name }]))
    }
    const body = JSON.parse(String(init?.body))
    issues.push({ body })
    if (body.input.clinicalOverride === undefined) {
      return Response.json({ error: { code: 'CLINICAL_QUALITY_ALERT', message: '缺乏明确临床适应症', clinicalQuality: {
        evaluatedAt: '2026-11-28T10:00:00+08:00', gate: 'outpatient-completion', status: 'alert', redLines: [],
        alerts: [{ code: 'INVESTIGATION_WITHOUT_INDICATION', tier: 'alert', message: '缺乏明确临床适应症', evidence: [],
          basis: { needZh: '心肌缺血客观依据', foundZh: '心电图正常', judgementZh: '无常规适应证' } }],
      } } }, { status: 409 })
    }
    return Response.json({ auditId: 'a', requestId: 'c', effects: [], warnings: [], data: { caseId: 'case-1', draftVersion: 2, request: { ...request, status: 'issued', report: undefined } } })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(<QueryClientProvider client={client}>
    <ExaminationPage detail={detail} locale="zh-CN" readOnly={false} active elementId="examination" actionContext={undefined} onSelectRequest={() => undefined} />
  </QueryClientProvider>)
  const user = userEvent.setup()
  expect(await screen.findByText('缺项待补：先做心电图和肌钙蛋白')).toBeTruthy()
  expect(prompts.some(path => path.includes(`catalogItemId=${request.service.id}`))).toBe(true)
  const pendingRegion = screen.getByRole('region', { name: '待开具功能检查' })
  await user.click(await within(pendingRegion).findByRole('button', { name: '开具选中项目（1）' }))
  const banner = await screen.findByRole('region', { name: '临床质控警示' })
  expect(banner.textContent).toContain('心肌缺血客观依据')
  expect(banner.textContent).not.toContain('INVESTIGATION_WITHOUT_INDICATION')
  expect(screen.queryByRole('alert')).toBeNull()
  await user.click(screen.getByLabelText('受控越权原因'))
  await user.click(await screen.findByRole('option', { name: '患者或家属知情拒绝相关检查/用药' }))
  await user.type(screen.getByLabelText('医学说明（至少 4 字）'), '患者焦虑并强烈要求排外')
  await user.click(screen.getByRole('button', { name: '登记说明并重新提交' }))
  await vi.waitFor(() => expect(issues).toHaveLength(2))
  expect(issues[1]!.body.input).toEqual({
    expectedDraftVersion: 1,
    clinicalOverride: { acknowledgedAlerts: ['INVESTIGATION_WITHOUT_INDICATION'], note: '患者焦虑并强烈要求排外', reasonCode: 'patient-informed-refusal' },
  })
  client.clear()
})

it('专病包的功能检查排雷项直接显示在待开具功能检查中，支持勾选开具且不再依赖检验页', async () => {
  const request = examinationFixture()
  const service = request.service
  const detail = doctorCaseDetailSchema.parse({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-pack-exam',
    encounter: { id: 'encounter-pack-exam', versionId: '3', status: 'in-progress' },
    patient: { id: 'patient-pack-exam', identifier: 'SYN-PACK', name: '合成胸痛患者', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'case-task',
    taskVersion: '1',
    examinationRequests: { draftVersion: 0, requests: [] },
  })
  const ruleOutCard = {
    basedOnFactVersions: [],
    blockingTier: 'none',
    cardId: 'encounter-open:rule-out:coronary-cad:acute-chest-pain',
    category: 'rule-out-checklist',
    deliveryMode: 'display',
    detail: '排查心梗',
    indicator: 'warning',
    knowledgeSnapshotVersion: '1',
    knowledgeStatus: 'published',
    packId: 'coronary-cad',
    packVersion: '1',
    ruleOutItems: [
      {
        catalogItemId: service.id,
        catalogItemKind: 'examination',
        id: 'ecg-12-lead',
        itemCodes: ['11524-6', service.id],
        labelZh: '12 导联心电图',
        purposeZh: '排查心梗',
        reviewedService: {
          id: service.id,
          outpatientBilling: service.outpatientBilling ?? null,
          version: service.version,
        },
        status: 'not-ordered',
      },
    ],
    source: { label: '冠心病与冠脉介入专病包 · 鉴别排查清单' },
    summary: '急性胸痛高危病因排查清单',
    timing: 'encounter-open',
  }
  const writes: Array<{ path: string; body: unknown }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service }] })
      if (path.includes('/disease-packs')) {
        return Response.json({
          evaluatedAt: '2026-11-28T10:00:00+08:00',
          packs: [{
            activationReason: 'trigger-matched',
            activationStatus: 'active',
            allowedTools: [],
            currentStageId: null,
            forbiddenActions: [],
            localizations: {},
            manualOverride: null,
            manualOverrideVersion: 0,
            matchedInapplicableIds: [],
            matchedInapplicables: [],
            matchedTriggerIds: [],
            matchedTriggers: [],
            packId: 'coronary-cad',
            packType: 'full',
            readinessTasks: [],
            recognitionCard: null,
            specialty: 'cardiology',
            stages: [],
            status: 'active',
            titleEn: 'CAD',
            titleZh: '冠心病与冠脉介入专病包',
            version: '1',
          }],
          subjectId: detail.caseId,
          subjectKind: 'outpatient',
        })
      }
      if (path.includes('/clinical-prompts')) {
        return Response.json(promptBundle(undefined, path.includes('timing=encounter-open') ? [ruleOutCard] : []))
      }
      const body = JSON.parse(String(init?.body))
      writes.push({ path, body })
      if (path.endsWith('/draft')) {
        return Response.json({ auditId: 'a-s', requestId: 'r-s', effects: [], warnings: [], data: { caseId: detail.caseId, draftVersion: 1 } })
      }
      if (path.endsWith('/actions/issue')) {
        return Response.json({
          auditId: 'a-i',
          requestId: 'r-i',
          effects: [],
          warnings: [],
          data: { caseId: detail.caseId, draftVersion: 2, request: { ...request, status: 'issued', report: undefined } },
        })
      }
      throw new Error(`Unexpected ${path}`)
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ExaminationPage
        detail={detail}
        locale="zh-CN"
        readOnly={false}
        active
        elementId="examination"
        actionContext={undefined}
        onSelectRequest={() => undefined}
      />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  const pendingRegion = await screen.findByRole('region', { name: '待开具功能检查' })
  const ecgRow = await within(pendingRegion).findByRole('group', { name: '12 导联心电图' })
  expect(within(ecgRow).getByText('冠心病与冠脉介入专病包 · 排查心梗')).toBeTruthy()
  expect(within(ecgRow).getByRole('checkbox', { name: '选择12 导联心电图' }).getAttribute('aria-checked')).toBe('true')
  await user.click(within(pendingRegion).getByRole('button', { name: '开具选中项目（1）' }))
  await vi.waitFor(() => expect(writes).toHaveLength(2))
  expect(writes[0]!.body).toEqual({
    expectedVersions: { 'Encounter/encounter-pack-exam': '3' },
    input: { serviceId: service.id, indication: '排查心梗', expectedDraftVersion: 0 },
  })
  client.clear()
})
