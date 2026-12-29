// @vitest-environment jsdom
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import {
  doctorCaseDetailSchema,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import { useImagingViewState } from './imaging-view-state.ts'
import { Button } from '@clinmesh/ui/components/button'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { CaseDetail } from './doctor-case-detail.tsx'
import { emptyDoctorAgentDraftHydrationRevisions } from './doctor-case-support.tsx'
import { OutpatientTestChangesetProvider } from './outpatient-changeset.test-support.tsx'

const clients: QueryClient[] = []
const messages = getWorkspaceMessages('zh-CN')

const blankDocument: ClinicalDocumentContent = {
  chiefComplaint: '',
  historyOfPresentIllness: '',
  priorMedicalHistory: '',
  allergyHistory: '',
  familyHistory: '',
  menstrualHistory: '',
  obstetricHistory: '',
  physicalExamination: '',
  auxiliaryExamination: '',
  assessment: '',
  disposition: '',
  followUp: '',
}

function makeDetail() {
  return doctorCaseDetailSchema.parse({
    allergies: [],
    caseId: 'case-switch-1',
    registrationNumber: 'CM-OP-20261216-0001',
    consultation: { turns: [], version: 1 },
    encounter: { id: 'enc-switch-1', status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    patient: {
      id: 'pat-switch-1',
      identifier: 'SYN-SWITCH-1',
      name: '开关测试患者',
      gender: 'male',
      synthetic: true,
      versionId: '1',
      birthDate: '1975-06-01',
    },
    presentation: {
      chiefComplaint: '分诊预填主诉',
      summary: '分诊预填主诉',
      vitalSigns: {
        temperatureC: 36.6,
        pulseBpm: 76,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 124, diastolicMmHg: 78 },
        oxygenSaturationPct: 99,
      },
    },
    priorFacts: [],
    status: 'first-visit',
    taskId: 'task-switch-1',
    taskVersion: '1',
    clinicalDocument: { signed: [] },
    clinicalHistory: {
      policyVersion: 'outpatient-history-v2',
      requiredFields: [],
      reason: 'context-incomplete',
      showByDefault: true,
      visitKind: 'unknown',
      classificationEditable: true,
    },
  })
}

function makeChangeset(overrides: Partial<ClinicalChangesetView['groups'][number]> = {}): ClinicalChangesetView {
  const now = '2026-12-16T09:00:00+08:00'
  return {
    changesetId: 'cs-switch-1',
    patientId: 'pat-switch-1',
    subjectKind: 'outpatient',
    subjectId: 'case-switch-1',
    rev: 2,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-1',
    closedReason: null,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    groups: [{
      groupId: 'grp-note-switch',
      groupKind: 'clinical-note',
      investigationKind: null,
      orderAction: null,
      stepNo: 1,
      createdSeq: 1,
      status: 'draft',
      executionBinding: 'internal-command',
      payload: {},
      lockedFieldPaths: [],
      agentDrafts: [],
      executionIdempotencyKey: null,
      attemptActorId: null,
      attemptPractitionerRoleId: null,
      leaseVersion: 0,
      reconciliationState: null,
      supersededByGroupId: null,
      directiveReceipt: null,
      error: null,
      downstreamStatus: null,
      downstreamSource: null,
      downstreamReason: null,
      returnResolution: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    }],
  }
}

function CaseDetailHarness({
  demoPresetNoiseReduction,
  initialChangeset,
}: {
  demoPresetNoiseReduction?: boolean | undefined
  initialChangeset: ClinicalChangesetView | null
}) {
  const detail = makeDetail()
  const [workingDoc, setWorkingDoc] = useState<ClinicalDocumentContent>({
    ...blankDocument,
    chiefComplaint: '分诊预填主诉',
  })
  const emptyCatalog: ClinicalCatalog = {
    diagnoses: [],
    laboratory: [],
    medications: [],
    prescriptionConclusionSupported: true,
  }
  const catalogQuery = useQuery<ClinicalCatalog, Error>({
    queryKey: ['switch-test-catalog'],
    queryFn: async () => emptyCatalog,
    initialData: emptyCatalog,
  })
  const emptyCompletion: EncounterCompletionPreview = {
    canComplete: false,
    encounterId: detail.encounter.id,
    encounterVersion: detail.encounter.versionId,
    items: [],
  }
  const completionQuery = useQuery<EncounterCompletionPreview, Error>({
    queryKey: ['switch-test-completion'],
    queryFn: async () => emptyCompletion,
    initialData: emptyCompletion,
  })
  const emptyReferenceSearches: ReferenceCatalogSearches = {
    diagnoses: { data: undefined, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() },
    laboratory: { data: undefined, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() },
    medications: { data: undefined, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() },
  }
  const imagingView = useImagingViewState(detail.caseId)

  return (
    <OutpatientTestChangesetProvider
      initialChangeset={initialChangeset}
      subjectId={detail.caseId}
    >
      <CaseDetail
        agentDraftHydrationRevisions={emptyDoctorAgentDraftHydrationRevisions}
        catalog={catalogQuery}
        clinicalDocumentActions={{
          confirmVisitKind: { error: null, pending: false, onSubmit: vi.fn(async () => ({})) },
          prepareSign: { data: undefined, error: null, onReset: vi.fn(), onSubmit: vi.fn(), pending: false },
          revise: { error: null, onSubmit: vi.fn(), pending: false, success: false },
          sign: { error: null, onSubmit: vi.fn(), pending: false, success: false },
        }}
        clinicalDocumentUpdates={{ fields: {}, onSeen: vi.fn(), viewedMilliseconds: new Map() }}
        completion={completionQuery}
        consultationAction={{
          error: null,
          onAsk: vi.fn(),
          onRetry: vi.fn(),
          pending: false,
        }}
        correctionTarget={undefined}
        demoPresetNoiseReduction={demoPresetNoiseReduction}
        detail={detail}
        diagnosisActions={{
          confirm: { error: null, onSubmit: vi.fn(), pending: false },
          save: { error: null, onSubmit: vi.fn(), pending: false, savedRevision: undefined, success: false },
        }}
        imagingActions={{
          canCorrect: false,
          onChanged: vi.fn(),
          view: imagingView,
        }}
        indicationCode=""
        investigationView={{
          caseId: detail.caseId,
          category: 'laboratory',
          reportId: undefined,
          selected: {},
        }}
        issueOrderError={null}
        issueOrderPending={false}
        laboratoryCatalog={[]}
        laboratoryItemId=""
        laboratoryRequestActions={{
          correct: { allowed: false, error: null, onSubmit: vi.fn(), pending: false },
          deleteDraft: { error: null, onSubmit: vi.fn(), pending: false },
          issue: { error: null, onSubmit: vi.fn(), pending: false },
          save: { error: null, onSubmit: vi.fn(), pending: false },
        }}
        locale="zh-CN"
        messages={messages}
        onClinicalDocumentChange={setWorkingDoc}
        onCorrectionNavigationHandled={vi.fn()}
        onIndicationChange={vi.fn()}
        onIssueOrder={vi.fn()}
        onLaboratoryItemChange={vi.fn()}
        onPreviewSign={vi.fn()}
        onSaveDraft={vi.fn()}
        onSaveRevisit={vi.fn()}
        onSelectInvestigation={vi.fn()}
        onSelectInvestigationRequest={vi.fn()}
        onSign={vi.fn()}
        onStart={vi.fn()}
        onStartRevisit={vi.fn()}
        pathologyActions={{
          canCorrect: false,
          onChanged: vi.fn(),
          view: imagingView,
        }}
        patientActions={(
          <>
            <Button size="sm" type="button" variant="outline">检查结果闭环</Button>
            <Button size="sm" type="button" variant="outline">照护计划</Button>
            <Button size="sm" type="button" variant="outline">开具住院证</Button>
          </>
        )}
        prescriptionActions={{
          confirmNoMedication: { error: null, onSubmit: vi.fn(), pending: false },
          deleteDraft: { data: undefined, error: null, onSubmit: vi.fn(), pending: false },
          issue: { error: null, onSubmit: vi.fn(), pending: false },
          saveDraft: { error: null, onSubmit: vi.fn(), pending: false, savedRevision: undefined, success: false },
          withdraw: { error: null, onSubmit: vi.fn(), pending: false },
        }}
        recommendationRevision="r1"
        recommendationScope="ws:e1:doc"
        referenceCatalogSearches={emptyReferenceSearches}
        saveDraftError={null}
        saveDraftPending={false}
        saveDraftSuccess={false}
        saveRevisitError={null}
        saveRevisitPending={false}
        saveRevisitSuccess={false}
        signCompleted={false}
        signError={null}
        signPending={false}
        signPreview={undefined}
        signPreviewError={null}
        signPreviewPending={false}
        startError={null}
        startPending={false}
        startRevisitError={null}
        startRevisitPending={false}
        workingClinicalDocument={workingDoc}
      />
    </OutpatientTestChangesetProvider>
  )
}

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    caseId: 'case-switch-1',
    encounterId: 'enc-switch-1',
    patientName: '开关测试患者',
    paused: false,
    activeTriggerStatus: 'idle',
    timeline: [],
    recordChanges: [],
    agentWorkLog: [],
    adviceHistory: [],
    documents: [],
    clinicalHistory: { entries: [], summary: null },
  })))
})

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})

