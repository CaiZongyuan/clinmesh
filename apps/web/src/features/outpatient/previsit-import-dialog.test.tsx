// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalDocumentContent, DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { ClinicalDocumentPage, type ClinicalDocumentPageActions } from './clinical-document-page.tsx'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { PrevisitHandoffPanel } from './previsit-handoff-panel.tsx'
import {
  buildPrevisitImportDrafts,
  computePrevisitImportRevert,
  getLatestActiveImportBatch,
  getLatestSignedImportFields,
  resetPrevisitImportStoreForTest,
  usePrevisitImportStore,
  type PrevisitImportBatch,
} from './previsit-import-mapper.ts'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'

const session: SessionContext = {
  actor: {
    actorId: 'actor-doctor',
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
    practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor',
    organizationId: 'organization-outpatient',
    locationId: 'location-outpatient',
    roleCode: 'outpatient-doctor',
  },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' },
  availableRoles: [],
}

const blankDocument: ClinicalDocumentContent = {
  chiefComplaint: '',
  historyOfPresentIllness: '',
  priorMedicalHistory: '系统未记录既往病史。',
  familyHistory: '',
  allergyHistory: '',
  menstrualHistory: '',
  obstetricHistory: '',
  physicalExamination: '',
  auxiliaryExamination: '',
  assessment: '',
  disposition: '',
  followUp: '',
}

function makeSevenFieldHandoff(overrides: Partial<PrevisitHandoff> = {}): PrevisitHandoff {
  return {
    version: 1,
    method: 'patient',
    reviewed: true,
    handedAt: '2026-12-22T09:10:00+08:00',
    organized: true,
    chiefComplaint: '左耳耳鸣三天',
    summary: '近 3 天出现左侧耳鸣，安静环境明显。',
    questions: ['需要做听力检查吗'],
    messages: [
      { sessionId: SESSION_ID, turn: 1, text: '我左耳耳鸣三天了，安静时明显。', at: '2026-12-22T09:01:00+08:00' },
      { sessionId: SESSION_ID, turn: 2, text: '既往有高血压 5 年，青霉素过敏，母亲有偏头痛。', at: '2026-12-22T09:03:00+08:00' },
      { sessionId: SESSION_ID, turn: 3, text: '月经规律，末次 2026-12-01，孕 1 产 1。', at: '2026-12-22T09:05:00+08:00' },
    ],
    unasked: ['99999999-9999-4999-8999-999999999991'],
    visitFacts: {
      version: 1,
      clues: [],
      facts: [
        {
          factId: '10000000-0000-4000-8000-000000000001',
          version: 1,
          subject: 'self',
          concept: 'symptom.tinnitus',
          conceptName: '耳鸣',
          status: 'present',
          q: { location: '左耳' },
          time: '三天',
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '左耳耳鸣三天了' }],
          revisions: [],
        },
        {
          factId: '10000000-0000-4000-8000-000000000002',
          version: 1,
          subject: 'self',
          concept: 'history.hypertension',
          status: 'present',
          q: { years: 5 },
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '既往有高血压 5 年' }],
          revisions: [],
        },
        {
          factId: '10000000-0000-4000-8000-000000000003',
          version: 1,
          subject: 'self',
          concept: 'allergy.penicillin',
          conceptName: '青霉素过敏',
          status: 'present',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '青霉素过敏' }],
          revisions: [],
        },
        {
          factId: '10000000-0000-4000-8000-000000000004',
          version: 1,
          subject: 'mother',
          concept: 'history.migraine',
          conceptName: '偏头痛',
          status: 'present',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '母亲有偏头痛' }],
          revisions: [],
        },
        {
          factId: '10000000-0000-4000-8000-000000000005',
          version: 1,
          subject: 'self',
          concept: 'history.menstrual-cycle',
          conceptName: '月经规律',
          status: 'present',
          q: {},
          time: '末次 2026-12-01',
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 3, quote: '月经规律，末次 2026-12-01' }],
          revisions: [],
        },
        {
          factId: '10000000-0000-4000-8000-000000000006',
          version: 1,
          subject: 'self',
          concept: 'history.obstetric',
          conceptName: '孕产史',
          status: 'present',
          q: {},
          time: '孕 1 产 1',
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 3, quote: '孕 1 产 1' }],
          revisions: [],
        },
        {
          factId: '99999999-9999-4999-8999-999999999991',
          version: 1,
          subject: 'self',
          concept: 'symptom.vertigo',
          conceptName: '眩晕',
          status: 'not-asked',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '左耳耳鸣三天了' }],
          revisions: [],
        },
      ],
    },
    ...overrides,
  }
}

