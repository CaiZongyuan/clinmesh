// @vitest-environment jsdom
import type {
  CaseLaboratoryCatalogSearch,
  DoctorCaseDetail,
  ExaminationServiceSnapshot,
  ImagingServiceSnapshot,
} from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockChangesetGroup, createMockChangesetRouter } from '../../shell/role-workspaces.fixture.ts'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { OutpatientUnifiedInvestigationPanel } from './outpatient-unified-investigation-panel.tsx'

const labCbc: CaseLaboratoryCatalogSearch['items'][number] = {
  allowedIndicationCodes: ['clinical-evaluation', 'fever'],
  componentServiceIds: [],
  doctorOrderable: true,
  executingDepartmentId: 'laboratory',
  id: 'lab-cbc',
  localCode: 'LAB-CBC',
  nameEn: 'Complete blood count',
  nameZh: '血常规五分类',
  priceFen: 2000,
  outpatientBilling: {
    id: 'price-cbc',
    version: 1,
    priceFen: 2000,
    currency: 'CNY',
    unit: '项目',
    source: 'synthetic-test-v1',
    effectiveOn: '2026-08-24',
  },
  referenceConcept: {
    id: 'ref-cbc',
    code: '6690-2',
    display: '白细胞计数',
    system: 'http://loinc.org',
    version: '1',
    sourceLocator: 'synthetic:test',
  },
  referenceReleaseId: 'synthetic-release',
  reportDefinition: {
    conclusionTemplate: '合成结果。',
    results: [{
      referenceConcept: {
        id: 'ref-cbc',
        code: '6690-2',
        display: '白细胞计数',
        system: 'http://loinc.org',
        version: '1',
        sourceLocator: 'synthetic:test',
      },
      alternateCodings: [],
      referenceRange: { low: 3.5, high: 9.5, text: '3.5-9.5' },
      unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
      valueType: 'quantity',
    }],
  },
  specimen: { code: 'edta-blood', display: 'EDTA 全血' },
  serviceKind: 'laboratory',
  tatMinutes: 20,
  version: 1,
}

const labChem: CaseLaboratoryCatalogSearch['items'][number] = {
  ...labCbc,
  id: 'lab-chem',
  localCode: 'LAB-CHEM',
  nameEn: 'Serum chemistry',
  nameZh: '肝肾功能生化',
  priceFen: 6500,
  outpatientBilling: { ...labCbc.outpatientBilling!, id: 'price-chem', priceFen: 6500 },
  referenceConcept: { ...labCbc.referenceConcept, id: 'ref-chem', code: '2345-7', display: '血清生化' },
  specimen: { code: 'serum', display: '血清' },
}

const { outpatientBilling: _unpricedBilling, ...labCbcBase } = labCbc
const labUnpriced: CaseLaboratoryCatalogSearch['items'][number] = {
  ...labCbcBase,
  id: 'lab-unpriced',
  localCode: 'LAB-UNPRICED',
  nameEn: 'Unpriced assay',
  nameZh: '未定价专项检验',
}

const examEcg: ExaminationServiceSnapshot = {
  applicability: '常规心电图评估',
  bodySite: '心脏',
  code: 'ECG-12',
  department: '心功能室',
  examCode: 'ecg-12-lead',
  id: 'exam-ecg',
  method: '12 导联同步采集',
  modality: 'ECG',
  name: '常规十二导联心电图',
  outpatientBilling: { ...labCbc.outpatientBilling!, id: 'price-ecg', priceFen: 3000 },
  reportSections: ['technique', 'findings', 'impression'],
  version: 1,
}

const imagingCt: ImagingServiceSnapshot = {
  applicability: '成人胸部评估',
  bodySite: '胸部',
  code: 'CT-CHEST',
  department: '放射科',
  examCode: 'chest-ct-plain',
  id: 'img-ct',
  method: '平扫',
  modality: 'CT',
  name: '胸部 CT 平扫',
  outpatientBilling: { ...labCbc.outpatientBilling!, id: 'price-ct', priceFen: 22000 },
  reportSections: ['technique', 'findings', 'impression'],
  version: 1,
}

