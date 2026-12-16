// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useConsultationAmbientStore } from '../../shell/consultation-ambient-store.ts'
import { diseasePackKeys, doctorClinicalScoresKey, useDiseasePacks } from '../cds/index.ts'
import { useDoctorCaseModel } from './doctor-case-model.tsx'

const session: SessionContext = {
  actor: {
    actorId: 'doctor',
    epoch: 'epoch',
    locationId: 'clinic',
    organizationId: 'hospital',
    practitionerId: 'doctor',
    practitionerRoleId: 'doctor-role',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run',
    workspaceId: 'workspace',
  },
  availableRoles: [],
  user: { email: 'doctor@example.test', id: 'doctor', name: '合成医生' },
}

const evaluatedAt = '2026-12-04T10:00:00+08:00'
const case1Runtime = { evaluatedAt, packs: [], subjectId: 'case-1', subjectKind: 'outpatient' }
const case2Runtime = { evaluatedAt, packs: [], subjectId: 'case-2', subjectKind: 'outpatient' }
const adm1Runtime = { evaluatedAt, packs: [], subjectId: 'adm-1', subjectKind: 'inpatient' }
const case1Prompts = {
  blockedAuditCount: 0,
  cards: [],
  evaluatedAt,
  historicalReplay: null,
  llmInvocationCount: 0,
  sideBySideGroups: [],
  subjectId: 'case-1',
  subjectKind: 'outpatient',
}

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
})