function makeDetail(overrides: Partial<DoctorCaseDetail> = {}): DoctorCaseDetail {
  return {
    registrationNumber: null,
    allergies: [],
    caseId: 'case-import-1',
    encounter: { id: 'enc-1', status: 'in-progress', versionId: '1' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '林测试', gender: 'female', birthDate: '1992-01-01', synthetic: true, versionId: '1' },
    presentation: null,
    priorFacts: [],
    status: 'first-visit',
    taskId: 'task-1',
    taskVersion: '1',
    clinicalDocument: { signed: [] },
    consultation: { turns: [], version: 1, mode: 'simulated-agent' },
    clinicalHistory: {
      policyVersion: 'outpatient-history-v2',
      requiredFields: [],
      reason: 'general-outpatient',
      showByDefault: false,
      visitKind: 'initial',
      classificationEditable: false,
    },
    ...overrides,
  }
}

const dummyActions: ClinicalDocumentPageActions = {
  prepareSign: { data: undefined, error: null, onReset: vi.fn(), onSubmit: vi.fn(), pending: false },
  revise: { error: null, onSubmit: vi.fn(), pending: false, success: false },
  sign: { error: null, onSubmit: vi.fn(), pending: false, success: false },
}

beforeEach(() => {
  window.sessionStorage.clear()
  resetPrevisitImportStoreForTest()
})

afterEach(() => {
  cleanup()
  resetPrevisitImportStoreForTest()
  vi.unstubAllGlobals()
})

it('buildPrevisitImportDrafts 严格限定 7 项白名单、带原话出处、缺证据与拒答留空且不编造阴性症状', () => {
  const handoff = makeSevenFieldHandoff({
    visitFacts: {
      version: 1,
      clues: [],
      facts: [
        ...makeSevenFieldHandoff().visitFacts.facts.filter(f => f.concept !== 'allergy.penicillin'),
        {
          factId: '10000000-0000-4000-8000-000000000099',
          version: 1,
          subject: 'self',
          concept: 'allergy.drug',
          conceptName: '药物过敏',
          status: 'unknown',
          unknownReason: 'declined',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '过敏不想说' }],
          revisions: [],
        },
      ],
    },
  })

  const drafts = buildPrevisitImportDrafts({ handoff, zh: true })
  const fields = drafts.map(d => d.field)
  expect(fields).toEqual([
    'chiefComplaint',
    'historyOfPresentIllness',
    'priorMedicalHistory',
    'familyHistory',
    'menstrualHistory',
    'obstetricHistory',
  ])
  expect(fields).not.toContain('allergyHistory')
  expect(fields).not.toContain('physicalExamination')
  expect(fields).not.toContain('assessment')
  expect(drafts.every(d => d.citations.length > 0)).toBe(true)
  expect(JSON.stringify(drafts)).not.toContain('无眩晕')
  expect(JSON.stringify(drafts)).not.toContain('无药物过敏')

  expect(buildPrevisitImportDrafts({
    handoff: makeSevenFieldHandoff({ degraded: true, organized: false, visitFacts: { version: 0, clues: [], facts: [] } }),
    zh: true,
  })).toEqual([])
})

it('computePrevisitImportRevert 仅撤回未改动的导入字段并完整保留医生手改内容', () => {
  const batch: PrevisitImportBatch = {
    batchId: 'b-1',
    caseId: 'case-1',
    scopeKey: 'scope-1',
    handoffKey: 'h-1',
    importedAt: '2026-12-22T09:15:00.000Z',
    importedFields: ['chiefComplaint', 'historyOfPresentIllness', 'priorMedicalHistory'],
    skippedFields: ['allergyHistory'],
    fields: {
      chiefComplaint: {
        field: 'chiefComplaint',
        previousValue: '',
        hadServerValue: false,
        importedValue: '左耳耳鸣三天',
        citations: [{ kind: 'fact', quote: '左耳耳鸣三天了' }],
      },
      historyOfPresentIllness: {
        field: 'historyOfPresentIllness',
        previousValue: '',
        hadServerValue: false,
        importedValue: '近 3 天出现左侧耳鸣。',
        citations: [{ kind: 'fact', quote: '左耳耳鸣三天了' }],
      },
      priorMedicalHistory: {
        field: 'priorMedicalHistory',
        previousValue: '系统未记录既往病史。',
        hadServerValue: false,
        importedValue: '患者自述：高血压（5 年）',
        citations: [{ kind: 'fact', quote: '既往有高血压 5 年' }],
      },
    },
  }

  const reverted = computePrevisitImportRevert({
    batch,
    currentValues: {
      chiefComplaint: '左耳耳鸣三天',
      historyOfPresentIllness: '近 3 天左侧耳鸣，医生补充夜间明显。',
      priorMedicalHistory: '患者自述：高血压（5 年）',
    },
    baseValues: {
      chiefComplaint: '',
      historyOfPresentIllness: '',
      priorMedicalHistory: '系统未记录既往病史。',
    },
  })

  expect(reverted.revertedFields).toEqual(['chiefComplaint', 'priorMedicalHistory'])
  expect(reverted.preservedEditedFields).toEqual(['historyOfPresentIllness'])
  expect(reverted.operations).toEqual([
    { field: 'chiefComplaint', kind: 'clear', restoreValue: '' },
    { field: 'priorMedicalHistory', kind: 'clear', restoreValue: '系统未记录既往病史。' },
  ])
})