const baseDetail: DoctorCaseDetail = {
  registrationNumber: null,
  allergies: [],
  caseId: 'case-unified',
  consultation: { turns: [], version: 1 },
  encounter: { id: 'encounter-unified', status: 'in-progress', versionId: '1' },
  laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
  examinationRequests: { draftVersion: 0, requests: [] },
  imagingRequests: { draftVersion: 0, requests: [] },
  patient: { id: 'patient-unified', identifier: 'SYN-U1', name: '合成联合开单患者', synthetic: true, versionId: '1' },
  presentation: null,
  priorFacts: [],
  status: 'first-visit',
  taskId: 'task-unified',
  taskVersion: '1',
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OutpatientUnifiedInvestigationPanel (A+ cross-category workbench)', () => {
  it('routes cross-category matrix clicks and inline search to laboratory, examination, and imaging batches with tube cap summary', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path.endsWith('/examination-services')) {
        return Response.json({ items: [{ available: true, service: examEcg }] })
      }
      if (path.endsWith('/imaging-services')) {
        return Response.json({ items: [{ available: true, service: imagingCt }] })
      }
      return Response.json({ items: [], cards: [], packs: [] })
    }))

    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const onOpenPathology = vi.fn()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <OutpatientTestChangesetProvider recorder={recorder} subjectId={baseDetail.caseId}>
          <OutpatientUnifiedInvestigationPanel
            active
            detail={baseDetail}
            imagingActions={{
              canCorrect: false,
              onChanged: vi.fn(),
              view: { isOpen: () => false, markShown: vi.fn(), setOpen: vi.fn(), shownReports: () => [] } as never,
            }}
            laboratoryActions={{
              correct: { allowed: false, error: null, onSubmit: vi.fn(), pending: false },
              deleteDraft: { error: null, onSubmit: vi.fn(), pending: false },
              issue: { error: null, onSubmit: vi.fn(), pending: false },
              save: { error: null, onSubmit: vi.fn(), pending: false },
            }}
            laboratoryCatalog={[]}
            locale="zh-CN"
            messages={getWorkspaceMessages('zh-CN')}
            onOpenPathology={onOpenPathology}
            pathologyDisabled={false}
            readOnly={false}
            referenceSearch={{
              data: { items: [labCbc, labChem, labUnpriced], page: 1, pageSize: 20, total: 3 },
              error: null,
              isError: false,
              isFetching: false,
              isPending: false,
              onSearch: vi.fn(),
            }}
            showCorrection={false}
          />
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>,
    )

    const user = userEvent.setup()

    // Unpriced lab item disabled with explicit reason
    expect(await screen.findByRole('button', { name: '未定价专项检验（未配置门诊价格）' })).toHaveProperty('disabled', true)

    // 1-click check from 3-column matrix across Lab + Functional Exam
    await user.click(screen.getByRole('button', { name: '血常规五分类' }))
    await user.click(await screen.findByRole('button', { name: '常规十二导联心电图' }))

    // Cross-category inline autocomplete search adds Imaging (Radiology) via pinyin/code
    const searchInput = screen.getByRole('combobox', { name: '搜索并添加检验检查项目' })
    await user.click(searchInput)
    await user.type(searchInput, 'CT')
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加检验检查项目' })
    await user.click(within(listbox).getByRole('option', { name: /胸部 CT 平扫/ }))

    // Also check a serum lab item so two distinct cap colors aggregate in footer
    await user.click(screen.getByRole('button', { name: '肝肾功能生化' }))

    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批检验检查' }))
    expect(pending.getByText('血常规五分类')).toBeTruthy()
    expect(pending.getByText('肝肾功能生化')).toBeTruthy()
    expect(pending.getByText('常规十二导联心电图')).toBeTruthy()
    expect(pending.getByText('胸部 CT 平扫')).toBeTruthy()

    // Verify 3 distinct investigation-batch groups created in changeset
    await waitFor(() => {
      const groups = recorder.current?.getChangeset()?.groups ?? []
      expect(groups.find(g => g.investigationKind === 'laboratory')?.payload.items).toHaveLength(2)
      expect(groups.find(g => g.investigationKind === 'examination')?.payload.items).toHaveLength(1)
      expect(groups.find(g => g.investigationKind === 'imaging')?.payload.items).toHaveLength(1)
    })

    // Verify specimen tube cap aggregation + department aggregation + estimated fee total (20 + 65 + 30 + 220 = ¥335.00)
    const summaryEl = document.querySelector('[data-specimen-summary]')!
    expect(summaryEl.querySelector('.clinmesh-specimen-cap[data-cap="purple"]')).not.toBeNull()
    expect(summaryEl.querySelector('.clinmesh-specimen-cap[data-cap="yellow"]')).not.toBeNull()
    expect(summaryEl.textContent).toContain('EDTA-K2 紫头管 ×1')
    expect(summaryEl.textContent).toContain('促凝黄头管 ×1')
    expect(summaryEl.textContent).toContain('心功能室 ×1')
    expect(summaryEl.textContent).toContain('放射科 ×1')
    expect(pending.getByText(/待签 4 项 · 预估合计 ¥335\.00/)).toBeTruthy()

    // Pathology consultation toolbar entry delegates cleanly to Pathology tab (modal kept there)
    await user.click(pending.getByRole('button', { name: '病理会诊' }))
    expect(onOpenPathology).toHaveBeenCalledTimes(1)

    // Collapse high-frequency matrix -> quick strip remains available
    await user.click(pending.getByRole('button', { name: '收起高频勾选板' }))
    expect(document.querySelector('[data-investigation-matrix]')).toBeNull()

    client.clear()
  })

  it('keeps high-frequency lab matrix intact after remote search filters and disables unavailable exam services', async () => {
    const unavailableExam: ExaminationServiceSnapshot = {
      ...examEcg,
      id: 'exam-unavailable',
      code: 'ECG-UNAVAIL',
      name: '暂未开展功能检查',
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path.endsWith('/examination-services')) {
        return Response.json({
          items: [
            { available: true, service: examEcg },
            { available: false, service: unavailableExam },
          ],
        })
      }
      if (path.endsWith('/imaging-services')) {
        return Response.json({ items: [{ available: true, service: imagingCt }] })
      }
      return Response.json({ items: [], cards: [], packs: [] })
    }))

    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const makePanel = (labItems: CaseLaboratoryCatalogSearch['items']) => (
      <QueryClientProvider client={client}>
        <OutpatientTestChangesetProvider recorder={recorder} subjectId={baseDetail.caseId}>
          <OutpatientUnifiedInvestigationPanel
            active
            detail={baseDetail}
            imagingActions={{
              canCorrect: false,
              onChanged: vi.fn(),
              view: { isOpen: () => false, markShown: vi.fn(), setOpen: vi.fn(), shownReports: () => [] } as never,
            }}
            laboratoryActions={{
              correct: { allowed: false, error: null, onSubmit: vi.fn(), pending: false },
              deleteDraft: { error: null, onSubmit: vi.fn(), pending: false },
              issue: { error: null, onSubmit: vi.fn(), pending: false },
              save: { error: null, onSubmit: vi.fn(), pending: false },
            }}
            laboratoryCatalog={[]}
            locale="zh-CN"
            messages={getWorkspaceMessages('zh-CN')}
            onOpenPathology={vi.fn()}
            pathologyDisabled={false}
            readOnly={false}
            referenceSearch={{
              data: { items: labItems, page: 1, pageSize: 20, total: labItems.length },
              error: null,
              isError: false,
              isFetching: false,
              isPending: false,
              onSearch: vi.fn(),
            }}
            showCorrection={false}
          />
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>
    )

    const { rerender } = render(makePanel([labCbc, labChem]))
    const user = userEvent.setup()

    expect(await screen.findByRole('button', { name: '暂未开展功能检查（本院当前未开展）' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: '血常规五分类' })).toBeTruthy()

    // Typing a query in bottom combobox and receiving empty remote search results does NOT wipe the high-frequency lab matrix
    const searchInput = screen.getByRole('combobox', { name: '搜索并添加检验检查项目' })
    await user.click(searchInput)
    await user.type(searchInput, 'CT')
    rerender(makePanel([]))
    expect(screen.getByRole('button', { name: '血常规五分类' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '肝肾功能生化' })).toBeTruthy()

    client.clear()
  })

  it('deduplicates quickStripItems against pending high-risk rule-out pack rows and AI suggestion rows', async () => {
    const at = '2026-12-25T10:00:00+08:00'
    const labCr: CaseLaboratoryCatalogSearch['items'][number] = {
      ...labChem,
      id: 'lab-cr-extra',
      localCode: 'LAB-CR',
      nameEn: 'Serum creatinine',
      nameZh: '血清肌酐测定',
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/examination-services')) {
        return Response.json({ items: [{ available: true, service: examEcg }] })
      }
      if (url.pathname.endsWith('/imaging-services')) {
        return Response.json({ items: [{ available: true, service: imagingCt }] })
      }
      if (url.pathname.endsWith('/clinical-prompts')) {
        if (url.searchParams.get('timing') === 'report-arrived') {
          return Response.json({ blockedAuditCount: 0, cards: [], evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: baseDetail.caseId, subjectKind: 'outpatient' })
        }
        return Response.json({
          blockedAuditCount: 0,
          cards: [{
            basedOnFactVersions: [],
            blockingTier: 'none',
            cardId: 'card-rule-out',
            category: 'rule-out-checklist',
            deliveryMode: 'display',
            detail: '排雷清单',
            indicator: 'warning',
            knowledgeSnapshotVersion: '1',
            knowledgeStatus: 'published',
            packId: 'p-1',
            packVersion: '1',
            ruleOutItems: [{
              allowedIndicationCodes: ['clinical-evaluation'],
              catalogItemId: labChem.id,
              catalogItemKind: 'laboratory',
              id: 'chem-rule-out',
              itemCodes: ['2345-7'],
              labelZh: labChem.nameZh,
              purposeZh: '排查肝肾异常',
              reviewedService: { id: labChem.id, outpatientBilling: labChem.outpatientBilling, version: 1 },
              status: 'not-ordered',
            }],
            source: { label: '专病包' },
            summary: '排雷清单',
            timing: 'encounter-open',
          }],
          evaluatedAt: at,
          historicalReplay: null,
          llmInvocationCount: 0,
          sideBySideGroups: [],
          subjectId: baseDetail.caseId,
          subjectKind: 'outpatient',
        })
      }
      if (url.pathname.endsWith('/disease-packs')) {
        return Response.json({
          evaluatedAt: at,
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
            packId: 'p-1',
            packType: 'full',
            readinessTasks: [],
            recognitionCard: null,
            specialty: 'sp',
            stages: [],
            status: 'active',
            titleEn: 'Pack',
            titleZh: '冠心病专病包',
            version: '1',
          }],
          subjectId: baseDetail.caseId,
          subjectKind: 'outpatient',
        })
      }
      return Response.json({ items: [], cards: [], packs: [] })
    }))

    const group = createMockChangesetGroup({
      groupId: 'grp-lab-ai',
      groupKind: 'investigation-batch',
      investigationKind: 'laboratory',
      payload: { items: [] },
    })
    group.agentDrafts.push({
      draftId: 'draft-ai-cbc',
      turnId: 'turn-1',
      fieldPath: 'investigation.items',
      kind: 'list-add',
      rowId: 'ai-cbc-1',
      value: { rowId: 'ai-cbc-1', catalogItemId: labCbc.id, indicationCode: 'clinical-evaluation' },
      proposedByActorId: 'agent-1',
      proposedByPractitionerRoleId: null,
      proposedAt: at,
      sourceReferences: [],
      rationale: 'AI 建议常规筛查',
      stale: false,
      staleReason: null,
      staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: at, issues: [] },
    })
    const initialChangeset = createMockChangesetRouter({
      initialBySubject: { [baseDetail.caseId]: [group] },
    }).getChangeset(baseDetail.caseId)

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <OutpatientTestChangesetProvider initialChangeset={initialChangeset} subjectId={baseDetail.caseId}>
          <OutpatientUnifiedInvestigationPanel
            active
            detail={baseDetail}
            imagingActions={{
              canCorrect: false,
              onChanged: vi.fn(),
              view: { isOpen: () => false, markShown: vi.fn(), setOpen: vi.fn(), shownReports: () => [] } as never,
            }}
            laboratoryActions={{
              correct: { allowed: false, error: null, onSubmit: vi.fn(), pending: false },
              deleteDraft: { error: null, onSubmit: vi.fn(), pending: false },
              issue: { error: null, onSubmit: vi.fn(), pending: false },
              save: { error: null, onSubmit: vi.fn(), pending: false },
            }}
            laboratoryCatalog={[]}
            locale="zh-CN"
            messages={getWorkspaceMessages('zh-CN')}
            onOpenPathology={vi.fn()}
            pathologyDisabled={false}
            readOnly={false}
            referenceSearch={{
              data: { items: [labCbc, labChem, labCr], page: 1, pageSize: 20, total: 3 },
              error: null,
              isError: false,
              isFetching: false,
              isPending: false,
              onSearch: vi.fn(),
            }}
            showCorrection={false}
          />
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>,
    )

    // Wait for pack rule-out bar to expand and display labChem, then collapse matrix to inspect quickStrip
    expect(await screen.findByText('排雷 1 项')).toBeTruthy()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '收起高频勾选板' }))
    const quickStrip = document.querySelector('[data-inline-quick-strip]')!
    expect(quickStrip).not.toBeNull()
    // labCr stays in quickStrip; labCbc (AI suggestion) and labChem (pack rule-out) are both excluded
    expect(within(quickStrip as HTMLElement).getByRole('button', { name: labCr.nameZh })).toBeTruthy()
    expect(within(quickStrip as HTMLElement).queryByRole('button', { name: labCbc.nameZh })).toBeNull()
    expect(within(quickStrip as HTMLElement).queryByRole('button', { name: labChem.nameZh })).toBeNull()

    client.clear()
  })
})
