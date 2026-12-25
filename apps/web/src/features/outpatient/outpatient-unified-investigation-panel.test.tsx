// @vitest-environment jsdom
import {
  doctorCaseDetailSchema,
  type CaseLaboratoryCatalogSearch,
  type DoctorCaseDetail,
  type ExaminationServiceSnapshot,
  type ImagingServiceSnapshot,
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

    // High-frequency matrix is removed; quick-add strip is permanently visible at footer
    expect(document.querySelector('[data-investigation-matrix]')).toBeNull()
    expect(screen.queryByRole('button', { name: /高频勾选板/ })).toBeNull()
    const quickStrip = document.querySelector('[data-inline-quick-strip]') as HTMLElement
    expect(quickStrip).not.toBeNull()

    // 1-click quick-add chips across Lab + Functional Exam
    await user.click(within(quickStrip).getByRole('button', { name: '血常规五分类' }))
    await user.click(await within(quickStrip).findByRole('button', { name: '常规十二导联心电图' }))

    // Cross-category inline autocomplete search shows unpriced item disabled and adds Imaging (Radiology) via code
    const searchInput = screen.getByRole('combobox', { name: '搜索并添加检验检查项目' })
    await user.click(searchInput)
    const initialListbox = await screen.findByRole('listbox', { name: '搜索并添加检验检查项目' })
    expect(within(initialListbox).getByRole('option', { name: /未定价专项检验/ }).getAttribute('aria-disabled')).toBe('true')
    await user.type(searchInput, 'CT')
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加检验检查项目' })
    await user.click(within(listbox).getByRole('option', { name: /胸部 CT 平扫/ }))

    // Also pick a serum lab item from permanent quick strip so two distinct cap colors aggregate in footer
    await user.click(within(quickStrip).getByRole('button', { name: '肝肾功能生化' }))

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
    expect(pending.getByText('待签 4 项')).toBeTruthy()
    expect(summaryEl.parentElement?.textContent).not.toContain('待签 4 项')
    expect(pending.getByText('预估合计').closest('[data-order-estimated-total]')?.textContent).toBe('预估合计 ¥335.00')
    expect(pending.getByRole('button', { name: '病理会诊' })).toBeTruthy()
    const clearButton = pending.getByRole('button', { name: '清空待签批' })
    expect(clearButton.textContent?.trim()).toBe('清空')
    expect(clearButton.getAttribute('data-variant')).toBe('outline')
    expect(clearButton.closest('[data-investigation-header-actions]')).not.toBeNull()

    client.clear()
  })

  it('keeps permanent quick-add strip intact after remote search filters and disables unavailable exam services in search', async () => {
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

    const quickStrip = document.querySelector('[data-inline-quick-strip]') as HTMLElement
    expect(within(quickStrip).getByRole('button', { name: '血常规五分类' })).toBeTruthy()
    expect(within(quickStrip).queryByRole('button', { name: '暂未开展功能检查' })).toBeNull()

    // Unavailable exam is disabled in cross-category search; empty remote search does NOT wipe baseline quick strip
    const searchInput = screen.getByRole('combobox', { name: '搜索并添加检验检查项目' })
    await user.click(searchInput)
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加检验检查项目' })
    expect(within(listbox).getByRole('option', { name: /暂未开展功能检查/ }).getAttribute('aria-disabled')).toBe('true')
    await user.type(searchInput, 'CT')
    rerender(makePanel([]))
    expect(within(quickStrip).getByRole('button', { name: '血常规五分类' })).toBeTruthy()
    expect(within(quickStrip).getByRole('button', { name: '肝肾功能生化' })).toBeTruthy()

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

    // Wait for pack rule-out bar to expand and display labChem; quickStrip is permanently visible
    expect(await screen.findByText('排雷 1 项')).toBeTruthy()
    const quickStrip = document.querySelector('[data-inline-quick-strip]')!
    expect(quickStrip).not.toBeNull()
    // labCr stays in quickStrip; labCbc (AI suggestion) and labChem (pack rule-out) are both excluded
    expect(within(quickStrip as HTMLElement).getByRole('button', { name: labCr.nameZh })).toBeTruthy()
    expect(within(quickStrip as HTMLElement).queryByRole('button', { name: labCbc.nameZh })).toBeNull()
    expect(within(quickStrip as HTMLElement).queryByRole('button', { name: labChem.nameZh })).toBeNull()

    client.clear()
  })

  it('opens PathologyComposerDialog directly from toolbar and renders lightweight pending pathology block + issued category filter', async () => {
    const pathologyService = {
      applicability: '既往乳腺手术切片会诊',
      bodySite: '乳腺',
      code: 'PATH-BREAST-01',
      department: '病理科',
      examCode: 'breast-slide-consultation',
      id: 'path-breast-consult',
      name: '乳腺切片病理会诊',
      outpatientBilling: {
        currency: 'CNY' as const,
        effectiveOn: '2026-01-01',
        id: 'price-path',
        priceFen: 18000,
        source: 'synthetic',
        unit: '次',
        version: 1,
      },
      reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'],
      specimenType: 'HE 染色切片',
      stain: 'HE',
      version: 1,
    }
    const sourceProcedure = {
      code: 'BREAST-EXCISION',
      display: '右乳肿物切除术',
      performedAt: '2026-03-10T09:00:00+08:00',
      sourceReference: 'Procedure/proc-1',
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service: examEcg }] })
      if (path.endsWith('/imaging-services')) return Response.json({ items: [{ available: true, service: imagingCt }] })
      if (path.endsWith('/pathology-services')) {
        return Response.json({ items: [{ available: true, service: pathologyService, sourceProcedures: [sourceProcedure] }] })
      }
      return Response.json({ items: [], cards: [], packs: [] })
    }))

    const detailWithIssued = doctorCaseDetailSchema.parse({
      ...baseDetail,
      laboratoryRequests: {
        draftVersion: 0,
        reportingSupported: true,
        requests: [{
          catalogItemId: labCbc.id,
          id: 'lab-req-1',
          indicationCode: 'clinical-evaluation',
          laboratoryService: labCbc,
          previousReports: [],
          serviceRequestId: 'sr-lab-1',
          serviceRequestVersion: '1',
          status: 'issued',
          taskId: 'task-lab-1',
          taskVersion: '1',
          version: 1,
        }],
      },
      imagingRequests: {
        draftVersion: 0,
        requests: [{
          id: 'img-req-1',
          indication: '排查肺炎',
          previousReports: [],
          report: {
            diagnosticReportId: 'img-rep-1',
            diagnosticReportVersion: '1',
            examinedAt: '2026-12-25T09:00:00+08:00',
            findings: '双肺纹理清晰。',
            impression: '胸部 CT 平扫未见明确急性渗出。',
            issuedAt: '2026-12-25T09:30:00+08:00',
            revisionNumber: 1,
            status: 'final',
            studyId: 'study-ct-1',
            technique: '轴位平扫',
          },
          service: imagingCt,
          serviceRequestId: 'sr-img-1',
          serviceRequestVersion: '1',
          status: 'reported',
          taskId: 'task-img-1',
          taskVersion: '1',
          version: 1,
        }],
      },
    })

    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <OutpatientTestChangesetProvider recorder={recorder} subjectId={detailWithIssued.caseId}>
          <OutpatientUnifiedInvestigationPanel
            active
            detail={detailWithIssued}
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
            pathologyActions={{
              canCorrect: false,
              onChanged: vi.fn(),
              view: { isOpen: () => false, markShown: vi.fn(), setOpen: vi.fn(), shownReports: () => [] } as never,
            }}
            pathologyDisabled={false}
            readOnly={false}
            referenceSearch={{
              data: { items: [labCbc], page: 1, pageSize: 20, total: 1 },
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
    // Initially no pending pathology block clutters the workspace
    expect(screen.queryByRole('region', { name: '待签批病理会诊' })).toBeNull()

    // Open PathologyComposerDialog directly from toolbar button and add a pathology consultation
    await user.click(screen.getByRole('button', { name: '病理会诊' }))
    const dialog = within(await screen.findByRole('dialog', { name: '选择病理会诊' }))
    await user.click(await dialog.findByRole('button', { name: /乳腺切片病理会诊/ }))
    await user.type(dialog.getByRole('textbox', { name: '会诊目的' }), '复核手术切缘与病理分型')
    await user.click(dialog.getByRole('button', { name: '加入病理会诊' }))
    await user.click(dialog.getByRole('button', { name: '关闭' }))

    // Lightweight pending pathology block now appears beneath the unified table
    const pendingPathology = within(await screen.findByRole('region', { name: '待签批病理会诊' }))
    expect(pendingPathology.getByText('乳腺切片病理会诊')).toBeTruthy()
    expect(pendingPathology.getByText('复核手术切缘与病理分型')).toBeTruthy()

    // Issued requests area sorts unread imaging report first under default "全部",
    // and category filter pills immediately reconcile the right-hand detail pane.
    const issuedList = within(screen.getByRole('region', { name: '申请列表' }))
    const issuedButtons = issuedList.getAllByRole('button').filter(button => button.getAttribute('aria-pressed') !== null && !button.closest('[data-issued-category-filter]') && !button.closest('[data-view-switch]'))
    expect(issuedButtons[0]?.getAttribute('aria-label')).toContain('胸部 CT 平扫')
    expect(issuedButtons[0]?.getAttribute('aria-pressed')).toBe('true')
    const detailPane = within(screen.getByRole('region', { name: '申请详情' }))
    expect(await detailPane.findByText('胸部 CT 平扫未见明确急性渗出。')).toBeTruthy()

    const categoryFilter = within(issuedList.getByRole('group', { name: '按类别筛选已开具申请' }))
    await user.click(categoryFilter.getByRole('button', { name: /检验/ }))
    expect(issuedList.getByRole('button', { name: /血常规五分类/ })).toBeTruthy()
    expect(issuedList.queryByRole('button', { name: /胸部 CT 平扫/ })).toBeNull()
    expect(detailPane.getByRole('heading', { name: '血常规五分类' })).toBeTruthy()

    await user.click(categoryFilter.getByRole('button', { name: /放射检查/ }))
    expect(issuedList.getByRole('button', { name: /胸部 CT 平扫/ })).toBeTruthy()
    expect(issuedList.queryByRole('button', { name: /血常规五分类/ })).toBeNull()
    expect(await detailPane.findByText('胸部 CT 平扫未见明确急性渗出。')).toBeTruthy()

    client.clear()
  })

  it('冷启动存在未解析的 hospital-laboratory-service-* 检验草稿时展示加载文案并在目录就绪后平滑切换为项目名', async () => {
    const labElectrolytes: CaseLaboratoryCatalogSearch['items'][number] = {
      ...labChem,
      id: 'hospital-laboratory-service-electrolytes-cold',
      localCode: 'CN-LAB-ELECTROLYTES',
      nameEn: 'Electrolytes panel',
      nameZh: '电解质组合',
    }
    let resolveLabCatalog!: (response: Response) => void
    const deferredLabCatalog = new Promise<Response>((resolve) => {
      resolveLabCatalog = resolve
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path.endsWith('/reference-catalogs/laboratory')) return deferredLabCatalog
      if (path.endsWith('/examination-services')) return Response.json({ items: [] })
      if (path.endsWith('/imaging-services')) return Response.json({ items: [] })
      return Response.json({ items: [], cards: [], packs: [] })
    }))

    const initialChangeset = {
      changesetId: 'cs-cold-lab',
      subjectKind: 'outpatient' as const,
      subjectId: baseDetail.caseId,
      patientId: baseDetail.patient.id,
      rev: 1,
      status: 'open' as const,
      attentionReason: null,
      closedReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'doc-1',
      closedAt: null,
      createdAt: '2026-12-25T09:00:00+08:00',
      updatedAt: '2026-12-25T09:00:00+08:00',
      groups: [
        createMockChangesetGroup({
          groupId: 'grp-lab-cold',
          groupKind: 'investigation-batch',
          investigationKind: 'laboratory',
          payload: {
            items: [{
              rowId: 'lab-elec-1',
              catalogItemId: labElectrolytes.id,
              indicationCode: 'clinical-evaluation',
            }],
          },
        }),
      ],
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { unmount } = render(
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
            pathologyDisabled={false}
            readOnly={false}
            referenceSearch={{
              data: undefined,
              error: null,
              isError: false,
              isFetching: true,
              isPending: true,
              onSearch: vi.fn(),
            }}
            showCorrection={false}
          />
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>,
    )

    const pending = within(screen.getByRole('region', { name: '待签批检验检查' }))
    expect(pending.queryByText(labElectrolytes.id)).toBeNull()
    expect(pending.getByText('正在加载项目名称…')).toBeTruthy()

    resolveLabCatalog(Response.json({ items: [labElectrolytes], page: 1, pageSize: 20, total: 1 }))
    expect(await pending.findByText('电解质组合')).toBeTruthy()
    expect(pending.queryByText(labElectrolytes.id)).toBeNull()
    unmount()

    // 若上层已预加载检验目录项，首帧即直接展示中文名
    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client2}>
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
            pathologyDisabled={false}
            preloadedLabItems={[labElectrolytes]}
            readOnly={false}
            referenceSearch={{
              data: undefined,
              error: null,
              isError: false,
              isFetching: false,
              isPending: true,
              onSearch: vi.fn(),
            }}
            showCorrection={false}
          />
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>,
    )
    expect(within(screen.getByRole('region', { name: '待签批检验检查' })).getByText('电解质组合')).toBeTruthy()
    client.clear()
    client2.clear()
  })
})