function IntegratedWorkspace({
  caseDetail,
  initialDoc = blankDocument,
  initialChangeset = null,
  clinicalProposalEnabled = true,
  recorder,
  scopeOverride,
  sessionOverride = session,
}: {
  caseDetail: DoctorCaseDetail
  initialDoc?: ClinicalDocumentContent
  initialChangeset?: ClinicalChangesetView | null
  clinicalProposalEnabled?: boolean
  recorder?: { current: OutpatientChangesetTestRecorder | null }
  scopeOverride?: string
  sessionOverride?: SessionContext
}) {
  const [doc, setDoc] = useState<ClinicalDocumentContent>(initialDoc)
  const completed = caseDetail.encounter.status === 'completed'
  const effectiveScope = scopeOverride ?? `scope:${caseDetail.caseId}`
  return (
    <OutpatientTestChangesetProvider
      subjectId={caseDetail.caseId}
      initialChangeset={initialChangeset}
      clinicalProposalEnabled={clinicalProposalEnabled}
      recorder={recorder}
    >
      <PrevisitHandoffPanel
        key={`${effectiveScope}:${caseDetail.caseId}`}
        caseId={caseDetail.caseId}
        patientId={caseDetail.patient.id}
        session={sessionOverride}
        scope={effectiveScope}
        canWrite={!completed}
        completed={completed}
        zh
      />
      <ClinicalDocumentPage
        actions={dummyActions}
        allowRevision={!completed}
        detail={caseDetail}
        elementId="clinical-doc"
        locale="zh-CN"
        messages={getWorkspaceMessages('zh-CN')}
        onDocumentChange={setDoc}
        scope={effectiveScope}
        workingDocument={doc}
      />
    </OutpatientTestChangesetProvider>
  )
}

function stubHandoffFetch(handoff: PrevisitHandoff) {
  const prevFetch = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/external-documents')) return Response.json({ documents: [] })
    if (url.endsWith('/previsit')) return Response.json({ sessions: [], handoff })
    return prevFetch(input, init)
  }))
}

