// @vitest-environment jsdom
import type { CaseLaboratoryCatalogSearch, ClinicalCatalog, DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import type { ReactNode } from 'react'
import { clinicalChangesetViewSchema, editClinicalChangesetRequestSchema, type ClinicalChangesetGroupView, type ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { useClinicalChangeset } from '../clinical-proposal/index.ts'
import { OutpatientChangesetProvider } from '../outpatient/outpatient-changeset-context.tsx'
import { mountSingleTrack, cleanupSingleTrack } from '../inpatient/inpatient-single-track.fixture.tsx'
import { orderSetDraftBundleSchema, type OrderSetDraftBundle } from '@clinmesh/contracts/order-set-templates'
import type { DoctorRecommendationState } from '@clinmesh/contracts/doctor-recommendations'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExaminationPage } from '../outpatient/examination-page.tsx'
import { examinationFixture } from '../outpatient/examination.test-support.ts'
import { LaboratoryPage } from '../outpatient/laboratory-page.tsx'
import { PrescriptionPage, type PrescriptionPageActions } from '../outpatient/prescription-page.tsx'
import { orderSetSelectorOptions } from './order-set-selector.tsx'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'

const messages = getWorkspaceMessages('zh-CN')
const sha = 'a'.repeat(64)

afterEach(() => {
  cleanupSingleTrack()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  sessionStorage.clear()
})

function emptyRecommendationState(kind: 'laboratory' | 'prescription', caseId: string, encounterId: string): DoctorRecommendationState {
  return {
    caseEvidence: [],
    caseId,
    encounterId,
    encounterVersion: '1',
    generation: 1,
    guidelines: [],
    inputFingerprint: sha,
    items: [],
    kind,
    missingInformation: [],
    stale: false,
    status: 'ready',
  }
}

const riskPromptBundle = (catalogItemId: string, subjectKind: 'outpatient') => ({
  blockedAuditCount: 0,
  cards: [{
    attachTargets: { candidateClasses: ['p2y12'], catalogItemIds: [catalogItemId], templateId: 'cad-pci-secondary-prevention' },
    blockingTier: 'none', cardId: 'order-draft-select:risk-tag:p-1:bleeding', category: 'order-set-risk', deliveryMode: 'display',
    detail: '双抗出血风险增高，先核对评分和既往出血史。', indicator: 'warning', knowledgeSnapshotVersion: '1', knowledgeStatus: 'published',
    packId: 'p-1', packVersion: '1', riskTags: [{ id: 'bleeding', labelZh: '出血风险', severity: 'warning' }],
    source: { label: '某专病包 · 医嘱草稿风险核对' }, summary: '出血风险', timing: 'order-draft-select',
  }],
  evaluatedAt: '2026-11-18T09:10:00+08:00', historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 's-1', subjectKind,
})

function ServerOutpatientDrafts({ subjectId, children }: { subjectId: string; children: ReactNode }) {
  const controller = useClinicalChangeset({ subjectKind: 'outpatient', subjectId, enabled: true, pollIntervalMs: 0 })
  return <OutpatientChangesetProvider value={{ controller, clinicalProposalEnabled: true, previewResult: null, currentActorId: 'doctor-test' }}>{children}</OutpatientChangesetProvider>
}

function changesetTransport(subjectId: string, patientId: string, fallback: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, initialGroups: readonly ClinicalChangesetGroupView[] = []) {
  const now = '2026-11-18T01:00:00Z', writes: string[] = []
  const view = (groups: unknown[], rev: number) => clinicalChangesetViewSchema.parse({ changesetId: `changeset-${subjectId}`, patientId, subjectKind: 'outpatient', subjectId, rev, status: 'open', attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: 'doctor-test', closedReason: null, closedAt: null, createdAt: now, updatedAt: now, groups })
  let changeset: ClinicalChangesetView | null = initialGroups.length ? view([...initialGroups], 1) : null
  return { writes, read: () => changeset, fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url}`)
    if (url.includes('/clinical-changesets?')) return Response.json({ subjectKind: 'outpatient', subjectId, changeset })
    if (url.includes('/agent-actions/proposals?')) return Response.json({ items: [], total: 0, limit: 100, offset: 0 })
    if (!url.endsWith('/clinical-changesets/actions/edit')) return fallback(input, init)
    const { input: body } = editClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
    expect(body.subjectId).toBe(subjectId)
    const groups = [...changeset?.groups ?? []]
    for (const edit of body.edits) {
      const index = groups.findIndex(group => group.groupKind === edit.groupKind && group.investigationKind === (edit.investigationKind ?? null))
      if (edit.action === 'discard-group') { if (index >= 0) groups.splice(index, 1); continue }
      const prior = groups[index], payload = { ...prior?.payload }
      for (const operation of edit.operations ?? []) {
        const key = operation.fieldPath.split('.')[1]!
        if (operation.kind === 'set') payload[key] = operation.value
        if (operation.kind === 'clear') delete payload[key]
        if (operation.kind === 'upsert-row' || operation.kind === 'delete-row') {
          const rows = (Array.isArray(payload[key]) ? payload[key] : []).filter((row: unknown): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row))
          payload[key] = [...rows.filter(row => row.rowId !== operation.rowId), ...(operation.kind === 'upsert-row' ? [{ ...operation.value, rowId: operation.rowId }] : [])]
        }
      }
      const next = { groupId: prior?.groupId ?? crypto.randomUUID(), groupKind: edit.groupKind, investigationKind: edit.investigationKind ?? null, orderAction: null, stepNo: 2, createdSeq: prior?.createdSeq ?? groups.length + 1, status: 'draft', payload, lockedFieldPaths: [], agentDrafts: [], executionBinding: null, downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: now, updatedAt: now }
      if (index >= 0) groups[index] = clinicalChangesetViewSchema.shape.groups.element.parse(next)
      else groups.push(clinicalChangesetViewSchema.shape.groups.element.parse(next))
    }
    changeset = view(groups, (changeset?.rev ?? 0) + 1)
    return Response.json({ requestId: 'test-request', auditId: 'test-audit', effects: [], warnings: [], data: { changeset, importedLegacyGroupKinds: [], adoptedEntries: [] } })
  }) }
}

function seedExamination(serviceId: string, indication: string): ClinicalChangesetGroupView {
  return clinicalChangesetViewSchema.shape.groups.element.parse({ groupId: 'existing-examination', groupKind: 'investigation-batch', investigationKind: 'examination', orderAction: null, stepNo: 2, createdSeq: 1, status: 'draft', payload: { items: [{ rowId: 'existing-tte', serviceId, indication }] }, lockedFieldPaths: [], agentDrafts: [], executionBinding: null, downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: '2026-11-18T01:00:00Z', updatedAt: '2026-11-18T01:00:00Z' })
}

describe('OrderSetSelectorBar outpatient & inpatient draft hydration', () => {
  it('hydrates chest-pain-stat-workup into outpatient laboratory and examination forms even when an examination server draft already exists', async () => {
    const tteDraftService = examinationFixture(true).service
    const ecgService = {
      ...examinationFixture(false).service,
      outpatientBilling: {
        currency: 'CNY' as const,
        effectiveOn: '2026-08-24',
        id: 'outpatient-charge-ecg',
        priceFen: 3000,
        source: 'synthetic-outpatient-investigation-2026-10-26-v1',
        unit: '次检查',
        version: 1,
      },
    }
    const labService: CaseLaboratoryCatalogSearch['items'][number] = {
      allowedIndicationCodes: ['clinical-evaluation'],
      componentServiceIds: [],
      doctorOrderable: true,
      executingDepartmentId: 'department-laboratory',
      id: 'hospital-lab-hs-ctni',
      localCode: 'LAB-HS-CTNI',
      nameEn: 'High-sensitivity troponin I',
      nameZh: '高敏心肌肌钙蛋白I测定',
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
      referenceConcept: {
        code: '2100404B',
        display: '高敏心肌肌钙蛋白I测定',
        id: 'wst-886:2026:2100404B',
        sourceLocator: 'synthetic:2100404B',
        system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
        version: '2026',
      },
      referenceReleaseId: 'rel-1',
      reportDefinition: {
        conclusionTemplate: '合成检验结论',
        results: [{
          alternateCodings: [],
          referenceConcept: {
            code: '2100404B',
            display: '高敏心肌肌钙蛋白I测定',
            id: 'wst-886:2026:2100404B',
            sourceLocator: 'synthetic:2100404B',
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
            version: '2026',
          },
          referenceRange: { high: 16, text: '0-16 ng/L' },
          unit: { code: 'ng/L', display: 'ng/L', system: 'http://unitsofmeasure.org' },
          valueType: 'quantity',
        }],
      },
      serviceKind: 'laboratory',
      specimen: { code: 'serum', display: '血清' },
      tatMinutes: 30,
      version: 1,
    }
    const detail: DoctorCaseDetail = {
      allergies: [],
      caseId: 'case-chest-pain',
      consultation: { turns: [], version: 1 },
      encounter: { id: 'encounter-chest-pain', status: 'in-progress', versionId: '1' },
      examinationRequests: {
        draft: { indication: '既有超声草稿指征', service: tteDraftService },
        draftVersion: 2,
        requests: [],
      },
      laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
      patient: { id: 'patient-1', identifier: 'SYN-CP', name: '合成胸痛患者', synthetic: true, versionId: '1' },
      presentation: null,
      priorFacts: [],
      registrationNumber: 'MZ-001',
      status: 'first-visit',
      taskId: 'task-1',
      taskVersion: '1',
    }
    const ecgIndication = '急性胸痛首诊，10 分钟内完成 12 导联心电图评估 ST 段改变'
    const bundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      drafts: [{
        counts: { excluded: 0, needsReview: 0, ready: 2, unavailable: 0 },
        fingerprint: sha,
        items: [
          {
            candidate: {
              catalogVersion: 1,
              display: ecgService.name,
              examCode: 'ecg-12-lead',
              indication: ecgIndication,
              kind: 'examination',
              outpatientBilling: ecgService.outpatientBilling,
              priceFen: 3000,
              serviceId: ecgService.id,
            },
            disposition: 'ready',
            key: 'ecg-12-lead',
            kind: 'examination',
            matchedCatalogId: ecgService.id,
            reasons: [],
            titleZh: '常规 12 导联心电图',
          },
          {
            candidate: {
              catalogItemId: labService.id,
              catalogVersion: 1,
              display: labService.nameZh,
              indicationCode: 'clinical-evaluation',
              indicationCodes: ['clinical-evaluation'],
              kind: 'laboratory',
              outpatientBilling: labService.outpatientBilling!,
              priceFen: 8000,
            },
            disposition: 'ready',
            key: 'hs-ctni',
            kind: 'laboratory',
            matchedCatalogId: labService.id,
            reasons: [],
            titleZh: '高敏心肌肌钙蛋白 I',
          },
        ],
        template: {
          descriptionZh: '急性胸痛首诊急查',
          fingerprint: sha,
          id: 'chest-pain-stat-workup',
          scopes: ['outpatient', 'inpatient'],
          titleEn: 'Chest pain stat work-up',
          titleZh: '胸痛首诊急查',
          version: '2026-11-18.r1',
        },
      }],
      evaluatedAt: '2026-11-18T09:05:00+08:00',
      patientFacts: {
        allergies: [],
        egfr: { missingInputs: ['serumCreatinine'], status: 'missing' },
        vitalSigns: { source: 'triage', status: 'missing' },
        weight: { status: 'missing' },
      },
      target: { caseId: detail.caseId, encounterId: detail.encounter.id, encounterVersion: '1', scope: 'outpatient' },
    })

    const writeMethods: string[] = []
    const transport = changesetTransport(detail.caseId, detail.patient.id, async (input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method !== 'GET') writeMethods.push(`${method} ${String(input)}`)
      const url = String(input)
      if (url.includes('/order-set-drafts')) return Response.json(bundle)
      if (url.endsWith('/examination-services')) {
        return Response.json({ items: [{ available: true, service: ecgService }, { available: true, service: tteDraftService }] })
      }
      return Response.json(emptyRecommendationState('laboratory', detail.caseId, detail.encounter.id))
    }, [seedExamination(tteDraftService.id, '既有超声草稿指征')])
    vi.stubGlobal('fetch', transport.fetch)

    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={client}>
        <ServerOutpatientDrafts subjectId={detail.caseId}>
        <LaboratoryPage
          actions={{
            correct: { allowed: false, error: null, onSubmit: vi.fn(), pending: false },
            deleteDraft: { error: null, onSubmit: vi.fn(), pending: false },
            issue: { error: null, onSubmit: vi.fn(), pending: false },
            save: { error: null, onSubmit: vi.fn(), pending: false },
          }}
          catalogError={null}
          catalogPending={false}
          detail={detail}
          elementId="laboratory-tab"
          indicationCode=""
          issueLegacyOrderError={null}
          issueLegacyOrderPending={false}
          laboratoryCatalog={[]}
          laboratoryItemId=""
          locale="zh-CN"
          messages={messages}
          onIndicationChange={vi.fn()}
          onIssueLegacyOrder={vi.fn()}
          onLaboratoryItemChange={vi.fn()}
          readOnly={false}
          recommendationScope="scope-op"
          referenceSearch={{ data: { items: [labService], page: 1, pageSize: 20, total: 1 }, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() }}
          showCorrection={false}
        />
        <ExaminationPage
          actionContext={undefined}
          active
          detail={detail}
          elementId="examination-tab"
          locale="zh-CN"
          onSelectRequest={vi.fn()}
          readOnly={false}
          recommendationScope="scope-op"
        />
        </ServerOutpatientDrafts>
      </QueryClientProvider>,
    )

    const examSection = document.getElementById('examination-tab')!
    expect(await within(examSection).findByText('既有超声草稿指征')).toBeDefined()
    const labSection = document.getElementById('laboratory-tab')!
    await user.click(within(labSection).getByRole('button', { name: '套用专病组套' }))
    expect(await within(labSection).findByText('高敏心肌肌钙蛋白I测定')).toBeDefined()
    expect(await within(examSection).findByText(ecgIndication)).toBeDefined()
    expect(within(examSection).getByText('既有超声草稿指征')).toBeDefined()
    await user.click(within(examSection).getByRole('button', { name: '套用专病组套' }))
    await waitFor(() => expect(transport.read()?.groups.find(group => group.investigationKind === 'examination')?.payload.items).toHaveLength(2))
    expect(within(examSection).getByText(ecgIndication)).toBeDefined()
    expect(writeMethods).toEqual([])
    expect(transport.writes.length).toBeGreaterThan(0)
    expect(transport.writes.every(path => path.endsWith('/clinical-changesets/actions/edit'))).toBe(true)
    client.clear()
  })

  it('门诊处方组套写入服务端草稿、保留风险挂载，重套后移除禁忌并保留已采纳内容', async () => {
    type Medication = Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }>['medications'][number]
    const catalog: Medication[] = [
      {
        allowedCombinationIds: ['medication-pci-clopidogrel', 'medication-perindopril'],
        allowedCourseDays: [7],
        allowedDoseTexts: ['100 mg'],
        allowedFrequencyCodes: ['QD'],
        allowedQuantities: [7],
        allowedRouteCodes: ['PO'],
        defaultCourseDays: 7,
        defaultDoseText: '100 mg',
        defaultFrequencyCode: 'QD',
        defaultQuantity: 7,
        defaultRouteCode: 'PO',
        id: 'medication-pci-aspirin',
        nameEn: 'Aspirin',
        nameZh: '阿司匹林肠溶片',
        safety: {
          doseLimits: { maximumDailyDose: 300, maximumSingleDose: 300, minimumSingleDose: 50, unit: 'mg' },
          indicationPrefixes: ['I25'],
          maximumDailyQuantity: 3,
          pharmacologyClasses: ['antiplatelet-aspirin'],
        },
        version: 1,
      },
      {
        allowedCombinationIds: ['medication-pci-aspirin', 'medication-perindopril'],
        allowedCourseDays: [7],
        allowedDoseTexts: ['75 mg'],
        allowedFrequencyCodes: ['QD'],
        allowedQuantities: [7],
        allowedRouteCodes: ['PO'],
        defaultCourseDays: 7,
        defaultDoseText: '75 mg',
        defaultFrequencyCode: 'QD',
        defaultQuantity: 7,
        defaultRouteCode: 'PO',
        id: 'medication-pci-clopidogrel',
        nameEn: 'Clopidogrel',
        nameZh: '硫酸氢氯吡格雷片',
        safety: {
          doseLimits: { maximumDailyDose: 300, maximumSingleDose: 300, minimumSingleDose: 75, unit: 'mg' },
          indicationPrefixes: ['I25'],
          maximumDailyQuantity: 4,
          pharmacologyClasses: ['p2y12'],
        },
        version: 1,
      },
      {
        allowedCombinationIds: ['medication-pci-aspirin', 'medication-pci-clopidogrel'],
        allowedCourseDays: [7],
        allowedDoseTexts: ['4 mg'],
        allowedFrequencyCodes: ['QD'],
        allowedQuantities: [7],
        allowedRouteCodes: ['PO'],
        defaultCourseDays: 7,
        defaultDoseText: '4 mg',
        defaultFrequencyCode: 'QD',
        defaultQuantity: 7,
        defaultRouteCode: 'PO',
        id: 'medication-perindopril',
        nameEn: 'Perindopril',
        nameZh: '培哚普利片',
        safety: {
          doseLimits: { maximumDailyDose: 8, maximumSingleDose: 8, minimumSingleDose: 2, unit: 'mg' },
          indicationPrefixes: ['I25'],
          maximumDailyQuantity: 2,
          pharmacologyClasses: ['acei'],
        },
        version: 1,
      },
    ]
    const detail: DoctorCaseDetail = {
      allergies: [],
      caseId: 'case-rx-os',
      encounter: { id: 'encounter-rx-os', versionId: '1' },
      patient: { id: 'patient-rx', identifier: 'SYN-RX', name: '合成二级预防患者', synthetic: true, versionId: '1' },
      presentation: null,
      priorFacts: [],
      registrationNumber: 'MZ-002',
      status: 'first-visit',
      taskId: 'task-rx',
      taskVersion: '1',
    }
    const initialBundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      drafts: [{
        counts: { excluded: 1, needsReview: 0, ready: 3, unavailable: 0 },
        fingerprint: sha,
        items: [
          {
            candidate: {
              catalogItemId: 'medication-pci-aspirin',
              catalogVersion: 1,
              display: '阿司匹林肠溶片',
              doseText: '100 mg',
              frequencyCode: 'QD',
              inpatient: null,
              instructionsZh: null,
              kind: 'medication',
              outpatient: { courseDays: 7, quantity: 7 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'aspirin',
            kind: 'medication',
            matchedCatalogId: 'medication-pci-aspirin',
            reasons: [],
            titleZh: '阿司匹林',
          },
          {
            candidate: {
              catalogItemId: 'medication-pci-clopidogrel',
              catalogVersion: 1,
              display: '硫酸氢氯吡格雷片',
              doseText: '75 mg',
              frequencyCode: 'QD',
              inpatient: null,
              instructionsZh: null,
              kind: 'medication',
              outpatient: { courseDays: 7, quantity: 7 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'p2y12-inhibitor',
            kind: 'medication',
            matchedCatalogId: 'medication-pci-clopidogrel',
            reasons: [],
            titleZh: '氯吡格雷（P2Y12 抑制剂）',
          },
          {
            candidate: null,
            disposition: 'excluded',
            key: 'beta-blocker',
            kind: 'medication',
            matchedCatalogId: 'medication-metoprolol',
            reasons: [{
              code: 'pulse-below-threshold',
              messageZh: '心率 46 次/分 低于 50 次/分：心动过缓时不在组套中起始 β 受体阻滞剂。',
              observedValue: 46,
              severity: 'exclude',
              sourceReference: 'Observation/vitals-1',
              threshold: 50,
            }],
            titleZh: 'β 受体阻滞剂',
          },
          {
            candidate: {
              catalogItemId: 'medication-perindopril',
              catalogVersion: 1,
              display: '培哚普利片',
              doseText: '4 mg',
              frequencyCode: 'QD',
              inpatient: null,
              instructionsZh: '早餐前口服，监测血压与血钾',
              kind: 'medication',
              outpatient: { courseDays: 7, quantity: 7 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'acei',
            kind: 'medication',
            matchedCatalogId: 'medication-perindopril',
            reasons: [],
            titleZh: '血管紧张素转换酶抑制剂',
          },
        ],
        template: {
          descriptionZh: '二级预防标准用药',
          fingerprint: sha,
          id: 'cad-pci-secondary-prevention',
          scopes: ['outpatient', 'inpatient'],
          titleEn: 'CAD/PCI secondary prevention',
          titleZh: '冠心病/PCI 二级预防',
          version: '2026-11-18.r1',
        },
      }],
      evaluatedAt: '2026-11-18T09:10:00+08:00',
      patientFacts: {
        allergies: [],
        egfr: { sourceReferences: [], status: 'present', valueMlMin173: 82 },
        vitalSigns: {
          diastolicMmHg: 72,
          pulseBpm: 46,
          recordedAt: '2026-11-18T08:50:00+08:00',
          reference: 'Observation/vitals-1',
          source: 'triage',
          status: 'present',
          systolicMmHg: 118,
          versionId: '1',
        },
        weight: { status: 'missing' },
      },
      target: { caseId: detail.caseId, encounterId: detail.encounter.id, encounterVersion: '1', scope: 'outpatient' },
    })

    const deterioratedBundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      ...initialBundle,
      drafts: [{
        ...initialBundle.drafts[0]!,
        counts: { excluded: 2, needsReview: 1, ready: 1, unavailable: 0 },
        items: [
          initialBundle.drafts[0]!.items[0]!,
          {
            candidate: null,
            disposition: 'excluded',
            key: 'p2y12-inhibitor',
            kind: 'medication',
            matchedCatalogId: 'medication-pci-clopidogrel',
            reasons: [{
              allergen: { code: 'CLOPIDOGREL', display: '硫酸氢氯吡格雷' },
              code: 'allergy-contraindication',
              messageZh: '患者存在已确认的有效药物过敏（硫酸氢氯吡格雷，编码 CLOPIDOGREL），组套剔除该药。',
              observedValue: null,
              severity: 'exclude',
              sourceReference: 'AllergyIntolerance/a1',
              threshold: null,
            }],
            titleZh: '氯吡格雷（P2Y12 抑制剂）',
          },
          initialBundle.drafts[0]!.items[2]!,
          {
            ...initialBundle.drafts[0]!.items[3]!,
            disposition: 'needs-review',
            reasons: [{
              code: 'egfr-missing',
              messageZh: '缺少可计算 eGFR（CKD-EPI 2021）的血肌酐或人口学资料，不按肾功能正常处理；肾功能下降须按肌酐清除率减量，须核实后再开立。',
              observedValue: null,
              severity: 'pending-verification',
              sourceReference: null,
              threshold: null,
            }],
          },
        ],
      }],
      patientFacts: {
        ...initialBundle.patientFacts,
        allergies: [{ code: 'CLOPIDOGREL', display: '硫酸氢氯吡格雷', reference: 'AllergyIntolerance/a1' }],
        egfr: { missingInputs: ['serumCreatinine'], status: 'missing' },
      },
    })

    let activeBundle = initialBundle
    const writeMethods: string[] = []
    const transport = changesetTransport(detail.caseId, detail.patient.id, async (input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method !== 'GET') writeMethods.push(`${method} ${String(input)}`)
      if (String(input).includes('/order-set-drafts')) return Response.json(activeBundle)
      if (String(input).includes('/clinical-prompts')) return Response.json(riskPromptBundle('medication-pci-clopidogrel', 'outpatient'))
      return Response.json(emptyRecommendationState('prescription', detail.caseId, detail.encounter.id))
    })
    vi.stubGlobal('fetch', transport.fetch)

    const actions: PrescriptionPageActions = {
      confirmNoMedication: { error: null, onSubmit: vi.fn(), pending: false },
      deleteDraft: { data: undefined, error: null, onSubmit: vi.fn(), pending: false },
      issue: { error: null, onSubmit: vi.fn(), pending: false },
      saveDraft: { error: null, onSubmit: vi.fn(), pending: false, savedRevision: undefined, success: false },
      withdraw: { error: null, onSubmit: vi.fn(), pending: false },
    }
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={client}>
        <ServerOutpatientDrafts subjectId={detail.caseId}>
        <PrescriptionPage
          actions={actions}
          allowWithdrawal={false}
          catalog={catalog}
          detail={detail}
          elementId="prescription-tab"
          locale="zh-CN"
          messages={messages}
          readOnly={false}
          recommendationScope="scope-rx"
          referenceSearch={{ data: { items: [], page: 1, pageSize: 20, releaseId: 'rel-1', total: 0 }, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() }}
        />
        </ServerOutpatientDrafts>
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('button', { name: '套用专病组套' }))
    const pendingPanel = await screen.findByRole('region', { name: '待签批处方清单' })
    await waitFor(() => {
      for (const name of ['阿司匹林肠溶片', '硫酸氢氯吡格雷片', '培哚普利片']) expect(within(pendingPanel).getByText(name, { exact: true })).toBeDefined()
    })
    expect(within(pendingPanel).queryByText(/美托洛尔/)).toBeNull()
    const riskNote = await screen.findByText('双抗出血风险增高，先核对评分和既往出血史。')
    const row = riskNote.closest<HTMLElement>('[data-changeset-row-mode]')!
    expect(within(row).getByRole('button', { name: '编辑 硫酸氢氯吡格雷片' })).toBeDefined()
    expect(within(row).queryByRole('button', { name: '编辑 阿司匹林肠溶片' })).toBeNull()
    expect(screen.getByText('已按禁忌剔除')).toBeTruthy()
    expect(screen.getByText(/心率 46 次\/分 低于 50 次\/分/)).toBeTruthy()
    expect(transport.read()?.groups.find(group => group.groupKind === 'prescription-sheet')?.payload.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ catalogItemId: 'medication-pci-aspirin' }),
      expect.objectContaining({ catalogItemId: 'medication-pci-clopidogrel' }),
      expect.objectContaining({ catalogItemId: 'medication-perindopril', instructions: '早餐前口服，监测血压与血钾' }),
    ]))
    expect(within(pendingPanel).getByText(/早餐前口服，监测血压与血钾/)).toBeTruthy()
    expect(actions.saveDraft.onSubmit).not.toHaveBeenCalled()
    expect(actions.issue.onSubmit).not.toHaveBeenCalled()
    activeBundle = deterioratedBundle
    await user.click(screen.getByRole('button', { name: '套用专病组套' }))
    await waitFor(() => {
      expect(within(pendingPanel).queryByText('硫酸氢氯吡格雷片', { exact: true })).toBeNull()
      expect(within(pendingPanel).getByText('培哚普利片', { exact: true })).toBeDefined()
      expect(within(pendingPanel).getByText('阿司匹林肠溶片', { exact: true })).toBeDefined()
    })
    expect(screen.getByText(/已从待开清单移除受限项 1 项/)).toBeTruthy()
    expect(screen.getByText(/编码 CLOPIDOGREL/)).toBeTruthy()
    expect(actions.issue.onSubmit).not.toHaveBeenCalled()
    expect(writeMethods).toEqual([])
    expect(transport.writes.length).toBeGreaterThan(0)
    expect(transport.writes.every(path => path.endsWith('/clinical-changesets/actions/edit'))).toBe(true)
    client.clear()
  })

  it('住院组套区分检查模板并共享服务端，重筛提示风险且保留医生已加入内容', async () => {
    const pureInpatientInvestigations = orderSetSelectorOptions.filter(option =>
      option.scopes.includes('inpatient')
      && option.itemKinds.some(kind => kind === 'laboratory' || kind === 'examination')
      && !option.itemKinds.includes('medication'))
    expect(pureInpatientInvestigations.map(option => option.id)).toEqual([
      'chest-pain-stat-workup',
      'cad-admission-baseline',
    ])

    const session: SessionContext = {
      actor: {
        actorId: 'actor-ip-doc',
        epoch: 'epoch-1',
        organizationId: 'organization-inpatient',
        practitionerRoleId: 'role-ip-doc',
        roleCode: 'inpatient-doctor',
        scenarioRunId: 'run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [],
      user: { email: 'ip-doc@demo.clinmesh.local', id: 'user-ip-doc', name: '住院医生' },
    }
    const admission = inpatientAdmissionSchema.parse({
      admissionRoute: 'direct',
      chargesFen: 0,
      depositFen: 50000,
      financialStatus: 'open',
      id: 'admission-os-1',
      inpatientNumber: 'ZY-OS-1',
      organizationId: 'organization-inpatient',
      patientId: 'patient-ip-1',
      patientName: '合成住院患者',
      recordStatus: 'open',
      registeredAt: '2026-11-18T08:00:00+08:00',
      status: 'admitted',
      versionId: '2',
      wardId: 'ward-general',
    })
    const salineCatalogItem = {
      allowedRouteCodes: ['IVGTT', 'IV'] as const,
      defaultRouteCode: 'IVGTT' as const,
      doseBasis: { amount: 500, unit: 'mL' },
      doses: [{ doseText: '500 mL', quantity: 1 }],
      display: '0.9%氯化钠注射液',
      frequencyCodes: ['QD', 'ONCE'] as const,
      id: 'medication-sodium-chloride',
      lots: [],
      maxDoseQuantity: 6,
      priceFen: 100,
      unit: '瓶',
      version: 1,
    }
    const hydrationReadyBundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      drafts: [{
        counts: { excluded: 0, needsReview: 0, ready: 2, unavailable: 0 },
        fingerprint: sha,
        items: [
          {
            candidate: {
              catalogItemId: salineCatalogItem.id,
              catalogVersion: 1,
              display: salineCatalogItem.display,
              doseText: '1000 mL',
              frequencyCode: 'ONCE',
              inpatient: { doseQuantity: 2, duration: 'temporary' },
              instructionsZh: '静脉滴注，按 1 mL/kg/h 调整滴速',
              kind: 'medication',
              outpatient: null,
              routeCode: 'IVGTT',
            },
            disposition: 'ready',
            key: 'isotonic-saline-hydration',
            kind: 'medication',
            matchedCatalogId: salineCatalogItem.id,
            reasons: [],
            titleZh: '0.9% 氯化钠围术期水化',
          },
          {
            candidate: {
              catalogItemId: 'hospital-lab-scr',
              catalogVersion: 1,
              display: '肌酐测定',
              indicationCode: 'clinical-evaluation',
              indicationCodes: ['clinical-evaluation'],
              kind: 'laboratory',
              outpatientBilling: null,
              priceFen: 1000,
            },
            disposition: 'ready',
            key: 'creatinine-recheck',
            kind: 'laboratory',
            matchedCatalogId: 'hospital-lab-scr',
            reasons: [],
            titleZh: '血肌酐复查',
          },
        ],
        template: {
          descriptionZh: '对比剂肾损高危围术期水化',
          fingerprint: sha,
          id: 'cin-perioperative-hydration',
          scopes: ['inpatient'],
          titleEn: 'Contrast nephropathy perioperative hydration',
          titleZh: '对比剂肾损高危围术期水化',
          version: '2026-11-18.r1',
        },
      }],
      evaluatedAt: '2026-11-18T09:15:00+08:00',
      patientFacts: {
        allergies: [],
        egfr: { sourceReferences: [], status: 'present', valueMlMin173: 41.2 },
        vitalSigns: {
          diastolicMmHg: 76,
          pulseBpm: 72,
          recordedAt: '2026-11-18T08:30:00+08:00',
          reference: 'Observation/ip-v1',
          source: 'inpatient-nursing',
          status: 'present',
          systolicMmHg: 124,
          versionId: '1',
        },
        weight: { recordedAt: '2026-11-18T08:30:00+08:00', reference: 'Observation/ip-v1', status: 'present', versionId: '1', weightKg: 68 },
      },
      target: { admissionId: admission.id, encounterVersion: '2', scope: 'inpatient' },
    })

    const hydrationReviewBundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      ...hydrationReadyBundle,
      drafts: [{
        ...hydrationReadyBundle.drafts[0]!,
        counts: { excluded: 0, needsReview: 1, ready: 1, unavailable: 0 },
        items: [
          {
            ...hydrationReadyBundle.drafts[0]!.items[0]!,
            disposition: 'needs-review',
            reasons: [{
              code: 'weight-missing',
              messageZh: '缺少体重记录，无法按体重核定剂量或滴速；水化滴速按体重 1 mL/kg/h 核定，须核实后再开立。',
              observedValue: null,
              severity: 'pending-verification',
              sourceReference: null,
              threshold: null,
            }],
          },
          hydrationReadyBundle.drafts[0]!.items[1]!,
        ],
      }],
      patientFacts: { ...hydrationReadyBundle.patientFacts, weight: { status: 'missing' } },
    })

    const hydrationExcludedBundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      ...hydrationReadyBundle,
      drafts: [{
        ...hydrationReadyBundle.drafts[0]!,
        counts: { excluded: 1, needsReview: 0, ready: 1, unavailable: 0 },
        items: [
          {
            candidate: null,
            disposition: 'excluded',
            key: 'isotonic-saline-hydration',
            kind: 'medication',
            matchedCatalogId: salineCatalogItem.id,
            reasons: [{
              allergen: { code: 'NACL', display: '氯化钠制剂' },
              code: 'allergy-contraindication',
              messageZh: '患者存在已确认的有效药物过敏（氯化钠制剂，编码 NACL），组套剔除该药。',
              observedValue: null,
              severity: 'exclude',
              sourceReference: 'AllergyIntolerance/ip-a1',
              threshold: null,
            }],
            titleZh: '0.9% 氯化钠围术期水化',
          },
          hydrationReadyBundle.drafts[0]!.items[1]!,
        ],
      }],
    })

    const chestPainInpatientBundle: OrderSetDraftBundle = orderSetDraftBundleSchema.parse({
      ...hydrationReadyBundle,
      drafts: [{
        counts: { excluded: 0, needsReview: 0, ready: 2, unavailable: 0 },
        fingerprint: sha,
        items: [
          {
            candidate: {
              catalogVersion: 1,
              display: '常规十二导联心电图',
              examCode: 'ecg-12-lead',
              indication: '急性胸痛首诊，10 分钟内完成 12 导联心电图评估 ST 段改变',
              kind: 'examination',
              outpatientBilling: null,
              priceFen: 3000,
              serviceId: 'examination-ecg-12-lead',
            },
            disposition: 'ready',
            key: 'ecg-12-lead',
            kind: 'examination',
            matchedCatalogId: 'examination-ecg-12-lead',
            reasons: [],
            titleZh: '常规 12 导联心电图',
          },
          {
            candidate: {
              catalogItemId: 'hospital-lab-hs-ctni',
              catalogVersion: 1,
              display: '高敏心肌肌钙蛋白I测定',
              indicationCode: 'clinical-evaluation',
              indicationCodes: ['clinical-evaluation'],
              kind: 'laboratory',
              outpatientBilling: null,
              priceFen: 8000,
            },
            disposition: 'ready',
            key: 'hs-ctni',
            kind: 'laboratory',
            matchedCatalogId: 'hospital-lab-hs-ctni',
            reasons: [],
            titleZh: '高敏心肌肌钙蛋白 I',
          },
        ],
        template: {
          descriptionZh: '胸痛首诊急查',
          fingerprint: sha,
          id: 'chest-pain-stat-workup',
          scopes: ['outpatient', 'inpatient'],
          titleEn: 'Chest pain stat work-up',
          titleZh: '胸痛首诊急查',
          version: '2026-11-18.r1',
        },
      }],
    })

    let currentHydration = hydrationReadyBundle
    const writeMethods: string[] = []
    const readRequest = async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const url = String(input)
      if (method !== 'GET') writeMethods.push(`${method} ${url}`)
      if (url.includes('templateId=chest-pain-stat-workup')) return Response.json(chestPainInpatientBundle)
      if (url.includes('/order-set-drafts')) return Response.json(currentHydration)
      if (url.endsWith('/clinical-catalog')) return Response.json({ diagnoses: [], medications: [salineCatalogItem], services: [] })
      if (url.endsWith('/clinical')) {
        return Response.json({
          admissionId: admission.id,
          charges: [],
          chargesFen: 0,
          diagnosis: {
            entries: [{
              admissionCondition: '1',
              coding: { code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', id: 'diag-cad', sourceLocator: 'synthetic', system: 'urn:clinmesh:reference:nhsa-diagnosis', version: '2022' },
              conditionId: 'cond-1',
              ordinal: 1,
              role: 'primary',
            }],
            revision: 1,
          },
          dispenses: [],
          encounterVersion: '2',
          executions: [],
          orders: [],
        })
      }
      if (url.includes('/catalog-search?')) {
        return Response.json({
          items: [{ catalogItemId: salineCatalogItem.id, catalogVersion: 1, display: salineCatalogItem.display, id: salineCatalogItem.id, medication: salineCatalogItem, missingFields: [], status: 'available' }],
          kind: 'medication',
          page: 1,
          pageSize: 20,
          source: 'hospital',
          total: 1,
        })
      }
      if (url.endsWith('/surgeries')) return Response.json({ admissionId: admission.id, encounterVersion: '2', executions: [], requests: [], virtualTime: '2026-11-18T09:00:00+08:00' })
      if (url.endsWith('/investigations')) return Response.json({ admissionId: admission.id, examinationRequests: [], imagingRequests: [], laboratoryRequests: [], sent: [] })
      if (url.endsWith('/investigation-catalog')) {
        return Response.json({
          items: [
            { available: true, display: '肌酐测定', id: 'hospital-lab-scr', indicationCodes: ['clinical-evaluation'], kind: 'laboratory', priceFen: 1000, version: 1 },
            { available: true, display: '高敏心肌肌钙蛋白I测定', id: 'hospital-lab-hs-ctni', indicationCodes: ['clinical-evaluation'], kind: 'laboratory', priceFen: 8000, version: 1 },
            { available: true, display: '常规十二导联心电图', id: 'examination-ecg-12-lead', indicationCodes: [], kind: 'examination', priceFen: 3000, version: 1 },
          ],
        })
      }
      return undefined
    }

    let mounted = mountSingleTrack('orders', { session, admission, diagnosed: true, medicationsCatalog: [salineCatalogItem], onRequest: readRequest })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
    const orderDialog = within(screen.getByRole('dialog', { name: '开立医嘱' }))
    await user.click(orderDialog.getByRole('button', { name: '套用专病组套' }))
    const salineSection = await orderDialog.findByRole('region', { name: '待签批：0.9%氯化钠注射液' })
    expect(within(salineSection).getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '1000 mL')
    expect(within(salineSection).getByDisplayValue('静脉滴注，按 1 mL/kg/h 调整滴速')).toBeDefined()
    expect(within(salineSection).getByRole('button', { name: '临时' }).getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(mounted.readChangeset()?.groups).toHaveLength(2))
    currentHydration = hydrationReviewBundle
    await user.click(orderDialog.getByRole('button', { name: '套用专病组套' }))
    expect(await orderDialog.findByText(/缺少体重记录/)).toBeDefined()
    expect(within(salineSection).getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '1000 mL')
    currentHydration = hydrationExcludedBundle
    await user.click(orderDialog.getByRole('button', { name: '套用专病组套' }))
    expect(await orderDialog.findByText('已按禁忌剔除')).toBeDefined()
    expect(within(salineSection).getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '1000 mL')
    expect(mounted.readChangeset()?.groups).toHaveLength(2)
    await user.click(orderDialog.getByRole('button', { name: '完成选择' }))
    const saved = mounted.readChangeset()
    expect(mounted.requests.filter(request => request.init?.method === 'POST').every(request => request.path.endsWith('/clinical-changesets/actions/edit'))).toBe(true)
    mounted.unmount()
    mounted = mountSingleTrack('investigations', { session, admission, changeset: saved, onRequest: readRequest })
    await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
    const invDialog = within(screen.getByRole('dialog', { name: '开立住院检查' }))
    expect(invDialog.getByRole('combobox', { name: '专病组套' }).textContent).toContain('胸痛首诊急查')
    expect(await invDialog.findByRole('region', { name: '待签批：肌酐测定' })).toBeDefined()
    await user.click(invDialog.getByRole('button', { name: '套用专病组套' }))
    expect(await invDialog.findByRole('region', { name: '待签批：高敏心肌肌钙蛋白I测定' })).toBeDefined()
    expect(await invDialog.findByRole('region', { name: '待签批：常规十二导联心电图' })).toBeDefined()
    expect(mounted.readChangeset()?.groups).toHaveLength(4)
    expect(mounted.requests.filter(request => request.init?.method === 'POST').every(request => request.path.endsWith('/clinical-changesets/actions/edit'))).toBe(true)
    expect(writeMethods.every(path => path.endsWith('/clinical-changesets/actions/edit'))).toBe(true)
  })
})