describe('门诊工作台演示预设局部降噪与顶部主诉同源读取', () => {
  it('完整医院配置保留照护计划/结果闭环/住院转介/初复诊分类/旧稿迁移，演示预设开关开启时局部隐藏', async () => {
    const legacyKey = `clinmesh.outpatient-investigation.examination-form:${JSON.stringify(['case-switch-1', 'enc-switch-1'])}`
    sessionStorage.setItem(legacyKey, JSON.stringify({
      baseDraftVersion: 0,
      serviceId: 'examination-ecg-12-lead',
      indication: '旧私稿心电图指征',
    }))

    // 1. 完整医院配置（默认 demoPresetNoiseReduction = false）：全部入口保留
    const fullHospital = renderWithQuery(
      <CaseDetailHarness demoPresetNoiseReduction={false} initialChangeset={makeChangeset()} />,
    )
    const fullBanner = screen.getByRole('region', { name: '当前患者' })
    expect(within(fullBanner).getByText('更多')).toBeTruthy()
    expect(within(fullBanner).getByRole('button', { name: '照护计划' })).toBeTruthy()
    expect(within(fullBanner).getByRole('button', { name: '检查结果闭环' })).toBeTruthy()
    expect(within(fullBanner).getByRole('button', { name: '开具住院证' })).toBeTruthy()
    expect(screen.getByRole('button', { name: messages.clinicalVisitConfirm })).toBeTruthy()
    await waitFor(() => {
      expect(document.querySelector('[data-legacy-draft-migration-banner="true"]')).not.toBeNull()
    })
    fullHospital.unmount()

    // 2. 演示预设局部降噪（demoPresetNoiseReduction = true）：上述入口按开关隐藏
    renderWithQuery(
      <CaseDetailHarness demoPresetNoiseReduction initialChangeset={makeChangeset()} />,
    )
    const demoBanner = screen.getByRole('region', { name: '当前患者' })
    expect(within(demoBanner).queryByText('更多')).toBeNull()
    expect(within(demoBanner).queryByRole('button', { name: '照护计划' })).toBeNull()
    expect(within(demoBanner).queryByRole('button', { name: '检查结果闭环' })).toBeNull()
    expect(within(demoBanner).queryByRole('button', { name: '开具住院证' })).toBeNull()
    expect(screen.queryByRole('button', { name: messages.clinicalVisitConfirm })).toBeNull()
    expect(document.querySelector('[data-legacy-draft-migration-banner="true"]')).toBeNull()
  })

  it('mid-rx 处方页签按未处理建议计数，不计入医生已写的诊断', () => {
    using width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1440)
    void width
    const now = '2026-12-16T09:00:00+08:00'
    const changeset = makeChangeset({
      groupKind: 'medication-conclusion', groupId: 'medication',
      agentDrafts: [{
        draftId: 'decision', fieldPath: 'medicationConclusion.decision', kind: 'fill', value: 'no-medication',
        turnId: 'turn-1', proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: now,
        sourceReferences: [], rationale: '合成指南', stale: false, staleReason: null, staleDetectedAt: null,
        precheck: { status: 'passed', cdsEvaluated: false, checkedAt: now, issues: [] },
      }],
    })
    changeset.groups.push(...makeChangeset({
      groupKind: 'diagnosis-set', groupId: 'diagnosis',
      payload: { items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary' }] },
    }).groups)
    renderWithQuery(<CaseDetailHarness initialChangeset={changeset} />)
    const tab = screen.getByRole('tab', { name: messages.prescription })
    expect(within(tab).getByText('助手 1')).toBeTruthy()
    expect(within(tab).queryByText('1')).toBeNull()
    expect(within(screen.getByRole('tab', { name: messages.diagnosis })).queryByText(/助手/)).toBeNull()
  })

  it('顶部主诉与编辑器同源读取：先显示未采纳 fill 并标待核对，医生编辑或清空后立即同步顶部横幅', async () => {
    const user = userEvent.setup()
    const fillChangeset = makeChangeset({
      agentDrafts: [{
        draftId: 'd-fill-cc',
        turnId: 'ambient-trigger:run-1',
        fieldPath: 'clinicalNote.chiefComplaint',
        kind: 'fill',
        value: '活动后胸闷 3 周',
        rationale: '整合预问诊与诊间问诊',
        proposedByActorId: 'agent-clinician-assistant',
        proposedByPractitionerRoleId: null,
        proposedAt: '2026-12-16T09:01:00+08:00',
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        sourceReferences: [],
        precheck: {
          cdsEvaluated: false,
          checkedAt: '2026-12-16T09:01:00+08:00',
          status: 'passed',
          issues: [],
        },
      }],
    })

    renderWithQuery(<CaseDetailHarness initialChangeset={fillChangeset} />)
    const banner = screen.getByRole('region', { name: '当前患者' })
    await waitFor(() => expect(within(banner).getByText('主诉：活动后胸闷 3 周')).toBeTruthy())
    expect(within(banner).getByText('待核对')).toBeTruthy()

    const chiefInput = screen.getByLabelText('主诉') as HTMLTextAreaElement
    expect(chiefInput.value).toBe('活动后胸闷 3 周')

    await user.clear(chiefInput)
    await waitFor(() => expect(within(banner).getByText(`主诉：${messages.clinicalHistoryNotRecorded}`)).toBeTruthy())

    await user.type(chiefInput, '医生修订主诉')
    await waitFor(() => expect(within(banner).getByText('主诉：医生修订主诉')).toBeTruthy())
    expect(within(banner).queryByText('待核对')).toBeNull()
  })
})