it('A10 首次自动弹窗仅一次，手动编辑保护，导入/手改/撤回保护手改且输入不折叠小结', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const handoff = makeSevenFieldHandoff()
  const detail = makeDetail()

  stubHandoffFetch(handoff)
  const first = render(
    <QueryClientProvider client={client}>
      <IntegratedWorkspace
        caseDetail={detail}
        initialDoc={{ ...blankDocument, allergyHistory: '医生手填：磺胺类过敏' }}
        recorder={recorder}
      />
    </QueryClientProvider>,
  )

  // 首次可导入自动弹窗
  const dialog = await screen.findByRole('dialog', { name: '核对并导入诊前自述' })
  expect(dialog.textContent).toContain('左耳耳鸣三天')
  expect(dialog.textContent).toContain('既往有高血压 5 年')
  // 已有内容过敏史默认不勾选且显示保护标记
  const allergyCard = dialog.querySelector('[data-import-field="allergyHistory"]') as HTMLElement
  expect(allergyCard.textContent).toContain('已有内容 · 默认保护')
  expect(within(allergyCard).getByRole('checkbox').getAttribute('aria-checked')).toBe('false')

  // 关闭后再重挂不会重复自动弹窗
  fireEvent.click(within(dialog).getByRole('button', { name: '暂不导入' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '核对并导入诊前自述' })).toBeNull())
  first.unmount()

  stubHandoffFetch(handoff)
  render(
    <QueryClientProvider client={client}>
      <IntegratedWorkspace
        caseDetail={detail}
        initialDoc={{ ...blankDocument, allergyHistory: '医生手填：磺胺类过敏' }}
        recorder={recorder}
      />
    </QueryClientProvider>,
  )

  const collapsedRegion = await screen.findByRole('region', { name: '诊前交接' })
  expect(collapsedRegion.getAttribute('data-handoff-collapsed')).toBe('true')
  expect(screen.queryByRole('dialog', { name: '核对并导入诊前自述' })).toBeNull()

  fireEvent.click(within(collapsedRegion).getByRole('button', { name: /诊前交接/ }))
  const region = await screen.findByRole('region', { name: '诊前交接' })
  expect(region.getAttribute('data-handoff-collapsed')).toBe('false')

  // 手动打开导入窗口并确认导入（6 项导入，过敏史跳过保护）
  fireEvent.click(within(region).getByRole('button', { name: '核对并导入病历' }))
  const reopened = await screen.findByRole('dialog', { name: '核对并导入诊前自述' })
  fireEvent.click(within(reopened).getByRole('button', { name: /确认导入病历草稿（6 项）/ }))

  await waitFor(() => expect((screen.getByLabelText('主诉') as HTMLInputElement).value).toBe('左耳耳鸣三天'))
  expect((screen.getByLabelText('过敏史') as HTMLTextAreaElement).value).toBe('医生手填：磺胺类过敏')
  expect(region.getAttribute('data-handoff-collapsed')).toBe('false')
  expect(region.textContent).toContain('患者自述导入（待核对）')
  expect(screen.getAllByText('患者自述导入（待医生核对）').length).toBeGreaterThanOrEqual(5)

  // 修改现病史 -> 标记变为“医生已修改（待签署）”，且交接区不自动折叠
  const hpi = screen.getByLabelText('现病史') as HTMLTextAreaElement
  fireEvent.change(hpi, { target: { value: '近 3 天左耳耳鸣，医生补充伴耳闷。' } })
  expect(region.getAttribute('data-handoff-collapsed')).toBe('false')
  await waitFor(() => expect(screen.getByText('医生已修改（待签署）')).toBeTruthy())

  // 撤回导入：未手改字段恢复，医生手改的现病史与过敏史保留
  fireEvent.click(within(region).getByRole('button', { name: '撤回导入' }))
  await waitFor(() => expect((screen.getByLabelText('主诉') as HTMLInputElement).value).toBe(''))
  expect((screen.getByLabelText('现病史') as HTMLTextAreaElement).value).toBe('近 3 天左耳耳鸣，医生补充伴耳闷。')
  expect((screen.getByLabelText('过敏史') as HTMLTextAreaElement).value).toBe('医生手填：磺胺类过敏')
  expect(region.textContent).toContain('已保留医生手改')
})