describe('useDoctorCaseModel.refreshCaseById', () => {
  it('后台失效目标病例专病包、提示与评分缓存且不阻塞刷新，也不波及其他病例或住院缓存', async () => {
    let packFetchCount = 0
    let releaseSlowRefetch: (() => void) | undefined
    const slowRefetchGate = new Promise<void>(resolve => { releaseSlowRefetch = resolve })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      if (url.pathname === '/api/his/v1/outpatient/cases/case-1/disease-packs') {
        packFetchCount += 1
        if (packFetchCount > 1) await slowRefetchGate
        return Response.json(case1Runtime)
      }
      throw new Error(`Unexpected outpatient model request: ${url.pathname}`)
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => {
      const model = useDoctorCaseModel({
        correctionNavigation: undefined,
        locale: 'zh-CN',
        navigation: null,
        onCorrectionNavigationHandled: vi.fn(),
        onQueueViewChange: vi.fn(),
        onSelectedCaseIdChange: vi.fn(),
        queueView: 'active',
        selectedCaseId: undefined,
        session,
      })
      const packs = useDiseasePacks({ caseId: 'case-1', kind: 'outpatient' }, model.pageScope)
      return { model, packs }
    }, { wrapper })

    await waitFor(() => expect(result.current.packs.data?.subjectId).toBe('case-1'))
    expect(packFetchCount).toBe(1)

    const scope = result.current.model.pageScope
    const case1PromptsKey = diseasePackKeys.prompts(scope, { caseId: 'case-1', kind: 'outpatient' }, {})
    const case1ScoresKey = doctorClinicalScoresKey(scope, 'case-1')
    const case2PacksKey = diseasePackKeys.packs(scope, { caseId: 'case-2', kind: 'outpatient' })
    const inpatientPacksKey = diseasePackKeys.packs(['inpatient', 'workspace', 'epoch'], { admissionId: 'adm-1', kind: 'inpatient' })

    client.setQueryData(case1PromptsKey, case1Prompts)
    client.setQueryData(case1ScoresKey, { scores: [] })
    client.setQueryData(case2PacksKey, case2Runtime)
    client.setQueryData(inpatientPacksKey, adm1Runtime)

    let settled = false
    await act(async () => {
      await result.current.model.refreshCaseById('case-1')
      settled = true
    })

    // 即使专病包重算在后台挂起，refreshCaseById 仍已立即返回。
    expect(settled).toBe(true)
    await waitFor(() => expect(packFetchCount).toBe(2))
    expect(client.getQueryState(diseasePackKeys.packs(scope, { caseId: 'case-1', kind: 'outpatient' }))?.isInvalidated).toBe(true)
    expect(client.getQueryState(case1PromptsKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(case1ScoresKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(case2PacksKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(inpatientPacksKey)?.isInvalidated).toBe(false)

    releaseSlowRefetch?.()
    await waitFor(() => expect(client.isFetching({ queryKey: diseasePackKeys.packs(scope, { caseId: 'case-1', kind: 'outpatient' }) })).toBe(0))
  })

  it('处方通过待开面板签发后即使 Encounter versionId 未变，完诊清单仍自动重拉并更新为可完诊', async () => {
    let prescriptionIssued = false
    let completionFetchCount = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-rx-1') {
        return Response.json({
          allergies: [],
          caseId: 'case-rx-1',
          clinicalDocument: {
            signed: [{
              bundleId: 'bundle-1',
              compositionId: 'comp-1',
              compositionVersion: '1',
              content: {
                allergyHistory: '否认药物过敏史。',
                assessment: '急性冠脉综合征。',
                auxiliaryExamination: '肌钙蛋白升高。',
                chiefComplaint: '胸闷 5 小时。',
                disposition: '门诊规范药物治疗。',
                familyHistory: '无特殊。',
                followUp: '胸痛加重急诊复诊。',
                historyOfPresentIllness: '间断胸闷 5 小时。',
                menstrualHistory: '',
                obstetricHistory: '',
                physicalExamination: 'BP 148/90 mmHg。',
                priorMedicalHistory: '高血压。',
              },
              documentId: 'doc-1',
              provenanceId: 'prov-1',
              revisionNumber: 1,
              signedAt: '2026-12-15T11:50:00+08:00',
            }],
          },
          consultation: { turns: [], version: 1 },
          encounter: { id: 'enc-rx-1', status: 'in-progress', versionId: '3' },
          medicationConclusion: prescriptionIssued
            ? {
                draftVersion: 2,
                prescription: {
                  authoredAt: '2026-12-15T12:00:00+08:00',
                  authoredByPractitionerRoleId: 'doctor-role',
                  id: 'rx-1',
                  items: [{
                    catalogItemId: 'med-aspirin',
                    courseDays: 30,
                    display: '阿司匹林肠溶片',
                    doseText: '100 mg',
                    frequencyCode: 'QD',
                    medicationRequestId: 'mr-1',
                    medicationRequestVersion: '1',
                    quantity: 1,
                    routeCode: 'PO',
                  }],
                  number: 'CM-RX-0001',
                  status: 'signed',
                  version: 1,
                },
              }
            : {
                draftVersion: 1,
                draft: {
                  items: [{
                    catalogItemId: 'med-aspirin',
                    courseDays: 30,
                    doseText: '100 mg',
                    frequencyCode: 'QD',
                    quantity: 1,
                    routeCode: 'PO',
                  }],
                },
              },
          patient: {
            birthDate: '1960-01-01',
            gender: 'male',
            id: 'pat-1',
            identifier: 'SYN-1',
            name: '陈志远',
            synthetic: true,
            versionId: '1',
          },
          presentation: null,
          priorFacts: [],
          registrationNumber: 'CM-OP-001',
          status: 'first-visit',
          taskId: 'task-1',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/enc-rx-1/completion') {
        completionFetchCount += 1
        return Response.json({
          canComplete: prescriptionIssued,
          encounterId: 'enc-rx-1',
          encounterVersion: '3',
          items: [
            { code: 'primary-diagnosis-confirmed', status: 'complete', statusText: '已确认主诊断', target: 'diagnosis' },
            { code: 'clinical-document-signed', status: 'complete', statusText: '已签署结构化病历', target: 'clinical-document' },
            { code: 'required-reports-acknowledged', status: 'complete', statusText: '必要报告已全部确认已阅', target: 'laboratory' },
            {
              code: 'medication-conclusion-recorded',
              status: prescriptionIssued ? 'complete' : 'incomplete',
              statusText: prescriptionIssued ? '已记录用药结论' : '待记录用药结论',
              target: 'medication-conclusion',
            },
            {
              code: 'no-pending-drafts',
              status: prescriptionIssued ? 'complete' : 'incomplete',
              statusText: prescriptionIssued ? '无未处理临床草稿' : '存在未处理临床草稿',
              target: 'medication-conclusion',
            },
            { code: 'disposition-complete', status: 'complete', statusText: '已完善处置', target: 'clinical-document' },
            { code: 'follow-up-complete', status: 'complete', statusText: '已完善随访安排', target: 'clinical-document' },
          ],
        })
      }
      throw new Error(`Unexpected outpatient model request: ${url.pathname}`)
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => useDoctorCaseModel({
      correctionNavigation: undefined,
      locale: 'zh-CN',
      navigation: null,
      onCorrectionNavigationHandled: vi.fn(),
      onQueueViewChange: vi.fn(),
      onSelectedCaseIdChange: vi.fn(),
      queueView: 'active',
      selectedCaseId: 'case-rx-1',
      session,
    }), { wrapper })

    await waitFor(() => expect(result.current.completion.data?.canComplete).toBe(false))
    expect(completionFetchCount).toBe(1)

    // Simulate DoctorRecommendationsPanel invalidating ONLY `doctor-case` after issuing prescription
    // while `encounter.versionId` remains `'3'`.
    prescriptionIssued = true
    await act(async () => {
      await client.invalidateQueries({ predicate: query => query.queryKey[0] === 'doctor-case' })
    })

    await waitFor(() => expect(result.current.completion.data?.canComplete).toBe(true))
    expect(completionFetchCount).toBe(2)
  })

  it('保存病历草稿后保留手改保护锁，迟到的服务端草稿回包不会覆盖或拼接医生手改字段', async () => {
    let draftVersion = 1
    let serverChiefComplaint = '初始主诉'
    let serverHpi = '初始现病史'

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      if (url.pathname === '/api/his/v1/encounters/enc-doc-1/clinical-document/draft') {
        draftVersion += 1
        return Response.json({
          auditId: 'audit-doc-1',
          data: { caseId: 'case-doc-1', draftVersion },
          effects: [],
          requestId: 'req-doc-1',
          warnings: [],
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-doc-1') {
        return Response.json({
          allergies: [],
          caseId: 'case-doc-1',
          clinicalDocument: {
            draft: {
              allergyHistory: '',
              assessment: '',
              auxiliaryExamination: '',
              chiefComplaint: serverChiefComplaint,
              disposition: '',
              familyHistory: '',
              followUp: '',
              historyOfPresentIllness: serverHpi,
              menstrualHistory: '',
              obstetricHistory: '',
              physicalExamination: '',
              priorMedicalHistory: '',
              updatedAt: '2026-12-16T10:00:00+08:00',
              version: draftVersion,
            },
            signed: [],
          },
          consultation: { turns: [], version: 1 },
          encounter: { id: 'enc-doc-1', status: 'in-progress', versionId: '1' },
          patient: {
            birthDate: '1980-01-01',
            gender: 'male',
            id: 'pat-1',
            identifier: 'SYN-DOC-1',
            name: '张测试',
            synthetic: true,
            versionId: '1',
          },
          presentation: null,
          priorFacts: [],
          registrationNumber: 'CM-OP-002',
          status: 'first-visit',
          taskId: 'task-doc-1',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/enc-doc-1/completion') {
        return Response.json({ canComplete: false, encounterId: 'enc-doc-1', encounterVersion: '1', items: [] })
      }
      if (url.pathname === '/api/his/v1/outpatient/cases/case-doc-1/disease-packs') {
        return Response.json({ evaluatedAt, packs: [], subjectId: 'case-doc-1', subjectKind: 'outpatient' })
      }
      if (url.pathname === '/api/his/v1/outpatient/cases/case-doc-1/clinical-prompts') {
        return Response.json({ ...case1Prompts, subjectId: 'case-doc-1' })
      }
      if (url.pathname === '/api/his/v1/outpatient/cases/case-doc-1/clinical-scores') {
        return Response.json({ scores: [] })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => useDoctorCaseModel({
      correctionNavigation: undefined,
      locale: 'zh-CN',
      navigation: null,
      onCorrectionNavigationHandled: vi.fn(),
      onQueueViewChange: vi.fn(),
      onSelectedCaseIdChange: vi.fn(),
      queueView: 'active',
      selectedCaseId: 'case-doc-1',
      session,
    }), { wrapper })

    await waitFor(() => expect(result.current.workingClinicalDocuments['case-doc-1']?.chiefComplaint).toBe('初始主诉'))

    // Doctor edits chiefComplaint and saves draft
    act(() => {
      useConsultationAmbientStore.getState().markHumanEditedField('case-doc-1', 'chiefComplaint', '医生手写胸闷 3 天')
      result.current.setWorkingClinicalDocuments(prev => ({
        ...prev,
        'case-doc-1': {
          ...prev['case-doc-1']!,
          chiefComplaint: '医生手写胸闷 3 天',
        },
      }))
    })
    serverChiefComplaint = '医生手写胸闷 3 天'
    await act(async () => {
      await result.current.saveDocumentDraft.mutateAsync({
        caseId: 'case-doc-1',
        document: result.current.workingClinicalDocuments['case-doc-1']!,
      })
    })

    // Human-edited lock MUST remain intact after saving draft (only formal sign clears it)
    expect(useConsultationAmbientStore.getState().humanEditedFieldsByCaseId['case-doc-1']).toContain('chiefComplaint')

    // Late AI server draft arrives overwriting chiefComplaint and updating untouched historyOfPresentIllness
    draftVersion += 1
    serverChiefComplaint = 'AI 迟到覆盖文本'
    serverHpi = 'AI 补充现病史'
    await act(async () => {
      await client.invalidateQueries({ predicate: query => query.queryKey[0] === 'doctor-case' })
    })

    await waitFor(() => expect(result.current.workingClinicalDocuments['case-doc-1']?.historyOfPresentIllness).toBe('AI 补充现病史'))
    // Human-edited chiefComplaint MUST stay verbatim without overwrite or concatenation
    expect(result.current.workingClinicalDocuments['case-doc-1']?.chiefComplaint).toBe('医生手写胸闷 3 天')

    useConsultationAmbientStore.getState().clearHumanEditedFields('case-doc-1')
  })
})