it('不满足条件（已签署/只读/无 Changeset/医生已有草稿/空可导入项）时不自动弹窗，签署后区分已核验状态', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const handoff = makeSevenFieldHandoff()

  // 1. 已签署病例
  const signedDetail = makeDetail({
    caseId: 'case-signed',
    encounter: { id: 'enc-s', status: 'completed', versionId: '2' },
    clinicalDocument: {
      signed: [{
        bundleId: 'b1',
        compositionId: 'c1',
        compositionVersion: '1',
        documentId: 'd1',
        provenanceId: 'p1',
        revisionNumber: 1,
        signedAt: '2026-12-22T09:30:00+08:00',
        content: {
          ...blankDocument,
          chiefComplaint: '左耳耳鸣三天',
          historyOfPresentIllness: '医生已核验并签署现病史',
          priorMedicalHistory: '高血压',
          physicalExamination: '双耳外耳道通畅',
          auxiliaryExamination: '暂无',
          assessment: '耳鸣待查',
          disposition: '完善电测听',
          followUp: '一周复诊',
        },
      }],
    },
  })
  stubHandoffFetch(handoff)
  render(
    <QueryClientProvider client={client}>
      <IntegratedWorkspace caseDetail={signedDetail} />
    </QueryClientProvider>,
  )
  const signedCollapsed = await screen.findByRole('region', { name: '诊前交接' })
  expect(screen.queryByRole('dialog', { name: '核对并导入诊前自述' })).toBeNull()
  fireEvent.click(within(signedCollapsed).getByRole('button', { name: /诊前交接/ }))
  await waitFor(() => expect(screen.getAllByText('医生已核验并签署').length).toBeGreaterThanOrEqual(1))
  expect(screen.queryByText('患者自述导入（待医生核对）')).toBeNull()
  expect(screen.queryByRole('button', { name: '撤回导入' })).toBeNull()
  cleanup()

  // 2. Changeset 未启用
  stubHandoffFetch(handoff)
  render(
    <QueryClientProvider client={client}>
      <IntegratedWorkspace caseDetail={makeDetail({ caseId: 'case-no-cs' })} clinicalProposalEnabled={false} />
    </QueryClientProvider>,
  )
  await screen.findByRole('region', { name: '诊前交接' })
  expect(screen.queryByRole('dialog', { name: '核对并导入诊前自述' })).toBeNull()
  cleanup()

  // 3. 无可导入项（仅有 unasked）
  stubHandoffFetch(makeSevenFieldHandoff({
    chiefComplaint: undefined,
    summary: undefined,
    unasked: ['99999999-9999-4999-8999-999999999991'],
    visitFacts: {
      version: 1,
      clues: [],
      facts: [{
        factId: '99999999-9999-4999-8999-999999999991',
        version: 1,
        subject: 'self',
        concept: 'symptom.vertigo',
        conceptName: '眩晕',
        status: 'not-asked',
        q: {},
        time: null,
        sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '未问' }],
        revisions: [],
      }],
    },
  }))
  render(
    <QueryClientProvider client={client}>
      <IntegratedWorkspace caseDetail={makeDetail({ caseId: 'case-no-drafts' })} />
    </QueryClientProvider>,
  )
  const noDraftsCollapsed = await screen.findByRole('region', { name: '诊前交接' })
  expect(screen.queryByRole('dialog', { name: '核对并导入诊前自述' })).toBeNull()
  fireEvent.click(within(noDraftsCollapsed).getByRole('button', { name: /诊前交接/ }))
  const noDraftsRegion = await screen.findByRole('region', { name: '诊前交接' })
  expect(noDraftsRegion.getAttribute('data-handoff-collapsed')).toBe('false')
  expect(screen.queryByRole('button', { name: '核对并导入病历' })).toBeNull()
})

it('同一 caseId 跨工作区或世代复用时，按 scopeKey 隔离导入批次且不阻断新上下文首次自动弹窗', async () => {
  const sharedCaseId = 'case-shared-scope'
  const priorBatch: PrevisitImportBatch = {
    batchId: 'batch-old-epoch',
    caseId: sharedCaseId,
    scopeKey: 'ws-old:epoch-1',
    handoffKey: 'h-old',
    importedAt: '2026-12-22T09:15:00.000Z',
    importedFields: ['chiefComplaint'],
    skippedFields: [],
    fields: {
      chiefComplaint: {
        field: 'chiefComplaint',
        previousValue: '',
        hadServerValue: false,
        importedValue: '旧世代主诉',
        citations: [{ kind: 'fact', quote: '旧世代主诉' }],
      },
    },
  }
  usePrevisitImportStore.getState().recordImportBatch(sharedCaseId, priorBatch, {
    kind: 'imported',
    batchId: priorBatch.batchId,
    scopeKey: priorBatch.scopeKey,
    importedFields: ['chiefComplaint'],
    skippedFields: [],
  })

  expect(getLatestActiveImportBatch([priorBatch], 'ws-old:epoch-1')?.batchId).toBe('batch-old-epoch')
  expect(getLatestActiveImportBatch([priorBatch], 'ws-new:epoch-2')).toBeUndefined()
  expect(getLatestSignedImportFields([priorBatch], 'ws-new:epoch-2').size).toBe(0)

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const newSession: SessionContext = {
    ...session,
    actor: {
      ...session.actor,
      workspaceId: 'ws-new',
      epoch: 'epoch-2',
    },
  }
  stubHandoffFetch(makeSevenFieldHandoff())
  render(
    <QueryClientProvider client={client}>
      <IntegratedWorkspace
        caseDetail={makeDetail({ caseId: sharedCaseId })}
        scopeOverride="ws-new:epoch-2"
        sessionOverride={newSession}
      />
    </QueryClientProvider>,
  )

  const dialog = await screen.findByRole('dialog', { name: '核对并导入诊前自述' })
  expect(dialog.textContent).toContain('左耳耳鸣三天')
  expect(screen.queryByRole('button', { name: '撤回最近导入' })).toBeNull()
})
